import { Input, Key, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { supportsEffortPolicy } from "./reasoning.js";
import { normalizeFallbackConfig, normalizeProfile } from "./config.js";
import { generateModelsConfig } from "./generator.js";
import { mergeModelsConfig } from "./merge.js";
import { MODEL_OVERRIDE_WILDCARD } from "./overrides.js";
import { expandQueuedProviderRegistrations } from "./provider-registrations.js";
import { effectiveEndpointQueueConfig, queueTransportDiagnostic, queueTransportMode } from "./queue-config.js";
import { REQUEST_LIMIT_DEFAULTS, normalizeRequestLimitsConfig } from "./request-limits.js";
import { normalizeRetryConfig, resolveEndpointRetryConfig } from "./retry-config.js";
import { ModelManagerOverlay, boxBottom, boxTop, frameLine, noticeLines, overlayHeightBudget, plainOverlayTheme, type ModelOverlayChanges, type ModelOverlayState, type OverlayTheme } from "./tui.js";
import type { SchedulerStatus } from "./scheduler/protocol.js";
import type {
  EndpointDiscoveryResult,
  ManagedConfig,
  EndpointAuthMode,
  EndpointDraft,
  EndpointManagerData,
  EndpointManagerOperations,
  EndpointProfile,
  ManagerPrompts,
} from "./types.js";

type SessionView = "list" | "form" | "models" | "completion";
type FormMode = "add" | "edit";
type FormSubView = "fields" | "preset" | "protocol" | "auth" | "discovery" | "discovered" | "queue" | "queueStrategy" | "coordinator" | "limits" | "retry" | "fallback" | "fallbackProvider" | "fallbackModel";
type FormField = "preset" | "name" | "id" | "api" | "baseUrl" | "auth" | "discovery" | "discovered" | "modelsPath" | "modelsUrl" | "probe" | "reasoningProbe" | "reasoningEfforts" | "modelIds" | "defaultContextWindow" | "defaultMaxTokens" | "headers" | "queue" | "limits" | "retry" | "fallback" | "enabled";
type QueueField = "enabled" | "maxConcurrent" | "maxQueueSize" | "queueTimeoutMs" | "strategy" | "concurrencyGroup" | "retryOnBusy" | "maxRetries" | "retryDelayMs" | "coordinator";
type CoordinatorField = "mode" | "url" | "routeId" | "token" | "caFile";
type RequestLimitsField = "enabled" | "maxBodyMiB" | "warningPercent" | "autoCompactPercent" | "targetPercent" | "autoCompact" | "maxCompactionAttempts" | "showNotifications";
type RetryField = "enabled" | "maxRetries" | "baseDelayMs";

const FORM_SECTIONS: Array<{ title: string; fields: FormField[] }> = [
  { title: "Connection", fields: ["preset", "name", "id", "api", "baseUrl", "auth", "headers"] },
  { title: "Models & Discovery", fields: ["discovery", "discovered", "modelsPath", "modelsUrl", "probe", "reasoningProbe", "reasoningEfforts", "modelIds", "defaultContextWindow", "defaultMaxTokens"] },
  { title: "Request Handling", fields: ["queue", "limits", "retry", "fallback"] },
  { title: "Status", fields: ["enabled"] },
];
const FORM_FIELDS: FormField[] = FORM_SECTIONS.flatMap((section) => section.fields);
const QUEUE_FIELDS: QueueField[] = ["enabled", "maxConcurrent", "maxQueueSize", "queueTimeoutMs", "strategy", "concurrencyGroup", "retryOnBusy", "maxRetries", "retryDelayMs", "coordinator"];
const QUEUE_REMOTE_SERVER_MANAGED: QueueField[] = ["maxConcurrent", "maxQueueSize", "strategy", "concurrencyGroup", "retryOnBusy", "maxRetries", "retryDelayMs"];
const COORDINATOR_FIELDS: CoordinatorField[] = ["mode", "url", "routeId", "token", "caFile"];
const REQUEST_LIMIT_FIELDS: RequestLimitsField[] = ["enabled", "maxBodyMiB", "warningPercent", "autoCompactPercent", "targetPercent", "autoCompact", "maxCompactionAttempts", "showNotifications"];
const RETRY_FIELDS: RetryField[] = ["enabled", "maxRetries", "baseDelayMs"];
const QUEUE_STRATEGIES = ["fifo", "round-robin"] as const;
const AUTH_MODES: EndpointAuthMode[] = ["none", "environment", "literal", "command"];

/** Labels for the authentication picker and the field row. "Literal" is jargon; users read it as "a key I paste". */
const AUTH_MODE_LABELS: Record<EndpointAuthMode, string> = {
  none: "None",
  environment: "Environment variable",
  literal: "API key",
  command: "Shell command",
};
const MAX_FALLBACK_TARGETS = 16;

interface EndpointPreset {
  label: string;
  name: string;
  api: string;
  baseUrl: string;
  authMode: EndpointAuthMode;
  authValue: string;
  discoveryMode: "endpoint" | "manual";
  modelsPath: string;
  note?: string;
}

const ENDPOINT_PRESETS: EndpointPreset[] = [
  { label: "OpenAI", name: "OpenAI", api: "openai-completions", baseUrl: "https://api.openai.com/v1", authMode: "environment", authValue: "OPENAI_API_KEY", discoveryMode: "endpoint", modelsPath: "/models" },
  { label: "OpenRouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", authMode: "environment", authValue: "OPENROUTER_API_KEY", discoveryMode: "endpoint", modelsPath: "/models" },
  { label: "Ollama", name: "Ollama", api: "openai-completions", baseUrl: "http://localhost:11434/v1", authMode: "none", authValue: "", discoveryMode: "endpoint", modelsPath: "/models" },
  { label: "LM Studio", name: "LM Studio", api: "openai-completions", baseUrl: "http://localhost:1234/v1", authMode: "none", authValue: "", discoveryMode: "endpoint", modelsPath: "/models" },
  { label: "Anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", authMode: "environment", authValue: "ANTHROPIC_API_KEY", discoveryMode: "manual", modelsPath: "/v1/models", note: "Anthropic uses manual model IDs; generic discovery sends Bearer auth, not x-api-key/version headers" },
];

const BUILTIN_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "openrouter",
  "google",
  "google-vertex",
  "azure-openai",
  "amazon-bedrock",
  "mistral",
  "groq",
  "xai",
  "deepseek",
  "ollama",
  "lmstudio",
  "lm-studio",
];

interface CompletionState {
  profileId: string;
  modelCount: number;
}

interface FallbackModelChoice {
  /** Physical provider id the fallback resolver registers for this model. */
  provider: string;
  model: string;
  name?: string;
}

interface FallbackProviderChoice {
  /** Logical managed profile id shown in the picker. */
  logicalId: string;
  name: string;
  models: FallbackModelChoice[];
}

export function nextEndpointId(config: ManagedConfig): string {
  if (!config.profiles["endpoint-1"]) return "endpoint-1";
  let suffix = 2;
  while (config.profiles[`endpoint-${suffix}`]) suffix += 1;
  return `endpoint-${suffix}`;
}

export function endpointDraftFromProfile(profile: EndpointProfile): EndpointDraft {
  const auth = describeAuth(profile.apiKey);
  const queue = effectiveEndpointQueueConfig(profile);
  return {
    originalId: profile.id,
    id: profile.id,
    name: profile.name,
    enabled: profile.enabled,
    api: profile.api,
    baseUrl: profile.baseUrl,
    authMode: auth.mode,
    authValue: auth.value,
    discoveryMode: profile.discovery.mode,
    modelsPath: profile.discovery.modelsPath,
    modelsUrl: profile.discovery.modelsUrl ?? "",
    probe: profile.discovery.probe ?? false,
    reasoningProbe: profile.discovery.reasoningProbe ?? false,
    reasoningEfforts: profile.reasoningEfforts?.join(", ") ?? "",
    modelIds: profile.discovery.modelIds?.join(", ") ?? "",
    defaultContextWindow: defaultLimitText(profile, "contextWindow"),
    defaultMaxTokens: defaultLimitText(profile, "maxTokens"),
    headersJson: JSON.stringify(profile.headers ?? {}),
    queueConfigured: profile.queue !== undefined,
    queueEnabled: profile.queue?.enabled ?? false,
    queueMaxConcurrent: String(queue.maxConcurrent),
    queueMaxQueueSize: String(queue.maxQueueSize),
    queueTimeoutMs: String(queue.queueTimeoutMs),
    queueStrategy: queue.strategy,
    queueConcurrencyGroup: profile.queue?.concurrencyGroup ?? "",
    queueRetryOnBusy: queue.retryOnBusy,
    queueMaxRetries: String(queue.maxRetries),
    queueRetryDelayMs: String(queue.retryDelayMs),
    queueCoordinatorMode: profile.queue?.coordinator ? "remote" : "local",
    ...(profile.queue?.coordinator ? { queueCoordinator: structuredClone(profile.queue.coordinator) } : {}),
    ...(profile.fallback ? { fallback: structuredClone(profile.fallback) } : {}),
    ...(profile.retry ? { retry: structuredClone(profile.retry) } : {}),
    ...(profile.requestLimits ? { requestLimits: structuredClone(profile.requestLimits) } : {}),
    ...(profile.modelPolicy ? { modelPolicy: structuredClone(profile.modelPolicy) } : {}),
    ...(profile.parameterSourceSelections ? { parameterSourceSelections: structuredClone(profile.parameterSourceSelections) } : {}),
    ...(profile.modelOverrides ? { modelOverrides: structuredClone(profile.modelOverrides) } : {}),
  };
}

export function newEndpointDraft(config: ManagedConfig): EndpointDraft {
  return {
    id: nextEndpointId(config),
    name: "Endpoint",
    enabled: true,
    api: undefined,
    baseUrl: "http://localhost:1234/v1",
    authMode: "none",
    authValue: "",
    discoveryMode: "endpoint",
    modelsPath: "/models",
    modelsUrl: "",
    probe: false,
    reasoningProbe: false,
    reasoningEfforts: "",
    modelIds: "",
    defaultContextWindow: "",
    defaultMaxTokens: "",
    headersJson: "{}",
    queueConfigured: false,
    queueEnabled: false,
    queueMaxConcurrent: "1",
    queueMaxQueueSize: "64",
    queueTimeoutMs: "600000",
    queueStrategy: "fifo",
    queueConcurrencyGroup: "",
    queueRetryOnBusy: true,
    queueMaxRetries: "3",
    queueRetryDelayMs: "5000",
    queueCoordinatorMode: "local",
  };
}

export function profileFromEndpointDraft(draft: EndpointDraft): EndpointProfile {
  const headers = parseHeaders(draft.headersJson);
  const modelIds = parseModelIds(draft.modelIds);
  const modelOverrides = withDefaultModelLimits(draft.modelOverrides, draft.defaultContextWindow, draft.defaultMaxTokens);
  if (draft.queueCoordinatorMode === "remote" && !draft.queueCoordinator) {
    throw new Error(`Profile ${draft.id}: remote coordinator is selected but coordinator settings are missing`);
  }
  const queueConfigured = draft.queueConfigured || draft.queueEnabled || draft.queueCoordinatorMode === "remote";
  const queue = queueConfigured
    ? {
        enabled: draft.queueEnabled,
        maxConcurrent: Number(draft.queueMaxConcurrent.trim()),
        maxQueueSize: Number(draft.queueMaxQueueSize.trim()),
        queueTimeoutMs: Number(draft.queueTimeoutMs.trim()),
        strategy: draft.queueStrategy.trim() || "fifo",
        concurrencyGroup: draft.queueConcurrencyGroup.trim() || undefined,
        retryOnBusy: draft.queueRetryOnBusy,
        maxRetries: Number(draft.queueMaxRetries.trim()),
        retryDelayMs: Number(draft.queueRetryDelayMs.trim()),
        ...(draft.queueCoordinatorMode === "remote" && draft.queueCoordinator ? { coordinator: draft.queueCoordinator } : {}),
      }
    : undefined;
  return normalizeProfile({
    id: draft.id.trim(),
    enabled: draft.enabled,
    name: draft.name.trim(),
    api: draft.api?.trim() ?? "",
    baseUrl: draft.baseUrl.trim(),
    apiKey: authValue(draft.authMode, draft.authValue),
    headers,
    queue,
    ...(draft.fallback ? { fallback: draft.fallback } : {}),
    ...(draft.retry ? { retry: draft.retry } : {}),
    ...(draft.requestLimits ? { requestLimits: draft.requestLimits } : {}),
    ...(draft.modelPolicy ? { modelPolicy: draft.modelPolicy } : {}),
    ...(draft.parameterSourceSelections ? { parameterSourceSelections: draft.parameterSourceSelections } : {}),
    ...(modelOverrides ? { modelOverrides } : {}),
    reasoningEfforts: parseModelIds(draft.reasoningEfforts),
    discovery: draft.discoveryMode === "manual"
      ? { mode: "manual", modelsPath: draft.modelsPath.trim() || "/models", reasoningProbe: draft.reasoningProbe, modelIds }
      : { mode: "endpoint", modelsPath: draft.modelsPath.trim(), modelsUrl: draft.modelsUrl.trim() || undefined, probe: draft.probe, reasoningProbe: draft.reasoningProbe },
  });
}

export class EndpointManagerSessionOverlay implements Component, Focusable {
  private data: EndpointManagerData;
  private view: SessionView;
  private listSelected = 0;
  private formMode: FormMode = "add";
  private formSubView: FormSubView = "fields";
  private formSelected = 0;
  private optionSelected = 0;
  private draft: EndpointDraft;
  private input = new Input();
  private secretInput = new Input();
  private editingField: FormField | undefined;
  private authEditBackup: { mode: EndpointAuthMode; value: string } | undefined;
  private appliedPreset: string | undefined;
  private presetProtocolPending = false;
  private presetConfirmIndex: number | undefined;
  private idAuto = false;
  private formInitialFingerprint = "";
  private discardConfirm = false;
  private discoveredSelected = 0;
  private discoveredChecked = new Set<string>();
  private helpReturn: { view: SessionView; formSubView: FormSubView } | undefined;
  private notice: { type: "info" | "warning" | "error"; message: string } | undefined;
  private connectionResult: EndpointDiscoveryResult | undefined;
  private connectionFingerprint: string | undefined;
  private activeAbort: AbortController | undefined;
  private busyMessage: string | undefined;
  private modelState: Partial<ModelOverlayState> | undefined;
  private modelOverlay: ModelManagerOverlay | undefined;
  private completion: CompletionState | undefined;
  private queueSelected = 0;
  private queueEditingField: QueueField | undefined;
  private limitsSelected = 0;
  private limitsEditingField: RequestLimitsField | undefined;
  private retrySelected = 0;
  private retryEditingField: RetryField | undefined;
  private fallbackSelected = 0;
  private fallbackEditingIndex: number | undefined;
  private fallbackProviders: FallbackProviderChoice[] = [];
  private fallbackPickerIndex: number | undefined;
  private fallbackPickerProviderId: string | undefined;
  private fallbackProviderSelected = 0;
  private fallbackModelSelected = 0;
  private fallbackProviderQuery = "";
  private fallbackModelQuery = "";
  private coordinatorSelected = 0;
  private coordinatorEditingField: CoordinatorField | undefined;
  private queueSnapshot: SchedulerStatus | undefined;
  private queuePollTimer: ReturnType<typeof setInterval> | undefined;
  private queuePollBusy = false;
  private queueSnapshotFingerprint = "";
  private closed = false;
  private _focused = false;
  /**
   * In-overlay prompt. ctx.ui.confirm/input render BELOW a focused custom
   * overlay, so a confirmation raised from this screen would be invisible
   * behind it. Destructive actions ask here instead.
   */
  private prompt:
    | {
        kind: "confirm" | "input";
        title: string;
        message: string;
        input: Input;
        yesSelected: boolean;
        resolve: (value: boolean | string | undefined) => void;
      }
    | undefined;

  constructor(
    private readonly options: {
      tui: TUI;
      data: EndpointManagerData;
      operations: EndpointManagerOperations;
      done: () => void;
      initialView?: "list" | "add";
      theme?: OverlayTheme;
    },
  ) {
    this.data = options.data;
    this.view = options.initialView === "add" ? "form" : "list";
    this.draft = newEndpointDraft(this.data.config);
    if (this.view === "form") this.beginAdd();
    this.startQueuePolling();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value && (
      (this.editingField !== undefined && !this.isSecretAuthEditing()) ||
      this.queueEditingField !== undefined ||
      this.limitsEditingField !== undefined ||
      this.retryEditingField !== undefined ||
      this.fallbackEditingIndex !== undefined ||
      (this.coordinatorEditingField !== undefined && this.coordinatorEditingField !== "token")
    );
    this.secretInput.focused = value && (this.coordinatorEditingField === "token" || this.isSecretAuthEditing());
  }

  render(width: number): string[] {
    if (this.prompt) return this.renderPrompt(width);
    if (this.helpReturn) return this.renderHelp(width);
    if (this.view === "form" && this.formSubView === "queue") return this.renderQueueForm(width);
    if (this.view === "form" && this.formSubView === "coordinator") return this.renderCoordinatorForm(width);
    if (this.view === "form" && this.formSubView === "limits") return this.renderLimitsForm(width);
    if (this.view === "form" && this.formSubView === "retry") return this.renderRetryForm(width);
    if (this.view === "form" && this.formSubView === "fallback") return this.renderFallbackForm(width);
    if (this.view === "form" && this.formSubView === "fallbackProvider") return this.renderFallbackProviderForm(width);
    if (this.view === "form" && this.formSubView === "fallbackModel") return this.renderFallbackModelForm(width);
    if (this.view === "form" && this.formSubView === "discovered") return this.renderDiscoveredForm(width);
    if (this.view === "form") return this.renderForm(width);
    if (this.view === "models") return this.requireModelOverlay().render(width);
    if (this.view === "completion") return this.renderCompletion(width);
    return this.renderList(width);
  }

  handleInput(data: string): void {
    if (this.prompt) {
      this.handlePromptInput(data);
      this.options.tui.requestRender();
      return;
    }
    if (this.busyMessage) {
      if (matchesKey(data, Key.escape)) this.activeAbort?.abort();
      return;
    }
    if (this.helpReturn) {
      this.handleHelpInput(data);
      this.options.tui.requestRender();
      return;
    }
    if (this.view !== "models" && data === "?" && !this.isAnyTextEditing()) {
      this.openHelp();
      this.options.tui.requestRender();
      return;
    }
    if (this.view === "models") {
      this.requireModelOverlay().handleInput(data);
      this.options.tui.requestRender();
      return;
    }
    if (this.view === "completion") {
      this.handleCompletionInput(data);
      this.options.tui.requestRender();
      return;
    }
    if (this.view === "form") {
      this.handleFormInput(data);
      this.options.tui.requestRender();
      return;
    }
    this.handleListInput(data);
    this.options.tui.requestRender();
  }

  invalidate(): void {
    this.modelOverlay?.invalidate();
    this.input.invalidate();
  }

  dispose(): void {
    this.closed = true;
    if (this.queuePollTimer) {
      clearInterval(this.queuePollTimer);
      this.queuePollTimer = undefined;
    }
    this.activeAbort?.abort();
  }

  private renderList(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const profiles = Object.values(this.data.config.profiles);
    this.listSelected = clampIndex(this.listSelected, profiles.length);
    const lines = [padLine(titleWithHint(t.accent(t.bold("Endpoints")), t.muted(`${profiles.length} profile${profiles.length === 1 ? "" : "s"}`), inner), width), padLine("", width)];
    let selectedRowLine = -1;

    if (profiles.length === 0) {
      lines.push(padLine(t.muted("No Endpoints yet."), width));
      lines.push(padLine(t.accent("Press a to add an endpoint."), width));
    } else {
      const maxRows = Math.max(1, Math.min(12, Math.floor((process.stdout.rows || 40) * 0.7) - 8));
      const { start, end } = visibleWindow(profiles.length, this.listSelected, maxRows);
      for (let index = start; index < end; index += 1) {
        const profile = profiles[index]!;
        const cache = this.data.cache?.profiles[profile.id];
        const issue = this.data.doctor.issues.find((item) => item.profileId === profile.id && item.level !== "info");
        const status = issue?.level ?? (cache ? "healthy" : "not refreshed");
        const selected = index === this.listSelected;
        const marker = selected ? t.accent("→ ") : "  ";
        const primary = `${profile.name}${profile.enabled ? "" : " (off)"}`;
        const endpoint = compactEndpoint(profile.baseUrl);
        const queueDetail = this.queueDetailFor(profile.id);
        const badges = this.profileBadges(profile);
        const health = cache?.health;
        const healthDetail = health?.lastError
          ? ` · health failed${health.failureCount ? ` x${health.failureCount}` : ""}`
          : health?.failureCount
            ? ` · health ${health.failureCount} failed`
            : "";
        const issueDetail = issue ? ` · ${issue.code}` : "";
        const detail = `${profile.id} · ${profile.api} · ${endpoint} · ${cache ? `${Object.keys(cache.models).length} models` : "no cache"} · ${status}${issueDetail}${healthDetail}${queueDetail ? ` · ${queueDetail}` : ""}`;
        const primaryLine = `${marker}${selected ? t.accent(primary) : primary}${badges.length > 0 ? `  ${t.dim(badges.join(" · "))}` : ""}`;
        lines.push(padLine(primaryLine, width));
        lines.push(padLine(`    ${t.muted(detail)}`, width));
        if (selected) selectedRowLine = lines.length - 2;
      }
    }

    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    lines.push(padLine(t.dim("enter models · a add · e edit · r refresh · t test · y clone · x delete · o on/off"), width));
    lines.push(padLine(t.dim("c advanced overrides (models.custom.json) · esc close"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedRowLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  /**
   * Refresh from the list. Disabled endpoints are not discovered — refresh-all
   * skips them, and asking for one refreshes nothing on purpose. Pi's own
   * notifications render under this panel, so the reason lands in the notice.
   */
  private refreshListed(profile: EndpointProfile): void {
    if (!profile.enabled) {
      this.notice = { type: "warning", message: `${profile.name} (${profile.id}) is disabled — nothing was refreshed. Enable it with o, then r.` };
      this.options.tui.requestRender();
      return;
    }
    const before = this.data.cache?.profiles[profile.id]?.refreshedAt;
    this.runBusy(
      "Refreshing endpoint…",
      (signal) => this.options.operations.refresh(profile.id, signal),
      (next) => {
        this.data = next;
        // The command layer records a failed discovery as a warning and keeps the
        // old cache. Trust the timestamp, not the absence of a throw: a 401 must
        // not be reported as a successful refresh.
        const after = next.cache?.profiles[profile.id]?.refreshedAt;
        if (after === undefined || after === before) {
          const issue = next.doctor.issues.find((item) => item.profileId === profile.id && item.level !== "info");
          this.notice = { type: "error", message: `Refresh failed for ${profile.id}${issue ? ` · ${issue.code}` : ""} — previous cache kept.${issue ? ` ${issue.message}` : ""}` };
          return;
        }
        const models = Object.keys(next.cache?.profiles[profile.id]?.models ?? {}).length;
        this.notice = { type: "info", message: `Refreshed ${profile.id} · ${models} model${models === 1 ? "" : "s"}.` };
      },
    );
  }

  private refreshAllListed(): void {
    const enabled = Object.values(this.data.config.profiles).filter((profile) => profile.enabled).length;
    if (enabled === 0) {
      this.notice = { type: "warning", message: "No enabled endpoints to refresh." };
      this.options.tui.requestRender();
      return;
    }
    const before = new Map(Object.entries(this.data.cache?.profiles ?? {}).map(([id, cached]) => [id, cached.refreshedAt]));
    this.runBusy(
      "Refreshing endpoints…",
      (signal) => this.options.operations.refresh(undefined, signal),
      (next) => {
        this.data = next;
        const enabledNow = Object.values(next.config.profiles).filter((profile) => profile.enabled);
        const refreshed = enabledNow.filter((profile) => {
          const after = next.cache?.profiles[profile.id]?.refreshedAt;
          return after !== undefined && after !== before.get(profile.id);
        });
        const failed = enabledNow.length - refreshed.length;
        const skipped = Object.values(next.config.profiles).length - enabledNow.length;
        const skipNote = skipped > 0 ? ` · ${skipped} disabled skipped` : "";
        this.notice = failed === 0
          ? { type: "info", message: `Refreshed ${refreshed.length} enabled endpoint${refreshed.length === 1 ? "" : "s"}${skipNote}.` }
          : { type: "warning", message: `Refreshed ${refreshed.length} of ${enabledNow.length} enabled endpoint${enabledNow.length === 1 ? "" : "s"} — ${failed} failed, previous cache kept${skipNote}.` };
      },
    );
  }

  private profileBadges(profile: EndpointProfile): string[] {
    const badges: string[] = [];
    if (profile.queue) {
      badges.push(profile.queue.enabled ? "Queue" : "Queue off");
      if (profile.queue.coordinator) badges.push("Coordinator remote");
    }
    if (profile.retry !== undefined) {
      const retry = resolveEndpointRetryConfig(profile);
      badges.push(retry.enabled ? `Retry ${retry.maxRetries}` : "Retry off");
    }
    if (profile.fallback !== undefined) {
      const count = profile.fallback.targets.length;
      badges.push(profile.fallback.enabled ? `Fallback ${count}` : `Fallback off${count > 0 ? ` (${count})` : ""}`);
    }
    return badges;
  }

  private formTitleLine(title: string, width: number): string {
    const t = this.theme();
    const hint = this.isFormDirty() ? t.warning("● unsaved changes") : "";
    return padLine(titleWithHint(t.accent(t.bold(title)), hint, Math.max(20, width - 4)), width);
  }

  private renderForm(width: number): string[] {
    if (this.formSubView !== "fields") return this.renderOptions(width);
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = this.formMode === "add" ? "Add Endpoint" : `Edit Endpoint · ${this.draft.originalId}`;
    const budget = overlayHeightBudget();
    const visibleFields = this.visibleFormFields();
    this.formSelected = clampIndex(this.formSelected, visibleFields.length);
    const build = (maxFieldRows: number): { lines: string[]; selectedFieldLine: number; selectedDescLine: number } => {
      const lines: string[] = [
        this.formTitleLine(title, width),
        padLine(t.muted("Choose the Pi API protocol explicitly. The extension never infers it from the URL."), width),
        padLine("", width),
      ];
      const { start, end } = visibleWindow(visibleFields.length, this.formSelected, maxFieldRows);
      let selectedFieldLine = -1;
      let selectedDescLine = -1;
      let lastSection = "";
      for (let index = start; index < end; index += 1) {
        const field = visibleFields[index]!;
        const section = sectionTitleForField(field);
        if (section !== lastSection) {
          lines.push(padLine(t.muted(t.bold(section)), width));
          lastSection = section;
        }
        const selected = index === this.formSelected;
        const marker = selected ? t.accent("→ ") : "  ";
        const label = fitCell(fieldLabel(field), 21);
        let value: string;
        if (selected && this.editingField === field) {
          if (field === "auth" && isSecretAuthMode(this.draft.authMode)) {
            this.secretInput.focused = this.focused;
            const typed = this.secretInput.getValue().length;
            value = typed > 0 ? "•".repeat(typed) : this.draft.authValue ? "(blank keeps stored key)" : "(type value)";
          } else {
            this.input.focused = this.focused;
            value = this.input.render(Math.max(10, inner - 28))[0] ?? "";
          }
        } else {
          value = this.displayFieldValue(field);
        }
        let suffix = "";
        if (field === "id" && !(selected && this.editingField === field)) {
          const id = this.draft.id.trim();
          if (!id) suffix = t.error("  required");
          else if (this.idCollision()) suffix = t.warning("  already in use");
          else suffix = t.success("  available");
        }
        lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}${suffix}`, width));
        if (selected) {
          selectedFieldLine = lines.length - 1;
          lines.push(padLine(`    ${t.dim(fieldDescription(field))}`, width));
          selectedDescLine = lines.length - 1;
        }
      }
      if (start > 0 || end < visibleFields.length) {
        lines.push(padLine(t.dim(`${start > 0 ? "↑" : " "} ${start + 1}-${end} of ${visibleFields.length} fields ${end < visibleFields.length ? "↓" : " "}`), width));
      }
      lines.push(padLine("", width));
      if (this.busyMessage) lines.push(padLine(t.warning(`${this.busyMessage} · esc cancel`), width));
      else if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
      else if (this.discardConfirm) lines.push(padLine(t.warning("Unsaved changes — esc again to discard, ctrl+s to save."), width));
      else if (this.presetProtocolPending) lines.push(padLine(t.warning("Confirm the preset API protocol before testing or saving."), width));
      else if (this.connectionResult && this.connectionFingerprint === this.currentConnectionFingerprint()) {
        const count = this.connectionResult.models.length;
        lines.push(padLine(t.success(`Connected · ${count} model${count === 1 ? "" : "s"} discovered · open Discovered models to choose include-only`), width));
      } else {
        lines.push(padLine(t.muted(this.draft.discoveryMode === "manual" ? "Manual discovery will be validated on save." : "Connection not tested."), width));
      }
      lines.push(padLine(t.dim(this.editingField ? "enter apply · esc cancel edit" : "esc back · enter edit · ctrl+t test · ctrl+s save · ? help"), width));
      return { lines, selectedFieldLine, selectedDescLine };
    };
    let maxFieldRows = Math.max(1, budget - 6);
    let built = build(maxFieldRows);
    while (maxFieldRows > 1 && built.lines.length + 2 > budget) {
      maxFieldRows -= 1;
      built = build(maxFieldRows);
    }
    return [
      boxTop(width, t),
      ...built.lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === built.selectedFieldLine || lineIndex === built.selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private windowFormRows(total: number, selected: number, fixedContent: number, hasDesc = true): { start: number; end: number; scrollLine: string; maxRows: number } {
    const contentBudget = Math.max(3, overlayHeightBudget() - 2);
    const withoutScroll = contentBudget - fixedContent - (hasDesc ? 1 : 0);
    if (total <= Math.max(1, withoutScroll)) {
      return { start: 0, end: total, scrollLine: "", maxRows: Math.max(1, withoutScroll) };
    }
    const maxRows = Math.max(1, withoutScroll - 1);
    const { start, end } = visibleWindow(total, selected, maxRows);
    const scrollLine = `${start > 0 ? "↑" : " "} ${start + 1}-${end} of ${total} ${end < total ? "↓" : " "}`;
    return { start, end, scrollLine, maxRows };
  }

  private renderHelp(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const budget = overlayHeightBudget();
    const sections: Array<[string, string[]]> = [
      ["List", ["enter models", "a add", "e edit", "r refresh", "R refresh all", "t test", "y clone", "x delete", "o on/off", "c custom overrides", "? help", "esc close"]],
      ["Form", ["↑↓ / j k move", "enter edit/select", "1 Connection", "2 Models & Discovery", "3 Request Handling", "4 Status", "ctrl+t test connection", "ctrl+s save", "esc back (esc twice discards unsaved)", "? help"]],
      ["Subviews", ["queue / limits / retry / fallback / coordinator / discovered", "enter edit/toggle/select", "a pick provider/model · m manual · x remove · K/J move (fallback)", "space toggle · i apply include-only (discovered)", "ctrl+s save", "esc back", "fallback picker: type to filter · manual entry row · esc back"]],
      ["Model Manager", ["type search", "ctrl+f filter presets", "ctrl+g mark", "ctrl+b batch", "ctrl+e fields", "tab source", "ctrl+s save", "? help"]],
    ];
    const lines: string[] = [
      this.formTitleLine("Help · Endpoint Manager", width),
      padLine("", width),
    ];
    for (const [heading, hints] of sections) {
      lines.push(padLine(t.accent(t.bold(heading)), width));
      for (const hintLine of flowHintsLocal(hints, inner)) lines.push(padLine(t.dim(hintLine), width));
    }
    lines.push(padLine("", width));
    lines.push(padLine(t.dim("esc / ? / enter close"), width));
    if (lines.length + 2 > budget) {
      // Keep the footer visible on short terminals even when help wraps heavily.
      const keep = Math.max(4, budget - 2);
      const clipped = lines.slice(0, keep);
      clipped[clipped.length - 1] = padLine(t.dim("… narrow terminal · widen for full help · esc closes"), width);
      return [boxTop(width, t), ...clipped.map((line) => frameLine(line, width, t)), boxBottom(width, t)];
    }
    return [boxTop(width, t), ...lines.map((line) => frameLine(line, width, t)), boxBottom(width, t)];
  }

  private renderOptions(width: number): string[] {
    const t = this.theme();
    const options = this.formOptionRows();
    const lines: string[] = [];
    this.optionSelected = clampIndex(this.optionSelected, options.length);
    lines.push(padLine(t.accent(t.bold(optionTitle(this.formSubView))), width));
    lines.push(padLine("", width));
    let selectedOptionLine = -1;
    for (let index = 0; index < options.length; index += 1) {
      const selected = index === this.optionSelected;
      lines.push(padLine(`${selected ? t.accent("→ ") : "  "}${selected ? t.accent(options[index]!) : options[index]!}`, width));
      if (selected) selectedOptionLine = lines.length - 1;
    }
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    lines.push(padLine(t.dim("enter select · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedOptionLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderDiscoveredForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const result = this.connectionResult;
    if (!result || this.connectionFingerprint !== this.currentConnectionFingerprint()) {
      this.formSubView = "fields";
      return this.renderForm(width);
    }
    const ids = result.models.map((model) => model.id);
    this.discoveredSelected = Math.max(0, Math.min(this.discoveredSelected, Math.max(0, ids.length - 1)));
    const budget = overlayHeightBudget();
    const contentBudget = Math.max(4, budget - 2);
    const fixedContent = 6; // title, subtitle, blank, blank before status, status, hint
    let maxRows = Math.max(1, contentBudget - fixedContent);
    let start = 0;
    let end = ids.length;
    let scrollLine = "";
    if (ids.length > maxRows) {
      maxRows = Math.max(1, maxRows - 1);
      const window = visibleWindow(ids.length, this.discoveredSelected, maxRows);
      start = window.start;
      end = window.end;
      scrollLine = `${start > 0 ? "↑" : " "} ${start + 1}-${end} of ${ids.length} models ${end < ids.length ? "↓" : " "}`;
    }
    const lines: string[] = [
      this.formTitleLine(`Discovered Models · ${this.draft.originalId ?? this.draft.id}`, width),
      padLine(t.muted("space/enter toggle · a all · n none · i apply include-only · esc back"), width),
      padLine("", width),
    ];
    let selectedLine = -1;
    for (let index = start; index < end; index += 1) {
      const id = ids[index]!;
      const selected = index === this.discoveredSelected;
      const checked = this.discoveredChecked.has(id);
      const marker = selected ? t.accent("→ ") : "  ";
      const box = checked ? t.success("[x] ") : t.dim("[ ] ");
      lines.push(padLine(`${marker}${box}${selected ? t.accent(id) : id}`, width));
      if (selected) selectedLine = lines.length - 1;
    }
    if (ids.length === 0) lines.push(padLine(t.muted("No models were returned by discovery."), width));
    if (scrollLine) lines.push(padLine(t.muted(`  ${scrollLine}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else {
      const existingInclude = this.draft.modelPolicy?.mode === "includeOnly" ? this.draft.modelPolicy.include ?? [] : [];
      const absentPreserved = existingInclude.filter((id) => !ids.includes(id));
      lines.push(padLine(t.muted(`${this.discoveredChecked.size}/${ids.length} discovered selected${absentPreserved.length > 0 ? ` · ${absentPreserved.length} previously selected absent id(s) will be preserved` : ""}`), width));
    }
    lines.push(padLine(t.dim("space/enter toggle · a all · n none · i apply include-only · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private openDiscoveredPreview(): void {
    const result = this.connectionResult;
    if (!result || this.connectionFingerprint !== this.currentConnectionFingerprint()) return;
    const ids = result.models.map((model) => model.id);
    const checked = new Set<string>();
    const policy = this.draft.modelPolicy;
    if (policy?.mode === "includeOnly") {
      for (const id of policy.include ?? []) if (ids.includes(id)) checked.add(id);
    } else {
      const excluded = new Set(policy?.mode === "includeAll" ? policy.exclude ?? [] : []);
      for (const id of ids) if (!excluded.has(id)) checked.add(id);
    }
    this.discoveredChecked = checked;
    this.discoveredSelected = 0;
    this.formSubView = "discovered";
    this.notice = undefined;
  }

  private handleDiscoveredInput(data: string): void {
    this.notice = undefined;
    const result = this.connectionResult;
    if (!result || this.connectionFingerprint !== this.currentConnectionFingerprint()) {
      this.formSubView = "fields";
      return;
    }
    const ids = result.models.map((model) => model.id);
    if (data === "?") return this.openHelp();
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "fields";
      return;
    }
    this.discoveredSelected = Math.max(0, Math.min(this.discoveredSelected, Math.max(0, ids.length - 1)));
    if (isUp(data)) {
      this.discoveredSelected = Math.max(0, this.discoveredSelected - 1);
      return;
    }
    if (isDown(data)) {
      this.discoveredSelected = Math.min(Math.max(0, ids.length - 1), this.discoveredSelected + 1);
      return;
    }
    if (data === "a") {
      for (const id of ids) this.discoveredChecked.add(id);
      return;
    }
    if (data === "n") {
      this.discoveredChecked.clear();
      return;
    }
    if (data === "i") {
      if (this.discoveredChecked.size === 0) {
        this.notice = { type: "error", message: "Select at least one model before applying include-only." };
        return;
      }
      const previousInclude = this.draft.modelPolicy?.mode === "includeOnly" ? this.draft.modelPolicy.include ?? [] : [];
      const preservedAbsent = previousInclude.filter((id) => !ids.includes(id));
      const selected = ids.filter((id) => this.discoveredChecked.has(id));
      const include = [...new Set([...selected, ...preservedAbsent])].sort();
      this.draft.modelPolicy = { mode: "includeOnly", include, exclude: [] };
      this.notice = {
        type: "info",
        message: `Applied include-only for ${selected.length} discovered model${selected.length === 1 ? "" : "s"}${preservedAbsent.length > 0 ? ` · kept ${preservedAbsent.length} previously selected absent id(s)` : ""}.`,
      };
      this.formSubView = "fields";
      return;
    }
    if ((data === " " || isConfirm(data)) && ids[this.discoveredSelected]) {
      const id = ids[this.discoveredSelected]!;
      if (this.discoveredChecked.has(id)) this.discoveredChecked.delete(id);
      else this.discoveredChecked.add(id);
    }
  }

  private renderCompletion(width: number): string[] {
    const t = this.theme();
    const completion = this.completion;
    if (!completion) throw new Error("Completion view is missing state");
    const profile = this.data.config.profiles[completion.profileId];
    if (!profile) throw new Error(`Saved profile ${completion.profileId} is missing`);
    return [
      boxTop(width, t),
      ...[
        padLine(t.success(t.bold("Endpoint Added")), width),
        padLine("", width),
        padLine(profile.name, width),
        padLine(t.muted(profile.id), width),
        padLine("", width),
        profile.enabled
          ? padLine(t.success(`${completion.modelCount} model${completion.modelCount === 1 ? "" : "s"} available`), width)
          : padLine(t.warning("Disabled — saved without contacting it. Enable it, then refresh to discover models."), width),
        padLine(t.muted(profile.enabled ? "Registered in the current Pi session." : "Not registered while disabled."), width),
        padLine("", width),
        padLine(
          t.dim(profile.enabled ? "enter manage models · t send test message · esc done" : "enter manage models · esc done"),
          width,
        ),
      ].map((line) => frameLine(line, width, t)),
      boxBottom(width, t),
    ];
  }

  private handleListInput(data: string): void {
    this.notice = undefined;
    const profiles = Object.values(this.data.config.profiles);
    this.listSelected = clampIndex(this.listSelected, profiles.length);
    const selected = profiles[this.listSelected];
    if (matchesKey(data, Key.escape) || data === "q") return this.close();
    if (isUp(data)) this.listSelected = Math.max(0, this.listSelected - 1);
    else if (isDown(data)) this.listSelected = Math.min(Math.max(0, profiles.length - 1), this.listSelected + 1);
    else if (data === "a") this.beginAdd();
    else if (selected && data === "e") this.beginEdit(selected);
    else if (selected && isConfirm(data)) this.openModels(selected.id);
    else if (selected && data === "r") this.refreshListed(selected);
    else if (data === "R") this.refreshAllListed();
    else if (selected && data === "x") this.runBusy("Deleting endpoint…", async () => this.options.operations.deleteProfile(selected.id, this.prompts()), (next) => { this.data = next; this.listSelected = clampIndex(this.listSelected, Object.keys(next.config.profiles).length); });
    else if (selected && data === "y") this.runBusy("Cloning endpoint…", async () => this.options.operations.cloneProfile(selected.id, this.prompts()), (next) => { this.data = next; });
    else if (selected && data === "o") this.runBusy("Toggling endpoint…", async () => this.options.operations.toggleProfileEnabled(selected.id), (next) => {
      this.data = next;
      this.notice = { type: "info", message: `Endpoint ${selected.id} ${next.config.profiles[selected.id]?.enabled ? "enabled" : "disabled (models hidden from the picker)"}.` };
    });
    else if (data === "c") this.runBusy("Opening custom overrides…", async () => this.options.operations.editCustomOverrides(), (next) => { this.data = next; });
    else if (selected && data === "t") this.testSelectedProfile(selected.id);
  }

  private handleFormInput(data: string): void {
    if (this.formSubView === "queue") return this.handleQueueInput(data);
    if (this.formSubView === "coordinator") return this.handleCoordinatorInput(data);
    if (this.formSubView === "limits") return this.handleLimitsInput(data);
    if (this.formSubView === "retry") return this.handleRetryInput(data);
    if (this.formSubView === "fallback") return this.handleFallbackInput(data);
    if (this.formSubView === "fallbackProvider") return this.handleFallbackProviderInput(data);
    if (this.formSubView === "fallbackModel") return this.handleFallbackModelInput(data);
    if (this.formSubView === "discovered") return this.handleDiscoveredInput(data);
    if (this.editingField) return this.handleFieldEditInput(data);
    if (this.formSubView !== "fields") return this.handleFormOptionInput(data);
    const wasDiscardConfirm = this.discardConfirm;
    this.discardConfirm = false;
    if (matchesKey(data, Key.escape)) {
      if (this.isFormDirty() && !wasDiscardConfirm) {
        this.discardConfirm = true;
        return;
      }
      return this.returnToList();
    }
    if (matchesKey(data, Key.ctrl("s"))) {
      if (this.presetProtocolPending) return this.requireProtocolConfirmation();
      return this.saveDraft();
    }
    if (matchesKey(data, Key.ctrl("t"))) {
      if (this.presetProtocolPending) return this.requireProtocolConfirmation();
      return this.testDraftConnection();
    }
    if (/^[1-4]$/.test(data)) {
      const section = FORM_SECTIONS[Number(data) - 1];
      const fields = this.visibleFormFields();
      const index = section ? fields.findIndex((field) => section.fields.includes(field)) : -1;
      if (index >= 0) this.formSelected = index;
      return;
    }
    const fields = this.visibleFormFields();
    this.formSelected = clampIndex(this.formSelected, fields.length);
    if (isUp(data)) this.formSelected = Math.max(0, this.formSelected - 1);
    else if (isDown(data)) this.formSelected = Math.min(fields.length - 1, this.formSelected + 1);
    else if (fields[this.formSelected] === "auth" && (matchesKey(data, Key.right) || data === "l")) this.openOptions("auth", AUTH_MODES.indexOf(this.draft.authMode));
    else if (isConfirm(data)) this.activateFormField(fields[this.formSelected]!);
  }

  private requireProtocolConfirmation(): void {
    this.notice = { type: "warning", message: "Confirm the preset's API protocol before testing or saving." };
    const runtimeIndex = this.draft.api ? this.data.runtimeApis.indexOf(this.draft.api) : -1;
    this.openOptions("protocol", runtimeIndex >= 0 ? runtimeIndex : 0);
  }

  private handleFieldEditInput(data: string): void {
    const secret = this.isSecretAuthEditing();
    const activeInput = secret ? this.secretInput : this.input;
    if (matchesKey(data, Key.escape)) {
      if (this.editingField === "auth" && this.authEditBackup) {
        this.draft.authMode = this.authEditBackup.mode;
        this.draft.authValue = this.authEditBackup.value;
        this.authEditBackup = undefined;
      }
      this.editingField = undefined;
      this.input.setValue("");
      this.secretInput = new Input();
      return;
    }
    if (isConfirm(data)) {
      const field = this.editingField;
      if (!field) throw new Error("No form field is being edited");
      if (field === "auth") {
        if (!this.applyAuthEdit(activeInput.getValue())) return;
      } else {
        this.applyEditedValue(field, activeInput.getValue());
      }
      this.editingField = undefined;
      this.input.setValue("");
      this.secretInput = new Input();
      return;
    }
    activeInput.handleInput(data);
  }

  private handleFormOptionInput(data: string): void {
    const rows = this.formOptionRows();
    this.optionSelected = clampIndex(this.optionSelected, rows.length);
    if (matchesKey(data, Key.escape)) {
      this.presetConfirmIndex = undefined;
      this.formSubView = this.formSubView === "queueStrategy" ? "queue" : "fields";
      return;
    }
    if (isUp(data)) {
      this.presetConfirmIndex = undefined;
      this.optionSelected = Math.max(0, this.optionSelected - 1);
    } else if (isDown(data)) {
      this.presetConfirmIndex = undefined;
      this.optionSelected = Math.min(rows.length - 1, this.optionSelected + 1);
    } else if (isConfirm(data)) this.applyFormOption();
  }

  private handleCompletionInput(data: string): void {
    const completion = this.completion;
    if (!completion) throw new Error("Completion view is missing state");
    if (matchesKey(data, Key.escape) || data === "q") return this.returnToList();
    if (isConfirm(data)) return this.openModels(completion.profileId);
    // A disabled profile is not registered: a test message would contact a
    // provider the user just switched off, so the key is not offered either.
    if (data === "t" && this.data.config.profiles[completion.profileId]?.enabled) this.testSelectedProfile(completion.profileId);
  }

  private beginAdd(): void {
    this.view = "form";
    this.formMode = "add";
    this.formSubView = "fields";
    this.formSelected = 0;
    this.queueEditingField = undefined;
    this.queueSelected = 0;
    this.limitsEditingField = undefined;
    this.limitsSelected = 0;
    this.retryEditingField = undefined;
    this.retrySelected = 0;
    this.fallbackEditingIndex = undefined;
    this.fallbackSelected = 0;
    this.resetFallbackPicker();
    this.coordinatorEditingField = undefined;
    this.coordinatorSelected = 0;
    this.secretInput = new Input();
    this.draft = newEndpointDraft(this.data.config);
    this.connectionResult = undefined;
    this.connectionFingerprint = undefined;
    this.notice = undefined;
    this.appliedPreset = undefined;
    this.presetProtocolPending = false;
    this.presetConfirmIndex = undefined;
    this.idAuto = true;
    this.authEditBackup = undefined;
    this.discardConfirm = false;
    this.discoveredChecked = new Set();
    this.discoveredSelected = 0;
    this.helpReturn = undefined;
    this.updateSuggestedEndpointId();
    this.formInitialFingerprint = JSON.stringify(this.draft);
  }

  private beginEdit(profile: EndpointProfile): void {
    this.view = "form";
    this.formMode = "edit";
    this.formSubView = "fields";
    this.formSelected = 0;
    this.queueEditingField = undefined;
    this.queueSelected = 0;
    this.limitsEditingField = undefined;
    this.limitsSelected = 0;
    this.retryEditingField = undefined;
    this.retrySelected = 0;
    this.fallbackEditingIndex = undefined;
    this.fallbackSelected = 0;
    this.resetFallbackPicker();
    this.coordinatorEditingField = undefined;
    this.coordinatorSelected = 0;
    this.secretInput = new Input();
    this.draft = endpointDraftFromProfile(profile);
    this.connectionResult = undefined;
    this.connectionFingerprint = undefined;
    this.notice = undefined;
    this.appliedPreset = undefined;
    this.presetProtocolPending = false;
    this.presetConfirmIndex = undefined;
    this.idAuto = false;
    this.authEditBackup = undefined;
    this.discardConfirm = false;
    this.discoveredChecked = new Set();
    this.discoveredSelected = 0;
    this.helpReturn = undefined;
    this.formInitialFingerprint = JSON.stringify(this.draft);
  }

  private returnToList(): void {
    this.view = "list";
    this.formSubView = "fields";
    this.editingField = undefined;
    this.queueEditingField = undefined;
    this.limitsEditingField = undefined;
    this.retryEditingField = undefined;
    this.fallbackEditingIndex = undefined;
    this.resetFallbackPicker();
    this.coordinatorEditingField = undefined;
    this.secretInput = new Input();
    this.modelOverlay = undefined;
    this.completion = undefined;
    this.notice = undefined;
    this.discardConfirm = false;
    this.authEditBackup = undefined;
    this.helpReturn = undefined;
  }

  private activateFormField(field: FormField): void {
    if (field === "preset") {
      return this.openOptions("preset", 0);
    }
    if (field === "discovered") {
      if (this.hasValidConnectionResult()) this.openDiscoveredPreview();
      else this.testDraftConnection();
      return;
    }
    if (field === "api") {
      const runtimeIndex = this.draft.api ? this.data.runtimeApis.indexOf(this.draft.api) : -1;
      return this.openOptions("protocol", runtimeIndex >= 0 ? runtimeIndex : this.draft.api ? this.data.runtimeApis.length : 0);
    }
    if (field === "auth") {
      if (this.draft.authMode !== "none" && !this.draft.authValue) {
        this.authEditBackup = { mode: this.draft.authMode, value: this.draft.authValue };
        this.beginAuthEdit();
        return;
      }
      return this.openOptions("auth", AUTH_MODES.indexOf(this.draft.authMode));
    }
    if (field === "discovery") return this.openOptions("discovery", this.draft.discoveryMode === "endpoint" ? 0 : 1);
    if (field === "queue") {
      this.formSubView = "queue";
      this.queueSelected = 0;
      this.queueEditingField = undefined;
      return;
    }
    if (field === "limits") {
      this.formSubView = "limits";
      this.limitsSelected = 0;
      this.limitsEditingField = undefined;
      return;
    }
    if (field === "retry") {
      this.formSubView = "retry";
      this.retrySelected = 0;
      this.retryEditingField = undefined;
      return;
    }
    if (field === "fallback") {
      this.formSubView = "fallback";
      this.fallbackSelected = 0;
      this.fallbackEditingIndex = undefined;
      this.resetFallbackPicker();
      return;
    }
    if (field === "enabled") {
      this.draft.enabled = !this.draft.enabled;
      return;
    }
    if (field === "probe") {
      this.draft.probe = !this.draft.probe;
      this.markConnectionStale("discovery");
      return;
    }
    if (field === "reasoningProbe") {
      this.draft.reasoningProbe = !this.draft.reasoningProbe;
      this.markConnectionStale("discovery");
      return;
    }
    this.editingField = field;
    this.input.setValue(this.editableFieldValue(field));
    // Input.setValue keeps the previous cursor; move it to the end so typing appends.
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private openOptions(view: Exclude<FormSubView, "fields">, selected: number): void {
    this.formSubView = view;
    this.optionSelected = Math.max(0, selected);
  }

  private applyFormOption(): void {
    if (this.formSubView === "preset") {
      this.applyEndpointPreset(this.optionSelected);
      return;
    }
    if (this.formSubView === "protocol") {
      const options = [...this.data.runtimeApis, "custom…"];
      const selected = options[this.optionSelected];
      if (!selected) return;
      this.presetProtocolPending = false;
      if (selected === "custom…") {
        this.formSubView = "fields";
        this.editingField = "api";
        this.input.setValue(this.draft.api && !this.data.runtimeApis.includes(this.draft.api) ? this.draft.api : "");
        this.input.handleInput("\x1b[F");
        return;
      }
      this.draft.api = selected;
      this.markConnectionStale("api");
    } else if (this.formSubView === "auth") {
      const mode = AUTH_MODES[this.optionSelected];
      if (!mode) return;
      const previousMode = this.draft.authMode;
      const previousValue = this.draft.authValue;
      if (mode === "none") {
        this.draft.authMode = "none";
        this.draft.authValue = "";
        this.authEditBackup = undefined;
        this.markConnectionStale("auth");
        this.formSubView = "fields";
        return;
      }
      this.authEditBackup = { mode: previousMode, value: previousValue };
      this.draft.authMode = mode;
      if (mode !== previousMode) this.draft.authValue = carryAuthValue(mode, previousMode, previousValue);
      this.formSubView = "fields";
      this.beginAuthEdit();
      return;
    } else if (this.formSubView === "queueStrategy") {
      this.draft.queueStrategy = QUEUE_STRATEGIES[this.optionSelected] ?? "fifo";
      this.draft.queueConfigured = true;
      this.formSubView = "queue";
      return;
    } else {
      this.draft.discoveryMode = this.optionSelected === 0 ? "endpoint" : "manual";
      this.markConnectionStale("discovery");
    }
    this.formSubView = "fields";
  }

  private applyEndpointPreset(index: number): void {
    const preset = index > 0 ? ENDPOINT_PRESETS[index - 1] : undefined;
    if (!preset) {
      this.appliedPreset = undefined;
      this.presetProtocolPending = false;
      this.presetConfirmIndex = undefined;
      this.formSubView = "fields";
      this.notice = { type: "info", message: "Preset cleared; current fields kept." };
      return;
    }
    if (this.hasMeaningfulConnectionDetails() && this.presetConfirmIndex !== index) {
      this.presetConfirmIndex = index;
      this.notice = { type: "warning", message: `Press enter again to replace current connection details (api/baseUrl/auth/headers) with ${preset.label}.` };
      return;
    }
    this.presetConfirmIndex = undefined;
    this.appliedPreset = preset.label;
    this.draft.name = preset.name;
    this.draft.api = preset.api;
    this.draft.baseUrl = preset.baseUrl;
    this.draft.authMode = preset.authMode;
    this.draft.authValue = preset.authMode === "none" ? "" : preset.authValue;
    this.draft.headersJson = "{}";
    this.draft.discoveryMode = preset.discoveryMode;
    this.draft.modelsPath = preset.modelsPath;
    this.draft.modelsUrl = "";
    this.draft.probe = false;
    if (preset.discoveryMode === "manual") this.draft.modelIds = "";
    this.markConnectionStale("api");
    if (this.formMode === "add" && this.idAuto) this.updateSuggestedEndpointId();
    this.presetProtocolPending = true;
    const runtimeIndex = this.data.runtimeApis.indexOf(preset.api);
    this.openOptions("protocol", runtimeIndex >= 0 ? runtimeIndex : this.data.runtimeApis.length);
    this.notice = {
      type: "info",
      message: `${preset.label} preset filled — confirm the API protocol (${preset.api})${preset.note ? ` · ${preset.note}` : ""}.`,
    };
  }

  private hasMeaningfulConnectionDetails(): boolean {
    return (
      this.draft.name.trim() !== "Endpoint" ||
      this.draft.baseUrl.trim() !== "http://localhost:1234/v1" ||
      this.draft.api !== undefined ||
      this.draft.authMode !== "none" ||
      this.draft.authValue.trim() !== "" ||
      this.draft.headersJson.trim() !== "{}"
    );
  }

  private updateSuggestedEndpointId(): void {
    if (!this.idAuto || this.formMode !== "add") return;
    let base = "";
    const name = this.draft.name.trim();
    if (name && name.toLowerCase() !== "endpoint") base = slugifyEndpointId(name);
    if (!base) {
      const url = this.draft.baseUrl.trim();
      if (url && !/^[$!]/.test(url)) {
        try {
          base = slugifyEndpointId(new URL(url).hostname);
        } catch {
          base = "";
        }
      }
    }
    if (!base) base = "endpoint";
    const reserved = new Set<string>([...BUILTIN_PROVIDER_IDS, ...(this.data.knownProviderIds ?? []), ...Object.keys(this.data.config.profiles)]);
    let candidate = base;
    if (reserved.has(candidate)) candidate = `${base}-endpoint`;
    if (reserved.has(candidate)) {
      let suffix = 2;
      while (reserved.has(`${candidate}-${suffix}`)) suffix += 1;
      candidate = `${candidate}-${suffix}`;
    }
    this.draft.id = candidate;
  }

  private idCollision(): boolean {
    const id = this.draft.id.trim();
    if (!id) return false;
    const existing = this.data.config.profiles[id];
    return Boolean(existing && id !== this.draft.originalId);
  }

  private beginAuthEdit(): void {
    this.editingField = "auth";
    if (isSecretAuthMode(this.draft.authMode)) {
      this.secretInput = new Input();
      this.secretInput.focused = this.focused;
      return;
    }
    this.input.setValue(this.draft.authValue);
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private applyAuthEdit(rawValue: string): boolean {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      if (!this.draft.authValue) {
        this.notice = { type: "error", message: `Authentication (${AUTH_MODE_LABELS[this.draft.authMode]}) requires a value` };
        return false;
      }
    } else {
      this.draft.authValue = trimmed;
    }
    this.authEditBackup = undefined;
    this.markConnectionStale("auth");
    return true;
  }

  private isSecretAuthEditing(): boolean {
    return this.editingField === "auth" && isSecretAuthMode(this.draft.authMode);
  }

  private isAnyTextEditing(): boolean {
    return (
      this.editingField !== undefined ||
      this.queueEditingField !== undefined ||
      this.limitsEditingField !== undefined ||
      this.retryEditingField !== undefined ||
      this.fallbackEditingIndex !== undefined ||
      this.coordinatorEditingField !== undefined
    );
  }

  private isFormDirty(): boolean {
    return JSON.stringify(this.draft) !== this.formInitialFingerprint;
  }

  private hasValidConnectionResult(): boolean {
    return Boolean(this.connectionResult && this.connectionFingerprint === this.currentConnectionFingerprint());
  }

  private openHelp(): void {
    this.discardConfirm = false;
    this.helpReturn = { view: this.view, formSubView: this.formSubView };
  }

  private handleHelpInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "?" || data === "q" || isConfirm(data)) this.helpReturn = undefined;
  }

  private applyEditedValue(field: FormField, value: string): void {
    if (field === "name") {
      this.draft.name = value;
      if (this.formMode === "add" && this.idAuto) this.updateSuggestedEndpointId();
    } else if (field === "id") {
      this.draft.id = value;
      this.idAuto = false;
    } else if (field === "api") {
      this.draft.api = value;
      this.presetProtocolPending = false;
    } else if (field === "baseUrl") {
      this.draft.baseUrl = value;
      if (this.formMode === "add" && this.idAuto) this.updateSuggestedEndpointId();
    } else if (field === "modelsPath") this.draft.modelsPath = value;
    else if (field === "modelsUrl") this.draft.modelsUrl = value;
    else if (field === "reasoningEfforts") this.draft.reasoningEfforts = value;
    else if (field === "defaultContextWindow") this.draft.defaultContextWindow = value;
    else if (field === "defaultMaxTokens") this.draft.defaultMaxTokens = value;
    else if (field === "modelIds") this.draft.modelIds = value;
    else if (field === "headers") this.draft.headersJson = value;
    else if (field === "auth") this.draft.authValue = value;
    this.markConnectionStale(field);
  }

  private focusValidationError(message: string): void {
    const visible = this.visibleFormFields();
    const focusField = (field: FormField): boolean => {
      const index = visible.indexOf(field);
      if (index < 0) return false;
      this.formSubView = "fields";
      this.formSelected = index;
      return true;
    };
    const coordinatorMap: Record<string, CoordinatorField> = {
      url: "url",
      routeId: "routeId",
      token: "token",
      caFile: "caFile",
    };
    const coordinatorMatch = message.match(/queue\.coordinator\.([A-Za-z0-9]+)/i);
    if (coordinatorMatch) {
      const field = coordinatorMap[coordinatorMatch[1]!];
      if (field) {
        this.formSubView = "coordinator";
        this.coordinatorSelected = Math.max(0, COORDINATOR_FIELDS.indexOf(field));
        this.coordinatorEditingField = undefined;
      }
      return;
    }
    if (/queue\.coordinator/i.test(message) || /remote coordinator/i.test(message)) {
      this.formSubView = "coordinator";
      this.coordinatorSelected = 0;
      return;
    }
    const queueMatch = message.match(/queue\.([A-Za-z0-9]+)/i);
    if (queueMatch) {
      this.formSubView = "queue";
      this.queueEditingField = undefined;
      const field = queueMatch[1] as QueueField;
      const index = QUEUE_FIELDS.indexOf(field);
      this.queueSelected = index >= 0 ? index : 0;
      return;
    }
    if (/requestLimits/i.test(message)) {
      this.formSubView = "limits";
      this.limitsEditingField = undefined;
      this.limitsSelected = 0;
      return;
    }
    const retryMatch = message.match(/retry\.([A-Za-z0-9]+)/i);
    if (retryMatch) {
      this.formSubView = "retry";
      this.retryEditingField = undefined;
      const field = retryMatch[1] as RetryField;
      const index = RETRY_FIELDS.indexOf(field);
      this.retrySelected = index >= 0 ? index : 0;
      return;
    }
    if (/fallback/i.test(message)) {
      this.formSubView = "fallback";
      this.fallbackEditingIndex = undefined;
      this.fallbackSelected = 0;
      return;
    }
    if (/profile id|endpoint id|id is required|id field|profiles\.[^.]+\.id/i.test(message)) {
      if (focusField("id")) return;
    }
    if (/name is required/i.test(message)) {
      if (focusField("name")) return;
    }
    if (/baseUrl/i.test(message)) {
      if (focusField("baseUrl")) return;
    }
    if (/api is required|unsupported api|api .*cannot/i.test(message)) {
      if (focusField("api")) return;
    }
    if (/authentication|apiKey/i.test(message)) {
      if (focusField("auth")) return;
    }
    if (/modelsPath/i.test(message)) {
      if (focusField("modelsPath")) return;
    }
    if (/modelsUrl/i.test(message)) {
      if (focusField("modelsUrl")) return;
    }
    if (/modelIds/i.test(message)) {
      if (focusField("modelIds")) return;
    }
    if (/custom headers|header /i.test(message)) {
      if (focusField("headers")) return;
    }
    if (/default context window/i.test(message)) {
      if (focusField("defaultContextWindow")) return;
    }
    if (/default max output tokens/i.test(message)) {
      if (focusField("defaultMaxTokens")) return;
    }
    if (/reasoningEfforts|reasoning/i.test(message)) {
      if (focusField("reasoningEfforts") || focusField("reasoningProbe")) return;
    }
  }

  private saveDraft(): void {
    let profile: EndpointProfile;
    try {
      profile = this.validatedDraft();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.notice = { type: "error", message };
      this.focusValidationError(message);
      return;
    }
    const discovery = profile.discovery.mode === "manual"
      ? manualDiscovery(profile)
      : this.connectionFingerprint === this.currentConnectionFingerprint()
        ? this.connectionResult
        : undefined;
    this.runBusy("Saving endpoint…", (signal) => this.options.operations.saveProfile(profile, this.draft.originalId, discovery, signal), (result) => {
      this.data = result.data;
      this.completion = { profileId: result.profileId, modelCount: result.modelCount };
      this.view = "completion";
      this.notice = undefined;
      this.discardConfirm = false;
      this.formInitialFingerprint = JSON.stringify(this.draft);
    });
  }

  private testDraftConnection(): void {
    let profile: EndpointProfile;
    try {
      profile = this.validatedDraft();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.notice = { type: "error", message };
      this.focusValidationError(message);
      return;
    }
    if (profile.discovery.mode === "manual") {
      const result = manualDiscovery(profile);
      this.connectionResult = result;
      this.connectionFingerprint = this.currentConnectionFingerprint();
      this.notice = { type: "info", message: `Manual discovery · ${result.models.length} model${result.models.length === 1 ? "" : "s"} ready.` };
      return;
    }
    this.runBusy("Testing connection…", (signal) => this.options.operations.testConnection(profile, signal), (result) => {
      this.connectionResult = result;
      this.connectionFingerprint = this.currentConnectionFingerprint();
      this.notice = { type: "info", message: `Connected · ${result.models.length} model${result.models.length === 1 ? "" : "s"} discovered.` };
    });
  }

  private testSelectedProfile(profileId: string, modelId?: string, onNotice?: (message: string) => void): void {
    const profile = this.data.config.profiles[profileId];
    const cached = this.data.cache?.profiles[profileId];
    const report = (type: "info" | "warning" | "error", message: string) => {
      if (onNotice) onNotice(message);
      else this.notice = { type, message };
    };
    if (!profile || !cached) {
      report("warning", `No cached models for ${profileId}. Refresh first.`);
      return;
    }
    const targetModelId = modelId ?? firstUsableModelId(cached);
    if (!targetModelId) {
      report("warning", `No cached models for ${profileId}. Refresh first.`);
      return;
    }
    this.runBusy("Sending test message…", (signal) => this.options.operations.sendTestMessage(profile.id, targetModelId, signal, this.prompts()), (result) => {
      if (result?.status === "success") {
        report("info", `Test message succeeded for ${profileId}/${targetModelId} in ${result.latencyMs}ms.`);
      } else if (result?.status === "failed") {
        report("error", `Test message failed for ${profileId}/${targetModelId}: ${result.message}`);
      } else if (result?.status === "timeout") {
        report("warning", `Test message timed out for ${profileId}/${targetModelId}.`);
      } else if (result?.status === "cancelled") {
        report("warning", `Test message cancelled for ${profileId}/${targetModelId}.`);
      }
    });
  }

  private openModels(profileId: string): void {
    const profile = this.data.config.profiles[profileId];
    const cachedProfile = this.data.cache?.profiles[profileId];
    if (!profile || !cachedProfile) {
      this.notice = { type: "warning", message: `No cache for ${profileId}. Refresh first.` };
      return;
    }
    this.view = "models";
    this.modelOverlay = new ModelManagerOverlay({
      profile,
      cache: cachedProfile,
      initialState: this.modelState,
      theme: this.theme(),
      runtimeApis: this.data.runtimeApis,
      globalModelOverrides: this.data.config.modelOverrides,
      modelOverrides: this.data.custom?.providers[profileId]?.modelOverrides,
      onAction: (action) => {
        this.modelState = action.state;
        if (action.type === "back") {
          this.view = "list";
          this.modelOverlay = undefined;
          this.options.tui.requestRender();
          return;
        }
        if (action.type === "save") {
          this.applyModelChanges(profileId, action.changes);
          return;
        }
        if (action.type === "testModel") {
          if (this.modelOverlay?.hasUnsavedChanges()) {
            this.modelOverlay.showNotice("Test messages use saved settings — save changes first (ctrl+s).");
            this.options.tui.requestRender();
            return;
          }
          this.testSelectedProfile(profileId, action.modelId, (message) => this.modelOverlay?.showNotice(message));
          return;
        }
        if (action.type === "probeReasoning") {
          if (this.modelOverlay?.hasUnsavedChanges()) {
            this.modelOverlay.showNotice("Save model changes first (ctrl+s) before probing reasoning.");
            this.options.tui.requestRender();
            return;
          }
          this.runBusy("Probing reasoning efforts…", (signal) => this.options.operations.probeReasoning(profileId, action.modelId, signal), (next) => {
            this.data = next;
            this.openModels(profileId);
          });
        }
      },
    });
  }

  private renderQueueForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = `Queue & Concurrency · ${this.draft.originalId ?? this.draft.id}`;
    const lines = [
      this.formTitleLine(title, width),
      padLine(t.muted("Shared across all Pi processes using this endpoint's concurrency group."), width),
      padLine("", width),
    ];
    const remoteCoordinator = this.draft.queueCoordinatorMode === "remote";
    this.queueSelected = clampIndex(this.queueSelected, QUEUE_FIELDS.length);
    const window = this.windowFormRows(QUEUE_FIELDS.length, this.queueSelected, 6);
    let selectedFieldLine = -1;
    let selectedDescLine = -1;
    for (let index = window.start; index < window.end; index += 1) {
      const field = QUEUE_FIELDS[index]!;
      const selected = index === this.queueSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      const label = fitCell(queueFieldLabel(field), 21);
      let value: string;
      if (selected && this.queueEditingField === field) {
        this.input.focused = this.focused;
        value = this.input.render(Math.max(10, inner - 26))[0] ?? "";
      } else if (isQueueServerManagedField(field, remoteCoordinator)) {
        value = "server-managed";
      } else {
        value = displayQueueValue(this.draft, field);
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedFieldLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(queueFieldDescription(field))}`, width));
        selectedDescLine = lines.length - 1;
      }
    }
    if (window.scrollLine) lines.push(padLine(t.dim(`  ${window.scrollLine}`), width));
    const transportIssue = queueTransportIssue(this.draft);
    lines.push(padLine("", width));
    if (transportIssue) lines.push(...noticeLines(transportIssue, width, t.warning));
    else if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (remoteCoordinator && !this.draft.queueEnabled) {
      lines.push(padLine(t.warning("Inactive · queue disabled — remote coordinator settings are saved but unused until the queue is enabled."), width));
    } else if (remoteCoordinator) {
      lines.push(padLine(t.muted("Remote coordinator active · concurrency, strategy and retry fields are server-managed; queueTimeoutMs still pads the client wait."), width));
    } else {
      lines.push(padLine(t.muted(`Group: ${this.draft.queueConcurrencyGroup.trim() || this.draft.id || "(endpoint id)"}`), width));
    }
    lines.push(padLine(t.dim(this.queueEditingField ? "enter apply · esc cancel edit" : "enter edit/toggle · ctrl+s save · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedFieldLine || lineIndex === selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private handleQueueInput(data: string): void {
    this.notice = undefined;
    if (this.queueEditingField) {
      if (matchesKey(data, Key.escape)) {
        this.queueEditingField = undefined;
        this.input.setValue("");
        return;
      }
      if (isConfirm(data)) {
        const field = this.queueEditingField;
        this.applyQueueEdit(field, this.input.getValue());
        this.queueEditingField = undefined;
        this.input.setValue("");
        return;
      }
      this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "fields";
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.saveDraft();
    this.queueSelected = clampIndex(this.queueSelected, QUEUE_FIELDS.length);
    if (isUp(data)) this.queueSelected = Math.max(0, this.queueSelected - 1);
    else if (isDown(data)) this.queueSelected = Math.min(QUEUE_FIELDS.length - 1, this.queueSelected + 1);
    else if (isConfirm(data)) this.activateQueueField(QUEUE_FIELDS[this.queueSelected]!);
  }

  private activateQueueField(field: QueueField): void {
    if (field === "coordinator") {
      this.formSubView = "coordinator";
      this.coordinatorSelected = 0;
      this.coordinatorEditingField = undefined;
      return;
    }
    if (isQueueServerManagedField(field, this.draft.queueCoordinatorMode === "remote")) {
      this.notice = { type: "warning", message: "This queue field is managed by the remote coordinator route policy." };
      return;
    }
    if (field === "enabled") {
      this.draft.queueEnabled = !this.draft.queueEnabled;
      this.draft.queueConfigured = true;
      return;
    }
    if (field === "retryOnBusy") {
      this.draft.queueRetryOnBusy = !this.draft.queueRetryOnBusy;
      this.draft.queueConfigured = true;
      return;
    }
    if (field === "strategy") {
      this.draft.queueConfigured = true;
      const strategyIndex = QUEUE_STRATEGIES.indexOf(this.draft.queueStrategy as (typeof QUEUE_STRATEGIES)[number]);
      this.openOptions("queueStrategy", strategyIndex >= 0 ? strategyIndex : 0);
      return;
    }
    this.queueEditingField = field;
    this.input.setValue(editableQueueValue(this.draft, field));
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private applyQueueEdit(field: QueueField, value: string): void {
    this.draft.queueConfigured = true;
    switch (field) {
      case "maxConcurrent":
        this.draft.queueMaxConcurrent = value.trim();
        break;
      case "maxQueueSize":
        this.draft.queueMaxQueueSize = value.trim();
        break;
      case "queueTimeoutMs":
        this.draft.queueTimeoutMs = value.trim();
        break;
      case "concurrencyGroup":
        this.draft.queueConcurrencyGroup = value.trim();
        break;
      case "maxRetries":
        this.draft.queueMaxRetries = value.trim();
        break;
      case "retryDelayMs":
        this.draft.queueRetryDelayMs = value.trim();
        break;
      default:
        break;
    }
  }

  private fallbackTargets(): Array<{ provider: string; model: string }> {
    return this.draft.fallback?.targets ?? [];
  }

  private fallbackSummary(): string {
    const fallback = this.draft.fallback;
    const count = this.fallbackTargets().length;
    if (!fallback) return "Off";
    if (!fallback.enabled) return count > 0 ? `Off · ${count} saved target${count === 1 ? "" : "s"}` : "Off";
    if (count === 0) return "Inactive · no targets";
    return `On · ${count} target${count === 1 ? "" : "s"}`;
  }

  private renderFallbackForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = `Provider Fallback · ${this.draft.originalId ?? this.draft.id}`;
    const lines = [
      this.formTitleLine(title, width),
      padLine(t.muted("Try another provider only before any output starts."), width),
      padLine("", width),
    ];
    const targets = this.fallbackTargets();
    const rowCount = targets.length + 2;
    this.fallbackSelected = clampIndex(this.fallbackSelected, rowCount);
    const window = this.windowFormRows(rowCount, this.fallbackSelected, 6);
    let selectedFieldLine = -1;
    let selectedDescLine = -1;
    for (let row = window.start; row < window.end; row += 1) {
      const selected = row === this.fallbackSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      let label: string;
      let value = "";
      let description: string;
      if (row === 0) {
        label = fitCell("Enabled", 20);
        value = this.draft.fallback ? (this.draft.fallback.enabled ? "Yes" : "No") : "No (default)";
        description = "Enable fallback attempts. Disabling keeps saved targets; adding a target does not silently enable fallback.";
      } else if (row <= targets.length) {
        const target = targets[row - 1]!;
        label = fitCell(`${row}.`, 4) + " ";
        if (selected && this.fallbackEditingIndex === row - 1) {
          this.input.focused = this.focused;
          value = this.input.render(Math.max(10, inner - 28))[0] ?? "";
        } else {
          value = `${target.provider}/${target.model}`;
        }
        description = "Ordered provider/model target. Enter picks from registered endpoints; press m for manual entry.";
      } else {
        label = fitCell("+ Add target", 20);
        if (selected && this.fallbackEditingIndex === targets.length) {
          this.input.focused = this.focused;
          value = this.input.render(Math.max(10, inner - 24))[0] ?? "";
        } else {
          value = targets.length === 0 ? "(no targets yet)" : "";
        }
        description = `Pick a registered provider and model, or press m for manual provider/model entry. Maximum ${MAX_FALLBACK_TARGETS} targets.`;
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedFieldLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(description)}`, width));
        selectedDescLine = lines.length - 1;
      }
    }
    if (window.scrollLine) lines.push(padLine(t.dim(`  ${window.scrollLine}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else lines.push(padLine(t.muted(this.fallbackSummary()), width));
    lines.push(padLine(t.dim(this.fallbackEditingIndex !== undefined ? "enter apply · esc cancel edit" : "esc back · enter edit/toggle · a pick · m manual · x remove · K/J move · ctrl+s save"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedFieldLine || lineIndex === selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private handleFallbackInput(data: string): void {
    this.notice = undefined;
    const targets = this.fallbackTargets();
    const rowCount = targets.length + 2;
    if (this.fallbackEditingIndex !== undefined) {
      if (matchesKey(data, Key.escape)) {
        this.fallbackEditingIndex = undefined;
        this.input.setValue("");
        return;
      }
      if (isConfirm(data)) {
        const index = this.fallbackEditingIndex;
        this.applyFallbackTargetEdit(index, this.input.getValue());
        this.fallbackEditingIndex = undefined;
        this.input.setValue("");
        return;
      }
      this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "fields";
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.saveDraft();
    this.fallbackSelected = clampIndex(this.fallbackSelected, rowCount);
    if (data === "a") return this.beginFallbackAdd();
    if (data === "m") {
      const index = this.fallbackSelected >= 1 && this.fallbackSelected <= targets.length ? this.fallbackSelected - 1 : targets.length;
      if (index >= targets.length) return this.beginManualFallbackAdd();
      return this.beginManualFallbackTargetEdit(index);
    }
    if (data === "x") return this.removeSelectedFallbackTarget();
    if (data === "K") return this.moveSelectedFallbackTarget(-1);
    if (data === "J") return this.moveSelectedFallbackTarget(1);
    if (isUp(data)) this.fallbackSelected = Math.max(0, this.fallbackSelected - 1);
    else if (isDown(data)) this.fallbackSelected = Math.min(rowCount - 1, this.fallbackSelected + 1);
    else if (isConfirm(data)) {
      if (this.fallbackSelected === 0) {
        if (!this.draft.fallback) this.draft.fallback = { enabled: true, targets: [] };
        else this.draft.fallback.enabled = !this.draft.fallback.enabled;
      } else if (this.fallbackSelected <= targets.length) {
        this.beginFallbackTargetEdit(this.fallbackSelected - 1);
      } else {
        this.beginFallbackAdd();
      }
    }
  }

  private beginFallbackAdd(): void {
    this.openFallbackProviderPicker(this.fallbackTargets().length);
  }

  private beginFallbackTargetEdit(index: number): void {
    const target = this.fallbackTargets()[index];
    if (!target) return;
    this.openFallbackProviderPicker(index);
  }

  private beginManualFallbackAdd(): void {
    const targets = this.fallbackTargets();
    if (targets.length >= MAX_FALLBACK_TARGETS) {
      this.notice = { type: "error", message: `fallback.targets supports at most ${MAX_FALLBACK_TARGETS} targets` };
      return;
    }
    this.fallbackSelected = targets.length + 1;
    this.fallbackEditingIndex = targets.length;
    this.input.setValue("");
    this.input.focused = this.focused;
  }

  private beginManualFallbackTargetEdit(index: number): void {
    const target = this.fallbackTargets()[index];
    if (!target) return;
    this.fallbackSelected = index + 1;
    this.fallbackEditingIndex = index;
    this.input.setValue(`${target.provider}/${target.model}`);
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private resetFallbackPicker(): void {
    this.fallbackProviders = [];
    this.fallbackPickerIndex = undefined;
    this.fallbackPickerProviderId = undefined;
    this.fallbackProviderSelected = 0;
    this.fallbackModelSelected = 0;
    this.fallbackProviderQuery = "";
    this.fallbackModelQuery = "";
  }

  private buildFallbackCatalog(): FallbackProviderChoice[] {
    try {
      const cache = this.data.cache ?? { version: 1 as const, profiles: {} };
      const generated = generateModelsConfig(this.data.config, cache, { adapters: this.data.runtimeApis, builtInModels: [] }).config;
      const effective = mergeModelsConfig(generated, this.data.custom);
      const expanded = expandQueuedProviderRegistrations(effective, this.data.config);
      const snapshot = this.data.registeredProviderModels;
      const groups = new Map<string, FallbackProviderChoice>();
      for (const registration of expanded.registrations) {
        const logicalId = registration.logicalProfileId;
        const profile = this.data.config.profiles[logicalId];
        if (profile && !profile.enabled) continue;
        const registeredIds = snapshot === undefined ? undefined : new Set(snapshot[registration.providerId] ?? []);
        const models = (registration.providerConfig.models ?? []).filter((model) => registeredIds === undefined || registeredIds.has(model.id));
        if (models.length === 0) continue;
        let group = groups.get(logicalId);
        if (!group) {
          group = {
            logicalId,
            name: profile?.name?.trim() || registration.providerConfig.name?.trim() || logicalId,
            models: [],
          };
          groups.set(logicalId, group);
        }
        for (const model of models) {
          if (group.models.some((existing) => existing.model === model.id)) continue;
          group.models.push({
            provider: registration.providerId,
            model: model.id,
            ...(model.name && model.name !== model.id ? { name: model.name } : {}),
          });
        }
      }
      return [...groups.values()]
        .filter((group) => group.models.length > 0)
        .map((group) => ({ ...group, models: group.models.sort((a, b) => a.model.localeCompare(b.model)) }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.logicalId.localeCompare(b.logicalId));
    } catch {
      return [];
    }
  }

  private buildFallbackProviders(): FallbackProviderChoice[] {
    const excluded = new Set<string>();
    if (this.draft.originalId) excluded.add(this.draft.originalId);
    if (this.draft.id.trim()) excluded.add(this.draft.id.trim());
    return this.buildFallbackCatalog().filter((provider) => !excluded.has(provider.logicalId));
  }

  private filteredFallbackProviders(): FallbackProviderChoice[] {
    const query = this.fallbackProviderQuery.trim().toLowerCase();
    if (!query) return this.fallbackProviders;
    return this.fallbackProviders.filter((provider) =>
      provider.name.toLowerCase().includes(query) ||
      provider.logicalId.toLowerCase().includes(query) ||
      provider.models.some((model) => model.model.toLowerCase().includes(query) || (model.name ?? "").toLowerCase().includes(query)),
    );
  }

  private filteredFallbackModels(provider: FallbackProviderChoice): FallbackModelChoice[] {
    const query = this.fallbackModelQuery.trim().toLowerCase();
    if (!query) return provider.models;
    return provider.models.filter((model) => model.model.toLowerCase().includes(query) || (model.name ?? "").toLowerCase().includes(query));
  }

  private selectedFallbackProvider(): FallbackProviderChoice | undefined {
    return this.fallbackPickerProviderId ? this.fallbackProviders.find((provider) => provider.logicalId === this.fallbackPickerProviderId) : undefined;
  }

  private matchFallbackProviderForTarget(target: { provider: string; model: string }): FallbackProviderChoice | undefined {
    for (const provider of this.fallbackProviders) {
      if (provider.models.some((model) => model.model === target.model && (model.provider === target.provider || provider.logicalId === target.provider))) {
        return provider;
      }
    }
    return this.fallbackProviders.find((provider) => provider.logicalId === target.provider);
  }

  private openFallbackProviderPicker(index: number): void {
    const targets = this.fallbackTargets();
    if (index >= targets.length && targets.length >= MAX_FALLBACK_TARGETS) {
      this.notice = { type: "error", message: `fallback.targets supports at most ${MAX_FALLBACK_TARGETS} targets` };
      return;
    }
    this.fallbackProviders = this.buildFallbackProviders();
    this.fallbackSelected = index < targets.length ? index + 1 : targets.length + 1;
    this.fallbackPickerIndex = index;
    this.fallbackPickerProviderId = undefined;
    this.fallbackProviderSelected = 0;
    this.fallbackModelSelected = 0;
    this.fallbackProviderQuery = "";
    this.fallbackModelQuery = "";
    this.notice = undefined;
    const target = index < targets.length ? targets[index] : undefined;
    if (target) {
      const provider = this.matchFallbackProviderForTarget(target);
      if (provider) {
        this.fallbackProviderSelected = Math.max(0, this.fallbackProviders.indexOf(provider));
      } else {
        this.notice = {
          type: "warning",
          message: `Saved target ${target.provider}/${target.model} is not in the registered provider list. Pick another provider or press m for manual entry.`,
        };
      }
    }
    this.formSubView = "fallbackProvider";
  }

  private beginManualFallbackFromPicker(): void {
    const index = this.fallbackPickerIndex;
    this.resetFallbackPicker();
    this.formSubView = "fallback";
    if (index === undefined) return;
    if (index >= this.fallbackTargets().length) this.beginManualFallbackAdd();
    else this.beginManualFallbackTargetEdit(index);
  }

  private handleFallbackProviderInput(data: string): void {
    this.notice = undefined;
    const choices = this.filteredFallbackProviders();
    const showManualRow = this.fallbackProviderQuery.length === 0;
    const totalRows = choices.length + (showManualRow ? 1 : 0);
    this.fallbackProviderSelected = clampIndex(this.fallbackProviderSelected, totalRows);
    if (matchesKey(data, Key.escape)) {
      this.resetFallbackPicker();
      this.formSubView = "fallback";
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.fallbackProviderSelected = Math.max(0, this.fallbackProviderSelected - 1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.fallbackProviderSelected = Math.min(Math.max(0, totalRows - 1), this.fallbackProviderSelected + 1);
      return;
    }
    if (isConfirm(data)) {
      if (showManualRow && this.fallbackProviderSelected >= choices.length) {
        this.beginManualFallbackFromPicker();
        return;
      }
      const choice = choices[this.fallbackProviderSelected];
      if (!choice) return;
      this.fallbackPickerProviderId = choice.logicalId;
      this.fallbackProviderQuery = "";
      this.fallbackProviderSelected = Math.max(0, this.fallbackProviders.indexOf(choice));
      this.fallbackModelSelected = 0;
      const index = this.fallbackPickerIndex;
      const target = index !== undefined && index < this.fallbackTargets().length ? this.fallbackTargets()[index] : undefined;
      if (target) {
        const matchesChoice = target.provider === choice.logicalId || choice.models.some((model) => model.provider === target.provider);
        const matchIndex = matchesChoice
          ? choice.models.findIndex((model) => model.model === target.model && (model.provider === target.provider || target.provider === choice.logicalId))
          : -1;
        if (matchIndex >= 0) this.fallbackModelSelected = matchIndex;
      }
      this.fallbackModelQuery = "";
      this.formSubView = "fallbackModel";
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.fallbackProviderQuery = this.fallbackProviderQuery.slice(0, -1);
      this.fallbackProviderSelected = 0;
      return;
    }
    if (isPrintableInput(data)) {
      this.fallbackProviderQuery += data;
      this.fallbackProviderSelected = 0;
    }
  }

  private handleFallbackModelInput(data: string): void {
    this.notice = undefined;
    const provider = this.selectedFallbackProvider();
    if (!provider || this.fallbackPickerIndex === undefined) {
      this.resetFallbackPicker();
      this.formSubView = "fallback";
      return;
    }
    const choices = this.filteredFallbackModels(provider);
    const showManualRow = this.fallbackModelQuery.length === 0;
    const totalRows = choices.length + (showManualRow ? 1 : 0);
    this.fallbackModelSelected = clampIndex(this.fallbackModelSelected, totalRows);
    if (matchesKey(data, Key.escape)) {
      this.fallbackModelQuery = "";
      this.formSubView = "fallbackProvider";
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.fallbackModelSelected = Math.max(0, this.fallbackModelSelected - 1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.fallbackModelSelected = Math.min(Math.max(0, totalRows - 1), this.fallbackModelSelected + 1);
      return;
    }
    if (isConfirm(data)) {
      if (showManualRow && this.fallbackModelSelected >= choices.length) {
        this.beginManualFallbackFromPicker();
        return;
      }
      const choice = choices[this.fallbackModelSelected];
      if (!choice) return;
      if (this.commitFallbackTarget(this.fallbackPickerIndex, { provider: choice.provider, model: choice.model })) {
        this.resetFallbackPicker();
        this.formSubView = "fallback";
      }
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.fallbackModelQuery = this.fallbackModelQuery.slice(0, -1);
      this.fallbackModelSelected = 0;
      return;
    }
    if (isPrintableInput(data)) {
      this.fallbackModelQuery += data;
      this.fallbackModelSelected = 0;
    }
  }

  private fallbackPickerTargetLabel(): string {
    const index = this.fallbackPickerIndex;
    if (index === undefined) return "";
    return index < this.fallbackTargets().length ? `target ${index + 1}` : "new target";
  }

  private renderFallbackProviderForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const choices = this.filteredFallbackProviders();
    const showManualRow = this.fallbackProviderQuery.length === 0;
    const totalRows = choices.length + (showManualRow ? 1 : 0);
    this.fallbackProviderSelected = clampIndex(this.fallbackProviderSelected, totalRows);
    const budget = overlayHeightBudget();
    const contentBudget = Math.max(4, budget - 2);
    const query = this.fallbackProviderQuery;
    const preLines = 3 + (query ? 1 : 0);
    const postLines = 3;
    let maxRows = Math.max(1, contentBudget - preLines - postLines);
    let start = 0;
    let end = totalRows;
    let scrollLine = "";
    if (totalRows > maxRows) {
      maxRows = Math.max(1, maxRows - 1);
      const window = visibleWindow(totalRows, this.fallbackProviderSelected, maxRows);
      start = window.start;
      end = window.end;
      scrollLine = `${start > 0 ? "↑" : " "} ${start + 1}-${end} of ${totalRows} entries ${end < totalRows ? "↓" : " "}`;
    }
    const lines: string[] = [
      this.formTitleLine("Provider Fallback · Select provider", width),
      padLine(t.muted("Choose another registered endpoint. Only providers with registered enabled models are listed."), width),
    ];
    if (query) lines.push(padLine(`search: ${query}${t.accent("▌")}`, width));
    lines.push(padLine("", width));
    let selectedLine = -1;
    const nameWidth = Math.min(22, Math.max(10, inner - 26));
    for (let index = start; index < end; index += 1) {
      const selected = index === this.fallbackProviderSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      if (index >= choices.length) {
        const manual = "+ Manual provider/model entry…";
        lines.push(padLine(`${marker}${selected ? t.accent(manual) : t.muted(manual)}`, width));
      } else {
        const choice = choices[index]!;
        const count = choice.models.length;
        const name = fitCell(choice.name, nameWidth);
        const meta = `${choice.logicalId} · ${count} model${count === 1 ? "" : "s"}`;
        lines.push(padLine(`${marker}${selected ? t.accent(name) : name} ${t.dim(meta)}`, width));
      }
      if (selected) selectedLine = lines.length - 1;
    }
    if (scrollLine) lines.push(padLine(t.muted(`  ${scrollLine}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (choices.length === 0) {
      lines.push(padLine(t.muted(query ? `No providers match "${query}".` : "No registered fallback providers. Enable or refresh another endpoint, or choose Manual entry below."), width));
    } else {
      lines.push(padLine(t.muted(`${choices.length} provider${choices.length === 1 ? "" : "s"}${query ? " matching" : ""} · ${this.fallbackPickerTargetLabel()}`), width));
    }
    lines.push(padLine(t.dim("enter choose · type filter · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderFallbackModelForm(width: number): string[] {
    const provider = this.selectedFallbackProvider();
    if (!provider) {
      this.formSubView = "fallbackProvider";
      return this.renderFallbackProviderForm(width);
    }
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const choices = this.filteredFallbackModels(provider);
    const showManualRow = this.fallbackModelQuery.length === 0;
    const totalRows = choices.length + (showManualRow ? 1 : 0);
    this.fallbackModelSelected = clampIndex(this.fallbackModelSelected, totalRows);
    const budget = overlayHeightBudget();
    const contentBudget = Math.max(4, budget - 2);
    const query = this.fallbackModelQuery;
    const preLines = 3 + (query ? 1 : 0);
    const postLines = 3;
    let maxRows = Math.max(1, contentBudget - preLines - postLines);
    let start = 0;
    let end = totalRows;
    let scrollLine = "";
    if (totalRows > maxRows) {
      maxRows = Math.max(1, maxRows - 1);
      const window = visibleWindow(totalRows, this.fallbackModelSelected, maxRows);
      start = window.start;
      end = window.end;
      scrollLine = `${start > 0 ? "↑" : " "} ${start + 1}-${end} of ${totalRows} entries ${end < totalRows ? "↓" : " "}`;
    }
    const lines: string[] = [
      this.formTitleLine(`Select model · ${provider.name}`, width),
      padLine(t.muted(`Provider ${provider.logicalId}. Only registered enabled models from saved config are listed; disabled or excluded models stay hidden.`), width),
    ];
    if (query) lines.push(padLine(`search: ${query}${t.accent("▌")}`, width));
    lines.push(padLine("", width));
    let selectedLine = -1;
    for (let index = start; index < end; index += 1) {
      const selected = index === this.fallbackModelSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      if (index >= choices.length) {
        const manual = "+ Manual provider/model entry…";
        lines.push(padLine(`${marker}${selected ? t.accent(manual) : t.muted(manual)}`, width));
      } else {
        const choice = choices[index]!;
        lines.push(padLine(`${marker}${selected ? t.accent(choice.model) : choice.model}`, width));
      }
      if (selected) selectedLine = lines.length - 1;
    }
    if (scrollLine) lines.push(padLine(t.muted(`  ${scrollLine}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (choices.length === 0) {
      lines.push(padLine(t.muted(query ? `No models match "${query}".` : `No registered enabled models for ${provider.logicalId}.`), width));
    } else {
      lines.push(padLine(t.muted(`${choices.length} model${choices.length === 1 ? "" : "s"}${query ? " matching" : ""} · ${this.fallbackPickerTargetLabel()}`), width));
    }
    lines.push(padLine(t.dim("enter select · type filter · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private commitFallbackTarget(index: number, target: { provider: string; model: string }): boolean {
    const profileId = this.draft.id || "endpoint";
    const targets = this.fallbackTargets().map((item) => ({ ...item }));
    try {
      const parsed = normalizeFallbackConfig({ enabled: false, targets: [target] }, profileId).targets[0]!;
      const catalog = this.buildFallbackCatalog();
      const parsedKey = canonicalFallbackTarget(catalog, parsed);
      const duplicate = targets.findIndex((existing, targetIndex) => {
        if (targetIndex === index) return false;
        const canonical = canonicalFallbackTarget(catalog, existing);
        return canonical.provider === parsedKey.provider && canonical.model === parsedKey.model;
      });
      if (duplicate >= 0) throw new Error(`Profile ${profileId}: duplicate fallback target "${parsed.provider}/${parsed.model}"`);
      if (index >= targets.length) {
        if (targets.length >= MAX_FALLBACK_TARGETS) throw new Error(`Profile ${profileId}: fallback.targets supports at most ${MAX_FALLBACK_TARGETS} targets`);
        targets.push(parsed);
      } else {
        targets[index] = parsed;
      }
      const normalized = normalizeFallbackConfig({ enabled: this.draft.fallback?.enabled ?? false, targets }, profileId);
      this.draft.fallback = { enabled: normalized.enabled, targets: normalized.targets };
      this.fallbackSelected = Math.min(index + 1, normalized.targets.length);
      this.notice = undefined;
      return true;
    } catch (error) {
      this.notice = { type: "error", message: error instanceof Error ? error.message : String(error) };
      return false;
    }
  }

  private applyFallbackTargetEdit(index: number, value: string): void {
    const profileId = this.draft.id || "endpoint";
    const trimmed = value.trim();
    try {
      if (!trimmed) throw new Error(`Profile ${profileId}: fallback target must use provider/model format`);
      const parsed = normalizeFallbackConfig({ enabled: false, targets: [trimmed] }, profileId).targets[0]!;
      this.commitFallbackTarget(index, parsed);
    } catch (error) {
      this.notice = { type: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private removeSelectedFallbackTarget(): void {
    if (!this.draft.fallback) return;
    const index = this.fallbackSelected - 1;
    const targets = this.draft.fallback.targets;
    if (index < 0 || index >= targets.length) return;
    targets.splice(index, 1);
    this.fallbackSelected = Math.min(index + 1, targets.length + 1);
  }

  private moveSelectedFallbackTarget(delta: number): void {
    if (!this.draft.fallback) return;
    const index = this.fallbackSelected - 1;
    const targets = this.draft.fallback.targets;
    if (index < 0 || index >= targets.length) return;
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= targets.length) return;
    const [moved] = targets.splice(index, 1);
    if (!moved) return;
    targets.splice(nextIndex, 0, moved);
    this.fallbackSelected = nextIndex + 1;
  }

  private renderCoordinatorForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = `Remote Coordinator · ${this.draft.originalId ?? this.draft.id}`;
    const lines = [
      this.formTitleLine(title, width),
      padLine(t.muted("Coordinator-owned proxy for concurrency limits shared across machines or users."), width),
      padLine("", width),
    ];
    this.coordinatorSelected = clampIndex(this.coordinatorSelected, COORDINATOR_FIELDS.length);
    const window = this.windowFormRows(COORDINATOR_FIELDS.length, this.coordinatorSelected, 6);
    let selectedFieldLine = -1;
    let selectedDescLine = -1;
    for (let index = window.start; index < window.end; index += 1) {
      const field = COORDINATOR_FIELDS[index]!;
      const selected = index === this.coordinatorSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      const label = fitCell(coordinatorFieldLabel(field), 20);
      let value: string;
      if (selected && this.coordinatorEditingField === field) {
        if (field === "token") {
          this.secretInput.focused = this.focused;
          const typed = this.secretInput.getValue().length;
          value = typed > 0 ? "•".repeat(typed) : this.draft.queueCoordinator?.token ? "(blank keeps stored token)" : "(type token)";
        } else {
          this.input.focused = this.focused;
          value = this.input.render(Math.max(10, inner - 24))[0] ?? "";
        }
      } else {
        value = displayCoordinatorValue(this.draft, field);
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedFieldLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(coordinatorFieldDescription(field))}`, width));
        selectedDescLine = lines.length - 1;
      }
    }
    if (window.scrollLine) lines.push(padLine(t.dim(`  ${window.scrollLine}`), width));
    const coordinatorTransportIssue = remoteCoordinatorTransportIssue(this.draft);
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (coordinatorTransportIssue) lines.push(...noticeLines(coordinatorTransportIssue, width, t.warning));
    else if (this.draft.queueCoordinatorMode !== "remote") {
      lines.push(padLine(t.muted("Local scheduler selected. Switch Mode to Remote to save queue.coordinator settings."), width));
    } else if (!this.draft.queueEnabled) {
      lines.push(padLine(t.warning("Inactive · queue disabled — remote coordinator settings are saved but unused until the queue is enabled."), width));
    } else {
      lines.push(padLine(t.muted("Remote coordinator active · server-defined concurrency and retry limits; queueTimeoutMs still pads the client wait."), width));
    }
    lines.push(padLine(t.dim(this.coordinatorEditingField ? "enter apply · esc cancel edit" : "enter edit/toggle · ctrl+s save · esc back to queue"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedFieldLine || lineIndex === selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private handleCoordinatorInput(data: string): void {
    this.notice = undefined;
    if (this.coordinatorEditingField) {
      if (this.coordinatorEditingField === "token") {
        if (matchesKey(data, Key.escape)) {
          this.coordinatorEditingField = undefined;
          this.secretInput = new Input();
          return;
        }
        if (isConfirm(data)) {
          this.applyCoordinatorEdit("token", this.secretInput.getValue());
          this.coordinatorEditingField = undefined;
          this.secretInput = new Input();
          return;
        }
        this.secretInput.handleInput(data);
        return;
      }
      if (matchesKey(data, Key.escape)) {
        this.coordinatorEditingField = undefined;
        this.input.setValue("");
        return;
      }
      if (isConfirm(data)) {
        const field = this.coordinatorEditingField;
        this.applyCoordinatorEdit(field, this.input.getValue());
        this.coordinatorEditingField = undefined;
        this.input.setValue("");
        return;
      }
      this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "queue";
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.saveDraft();
    this.coordinatorSelected = clampIndex(this.coordinatorSelected, COORDINATOR_FIELDS.length);
    if (isUp(data)) this.coordinatorSelected = Math.max(0, this.coordinatorSelected - 1);
    else if (isDown(data)) this.coordinatorSelected = Math.min(COORDINATOR_FIELDS.length - 1, this.coordinatorSelected + 1);
    else if (isConfirm(data)) this.activateCoordinatorField(COORDINATOR_FIELDS[this.coordinatorSelected]!);
  }

  private activateCoordinatorField(field: CoordinatorField): void {
    if (field === "mode") {
      const next = this.draft.queueCoordinatorMode === "remote" ? "local" : "remote";
      this.draft.queueCoordinatorMode = next;
      this.draft.queueConfigured = true;
      if (next === "remote" && !this.draft.queueCoordinator) {
        this.draft.queueCoordinator = { url: "", routeId: "", token: "" };
      }
      return;
    }
    if (this.draft.queueCoordinatorMode !== "remote") {
      this.notice = { type: "warning", message: "Switch Mode to Remote to edit coordinator settings." };
      return;
    }
    this.coordinatorEditingField = field;
    if (field === "token") {
      // Fresh Input so token undo/yank history cannot leak into visible fields.
      this.secretInput = new Input();
      this.secretInput.focused = this.focused;
      return;
    }
    this.input.setValue(editableCoordinatorValue(this.draft, field));
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private applyCoordinatorEdit(field: CoordinatorField, value: string): void {
    const trimmed = value.trim();
    this.draft.queueConfigured = true;
    const current = this.draft.queueCoordinator ?? { url: "", routeId: "", token: "" };
    if (field === "url") {
      this.draft.queueCoordinator = { ...current, url: trimmed };
      return;
    }
    if (field === "routeId") {
      this.draft.queueCoordinator = { ...current, routeId: trimmed };
      return;
    }
    if (field === "caFile") {
      const next = { ...current };
      if (trimmed) next.caFile = trimmed;
      else delete next.caFile;
      this.draft.queueCoordinator = next;
      return;
    }
    if (field === "token") {
      if (trimmed) {
        this.draft.queueCoordinator = { ...current, token: trimmed };
      } else if (!current.token) {
        this.notice = { type: "error", message: "queue.coordinator.token is required (supports $VAR / !command references)" };
      }
    }
  }

  private renderLimitsForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = `Request Limits · ${this.draft.originalId ?? this.draft.id}`;
    const lines = [
      this.formTitleLine(title, width),
      padLine(t.muted("Exact request-body cap with byte-aware automatic compaction."), width),
      padLine("", width),
    ];
    this.limitsSelected = clampIndex(this.limitsSelected, REQUEST_LIMIT_FIELDS.length);
    const window = this.windowFormRows(REQUEST_LIMIT_FIELDS.length, this.limitsSelected, 6);
    let selectedFieldLine = -1;
    let selectedDescLine = -1;
    for (let index = window.start; index < window.end; index += 1) {
      const field = REQUEST_LIMIT_FIELDS[index]!;
      const selected = index === this.limitsSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      const label = fitCell(limitsFieldLabel(field), 24);
      let value: string;
      if (selected && this.limitsEditingField === field) {
        this.input.focused = this.focused;
        value = this.input.render(Math.max(10, inner - 28))[0] ?? "";
      } else {
        value = displayLimitsValue(this.draft, field);
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedFieldLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(limitsFieldDescription(field))}`, width));
        selectedDescLine = lines.length - 1;
      }
    }
    if (window.scrollLine) lines.push(padLine(t.dim(`  ${window.scrollLine}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (!this.draft.requestLimits) {
      lines.push(padLine(t.muted("No profile requestLimits; a model inputLimits.maxRequestBytes cap still applies when present."), width));
    } else if (this.draft.requestLimits.enabled === false) {
      lines.push(padLine(t.warning("Request limits disabled for this endpoint."), width));
    } else {
      lines.push(padLine(t.muted(this.limitsSummary()), width));
    }
    lines.push(padLine(t.dim(this.limitsEditingField ? "enter apply · esc cancel edit" : "enter edit/toggle · ctrl+s save · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedFieldLine || lineIndex === selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderRetryForm(width: number): string[] {
    const t = this.theme();
    const inner = Math.max(20, width - 4);
    const title = `Automatic Retry · ${this.draft.originalId ?? this.draft.id}`;
    const lines = [
      this.formTitleLine(title, width),
      padLine(t.muted("Same-provider retries before output for connection resets, timeouts, 5xx, transient 429 rate limits, capacity busy and interrupted responses."), width),
      padLine("", width),
    ];
    this.retrySelected = clampIndex(this.retrySelected, RETRY_FIELDS.length);
    const window = this.windowFormRows(RETRY_FIELDS.length, this.retrySelected, 6);
    let selectedFieldLine = -1;
    let selectedDescLine = -1;
    for (let index = window.start; index < window.end; index += 1) {
      const field = RETRY_FIELDS[index]!;
      const selected = index === this.retrySelected;
      const marker = selected ? t.accent("→ ") : "  ";
      const label = fitCell(retryFieldLabel(field), 20);
      let value: string;
      if (selected && this.retryEditingField === field) {
        this.input.focused = this.focused;
        value = this.input.render(Math.max(10, inner - 24))[0] ?? "";
      } else {
        value = displayRetryValue(this.draft, field);
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedFieldLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(retryFieldDescription(field))}`, width));
        selectedDescLine = lines.length - 1;
      }
    }
    if (window.scrollLine) lines.push(padLine(t.dim(`  ${window.scrollLine}`), width));
    const retry = resolveEndpointRetryConfig({ retry: this.draft.retry });
    lines.push(padLine("", width));
    if (this.notice) lines.push(...noticeLines(this.notice.message, width, noticeColor(t, this.notice.type)));
    else if (this.draft.queueEnabled) {
      lines.push(padLine(t.warning("Inactive · queue enabled — the scheduler owns retry policy. These settings apply when the queue is disabled."), width));
    } else if (!this.draft.retry) {
      lines.push(padLine(t.muted(`Default: on · ${retry.maxRetries} retries · ${retry.baseDelayMs} ms base delay.`), width));
    } else if (!retry.enabled) {
      lines.push(padLine(t.warning("Automatic retry disabled for this endpoint."), width));
    } else if (retry.maxRetries <= 0) {
      lines.push(padLine(t.warning("Off · 0 retries — automatic retry disabled for this endpoint."), width));
    } else {
      lines.push(padLine(t.muted(`On · ${retry.maxRetries} retries · ${retry.baseDelayMs} ms base delay`), width));
    }
    lines.push(padLine(t.dim(this.retryEditingField ? "enter apply · esc cancel edit" : "enter edit/toggle · ctrl+s save · esc back"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedFieldLine || lineIndex === selectedDescLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private handleRetryInput(data: string): void {
    this.notice = undefined;
    if (this.retryEditingField) {
      if (matchesKey(data, Key.escape)) {
        this.retryEditingField = undefined;
        this.input.setValue("");
        return;
      }
      if (isConfirm(data)) {
        const field = this.retryEditingField;
        this.applyRetryEdit(field, this.input.getValue());
        this.retryEditingField = undefined;
        this.input.setValue("");
        return;
      }
      this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "fields";
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.saveDraft();
    this.retrySelected = clampIndex(this.retrySelected, RETRY_FIELDS.length);
    if (isUp(data)) this.retrySelected = Math.max(0, this.retrySelected - 1);
    else if (isDown(data)) this.retrySelected = Math.min(RETRY_FIELDS.length - 1, this.retrySelected + 1);
    else if (isConfirm(data)) this.activateRetryField(RETRY_FIELDS[this.retrySelected]!);
  }

  private activateRetryField(field: RetryField): void {
    if (field === "enabled") {
      if (!this.draft.retry) {
        this.draft.retry = normalizeRetryConfig({ enabled: false }, this.draft.id || "endpoint");
      } else {
        this.draft.retry.enabled = !(this.draft.retry.enabled !== false);
      }
      return;
    }
    this.retryEditingField = field;
    this.input.setValue(editableRetryValue(this.draft, field));
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private applyRetryEdit(field: RetryField, value: string): void {
    const trimmed = value.trim();
    try {
      const next: Record<string, unknown> = { ...(this.draft.retry ?? { enabled: true }) };
      if (field === "maxRetries" || field === "baseDelayMs") {
        if (trimmed === "") delete next[field];
        else next[field] = Number(trimmed);
      }
      this.draft.retry = normalizeRetryConfig(next, this.draft.id || "endpoint");
    } catch (error) {
      this.notice = { type: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private retrySummary(): string {
    const retry = resolveEndpointRetryConfig({ retry: this.draft.retry });
    if (!retry.enabled) return "Off (configured)";
    if (retry.maxRetries <= 0) return "Off · 0 retries";
    return `${retry.maxRetries} retries · ${retry.baseDelayMs} ms base delay`;
  }

  private retryFieldSummary(): string {
    const retry = resolveEndpointRetryConfig({ retry: this.draft.retry });
    if (this.draft.queueEnabled) return `Inactive · queue enabled · ${retry.maxRetries} retries · ${retry.baseDelayMs} ms`;
    if (!this.draft.retry) return `On (default) · ${retry.maxRetries} retries · ${retry.baseDelayMs} ms`;
    if (!retry.enabled) return "Off (configured)";
    if (retry.maxRetries <= 0) return "Off · 0 retries";
    return `On · ${retry.maxRetries} retries · ${retry.baseDelayMs} ms base delay`;
  }

  private handleLimitsInput(data: string): void {
    this.notice = undefined;
    if (this.limitsEditingField) {
      if (matchesKey(data, Key.escape)) {
        this.limitsEditingField = undefined;
        this.input.setValue("");
        return;
      }
      if (isConfirm(data)) {
        const field = this.limitsEditingField;
        this.applyLimitsEdit(field, this.input.getValue());
        this.limitsEditingField = undefined;
        this.input.setValue("");
        return;
      }
      this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.formSubView = "fields";
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.saveDraft();
    this.limitsSelected = clampIndex(this.limitsSelected, REQUEST_LIMIT_FIELDS.length);
    if (isUp(data)) this.limitsSelected = Math.max(0, this.limitsSelected - 1);
    else if (isDown(data)) this.limitsSelected = Math.min(REQUEST_LIMIT_FIELDS.length - 1, this.limitsSelected + 1);
    else if (isConfirm(data)) this.activateLimitsField(REQUEST_LIMIT_FIELDS[this.limitsSelected]!);
  }

  private activateLimitsField(field: RequestLimitsField): void {
    if (field === "enabled") {
      if (!this.draft.requestLimits) {
        this.draft.requestLimits = normalizeRequestLimitsConfig({ enabled: true }, this.draft.id || "endpoint");
      } else {
        this.draft.requestLimits.enabled = !(this.draft.requestLimits.enabled !== false);
      }
      return;
    }
    if (field === "autoCompact" || field === "showNotifications") {
      const limits = this.ensureDraftLimits();
      if (!limits) return;
      if (field === "autoCompact") limits.autoCompact = !(limits.autoCompact ?? REQUEST_LIMIT_DEFAULTS.autoCompact);
      else limits.showNotifications = !(limits.showNotifications ?? REQUEST_LIMIT_DEFAULTS.showNotifications);
      return;
    }
    this.limitsEditingField = field;
    this.input.setValue(editableLimitsValue(this.draft, field));
    // Input.setValue keeps the previous cursor; move it to the end so typing appends.
    this.input.handleInput("\x1b[F");
    this.input.focused = this.focused;
  }

  private ensureDraftLimits() {
    try {
      const existing = this.draft.requestLimits ?? { enabled: true };
      this.draft.requestLimits = normalizeRequestLimitsConfig(existing, this.draft.id || "endpoint");
      return this.draft.requestLimits;
    } catch (error) {
      this.notice = { type: "error", message: error instanceof Error ? error.message : String(error) };
      return undefined;
    }
  }

  private applyLimitsEdit(field: RequestLimitsField, value: string): void {
    const trimmed = value.trim();
    try {
      const next: Record<string, unknown> = { ...(this.draft.requestLimits ?? { enabled: true }) };
      if (field === "maxBodyMiB") {
        if (/^(none|off|)$/i.test(trimmed)) {
          delete next.maxBodyBytes;
          delete next.maxBodyMiB;
        } else {
          next.maxBodyMiB = Number(trimmed);
          delete next.maxBodyBytes;
        }
      } else if (field === "warningPercent" || field === "autoCompactPercent" || field === "targetPercent" || field === "maxCompactionAttempts") {
        next[field] = Number(trimmed);
      }
      this.draft.requestLimits = normalizeRequestLimitsConfig(next, this.draft.id || "endpoint");
    } catch (error) {
      this.notice = { type: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private limitsSummary(): string {
    const limits = this.draft.requestLimits;
    if (!limits) return "Off";
    if (limits.enabled === false) return "Off (configured)";
    const cap =
      limits.maxBodyBytes !== undefined
        ? `${limits.maxBodyBytes} bytes`
        : limits.maxBodyMiB !== undefined
          ? `${limits.maxBodyMiB} MiB`
          : "model cap only";
    return `On · ${cap} · auto-compact ${limits.autoCompactPercent ?? REQUEST_LIMIT_DEFAULTS.autoCompactPercent}% · target ${limits.targetPercent ?? REQUEST_LIMIT_DEFAULTS.targetPercent}%`;
  }

  private queueSummary(): string {
    if (!this.draft.queueConfigured && !this.draft.queueEnabled) return "Off";
    if (!this.draft.queueEnabled) return "Off (configured)";
    if (this.draft.queueCoordinatorMode === "remote") {
      const route = this.draft.queueCoordinator?.routeId?.trim();
      return `On · remote coordinator${route ? ` · route ${route}` : ""}`;
    }
    return `On · ${this.draft.queueMaxConcurrent} active · ${this.draft.queueMaxQueueSize} queued · group ${this.draft.queueConcurrencyGroup.trim() || this.draft.id}`;
  }

  private queueDetailFor(profileId: string): string | undefined {
    const snapshot = this.queueSnapshot;
    if (!snapshot) return undefined;
    const group = snapshot.groups.find((item) => item.profileIds.includes(profileId));
    if (!group) return undefined;
    const parts = [`${group.activeCount}/${group.policy.maxConcurrent} active`, `${group.waitingCount} queued`];
    if (group.paused) parts.push("paused");
    if (group.cooldownRemainingMs > 0) parts.push("cooldown");
    return parts.join(" · ");
  }

  private startQueuePolling(): void {
    if (!this.options.operations.queueStatus) return;
    void this.pollQueueStatus();
    this.queuePollTimer = setInterval(() => {
      if (!this.closed) void this.pollQueueStatus();
    }, 2000);
    this.queuePollTimer.unref?.();
  }

  private async pollQueueStatus(): Promise<void> {
    if (this.queuePollBusy || this.closed || !this.options.operations.queueStatus) return;
    this.queuePollBusy = true;
    try {
      const snapshot = await this.options.operations.queueStatus();
      const fingerprint = snapshot
        ? JSON.stringify(
            snapshot.groups.map((group) => [
              group.id,
              group.profileIds,
              group.activeCount,
              group.waitingCount,
              group.policy.maxConcurrent,
              group.paused,
              group.cooldownRemainingMs > 0,
            ]),
          )
        : "";
      if (fingerprint !== this.queueSnapshotFingerprint) {
        this.queueSnapshot = snapshot;
        this.queueSnapshotFingerprint = fingerprint;
        if (!this.closed) this.options.tui.requestRender();
      }
    } catch {
      // Live status is best-effort; queue commands surface connectivity problems.
    } finally {
      this.queuePollBusy = false;
    }
  }

  private applyModelChanges(profileId: string, changes: ModelOverlayChanges): void {
    this.runBusy(
      "Saving model settings…",
      async () => this.options.operations.saveModelChanges(profileId, changes),
      (next) => {
        this.data = next;
        this.openModels(profileId);
      },
      (message) => this.modelOverlay?.showNotice(`Save failed: ${message}`),
    );
  }

  private validatedDraft(): EndpointProfile {
    const profile = profileFromEndpointDraft(this.draft);
    const collision = this.data.config.profiles[profile.id];
    if (collision && profile.id !== this.draft.originalId) throw new Error(`Endpoint id ${profile.id} already exists`);
    return profile;
  }

  private runBusy<T>(message: string, operation: (signal: AbortSignal) => Promise<T>, onSuccess: (result: T) => void, onError?: (message: string) => void): void {
    if (this.activeAbort) return;
    const controller = new AbortController();
    this.activeAbort = controller;
    this.busyMessage = message;
    this.notice = undefined;
    this.options.tui.requestRender();
    operation(controller.signal)
      .then((result) => {
        if (!this.closed) onSuccess(result);
      })
      .catch((error) => {
        if (this.closed) return;
        if (!controller.signal.aborted && onError) {
          onError(error instanceof Error ? error.message : String(error));
          return;
        }
        this.notice = controller.signal.aborted
          ? { type: "warning", message: "Operation cancelled." }
          : { type: "error", message: error instanceof Error ? error.message : String(error) };
      })
      .finally(() => {
        if (this.activeAbort === controller) this.activeAbort = undefined;
        this.busyMessage = undefined;
        if (!this.closed) this.options.tui.requestRender();
      });
  }

  private visibleFormFields(): FormField[] {
    return FORM_FIELDS.filter((field) => {
      if (field === "preset") return this.formMode === "add";
      if (field === "discovered") return this.draft.discoveryMode === "endpoint";
      if (field === "modelsPath") return this.draft.discoveryMode === "endpoint";
      if (field === "modelsUrl") return this.draft.discoveryMode === "endpoint";
      if (field === "probe") return this.draft.discoveryMode === "endpoint";
      if (field === "reasoningProbe" || field === "reasoningEfforts") return supportsEffortPolicy(this.draft.api);
      if (field === "modelIds") return this.draft.discoveryMode === "manual";
      return true;
    });
  }

  private formOptionRows(): string[] {
    if (this.formSubView === "preset") return ["Custom", ...ENDPOINT_PRESETS.map((preset) => preset.label)];
    if (this.formSubView === "protocol") return [...this.data.runtimeApis, "custom…"];
    if (this.formSubView === "auth") return AUTH_MODES.map((mode) => AUTH_MODE_LABELS[mode]);
    if (this.formSubView === "queueStrategy") return ["fifo (first in, first out)", "round-robin (fair across sessions/PIDs)"];
    return ["Fetch from endpoint", "Manual model IDs"];
  }

  private displayFieldValue(field: FormField): string {
    if (field === "preset") return this.appliedPreset ?? "Custom";
    if (field === "name") return this.draft.name;
    if (field === "id") return this.draft.id;
    if (field === "api") return this.draft.api ?? "<required>";
    if (field === "baseUrl") return this.draft.baseUrl;
    if (field === "auth") return authDisplay(this.draft);
    if (field === "discovery") return this.draft.discoveryMode === "endpoint" ? "Fetch from endpoint" : "Manual model IDs";
    if (field === "discovered") {
      if (this.hasValidConnectionResult()) {
        const count = this.connectionResult!.models.length;
        return `${count} discovered · enter preview`;
      }
      return "Not tested · enter or ctrl+t";
    }
    if (field === "modelsPath") return this.draft.modelsPath;
    if (field === "modelsUrl") return this.draft.modelsUrl || "(Base URL + path)";
    if (field === "probe") return this.draft.probe ? "Yes" : "No";
    if (field === "reasoningProbe") return this.draft.reasoningProbe ? "Yes" : "No";
    if (field === "reasoningEfforts") return this.draft.reasoningEfforts || "(probe / canonical)";
    if (field === "defaultContextWindow") return this.draft.defaultContextWindow || "(source metadata)";
    if (field === "defaultMaxTokens") return this.draft.defaultMaxTokens || "(source metadata)";
    if (field === "modelIds") return this.draft.modelIds || "<required>";
    if (field === "headers") return `${Object.keys(safeParseHeaders(this.draft.headersJson)).length} configured`;
    if (field === "queue") return this.queueSummary();
    if (field === "limits") return this.limitsSummary();
    if (field === "retry") return this.retryFieldSummary();
    if (field === "fallback") return this.fallbackSummary();
    return this.draft.enabled ? "Yes" : "No";
  }

  private editableFieldValue(field: FormField): string {
    if (field === "name") return this.draft.name;
    if (field === "id") return this.draft.id;
    if (field === "api") return this.draft.api ?? "";
    if (field === "baseUrl") return this.draft.baseUrl;
    if (field === "modelsPath") return this.draft.modelsPath;
    if (field === "modelsUrl") return this.draft.modelsUrl;
    if (field === "reasoningEfforts") return this.draft.reasoningEfforts;
    if (field === "defaultContextWindow") return this.draft.defaultContextWindow;
    if (field === "defaultMaxTokens") return this.draft.defaultMaxTokens;
    if (field === "modelIds") return this.draft.modelIds;
    if (field === "headers") return this.draft.headersJson;
    if (field === "auth") return this.draft.authValue;
    throw new Error(`Field ${field} is not editable as text`);
  }

  private markConnectionStale(field: FormField | undefined): void {
    if (!field || !["api", "baseUrl", "auth", "discovery", "modelsPath", "modelsUrl", "probe", "modelIds", "headers"].includes(field)) return;
    this.connectionFingerprint = undefined;
    this.connectionResult = undefined;
  }

  private currentConnectionFingerprint(): string {
    return JSON.stringify({
      api: this.draft.api,
      baseUrl: this.draft.baseUrl,
      authMode: this.draft.authMode,
      authValue: this.draft.authValue,
      discoveryMode: this.draft.discoveryMode,
      modelsPath: this.draft.modelsPath,
      modelsUrl: this.draft.modelsUrl,
      probe: this.draft.probe,
      reasoningProbe: this.draft.reasoningProbe,
      reasoningEfforts: this.draft.reasoningEfforts,
      modelIds: this.draft.modelIds,
      headersJson: this.draft.headersJson,
    });
  }

  private requireModelOverlay(): ModelManagerOverlay {
    if (!this.modelOverlay) throw new Error("Model view is missing its overlay");
    return this.modelOverlay;
  }

  private theme(): OverlayTheme {
    return this.options.theme ?? plainOverlayTheme;
  }

  /** Prompt plumbing for operations that need a question while this screen owns the input. */
  private prompts(): ManagerPrompts {
    return {
      confirm: async (title, message) => (await this.askPrompt("confirm", title, message, undefined, { defaultYes: false })) === true,
      input: async (title, initial) => {
        const answer = await this.askPrompt("input", title, "", initial);
        return typeof answer === "string" ? answer : undefined;
      },
    };
  }

  private askPrompt(
    kind: "confirm" | "input",
    title: string,
    message: string,
    initial?: string,
    options: { defaultYes?: boolean } = {},
  ): Promise<boolean | string | undefined> {
    // A prompt already up is never silently dropped: the older question is
    // declined first, so its caller cannot be left awaiting forever.
    this.settlePrompt("superseded");
    const input = new Input();
    // The prompt owns the keyboard while it is up, so its input renders live.
    input.focused = true;
    if (initial !== undefined) {
      input.setValue(initial);
      input.handleInput("\x1b[F"); // cursor at the end, like ctx.ui.input prefills
    }
    return new Promise((resolve) => {
      this.prompt = { kind, title, message, input, yesSelected: options.defaultYes ?? kind !== "confirm", resolve };
      this.options.tui.requestRender();
    });
  }

  private settlePrompt(value: boolean | string | undefined | "superseded"): void {
    const prompt = this.prompt;
    if (!prompt) return;
    this.prompt = undefined;
    // A superseded question answers "no"/"cancel"; anything else would let a
    // caller act on an answer the user never gave.
    prompt.resolve(value === "superseded" ? (prompt.kind === "confirm" ? false : undefined) : value);
    if (value !== "superseded") this.options.tui.requestRender();
  }

  private handlePromptInput(data: string): void {
    const prompt = this.prompt;
    if (!prompt) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.settlePrompt(prompt.kind === "confirm" ? false : undefined);
      return;
    }
    if (prompt.kind === "input") {
      prompt.input.focused = this.focused;
      if (isConfirm(data)) {
        this.settlePrompt(prompt.input.getValue().trim());
        return;
      }
      prompt.input.handleInput(data);
      return;
    }
    if (isUp(data) || isDown(data) || data === "j" || data === "k" || data === "\t") {
      prompt.yesSelected = !prompt.yesSelected;
      return;
    }
    if (data === "y" || data === "Y") return this.settlePrompt(true);
    if (data === "n" || data === "N") return this.settlePrompt(false);
    if (isConfirm(data)) this.settlePrompt(prompt.yesSelected);
  }

  private renderPrompt(width: number): string[] {
    const t = this.theme();
    const prompt = this.prompt!;
    const lines: string[] = [padLine(t.bold(prompt.title), width), padLine("", width)];
    if (prompt.message) lines.push(...noticeLines(prompt.message, width, (text) => text));
    lines.push(padLine("", width));
    let selectedLine = -1;
    if (prompt.kind === "confirm") {
      const yes = prompt.yesSelected;
      lines.push(padLine(`${yes ? t.accent("→ ") : "  "}${yes ? t.accent("Yes") : "Yes"}`, width));
      if (yes) selectedLine = lines.length - 1;
      lines.push(padLine(`${yes ? "  " : t.accent("→ ")}${yes ? "No" : t.accent("No")}`, width));
      if (!yes) selectedLine = lines.length - 1;
      lines.push(padLine("", width));
      lines.push(padLine(t.dim("↑↓ navigate · enter select · y/n · esc cancel"), width));
    } else {
      prompt.input.focused = true;
      const typed = prompt.input.render(Math.max(10, width - 8))[0] ?? "";
      lines.push(padLine(` ${typed}`, width));
      selectedLine = lines.length - 1;
      lines.push(padLine("", width));
      lines.push(padLine(t.dim("enter apply · esc cancel"), width));
    }
    return [
      boxTop(width, t),
      ...lines.map((line, index) => frameLine(line, width, t, index === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settlePrompt(false); // never leave an operation awaiting an answer
    this.activeAbort?.abort();
    this.options.done();
  }
}

function describeAuth(apiKey?: string): { mode: EndpointAuthMode; value: string } {
  if (apiKey === undefined) return { mode: "none", value: "" };
  if (apiKey.startsWith("$")) return { mode: "environment", value: apiKey.replace(/^\$\{?/, "").replace(/\}?$/, "") };
  if (apiKey.startsWith("!")) return { mode: "command", value: apiKey.slice(1) };
  return { mode: "literal", value: apiKey };
}

function authValue(mode: EndpointAuthMode, value: string): string | undefined {
  const trimmed = value.trim();
  if (mode === "none") return undefined;
  if (!trimmed) throw new Error(`Authentication (${AUTH_MODE_LABELS[mode]}) requires a value`);
  if (mode === "environment") {
    const varName = trimmed.replace(/^\$+/, "");
    // Refuse only what is recognizably a pasted key — the mistake this field
    // invites. Unusual-but-real variable names still resolve at runtime
    // (process.env is not limited to shell identifiers), so they are allowed.
    if (looksLikeApiKey(varName)) {
      throw new Error(
        "Authentication (Environment variable) needs a variable name such as OPENAI_API_KEY, but this looks like the key itself. Switch Authentication to API key to paste the key.",
      );
    }
    return `$${varName}`;
  }
  if (mode === "command") return `!${trimmed.replace(/^!+/, "")}`;
  return trimmed;
}

/** Heuristic for "this is a credential, not an identifier": prefixes vendors use, or long opaque tokens. */
function looksLikeApiKey(value: string): boolean {
  if (/^(?:sk|pk|rk|r8|xai|gsk|hf)[-_]/i.test(value)) return true;
  return value.length > 32 && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}

/** A pasted key saved in the wrong mode is a key, not a variable: move it to API key instead of dropping it. */
function carryAuthValue(mode: EndpointAuthMode, previousMode: EndpointAuthMode, previousValue: string): string {
  const value = previousValue.trim();
  if (!value) return "";
  const looksLikeKeyInEnvMode = previousMode === "environment" && looksLikeApiKey(value.replace(/^\$+/, ""));
  return mode === "literal" && looksLikeKeyInEnvMode ? value.replace(/^\$+/, "") : "";
}

function authDisplay(draft: EndpointDraft): string {
  if (draft.authMode === "none") return "None";
  if (draft.authMode === "environment") {
    const varName = draft.authValue.replace(/^\$+/, "");
    if (!varName) return "Environment · <required>";
    if (looksLikeApiKey(varName)) return "⚠ Environment · looks like a key, not a variable · use API key";
    return `Environment · $${varName}`;
  }
  if (draft.authMode === "command") return draft.authValue ? "Shell command · configured" : "Shell command · <required>";
  return draft.authValue ? "API key · configured" : "API key · <required>";
}

function parseHeaders(value: string): Record<string, string> | undefined {
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Custom headers must be a JSON object");
  const headers: Record<string, string> = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item !== "string" || !item.trim()) throw new Error(`Header ${key} must be a non-empty string`);
    headers[key] = item;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function safeParseHeaders(value: string): Record<string, string> {
  try {
    return parseHeaders(value) ?? {};
  } catch {
    return {};
  }
}

function parseModelIds(value: string): string[] {
  const ids = value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
  return [...new Set(ids)];
}

/** Display text for a provider-wide limit default stored on the profile wildcard override. */
function defaultLimitText(profile: EndpointProfile, field: "contextWindow" | "maxTokens"): string {
  const value = profile.modelOverrides?.[MODEL_OVERRIDE_WILDCARD]?.[field];
  return typeof value === "number" ? String(value) : "";
}

/**
 * Fold the form's provider-wide limit defaults into the profile "*" override.
 * Every other wildcard key (inputLimits, cost, …) is preserved; an empty field
 * removes just that limit so the generated models fall back to source metadata.
 */
function withDefaultModelLimits(
  overrides: EndpointProfile["modelOverrides"],
  contextWindowRaw: string,
  maxTokensRaw: string,
): EndpointProfile["modelOverrides"] {
  const contextWindow = parseDefaultLimit(contextWindowRaw, "Default context window");
  const maxTokens = parseDefaultLimit(maxTokensRaw, "Default max output tokens");
  const next = overrides ? (structuredClone(overrides) as Record<string, Record<string, unknown>>) : {};
  const wildcard = { ...(next[MODEL_OVERRIDE_WILDCARD] ?? {}) };
  if (contextWindow === undefined) delete wildcard.contextWindow;
  else wildcard.contextWindow = contextWindow;
  if (maxTokens === undefined) delete wildcard.maxTokens;
  else wildcard.maxTokens = maxTokens;
  if (Object.keys(wildcard).length === 0) delete next[MODEL_OVERRIDE_WILDCARD];
  else next[MODEL_OVERRIDE_WILDCARD] = wildcard;
  return Object.keys(next).length > 0 ? (next as EndpointProfile["modelOverrides"]) : undefined;
}

function parseDefaultLimit(raw: string, label: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer.`);
  return parsed;
}

function manualDiscovery(profile: EndpointProfile): EndpointDiscoveryResult {
  return {
    models: (profile.discovery.modelIds ?? []).map((id) => ({ id, available: true })),
    warnings: [],
  };
}

function compactEndpoint(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return baseUrl;
  }
}


function remoteCoordinatorTransportIssue(draft: EndpointDraft): string | undefined {
  if (draft.queueCoordinatorMode !== "remote" || !draft.api) return undefined;
  const mode = queueTransportMode(draft.api);
  if (mode === "proxy") return undefined;
  if (!mode) return queueTransportDiagnostic(draft.api) ?? `Endpoint api "${draft.api}" is not a supported queue transport.`;
  return `Endpoint api "${draft.api}" uses lease mode and cannot run through a remote coordinator. Pick a fetch-injectable proxy API or switch Remote Coordinator to Local.`;
}

function queueTransportIssue(draft: EndpointDraft): string | undefined {
  if (!draft.queueEnabled || !draft.api) return undefined;
  const unsupported = queueTransportDiagnostic(draft.api);
  if (unsupported) return unsupported;
  if (draft.queueCoordinatorMode === "remote" && queueTransportMode(draft.api) !== "proxy") {
    return remoteCoordinatorTransportIssue(draft);
  }
  return undefined;
}

function isQueueServerManagedField(field: QueueField, remote: boolean): boolean {
  return remote && QUEUE_REMOTE_SERVER_MANAGED.includes(field);
}

function safeCoordinatorUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "(invalid URL)";
  }
}

function coordinatorSummary(draft: EndpointDraft): string {
  if (draft.queueCoordinatorMode !== "remote") return "Local scheduler";
  const coordinator = draft.queueCoordinator;
  const url = coordinator?.url ? safeCoordinatorUrl(coordinator.url) : "";
  const route = coordinator?.routeId?.trim();
  const state = draft.queueEnabled ? "" : " · inactive: queue disabled";
  return `Remote · ${url || "URL required"} · ${route ? `route ${route}` : "incomplete"}${state}`;
}

function coordinatorFieldLabel(field: CoordinatorField): string {
  const labels: Record<CoordinatorField, string> = {
    mode: "Mode",
    url: "Coordinator URL",
    routeId: "Route ID",
    token: "Client token",
    caFile: "CA file",
  };
  return labels[field];
}

function coordinatorFieldDescription(field: CoordinatorField): string {
  const descriptions: Record<CoordinatorField, string> = {
    mode: "Local uses the shared daemon scheduler. Remote routes requests through the coordinator-owned proxy.",
    url: "Coordinator base https URL; loopback http is allowed for local testing. Credentials go in the token, not the URL.",
    routeId: "Coordinator-defined route id this endpoint maps to (1-64 letters, digits, dot, underscore or dash).",
    token: "Blank keeps the stored token. Supports $VAR / !command references; the stored value is masked and never displayed.",
    caFile: "Optional PEM CA file for a private or self-signed TLS certificate. Blank uses the system trust store.",
  };
  return descriptions[field];
}

function displayCoordinatorValue(draft: EndpointDraft, field: CoordinatorField): string {
  const coordinator = draft.queueCoordinator;
  switch (field) {
    case "mode":
      return draft.queueCoordinatorMode === "remote" ? "Remote" : "Local";
    case "url":
      return coordinator?.url ? safeCoordinatorUrl(coordinator.url) : "<required>";
    case "routeId":
      return coordinator?.routeId?.trim() || "<required>";
    case "token":
      return coordinator?.token ? "Configured · hidden" : "<required>";
    case "caFile":
      return coordinator?.caFile || "System trust store";
  }
}

function editableCoordinatorValue(draft: EndpointDraft, field: CoordinatorField): string {
  const coordinator = draft.queueCoordinator;
  switch (field) {
    case "url":
      return coordinator?.url ?? "";
    case "routeId":
      return coordinator?.routeId ?? "";
    case "caFile":
      return coordinator?.caFile ?? "";
    default:
      return "";
  }
}

function sectionTitleForField(field: FormField): string {
  return FORM_SECTIONS.find((section) => section.fields.includes(field))?.title ?? "Connection";
}

function queueFieldLabel(field: QueueField): string {
  const labels: Record<QueueField, string> = {
    enabled: "Enable queue",
    maxConcurrent: "Max concurrent",
    maxQueueSize: "Max pending queue",
    queueTimeoutMs: "Queue timeout ms",
    strategy: "Strategy",
    concurrencyGroup: "Concurrency group",
    retryOnBusy: "Retry on busy/error",
    maxRetries: "Max retries",
    retryDelayMs: "Retry delay ms",
    coordinator: "Remote Coordinator",
  };
  return labels[field];
}

function queueFieldDescription(field: QueueField): string {
  const descriptions: Record<QueueField, string> = {
    enabled: "Route inference through the shared loopback scheduler. Off keeps the exact legacy behavior.",
    maxConcurrent: "Total active inference requests allowed across every Pi process in this group. Baudwell: 1.",
    maxQueueSize: "Maximum pending requests waiting locally. 0 rejects immediately when all slots are busy.",
    queueTimeoutMs: "Maximum total local wait across retries before returning a timeout without forwarding. Default 600000 (10m).",
    strategy: "Scheduling strategy. FIFO serves arrivals in order; round-robin gives each session or client PID a turn while keeping FIFO inside each lane.",
    concurrencyGroup: "Endpoints sharing this name share one active-request budget. Blank uses the endpoint ID. Never put an API key here.",
    retryOnBusy: "Retry pre-output failures with bounded attempts and jitter: transient 429 rate limits, capacity busy and interrupted-stream errors inside 200 SSE responses, and connection failures. Quota/billing/auth errors are never retried.",
    maxRetries: "Maximum retries per request (HTTP 429 and pre-output in-stream capacity or interrupted-stream errors). 0 disables automatic retrying.",
    retryDelayMs: "Base retry delay for exponential backoff. Provider Retry-After headers win when present.",
    coordinator: "Remote coordinator-owned proxy for cross-machine concurrency limits. Default is the local scheduler. Enter to edit.",
  };
  return descriptions[field];
}

function displayQueueValue(draft: EndpointDraft, field: QueueField): string {
  switch (field) {
    case "enabled":
      return draft.queueEnabled ? "Yes" : "No";
    case "maxConcurrent":
      return draft.queueMaxConcurrent;
    case "maxQueueSize":
      return draft.queueMaxQueueSize;
    case "queueTimeoutMs":
      return draft.queueTimeoutMs;
    case "strategy":
      return draft.queueStrategy || "fifo";
    case "concurrencyGroup":
      return draft.queueConcurrencyGroup.trim() || `(endpoint id: ${draft.id || "unset"})`;
    case "retryOnBusy":
      return draft.queueRetryOnBusy ? "Yes" : "No";
    case "maxRetries":
      return draft.queueMaxRetries;
    case "retryDelayMs":
      return draft.queueRetryDelayMs;
    case "coordinator":
      return coordinatorSummary(draft);
  }
}

function editableQueueValue(draft: EndpointDraft, field: QueueField): string {
  switch (field) {
    case "maxConcurrent":
      return draft.queueMaxConcurrent;
    case "maxQueueSize":
      return draft.queueMaxQueueSize;
    case "queueTimeoutMs":
      return draft.queueTimeoutMs;
    case "concurrencyGroup":
      return draft.queueConcurrencyGroup;
    case "maxRetries":
      return draft.queueMaxRetries;
    case "retryDelayMs":
      return draft.queueRetryDelayMs;
    default:
      return "";
  }
}

function retryFieldLabel(field: RetryField): string {
  const labels: Record<RetryField, string> = {
    enabled: "Enable retry",
    maxRetries: "Max retries",
    baseDelayMs: "Base delay ms",
  };
  return labels[field];
}

function retryFieldDescription(field: RetryField): string {
  const descriptions: Record<RetryField, string> = {
    enabled: "Retry transient pre-output provider failures on the same endpoint, including 429 rate limits, capacity busy and interrupted responses. Queue-enabled profiles keep the scheduler's retry budget plus the queued in-stream retry budget.",
    maxRetries: "Same-provider retries after the first failed attempt. 0 disables retrying; maximum 10.",
    baseDelayMs: "First backoff delay in milliseconds, doubled per retry with slight jitter. 0-60000.",
  };
  return descriptions[field];
}

function displayRetryValue(draft: EndpointDraft, field: RetryField): string {
  const retry = resolveEndpointRetryConfig({ retry: draft.retry });
  switch (field) {
    case "enabled":
      return draft.retry ? (retry.enabled ? "Yes" : "No") : "Yes (default)";
    case "maxRetries":
      return String(retry.maxRetries);
    case "baseDelayMs":
      return `${retry.baseDelayMs} ms`;
  }
}

function editableRetryValue(draft: EndpointDraft, field: RetryField): string {
  const retry = resolveEndpointRetryConfig({ retry: draft.retry });
  switch (field) {
    case "maxRetries":
      return String(retry.maxRetries);
    case "baseDelayMs":
      return String(retry.baseDelayMs);
    default:
      return "";
  }
}

function limitsFieldLabel(field: RequestLimitsField): string {
  const labels: Record<RequestLimitsField, string> = {
    enabled: "Enable limits",
    maxBodyMiB: "Body cap (MiB)",
    warningPercent: "Warning at %",
    autoCompactPercent: "Auto-compact at %",
    targetPercent: "Compaction target %",
    autoCompact: "Auto-compact",
    maxCompactionAttempts: "Max attempts",
    showNotifications: "Notifications",
  };
  return labels[field];
}

function limitsFieldDescription(field: RequestLimitsField): string {
  const descriptions: Record<RequestLimitsField, string> = {
    enabled: "Enforce the lower of this profile cap and a model's inputLimits.maxRequestBytes. Off disables the byte guard.",
    maxBodyMiB: "Binary MiB cap on the serialized provider request. Blank or none falls back to the model cap when present.",
    warningPercent: "Usage percentage that emits the first size warning.",
    autoCompactPercent: "Estimated next-request percentage that triggers proactive byte-aware compaction.",
    targetPercent: "Percentage of the cap compaction should leave behind. Must stay below auto-compact.",
    autoCompact: "Allow bounded automatic compaction when the byte threshold is crossed.",
    maxCompactionAttempts: "Consecutive automatic byte-compaction attempts allowed per session and model.",
    showNotifications: "Show warning, compaction and blocked notifications in Pi.",
  };
  return descriptions[field];
}

function displayLimitsValue(draft: EndpointDraft, field: RequestLimitsField): string {
  const limits = draft.requestLimits;
  switch (field) {
    case "enabled":
      return limits ? (limits.enabled === false ? "No" : "Yes") : "No (not configured)";
    case "maxBodyMiB": {
      if (limits?.maxBodyBytes !== undefined) return `${limits.maxBodyBytes} bytes`;
      if (limits?.maxBodyMiB !== undefined) return `${limits.maxBodyMiB} MiB`;
      return "(model cap)";
    }
    case "warningPercent":
      return `${limits?.warningPercent ?? REQUEST_LIMIT_DEFAULTS.warningPercent}%`;
    case "autoCompactPercent":
      return `${limits?.autoCompactPercent ?? REQUEST_LIMIT_DEFAULTS.autoCompactPercent}%`;
    case "targetPercent":
      return `${limits?.targetPercent ?? REQUEST_LIMIT_DEFAULTS.targetPercent}%`;
    case "autoCompact":
      return (limits?.autoCompact ?? REQUEST_LIMIT_DEFAULTS.autoCompact) ? "Yes" : "No";
    case "maxCompactionAttempts":
      return String(limits?.maxCompactionAttempts ?? REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts);
    case "showNotifications":
      return (limits?.showNotifications ?? REQUEST_LIMIT_DEFAULTS.showNotifications) ? "Yes" : "No";
  }
}

function editableLimitsValue(draft: EndpointDraft, field: RequestLimitsField): string {
  const limits = draft.requestLimits;
  switch (field) {
    case "maxBodyMiB":
      if (limits?.maxBodyMiB !== undefined) return String(limits.maxBodyMiB);
      if (limits?.maxBodyBytes !== undefined) return String(limits.maxBodyBytes / (1024 * 1024));
      return "";
    case "warningPercent":
      return String(limits?.warningPercent ?? REQUEST_LIMIT_DEFAULTS.warningPercent);
    case "autoCompactPercent":
      return String(limits?.autoCompactPercent ?? REQUEST_LIMIT_DEFAULTS.autoCompactPercent);
    case "targetPercent":
      return String(limits?.targetPercent ?? REQUEST_LIMIT_DEFAULTS.targetPercent);
    case "maxCompactionAttempts":
      return String(limits?.maxCompactionAttempts ?? REQUEST_LIMIT_DEFAULTS.maxCompactionAttempts);
    default:
      return "";
  }
}

function fieldLabel(field: FormField): string {
  const labels: Record<FormField, string> = {
    preset: "Preset",
    name: "Display name",
    id: "Endpoint ID",
    api: "API protocol",
    baseUrl: "Base URL",
    auth: "Authentication",
    discovery: "Model discovery",
    discovered: "Discovered models",
    modelsPath: "Models path",
    modelsUrl: "Models URL",
    probe: "Path probing",
    reasoningProbe: "Reasoning probe",
    reasoningEfforts: "Reasoning efforts",
    defaultContextWindow: "Default context",
    defaultMaxTokens: "Default max output",
    modelIds: "Model IDs",
    headers: "Custom headers",
    queue: "Queue & Concurrency",
    limits: "Request Limits",
    retry: "Automatic Retry",
    fallback: "Provider Fallback",
    enabled: "Enabled",
  };
  return labels[field];
}

function fieldDescription(field: FormField): string {
  const descriptions: Record<FormField, string> = {
    preset: "Quick-fill common provider defaults (api, baseUrl, env auth, discovery). Confirm the API protocol after applying.",
    name: "Shown in Pi's model selector.",
    id: "Stable endpoint identifier. Must be unique.",
    api: "Required. Choose the wire protocol implemented by the endpoint.",
    baseUrl: "The endpoint root, usually including /v1 when required.",
    auth: "How the key is supplied: API key pastes it here, Environment variable reads $NAME, Shell command runs a command. None is valid for local and trusted network endpoints.",
    discovery: "Fetch /models or enter exact model IDs manually.",
    discovered: "After a connection test, preview discovered model IDs and apply an include-only selection.",
    modelsPath: "Path appended to Base URL during discovery.",
    modelsUrl: "Optional full discovery URL. Overrides Base URL + path when set (e.g. Ollama's http://host:11434/api/tags).",
    probe: "On 404/empty discovery, try /models, /v1/models, /api/tags, /api/models at the origin.",
    reasoningProbe: "Probe the endpoint for accepted reasoning effort values on refresh (openai-completions / openai-responses).",
    reasoningEfforts: "Comma separated reasoning_effort values this endpoint accepts. Wins over probe results.",
    defaultContextWindow: "Context window in tokens applied to every model in this endpoint (profile wildcard override). Blank uses each model's source metadata; per-model overrides still win.",
    defaultMaxTokens: "Maximum output tokens applied to every model in this endpoint (profile wildcard override). Blank uses each model's source metadata; per-model overrides still win.",
    modelIds: "Comma or whitespace separated exact model IDs.",
    headers: "JSON object. Values may use literal, $ENV, or !command syntax.",
    queue: "Optional cross-process concurrency limit and request queue. Enter to edit.",
    limits: "Request-body byte cap, warning thresholds and byte-aware auto-compaction. Enter to edit.",
    retry: "Same-provider retries before output for connection resets, timeouts, 5xx, transient 429 rate limits, capacity busy and interrupted responses. Queue-enabled endpoints use the scheduler's retry policy plus the queued in-stream retry budget instead.",
    fallback: "Ordered cross-provider fallback targets used only before any output starts. Enter to edit.",
    enabled: "Disabled profiles remain configured but are not registered.",
  };
  return descriptions[field];
}

function optionTitle(view: FormSubView): string {
  if (view === "preset") return "Select endpoint preset";
  if (view === "protocol") return "Select API protocol";
  if (view === "auth") return "Select authentication";
  if (view === "discovery") return "Select model discovery";
  if (view === "queueStrategy") return "Select scheduling strategy";
  return "Endpoint fields";
}

function isSecretAuthMode(mode: EndpointAuthMode): boolean {
  return mode === "literal" || mode === "command";
}

function slugifyEndpointId(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function flowHintsLocal(hints: string[], width: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const hint of hints) {
    const candidate = current ? `${current} · ${hint}` : hint;
    if (current && visibleWidth(candidate) > width) {
      lines.push(current);
      current = hint;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function isUp(data: string): boolean {
  return matchesKey(data, Key.up) || data === "k";
}

function isDown(data: string): boolean {
  return matchesKey(data, Key.down) || data === "j";
}

function isConfirm(data: string): boolean {
  return matchesKey(data, Key.enter) || data === "\r" || data === "\n";
}

function canonicalFallbackTarget(catalog: FallbackProviderChoice[], target: { provider: string; model: string }): { provider: string; model: string } {
  // Mirror applyFallbacksToPrepared: exact physical provider id first, then logical profile id.
  for (const provider of catalog) {
    for (const model of provider.models) {
      if (model.provider === target.provider && model.model === target.model) return { provider: model.provider, model: model.model };
    }
  }
  for (const provider of catalog) {
    if (provider.logicalId !== target.provider) continue;
    const model = provider.models.find((item) => item.model === target.model);
    if (model) return { provider: model.provider, model: model.model };
  }
  return { provider: target.provider, model: target.model };
}

function isPrintableInput(data: string): boolean {
  if (!data || data.startsWith("\x1b")) return false;
  for (const char of data) {
    if (char < " " || char === "\x7f") return false;
  }
  return true;
}

function clampIndex(index: number, total: number): number {
  return Math.max(0, Math.min(index, Math.max(0, total - 1)));
}

/** First available cached model, falling back to the first entry. */
function firstUsableModelId(cached: { models: Record<string, { available: boolean }> }): string | undefined {
  for (const [id, model] of Object.entries(cached.models)) {
    if (model.available) return id;
  }
  return Object.keys(cached.models)[0];
}

function visibleWindow(total: number, selected: number, maxRows: number): { start: number; end: number } {
  if (total <= 0) return { start: 0, end: 0 };
  const start = Math.max(0, Math.min(selected - Math.floor(maxRows / 2), Math.max(0, total - maxRows)));
  return { start, end: Math.min(total, start + maxRows) };
}

function padLine(content: string, width: number): string {
  // width - 4: frameLine wraps these lines in "│ " and " ", so the content
  // area must leave one space of padding inside each border.
  const inner = Math.max(0, width - 4);
  const clipped = truncateToWidth(content.replace(/[\r\n]+/g, " "), inner);
  return ` ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} `;
}

function fitCell(value: string, width: number): string {
  const clipped = truncateToWidth(value, width);
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function titleWithHint(title: string, hint: string, width: number): string {
  const gap = width - visibleWidth(title) - visibleWidth(hint);
  return gap >= 2 ? `${title}${" ".repeat(gap)}${hint}` : `${title}  ${hint}`;
}

function noticeColor(t: OverlayTheme, type: "info" | "warning" | "error"): (text: string) => string {
  if (type === "error") return t.error;
  if (type === "warning") return t.warning;
  return t.muted;
}
