/**
 * Byte-aware compaction planning for request-body limits.
 *
 * Pi's native compaction cuts by token budget. Tokens are a poor proxy for
 * serialized bytes: a few base64 screenshots are ~1371 estimated tokens each
 * yet megabytes on the wire. This planner selects a cut point by estimated
 * serialized bytes, bounds each summarization prompt, and returns a compaction
 * result that can be installed either as a turn_end boundary draft or via the
 * session_before_compact hook.
 */

import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as compatStreamSimple } from "@earendil-works/pi-ai/compat";
import {
  estimateTokens,
  generateSummary,
  serializeConversation,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  INTERNAL_REQUEST_MARK,
  jsonByteLength,
  type ResolvedRequestLimits,
} from "./request-limits.js";

const COMPACTION_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUFFIX = "\n</summary>";
const DEFAULT_SUMMARY_PROMPT_BYTES = 512 * 1024;
const MAX_SUMMARY_CHUNKS = 32;
const MAX_SINGLE_MESSAGE_TEXT_CHARS = 64 * 1024;
const BOUNDED_SUMMARY_INSTRUCTIONS =
  "Preserve the user's current goal, key decisions, file paths, errors, concrete findings, and pending work. Note when images or large outputs were omitted; do not invent details.";

/** Minimal structural view of the 1.10 SessionProjection so this module also typechecks on older Pi builds. */
export interface ProjectedEntryLike {
  sourceEntry: SessionEntry & { type: string; id: string; summary?: string };
  messages: unknown[];
}

export interface SessionProjectionLike {
  entries: ProjectedEntryLike[];
  messages: unknown[];
}

export interface CompactionSessionLike {
  getBranch(): SessionEntry[];
  buildSessionProjection?: () => SessionProjectionLike;
  getSessionId?(): string;
}

/** Minimal auth/stream surface shared by Pi 0.80 ModelRegistry and Pi 1.10 ModelRegistry. */
export interface SummaryModelRegistryLike {
  getApiKeyAndHeaders(model: Model<Api>): Promise<unknown>;
  streamSimple?: (model: Model<Api>, context: unknown, options?: SimpleStreamOptions) => unknown;
}

export interface ByteCompactionPlan {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  estimatedBefore: number;
  estimatedAfter: number;
  summarizedMessages: number;
  keptMessages: number;
}

export type ByteCompactionResult =
  | { ok: true; plan: ByteCompactionPlan }
  | { ok: false; code: "no_reducible_context" | "summary_failed"; message: string; estimatedBefore?: number };

export interface PlanByteCompactionInput {
  sessionManager: CompactionSessionLike;
  model: Model<Api>;
  modelRegistry: SummaryModelRegistryLike;
  resolved: ResolvedRequestLimits;
  calibrationOverheadBytes: number;
  currentNeutralBytes?: number;
  branchEntries?: SessionEntry[];
  customInstructions?: string;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function approxSummaryMessageBytes(summary: string): number {
  return (
    jsonByteLength({
      role: "user",
      content: [{ type: "text", text: COMPACTION_PREFIX + summary + COMPACTION_SUFFIX }],
      timestamp: 1,
    }) ?? Buffer.byteLength(summary, "utf8") + 256
  );
}

/**
 * Approximate the provider-neutral LLM message bytes for AgentMessages.
 * Compaction/branch summaries are converted the way Pi's convertToLlm does.
 */
export function approxLlmBytesForMessages(messages: unknown[]): number {
  let bytes = 0;
  for (const message of messages) {
    if (!isRecord(message)) {
      bytes += jsonByteLength(message) ?? 0;
      continue;
    }
    if (message.role === "compactionSummary" && typeof message.summary === "string") {
      bytes += approxSummaryMessageBytes(message.summary);
      continue;
    }
    if (message.role === "branchSummary" && typeof message.summary === "string") {
      bytes +=
        jsonByteLength({
          role: "user",
          content: [
            {
              type: "text",
              text: `The following is a summary of a branch that this conversation came back from:\n\n<summary>\n${message.summary}\n</summary>`,
            },
          ],
          timestamp: 1,
        }) ?? Buffer.byteLength(message.summary, "utf8") + 256;
      continue;
    }
    bytes += jsonByteLength(message) ?? 0;
  }
  return bytes;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated for compaction summary]`;
}

function truncateMessageForSummary(message: unknown, maxChars = MAX_SINGLE_MESSAGE_TEXT_CHARS): unknown {
  if (!isRecord(message)) return message;
  if (typeof message.content === "string") {
    return { ...message, content: truncateText(message.content, maxChars) };
  }
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    if (!isRecord(block)) return block;
    if (block.type === "text" && typeof block.text === "string" && block.text.length > maxChars) {
      changed = true;
      return { ...block, text: truncateText(block.text, maxChars) };
    }
    if (block.type === "image") {
      changed = true;
      return { type: "text", text: "[image omitted from bounded compaction summary]" };
    }
    if (block.type === "toolCall" && isRecord(block.arguments)) {
      const args = JSON.stringify(block.arguments);
      if (args.length > maxChars) {
        changed = true;
        return { ...block, arguments: { truncated: truncateText(args, maxChars) } };
      }
    }
    return block;
  });
  return changed ? { ...message, content } : message;
}

function serializedMessageBytes(message: unknown): number {
  try {
    const text = serializeConversation([message as never]);
    if (text) return Buffer.byteLength(text, "utf8");
  } catch {
    // fall through to JSON size
  }
  return jsonByteLength(message) ?? 0;
}

function chunkMessagesForSummary(messages: unknown[], maxPromptBytes: number): unknown[][] {
  const chunks: unknown[][] = [];
  let current: unknown[] = [];
  let currentBytes = 0;
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    if (raw.role === "system") continue;
    const message = truncateMessageForSummary(raw);
    let bytes = serializedMessageBytes(message) + 32;
    if (bytes > maxPromptBytes) {
      const smaller = truncateMessageForSummary(raw, Math.max(1024, Math.floor(maxPromptBytes / 4)));
      bytes = serializedMessageBytes(smaller) + 32;
      if (current.length > 0) {
        chunks.push(current);
        current = [];
        currentBytes = 0;
      }
      chunks.push([smaller]);
      continue;
    }
    if (current.length > 0 && currentBytes + bytes > maxPromptBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(message);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) end -= Math.max(1, Math.floor(end / 10));
  return text.slice(0, end);
}

function validCutEntry(entry: { messages: unknown[] }): boolean {
  const first = entry.messages[0];
  if (!isRecord(first)) return false;
  return first.role === "user" || first.role === "assistant";
}

function entryMessagesBytes(entry: { messages: unknown[] }): number {
  return approxLlmBytesForMessages(entry.messages);
}

function buildSummaryStreamFn(input: PlanByteCompactionInput) {
  return ((model: Model<Api>, context: unknown, options?: SimpleStreamOptions) => {
    const marked = {
      ...(options ?? {}),
      ...(input.signal ? { signal: input.signal } : {}),
      [INTERNAL_REQUEST_MARK]: true,
    } as SimpleStreamOptions;
    const registry = input.modelRegistry as SummaryModelRegistryLike & { streamSimple?: (m: Model<Api>, c: unknown, o?: SimpleStreamOptions) => unknown };
    if (typeof registry.streamSimple === "function") return registry.streamSimple(model, context, marked) as never;
    return compatStreamSimple(model, context as never, marked) as never;
  }) as never;
}

async function resolveSummaryAuth(input: PlanByteCompactionInput): Promise<{ apiKey?: string; headers?: Record<string, string>; env?: Record<string, string> }> {
  try {
    const resolved = (await input.modelRegistry.getApiKeyAndHeaders(input.model)) as
      | { ok?: boolean; apiKey?: string; headers?: Record<string, string | null>; env?: Record<string, string> }
      | undefined;
    if (!resolved || resolved.ok === false) return {};
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(resolved.headers ?? {})) {
      if (typeof value === "string") headers[key] = value;
    }
    return {
      ...(typeof resolved.apiKey === "string" ? { apiKey: resolved.apiKey } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(resolved.env ? { env: resolved.env } : {}),
    };
  } catch {
    return {};
  }
}


function entryMessagesForProjection(entry: SessionEntry): unknown[] {
  const raw = entry as unknown as Record<string, unknown>;
  if (entry.type === "message") {
    const message = raw.message;
    return isRecord(message) ? [message] : [];
  }
  if (entry.type === "custom_message") {
    return [
      {
        role: "custom",
        customType: raw.customType,
        content: raw.content ?? [],
        display: raw.display,
        details: raw.details,
        timestamp: 1,
      },
    ];
  }
  if (entry.type === "branch_summary" && typeof raw.summary === "string") {
    return [
      {
        role: "branchSummary",
        summary: raw.summary,
        fromId: raw.fromId ?? "",
        timestamp: 1,
      },
    ];
  }
  return [];
}

/** Fallback projection for Pi builds without SessionManager.buildSessionProjection(). */
function projectBranchEntries(entries: SessionEntry[]): SessionProjectionLike {
  let compactionIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index]!.type === "compaction") {
      compactionIndex = index;
      break;
    }
  }
  if (compactionIndex < 0) {
    return {
      entries: entries.map((entry) => ({ sourceEntry: entry as ProjectedEntryLike["sourceEntry"], messages: entryMessagesForProjection(entry) })),
      messages: entries.flatMap((entry) => entryMessagesForProjection(entry)),
    };
  }
  const compaction = entries[compactionIndex]!;
  const rawCompaction = compaction as unknown as Record<string, unknown>;
  const compactionMessages: unknown[] = [];
  if (isRecord(rawCompaction.systemMessage)) compactionMessages.push(rawCompaction.systemMessage);
  if (typeof rawCompaction.summary === "string") {
    compactionMessages.push({
      role: "compactionSummary",
      summary: rawCompaction.summary,
      tokensBefore: rawCompaction.tokensBefore ?? 0,
      timestamp: 1,
    });
  }
  const projected: ProjectedEntryLike[] = [
    { sourceEntry: compaction as ProjectedEntryLike["sourceEntry"], messages: compactionMessages },
  ];
  const firstKeptId = typeof rawCompaction.firstKeptEntryId === "string" ? rawCompaction.firstKeptEntryId : undefined;
  let foundFirstKept = false;
  for (let index = 0; index < compactionIndex; index++) {
    const entry = entries[index]!;
    if (entry.id === firstKeptId) foundFirstKept = true;
    if (foundFirstKept) {
      projected.push({ sourceEntry: entry as ProjectedEntryLike["sourceEntry"], messages: entryMessagesForProjection(entry) });
    }
  }
  for (let index = compactionIndex + 1; index < entries.length; index++) {
    const entry = entries[index]!;
    projected.push({ sourceEntry: entry as ProjectedEntryLike["sourceEntry"], messages: entryMessagesForProjection(entry) });
  }
  return { entries: projected, messages: projected.flatMap((entry) => entry.messages) };
}

function resolveProjection(input: PlanByteCompactionInput): SessionProjectionLike {
  if (typeof input.sessionManager.buildSessionProjection === "function") {
    return input.sessionManager.buildSessionProjection();
  }
  return projectBranchEntries(input.branchEntries ?? input.sessionManager.getBranch());
}

/**
 * Plan and generate a byte-aware compaction.
 */
export async function planByteCompaction(input: PlanByteCompactionInput): Promise<ByteCompactionResult> {
  const maxBytes = input.resolved.maxBodyBytes;
  if (!input.resolved.enabled || maxBytes === undefined || maxBytes <= 0) {
    return { ok: false, code: "no_reducible_context", message: "request limits are not enabled or have no byte cap" };
  }
  const projection = resolveProjection(input);
  const entries = projection.entries;
  const previousCompactionIndex = entries.findIndex((entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0);
  const previousSummary =
    previousCompactionIndex >= 0 && entries[previousCompactionIndex]!.sourceEntry.type === "compaction"
      ? entries[previousCompactionIndex]!.sourceEntry.summary
      : undefined;
  const startIndex = previousCompactionIndex >= 0 ? previousCompactionIndex + 1 : 0;
  if (startIndex >= entries.length - 1) {
    return { ok: false, code: "no_reducible_context", message: "no older conversation entries are available to compact", estimatedBefore: estimateBefore(input) };
  }
  const currentNeutral = input.currentNeutralBytes ?? approxLlmBytesForMessages(projection.messages);
  const estimatedBefore = Math.max(0, currentNeutral + input.calibrationOverheadBytes);
  const targetBytes = Math.floor((maxBytes * input.resolved.targetPercent) / 100);
  const summaryReserve = Math.min(128 * 1024, Math.max(4096, Math.floor(maxBytes * 0.05)));
  const targetNeutralAfter = Math.max(0, targetBytes - input.calibrationOverheadBytes - summaryReserve);

  // Protect the newest user message and its whole active tool exchange. Cutting
  // inside that suffix would summarize away the request the user is working on
  // (and turn its images into omission markers).
  let protectedIndex = -1;
  for (let index = entries.length - 1; index >= startIndex; index--) {
    if (entries[index]!.messages.some((message) => isRecord(message) && message.role === "user")) {
      protectedIndex = index;
      break;
    }
  }
  if (protectedIndex <= startIndex) {
    return {
      ok: false,
      code: "no_reducible_context",
      message: "the current user turn is the only context available; nothing older can be summarized without dropping it",
      estimatedBefore,
    };
  }

  let chosenCut: number | undefined;
  let partialCut = false;
  let lastValidCut: number | undefined;
  for (let cut = startIndex + 1; cut <= protectedIndex; cut++) {
    if (!validCutEntry(entries[cut]!)) continue;
    lastValidCut = cut;
    let keptBytes = 0;
    for (let index = cut; index < entries.length; index++) keptBytes += entryMessagesBytes(entries[index]!);
    if (keptBytes <= targetNeutralAfter) {
      chosenCut = cut;
      break;
    }
  }
  if (chosenCut === undefined) {
    // No cut reaches the aspirational target while keeping the current turn.
    // Accept the most aggressive cut that still protects it if that suffix can
    // fit the hard cap; otherwise compaction cannot solve this request.
    chosenCut = lastValidCut;
    partialCut = true;
  }
  if (chosenCut === undefined) {
    return {
      ok: false,
      code: "no_reducible_context",
      message: "no safe cut point exists before the current user turn",
      estimatedBefore,
    };
  }
  if (partialCut) {
    let protectedSuffixBytes = 0;
    for (let index = chosenCut; index < entries.length; index++) protectedSuffixBytes += entryMessagesBytes(entries[index]!);
    if (protectedSuffixBytes + input.calibrationOverheadBytes + summaryReserve >= maxBytes) {
      return {
        ok: false,
        code: "no_reducible_context",
        message:
          "the current user turn and its tool results alone exceed the request cap; summarize or remove that output manually",
        estimatedBefore,
      };
    }
  }

  const messagesToSummarize = entries.slice(startIndex, chosenCut).flatMap((entry) => entry.messages);
  if (messagesToSummarize.length === 0) {
    return { ok: false, code: "no_reducible_context", message: "nothing older than the kept suffix can be summarized", estimatedBefore };
  }

  const promptBudget = Math.max(32 * 1024, Math.min(DEFAULT_SUMMARY_PROMPT_BYTES, Math.floor(maxBytes * 0.4)));
  const chunks = chunkMessagesForSummary(messagesToSummarize, promptBudget);
  if (chunks.length === 0) {
    return { ok: false, code: "no_reducible_context", message: "no summarizable text messages were found in the compactable range", estimatedBefore };
  }
  if (chunks.length > MAX_SUMMARY_CHUNKS) {
    return { ok: false, code: "summary_failed", message: `conversation needs ${chunks.length} summary stages (max ${MAX_SUMMARY_CHUNKS})`, estimatedBefore };
  }

  const instructions = input.customInstructions ? `${BOUNDED_SUMMARY_INSTRUCTIONS}\nAdditional focus: ${input.customInstructions}` : BOUNDED_SUMMARY_INSTRUCTIONS;
  const streamFn = buildSummaryStreamFn(input);
  const auth = await resolveSummaryAuth(input);
  const maxPreviousSummaryBytes = Math.min(96 * 1024, Math.max(8 * 1024, Math.floor(maxBytes * 0.1)));
  let summary = "";
  let previous = previousSummary ? truncateUtf8(previousSummary, maxPreviousSummaryBytes) : undefined;
  try {
    for (const chunk of chunks) {
      if (input.signal?.aborted) throw new Error("compaction aborted");
      summary = await (generateSummary as unknown as (...args: unknown[]) => Promise<string>)(
        chunk,
        input.model,
        undefined,
        auth.apiKey,
        auth.headers,
        input.signal,
        instructions,
        previous,
        "off",
        streamFn,
        auth.env,
      );
      if (!summary?.trim()) throw new Error("summarization returned an empty summary");
      previous = truncateUtf8(summary, maxPreviousSummaryBytes);
    }
  } catch (error) {
    return {
      ok: false,
      code: "summary_failed",
      message: `bounded summarization failed: ${error instanceof Error ? error.message : String(error)}`,
      estimatedBefore,
    };
  }

  let keptNeutral = 0;
  let keptMessages = 0;
  for (let index = chosenCut; index < entries.length; index++) {
    keptNeutral += entryMessagesBytes(entries[index]!);
    keptMessages += entries[index]!.messages.length;
  }
  const estimatedAfter = Math.max(0, keptNeutral + approxSummaryMessageBytes(summary) + input.calibrationOverheadBytes);
  if (estimatedAfter >= estimatedBefore) {
    return {
      ok: false,
      code: "no_reducible_context",
      message: `compaction would not reduce the request size (${estimatedBefore} -> ${estimatedAfter} bytes)`,
      estimatedBefore,
    };
  }
  if (estimatedAfter >= maxBytes) {
    return {
      ok: false,
      code: "no_reducible_context",
      message: `compacted request would still exceed the ${maxBytes} byte cap (${estimatedAfter} bytes); the current turn is too large to fit`,
      estimatedBefore,
    };
  }
  const firstKeptEntryId = entries[chosenCut]!.sourceEntry.id;
  const tokensBefore = (projection.messages as unknown[]).reduce<number>((total, message) => total + estimateTokens(message as never), 0);
  return {
    ok: true,
    plan: {
      summary,
      firstKeptEntryId,
      tokensBefore,
      estimatedBefore,
      estimatedAfter,
      summarizedMessages: messagesToSummarize.length,
      keptMessages,
    },
  };
}

function estimateBefore(input: PlanByteCompactionInput): number {
  const projection = resolveProjection(input);
  const neutral = input.currentNeutralBytes ?? approxLlmBytesForMessages(projection.messages);
  return Math.max(0, neutral + input.calibrationOverheadBytes);
}

/** Whether a provider payload looks like one of our bounded summarization requests. */
export function isSummaryContext(context: unknown): boolean {
  if (!isRecord(context) || !Array.isArray(context.messages)) return false;
  const first = context.messages[0];
  if (!isRecord(first)) return false;
  if (first.role === "system" && typeof first.content === "string") return first.content.includes("context summarization assistant");
  if (first.role === "user" && Array.isArray(first.content)) {
    return first.content.some((block) => isRecord(block) && typeof block.text === "string" && block.text.includes("<conversation>"));
  }
  return false;
}
