import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { OverlayOptions } from "@earendil-works/pi-tui";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { normalizeProfile } from "./config.js";
import { buildDoctorReport, staleReminderDays } from "./doctor.js";
import { generateModelsConfig } from "./generator.js";
import {
  ensureConfigDir,
  ensureCustomOverrideFile,
  ensureManagedConfig,
  getConfigPaths,
  loadCache,
  loadManagedConfig,
  loadModelsConfig,
  loadState,
  removeProfileFromCache,
  removeProfileFromGenerated,
  writeCache,
  writeGeneratedConfig,
  writeManagedConfig,
  writeModelsConfig,
} from "./io.js";
import { mergeModelsConfig } from "./merge.js";
import { fetchModelsDevCatalogCached } from "./models-dev.js";
import { discoverEndpointModels, probeReasoningEfforts, refreshProfileCache, resolveApiKey, resolveProfileBaseUrl } from "./refresh.js";
import { migrateLegacyReasoningCache, supportsEffortPolicy } from "./reasoning.js";
import { filterRuntimeProviderModels, getRuntimeCapabilities } from "./runtime.js";
import { confirmAndTestProfileModel } from "./test-message.js";
import { maskEffectiveConfig, maskSecret } from "./redact.js";
import { runEndpointsSettings, showEndpointsStatus } from "./settings.js";
import { runQueueCommand, queueSubcommands } from "./queue-commands.js";
import { attachQueueToProvider, clearQueueRuntimeForProvider, createDirectStreamSimple, createQueuedFetchForProfile, createQueuedStreamSimpleForProfile, getQueueRegistrationDiagnostics, getQueueRuntimeForProvider } from "./queue-runtime.js";
import { configureRequestLimitRuntime, getRequestLimitStats, resolveProfileIdForProvider, wrapStreamSimpleWithRequestLimits } from "./request-limits-runtime.js";
import { MIB, formatBytes, normalizeRequestLimitsConfig, resolveRequestLimits } from "./request-limits.js";
import { createFallbackStreamSimple, type FallbackTargetStream } from "./fallback.js";
import { createRetryingStreamSimple } from "./retry.js";
import { resolveEndpointRetryConfig } from "./retry-config.js";
import { registerProviderStreamSimple, unregisterProviderStreamSimple, type ProviderStreamSimple } from "./provider-stream-dispatch.js";
import { derivedProviderId, expandQueuedProviderRegistrations, type PhysicalProviderRegistration } from "./provider-registrations.js";
import { queueTransportMode, resolveEndpointQueueConfig } from "./queue-config.js";
import { SchedulerRuntime } from "./scheduler/client.js";
import { getLiveDaemonState, getSchedulerPaths, readDaemonState } from "./scheduler/state.js";
import { DEFAULT_SCHEDULER_IDLE_MS } from "./scheduler/protocol.js";
import { EndpointManagerSessionOverlay } from "./endpoint-manager.js";
import {
  DoctorReportOverlay,
  overlayThemeFromPi,
  ReadOnlyTextOverlay,
  type ModelOverlayChanges,
} from "./tui.js";
import type { DiscoveryCache, DoctorIssue, EndpointDiscoveryResult, FileLoadResult, ManagedConfig, ModelConfig, ModelsConfig, EndpointManagerData, EndpointManagerOperations, EndpointProfile, ProviderConfig as LocalProviderConfig, TestMessageResult } from "./types.js";

interface LoadedState {
  managed: FileLoadResult<ManagedConfig>;
  cache: FileLoadResult<DiscoveryCache>;
  generated: FileLoadResult<ModelsConfig>;
  custom: FileLoadResult<ModelsConfig>;
  issues: DoctorIssue[];
  staleProfileReminderCount: number;
}

/**
 * Expand a $ENV / !command baseUrl reference in a provider config before
 * registration. Config files keep the raw reference (no resolved secrets on
 * disk); only the runtime registration sees the resolved value. Plain URLs
 * pass through untouched.
 */
async function resolveProviderBaseUrl(providerId: string, config: ProviderConfig): Promise<ProviderConfig> {
  if (typeof config.baseUrl !== "string") return config;
  return { ...config, baseUrl: await resolveProfileBaseUrl({ id: providerId, baseUrl: config.baseUrl }) };
}

interface RegisteredProviderState {
  ids: Set<string>;
  byProfile: Map<string, string[]>;
}

const registeredProviderState: RegisteredProviderState = { ids: new Set(), byProfile: new Map() };

function unregisterProfileProviders(pi: ExtensionAPI, profileId: string): void {
  const tracked = registeredProviderState.byProfile.get(profileId) ?? [];
  for (const providerId of new Set([profileId, ...tracked])) {
    pi.unregisterProvider(providerId);
    clearQueueRuntimeForProvider(providerId);
    unregisterProviderStreamSimple(providerId);
    registeredProviderState.ids.delete(providerId);
  }
  registeredProviderState.byProfile.delete(profileId);
}

type FallbackPreparedProvider = {
  registration: PhysicalProviderRegistration;
  config: ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: unknown) => unknown };
};

async function applyFallbacksToPrepared(input: {
  prepared: FallbackPreparedProvider[];
  effective: ModelsConfig;
  managed: ManagedConfig | undefined;
}): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const byLogical = new Map<string, FallbackPreparedProvider[]>();
  for (const entry of input.prepared) {
    const list = byLogical.get(entry.registration.logicalProfileId) ?? [];
    list.push(entry);
    byLogical.set(entry.registration.logicalProfileId, list);
  }
  const baseStreams = new Map<string, FallbackPreparedProvider["config"]["streamSimple"]>();
  for (const entry of input.prepared) {
    const existing = entry.config.streamSimple;
    const api = entry.config.api ?? entry.registration.api;
    const stream = typeof existing === "function" ? existing : createDirectStreamSimple(api);
    if (stream) baseStreams.set(entry.registration.providerId, stream as FallbackPreparedProvider["config"]["streamSimple"]);
  }
  for (const [logicalId, entries] of byLogical) {
    const profile = input.managed?.profiles[logicalId];
    const fallback = profile?.fallback;
    if (!fallback?.enabled || fallback.targets.length === 0) continue;
    const targets: FallbackTargetStream[] = [];
    const seenLabels = new Set<string>();
    for (const spec of fallback.targets) {
      let record = input.prepared.find(
        (entry) => entry.registration.providerId === spec.provider && entry.config.models?.some((model) => model.id === spec.model),
      );
      if (!record) {
        record = input.prepared.find(
          (entry) => entry.registration.logicalProfileId === spec.provider && entry.config.models?.some((model) => model.id === spec.model),
        );
      }
      const modelConfig = record?.config.models?.find((model) => model.id === spec.model);
      const stream = record ? baseStreams.get(record.registration.providerId) : undefined;
      if (!record || !modelConfig || !stream) {
        issues.push({
          level: "warning",
          code: "fallback_target_missing",
          profileId: logicalId,
          message: `Endpoint ${logicalId}: fallback target ${spec.provider}/${spec.model} is not a registered provider model; target skipped.`,
        });
        continue;
      }
      const label = `${record.registration.providerId}/${spec.model}`;
      if (seenLabels.has(label)) continue;
      seenLabels.add(label);
      const targetProfile = input.managed?.profiles[record.registration.logicalProfileId] ?? record.registration.profile;
      const targetLogicalId = targetProfile?.id ?? record.registration.providerId;
      try {
        const rawKey = targetProfile?.apiKey ?? record.config.apiKey;
        const apiKey = (await resolveApiKey(rawKey, targetLogicalId)) ?? "unused";
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(targetProfile?.headers ?? record.config.headers ?? {})) {
          const resolvedValue = await resolveApiKey(value, targetLogicalId);
          if (resolvedValue === undefined) throw new Error(`header ${key} has no value`);
          headers[key] = resolvedValue;
        }
        const api = modelConfig.api ?? record.config.api ?? targetProfile?.api ?? "";
        const baseUrl = record.config.baseUrl ?? targetProfile?.baseUrl ?? "";
        const targetModel = {
          ...modelConfig,
          name: modelConfig.name ?? modelConfig.id,
          api,
          provider: record.registration.providerId,
          baseUrl,
        } as unknown as Model<Api>;
        const resolveTargetAuth = async () => {
          const currentRawKey = targetProfile?.apiKey ?? record.config.apiKey;
          const currentKey = (await resolveApiKey(currentRawKey, targetLogicalId)) ?? "unused";
          const currentHeaders: Record<string, string> = {};
          for (const [key, value] of Object.entries(targetProfile?.headers ?? record.config.headers ?? {})) {
            const resolvedValue = await resolveApiKey(value, targetLogicalId);
            if (resolvedValue === undefined) throw new Error(`header ${key} has no value`);
            currentHeaders[key] = resolvedValue;
          }
          return {
            apiKey: currentKey,
            ...(Object.keys(currentHeaders).length > 0 ? { headers: currentHeaders } : {}),
          };
        };
        targets.push({
          label,
          model: targetModel,
          streamSimple: stream as never,
          apiKey,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          resolveAuth: resolveTargetAuth,
        });
      } catch (error) {
        issues.push({
          level: "warning",
          code: "fallback_target_unresolved",
          profileId: logicalId,
          message: `Endpoint ${logicalId}: fallback target ${spec.provider}/${spec.model} could not resolve its credentials (${error instanceof Error ? error.message : String(error)}); target skipped.`,
        });
      }
    }
    if (targets.length === 0) continue;
    for (const entry of entries) {
      const primaryStream = baseStreams.get(entry.registration.providerId);
      if (!primaryStream) continue;
      entry.config.streamSimple = createFallbackStreamSimple({
        primaryLabel: `${entry.registration.providerId}`,
        primaryStream: primaryStream as never,
        targets,
      }) as never;
    }
  }
  return issues;
}


/** Whether a provider config/profile needs the request-body guard wrapper. */
function providerHasRequestLimit(
  profile: EndpointProfile | undefined,
  config: ProviderConfig & { streamSimple?: unknown },
): boolean {
  if (profile?.requestLimits !== undefined && profile.requestLimits.enabled !== false) return true;
  if (profile?.requestLimits !== undefined && profile.requestLimits.enabled === false) return false;
  return (config.models ?? []).some((model) => {
    const limit = (model as { inputLimits?: { maxRequestBytes?: number } }).inputLimits?.maxRequestBytes;
    return typeof limit === "number" && Number.isFinite(limit) && limit > 0;
  });
}

async function applyProviderRegistrations(input: {
  pi: ExtensionAPI;
  effective: ModelsConfig;
  managed: ManagedConfig | undefined;
  idleTimeoutMs: number;
  schedulerPaths: ReturnType<typeof getSchedulerPaths>;
}): Promise<{ issues: DoctorIssue[]; registeredIds: Set<string> }> {
  configureRequestLimitRuntime(input.managed);
  const expanded = expandQueuedProviderRegistrations(input.effective, input.managed);
  const issues: DoctorIssue[] = [...expanded.issues];
  const groups = new Map<string, PhysicalProviderRegistration[]>();
  for (const registration of expanded.registrations) {
    const list = groups.get(registration.logicalProfileId) ?? [];
    list.push(registration);
    groups.set(registration.logicalProfileId, list);
  }
  type PreparedProvider = {
    registration: PhysicalProviderRegistration;
    config: ProviderConfig & { streamSimple?: (model: Model<Api>, context: never, options?: unknown) => unknown };
  };
  const prepared: PreparedProvider[] = [];
  const byProfile = new Map<string, string[]>();
  for (const [logicalProfileId, registrations] of groups) {
    const pending: PreparedProvider[] = [];
    let failed = false;
    for (const registration of registrations) {
      const resolved = await resolveProviderBaseUrl(registration.providerId, registration.providerConfig as ProviderConfig);
      const queued = await attachQueueToProvider({
        providerId: registration.providerId,
        profile: registration.profile,
        providerConfig: resolved as unknown as LocalProviderConfig,
        paths: input.schedulerPaths,
        idleTimeoutMs: input.idleTimeoutMs,
      });
      issues.push(...queued.diagnostics);
      if (queued.diagnostics.some((issue) => issue.level === "error")) failed = true;
      pending.push({ registration, config: queued.config as PreparedProvider["config"] });
    }
    if (failed) {
      for (const entry of pending) {
        clearQueueRuntimeForProvider(entry.registration.providerId);
        unregisterProviderStreamSimple(entry.registration.providerId);
        input.pi.unregisterProvider(entry.registration.providerId);
      }
      continue;
    }
    prepared.push(...pending);
    byProfile.set(logicalProfileId, registrations.map((registration) => registration.providerId));
  }
  // Wrap each physical transport before fallbacks are composed, so a capped
  // primary or fallback target enforces its own profile/model limit and an
  // uncapped peer does not inherit another provider's cap.
  for (const entry of prepared) {
    const logicalProfile = input.managed?.profiles[entry.registration.logicalProfileId];
    if (!providerHasRequestLimit(logicalProfile, entry.config)) continue;
    const original =
      typeof entry.config.streamSimple === "function"
        ? entry.config.streamSimple
        : createDirectStreamSimple(entry.config.api ?? entry.registration.api, { preserveRetries: true });
    if (original) {
      entry.config = {
        ...entry.config,
        streamSimple: wrapStreamSimpleWithRequestLimits(
          original as unknown as Parameters<typeof wrapStreamSimpleWithRequestLimits>[0],
          entry.registration.providerId,
        ) as unknown as typeof entry.config.streamSimple,
      };
    }
  }
  // Same-provider retry applies to unqueued managed endpoints; queued
  // profiles keep the scheduler's own retry budget.
  for (const entry of prepared) {
    const logicalProfile = input.managed?.profiles[entry.registration.logicalProfileId];
    if (!logicalProfile || resolveEndpointQueueConfig(logicalProfile)) continue;
    const retry = resolveEndpointRetryConfig(logicalProfile);
    if (!retry.enabled || retry.maxRetries <= 0) continue;
    const api = entry.config.api ?? entry.registration.api;
    const original =
      typeof entry.config.streamSimple === "function"
        ? entry.config.streamSimple
        : createDirectStreamSimple(api);
    if (!original) continue;
    entry.config = {
      ...entry.config,
      streamSimple: createRetryingStreamSimple({
        stream: original as unknown as ProviderStreamSimple,
        label: entry.registration.providerId,
        maxRetries: retry.maxRetries,
        baseDelayMs: retry.baseDelayMs,
      }) as unknown as typeof entry.config.streamSimple,
    };
  }
  issues.push(...(await applyFallbacksToPrepared({ prepared, effective: input.effective, managed: input.managed })));

  const registeredIds = new Set<string>();
  for (const entry of prepared) {
    const config = { ...entry.config };
    const api = config.api ?? entry.registration.api;
    unregisterProviderStreamSimple(entry.registration.providerId);
    if (typeof config.streamSimple === "function" && api) {
      config.streamSimple = registerProviderStreamSimple(
        entry.registration.providerId,
        api,
        config.streamSimple as unknown as ProviderStreamSimple,
      ) as unknown as typeof config.streamSimple;
    }
    input.pi.registerProvider(entry.registration.providerId, config);
    registeredIds.add(entry.registration.providerId);
  }
  for (const previousId of [...registeredProviderState.ids]) {
    if (registeredIds.has(previousId)) continue;
    input.pi.unregisterProvider(previousId);
    clearQueueRuntimeForProvider(previousId);
    unregisterProviderStreamSimple(previousId);
  }
  registeredProviderState.ids = registeredIds;
  registeredProviderState.byProfile = byProfile;
  configureRequestLimitRuntime(input.managed, byProfile);
  return { issues, registeredIds };
}

export async function registerGeneratedProviders(pi: ExtensionAPI): Promise<LoadedState> {
  const paths = getConfigPaths();
  const schedulerPaths = getSchedulerPaths();
  const state = await loadState(paths);
  const managed = state.managed.value;
  const idleTimeoutMs = managed?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  // A malformed managed config must not fall through to unqueued registrations:
  // the queue/coordinator/fallback policy is unknown, so fail closed until fixed.
  if (state.managed.error) {
    for (const previousId of [...registeredProviderState.ids]) {
      pi.unregisterProvider(previousId);
      clearQueueRuntimeForProvider(previousId);
      unregisterProviderStreamSimple(previousId);
    }
    registeredProviderState.ids = new Set();
    registeredProviderState.byProfile = new Map();
    configureRequestLimitRuntime(undefined);
    return {
      ...state,
      staleProfileReminderCount: 0,
    };
  }
  if (state.generated.value) {
    const effective = mergeModelsConfig(state.generated.value, state.custom.value);
    const applied = await applyProviderRegistrations({ pi, effective, managed, idleTimeoutMs, schedulerPaths });
    state.issues.push(...applied.issues);
  }
  return {
    ...state,
    staleProfileReminderCount: managed && state.cache.value ? countStaleProfileReminders(managed, state.cache.value, new Date()) : 0,
  };
}

export function countStaleProfileReminders(config: ManagedConfig, cache: DiscoveryCache, now: Date): number {
  const staleDays = staleReminderDays(config);
  return Object.values(config.profiles).filter((profile) => {
    if (!profile.enabled) return false;
    const cachedProfile = cache.profiles[profile.id];
    if (!cachedProfile) return false;
    const ageDays = Math.floor((now.getTime() - new Date(cachedProfile.refreshedAt).getTime()) / (24 * 60 * 60 * 1000));
    return ageDays > staleDays;
  }).length;
}

export function isProfileInUse(currentModel: { provider?: string } | undefined, profileId: string): boolean {
  const provider = currentModel?.provider;
  return provider === profileId || (typeof provider === "string" && provider.startsWith(`${profileId}--`));
}

export function registerEndpointCommand(pi: ExtensionAPI): void {
  pi.registerCommand("endpoints", {
    description: "Manage model endpoints, discovery, metadata sources, and generated Pi model config.",
    getArgumentCompletions: async (prefix: string) => {
      const parts = prefix.split(/\s+/);
      if (parts[0] === "queue" && parts.length >= 2) {
        if (parts[1] === "clear" || parts[1] === "pause" || parts[1] === "resume") {
          const profiles = (await loadManagedConfig(getConfigPaths())).value?.profiles ?? {};
          const profilePrefix = parts[parts.length - 1] ?? "";
          return Object.keys(profiles).filter((profileId) => profileId.startsWith(profilePrefix)).map((profileId) => ({ value: `queue ${parts[1]} ${profileId}`, label: profileId }));
        }
        const subPrefix = parts[1] ?? "";
        return queueSubcommands().filter((command) => command.startsWith(subPrefix)).map((command) => ({ value: `queue ${command}`, label: command }));
      }
      if (["refresh", "test", "probe-reasoning", "on", "off", "compact"].includes(parts[0] ?? "") && prefix.includes(" ")) {
        const profiles = (await loadManagedConfig(getConfigPaths())).value?.profiles ?? {};
        const profilePrefix = parts.at(-1) ?? "";
        return Object.keys(profiles).filter((profileId) => profileId.startsWith(profilePrefix)).map((profileId) => ({ value: profileId, label: profileId }));
      }
      if (parts[0] === "limits" && prefix.includes(" ")) {
        const profiles = (await loadManagedConfig(getConfigPaths())).value?.profiles ?? {};
        if (parts.length === 2) {
          const profilePrefix = parts[1] ?? "";
          return Object.keys(profiles).filter((profileId) => profileId.startsWith(profilePrefix)).map((profileId) => ({ value: `limits ${profileId}`, label: profileId }));
        }
        const keyPrefix = parts.at(-1) ?? "";
        const keys = ["enabled=", "maxBodyMiB=", "maxBodyBytes=", "warningPercent=", "autoCompactPercent=", "targetPercent=", "autoCompact=", "maxCompactionAttempts=", "showNotifications="];
        return keys.filter((key) => key.startsWith(keyPrefix)).map((key) => ({ value: key, label: key }));
      }
      const commands = ["doctor", "list", "refresh", "test", "probe-reasoning", "on", "off", "export", "open", "add", "settings", "status", "queue", "limits", "compact"];
      return commands.filter((command) => command.startsWith(prefix.trim())).map((command) => ({ value: command, label: command }));
    },
    handler: async (args, ctx) => {
      await handleEndpointCommand(pi, args.trim(), ctx);
    },
  });
}

async function handleEndpointCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const [command, ...rest] = args.split(/\s+/).filter(Boolean);
  if (!command) return openEndpointManager(pi, ctx);
  if (command === "doctor") return notifyDoctor(ctx);
  if (command === "list") return notifyList(ctx);
  if (command === "refresh") return refreshCommand(pi, ctx, rest[0]);
  if (command === "test") return testCommand(pi, ctx, rest);
  if (command === "probe-reasoning") return probeReasoningCommand(pi, ctx, rest[0]);
  if (command === "on" || command === "off") return toggleProfileEnabledCommand(pi, ctx, command === "on", rest[0]);
  if (command === "export") return exportEffective(ctx, rest[0]);
  if (command === "open") return openConfigDirectory(ctx);
  if (command === "add") return openEndpointManager(pi, ctx, "add");
  if (command === "settings") return runEndpointsSettings(ctx);
  if (command === "status") return showEndpointsStatus(ctx);
  if (command === "queue") return handleQueueCommand(pi, ctx, rest);
  if (command === "limits") return runRequestLimitsCommand(pi, ctx, rest);
  if (command === "compact") return runRequestCompactCommand(ctx, rest);
  ctx.ui.notify(`Unknown /endpoints command: ${command}`, "error");
}

async function openEndpointManager(pi: ExtensionAPI, ctx: ExtensionCommandContext, initialView: "list" | "add" = "list"): Promise<void> {
  const paths = getConfigPaths();
  await ensureConfigDir(paths);
  await ensureCustomOverrideFile(paths);
  const data = await loadEndpointManagerData(ctx);
  if (!data) return;
  const operations = endpointManagerOperations(pi, ctx);
  // Overlay mode is required here, not a stylistic pick: the manager nests pi
  // dialogs (delete confirm, clone input, overrides editor, model-field
  // prompts), and a docked (non-overlay) ctx.ui.custom component gets evicted
  // from the editor slot the moment one opens — hideExtensionSelector()
  // restores the default editor, orphaning the manager. Overlays keep input
  // ownership across temporary dialogs and reclaim it afterwards. Width is
  // capped (not percentage-wide) so it reads as a centered dialog on big
  // monitors, and the component draws a real ┌─┐ frame painted with the
  // theme's customMessageBg (hermes skills-manager style) so the panel reads
  // as a solid card against the chat behind it.
  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    return new EndpointManagerSessionOverlay({
      tui,
      data,
      operations,
      done,
      initialView,
      theme: overlayThemeFromPi(theme),
    });
  }, { overlay: true, overlayOptions: centeredOverlayOptions(104, 80) });
}

async function loadEndpointManagerData(ctx: ExtensionCommandContext): Promise<EndpointManagerData | undefined> {
  const paths = getConfigPaths();
  const state = await loadState(paths);
  const config = state.managed.value ?? (state.managed.missing ? await ensureManagedConfig(paths) : undefined);
  if (!config) {
    ctx.ui.notify("bpx-endpoints.json is invalid. Use /endpoints doctor, then repair the file before editing.", "error");
    return undefined;
  }
  return {
    config,
    cache: state.cache.value,
    runtimeApis: getRuntimeCapabilities(ctx).adapters,
    doctor: buildDoctorReport({
      configDir: paths.dir,
      managed: state.managed.value ? state.managed : { missing: false, error: state.managed.error },
      cache: state.cache,
      generated: state.generated,
      custom: state.custom,
      runtimeAdapters: getRuntimeCapabilities(ctx).adapters,
      queueDiagnostics: [...getQueueRegistrationDiagnostics(), ...queueRegistrationIssues(state.managed.value, state.generated.value)],
    }),
  };
}

function endpointManagerOperations(pi: ExtensionAPI, ctx: ExtensionCommandContext): EndpointManagerOperations {
  return {
    testConnection: async (profile, signal) => {
      try {
        return await discoverEndpointModels(profile, fetchWithSignal(signal));
      } catch (error) {
        throw new Error(describeConnectionTestFailure(profile, error));
      }
    },
    saveProfile: (profile, originalId, discovery, signal) => saveEndpointProfile(pi, ctx, profile, originalId, discovery, signal),
    refresh: async (profileId, signal) => {
      await refreshCommand(pi, ctx, profileId, signal);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    deleteProfile: async (profileId) => {
      await deleteProfileFlow(pi, ctx, profileId);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    cloneProfile: async (profileId) => {
      await cloneProfileFlow(pi, ctx, profileId);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    saveModelChanges: async (profileId, changes) => {
      await saveModelChanges(pi, ctx, profileId, changes);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    editModelFields: async (profileId, modelId) => {
      await editModelFields(pi, ctx, profileId, modelId);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    editCustomOverrides: async () => {
      await editCustomOverrides(ctx);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    sendTestMessage: async (profileId, modelId, signal) => {
      return testSpecificProfileModel(pi, ctx, profileId, modelId, signal);
    },
    probeReasoning: async (profileId, modelId, signal) => {
      await probeReasoningAndRegenerate(pi, ctx, profileId, modelId, signal);
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    toggleProfileEnabled: async (profileId) => {
      const current = (await loadManagedConfig(getConfigPaths())).value?.profiles[profileId];
      await setProfileEnabled(pi, ctx, profileId, !(current?.enabled ?? true));
      return requiredEndpointManagerData(await loadEndpointManagerData(ctx));
    },
    queueStatus: async () => {
      const paths = getConfigPaths();
      const idleTimeoutMs = (await loadManagedConfig(paths)).value?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
      return new SchedulerRuntime({ paths: getSchedulerPaths(), idleTimeoutMs, routes: [] }).getStatus();
    },
  };
}

function requiredEndpointManagerData(data: EndpointManagerData | undefined): EndpointManagerData {
  if (!data) throw new Error("Endpoint manager state could not be reloaded");
  return data;
}

function fetchWithSignal(signal: AbortSignal, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => base(input, { ...init, signal: AbortSignal.any([signal, init?.signal].filter((item): item is AbortSignal => item !== undefined)) });
}

async function resolveInferenceProbeFetcher(
  profile: EndpointProfile,
  idleTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ fetcher?: typeof fetch; error?: string }> {
  if (!resolveEndpointQueueConfig(profile)) return {};
  if (queueTransportMode(profile.api) === "lease") return {};
  try {
    const queued = await createQueuedFetchForProfile({ profile, paths: getSchedulerPaths(), idleTimeoutMs });
    return { fetcher: signal ? fetchWithSignal(signal, queued) : queued };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Never fall back to a direct POST when queueing is enabled: fail the probe
    // locally instead of silently bypassing the concurrency limit.
    const rejecting = (async () => {
      throw new Error(`bpx-endpoints queue unavailable for ${profile.id}: ${reason}`);
    }) as typeof fetch;
    return { fetcher: rejecting, error: reason };
  }
}

function describeConnectionTestFailure(profile: EndpointProfile, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (profile.discovery.mode === "endpoint" && /HTTP (?:400|401|403|404)|Unsupported \/models response shape|non-JSON/i.test(message)) {
    return `${message} This only tests model discovery; the chat protocol may still work. Switch Model discovery to Manual model IDs if this endpoint does not expose /models.`;
  }
  return message;
}

/**
 * The overlay container centers whatever width we request; cap it so wide
 * terminals get a readable dialog instead of a full-bleed one.
 */
function centeredOverlayOptions(maxWidth: number, minWidth: number): () => OverlayOptions {
  return () => ({
    width: Math.min(maxWidth, Math.floor((process.stdout.columns || maxWidth) * 0.9)),
    minWidth,
    maxHeight: "85%",
  });
}

/** Duplicate an existing profile under a new id; common for same endpoint, different key/policy. */
async function cloneProfileFlow(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string): Promise<void> {
  const paths = getConfigPaths();
  const loaded = await loadManagedConfig(paths);
  if (!loaded.value) return ctx.ui.notify(loaded.error ?? "No bpx-endpoints.json found", "error");
  const source = loaded.value.profiles[profileId];
  if (!source) return ctx.ui.notify(`Profile ${profileId} not found`, "error");
  let newId: string | undefined;
  while (true) {
    newId = await ctx.ui.input("New profile id", `${profileId}-copy`);
    if (newId === undefined) return;
    newId = newId.trim();
    if (!newId) continue;
    if (!loaded.value.profiles[newId]) break;
    ctx.ui.notify(`Profile ${newId} already exists`, "error");
  }
  try {
    const clone = normalizeProfile({
      ...structuredClone(source),
      id: newId,
      name: `${source.name} (copy)`,
    });
    loaded.value.profiles[newId] = clone;
    await writeManagedConfig(paths, loaded.value);
    ctx.ui.notify(`Cloned ${profileId} → ${newId}.`, "info");
    await refreshCommand(pi, ctx, newId);
  } catch (error) {
    ctx.ui.notify(`Clone rejected: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

async function deleteProfileFlow(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string): Promise<void> {
  if (isProfileInUse(ctx.model, profileId)) {
    ctx.ui.notify(`Cannot delete ${profileId}: the current session is using a model from this endpoint. Switch model first.`, "error");
    return;
  }
  const ok = await ctx.ui.confirm("Delete Endpoint", `Delete ${profileId}? This removes the profile and its derived state.`);
  if (!ok) return;
  const paths = getConfigPaths();
  const loaded = await loadManagedConfig(paths);
  if (!loaded.value) return ctx.ui.notify(loaded.error ?? "No bpx-endpoints.json found", "error");
  delete loaded.value.profiles[profileId];
  await writeManagedConfig(paths, loaded.value);
  await removeProfileFromGenerated(paths, profileId);
  await removeProfileFromCache(paths, profileId);
  unregisterProfileProviders(pi, profileId);
  ctx.ui.notify(`Deleted ${profileId}`, "info");
}

async function testSpecificProfileModel(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string, modelId: string, signal?: AbortSignal, offerSwitch = true): Promise<TestMessageResult | undefined> {
  const paths = getConfigPaths();
  const profile = (await loadManagedConfig(paths)).value?.profiles[profileId];
  if (!profile) {
    ctx.ui.notify(`Profile ${profileId} not found`, "error");
    return undefined;
  }
  const cachedModel = (await loadCache(paths)).value?.profiles[profileId]?.models[modelId];
  if (!cachedModel) {
    ctx.ui.notify(`No cached model ${modelId} for ${profileId}. Refresh first.`, "warning");
    return undefined;
  }
  const modelApi = profile.modelOverrides?.[modelId]?.api ?? profile.api;
  const physicalProviderId = modelApi !== profile.api ? derivedProviderId(profileId, modelApi) : profileId;
  const effectiveModel = (ctx.modelRegistry.find(physicalProviderId, modelId) ?? ctx.modelRegistry.find(profileId, modelId)) as Model<Api> | undefined;
  const idleTimeoutMs = (await loadManagedConfig(paths)).value?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  let queuedFetch: typeof fetch | undefined;
  let queuedStream: Parameters<typeof confirmAndTestProfileModel>[0]["streamSimple"];
  if (resolveEndpointQueueConfig(profile)) {
    try {
      if (queueTransportMode(modelApi) === "lease") {
        queuedStream = await createQueuedStreamSimpleForProfile({
          profile,
          paths: getSchedulerPaths(),
          idleTimeoutMs,
          model: modelId,
          api: modelApi,
          providerId: physicalProviderId,
        });
      } else {
        queuedFetch = await createQueuedFetchForProfile({ profile, paths: getSchedulerPaths(), idleTimeoutMs, model: modelId, api: modelApi, providerId: physicalProviderId });
      }
    } catch (error) {
      ctx.ui.notify(`Test message not sent for ${profileId}: queueing is enabled but the scheduler is unavailable (${error instanceof Error ? error.message : String(error)}).`, "error");
      return undefined;
    }
  }
  const result = await confirmAndTestProfileModel({
    profile,
    cachedModel,
    signal,
    model: effectiveModel,
    fetch: queuedFetch,
    streamSimple: queuedStream,
    confirm: (title, message) => ctx.ui.confirm(title, message),
    notify: (message, type) => ctx.ui.notify(message, type),
  });
  await recordTestHealth(paths, profileId, modelId, result);
  if (result.status === "failed" && result.learnedEfforts?.length) {
    await persistLearnedEfforts(pi, ctx, paths, profileId, modelId, result.learnedEfforts, result.message);
  }
  if (result.status === "success" && offerSwitch) await offerModelSwitch(pi, ctx, profileId, modelId);
  return result;
}

/**
 * A test message died on an effort-specific rejection whose body declared the
 * endpoint's supported set — free evidence. Persist it as per-model reasoning
 * evidence and regenerate immediately so the next call uses the right map.
 */
async function persistLearnedEfforts(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  paths: ReturnType<typeof getConfigPaths>,
  profileId: string,
  modelId: string,
  efforts: string[],
  failureDetail: string,
): Promise<void> {
  const profile = (await loadManagedConfig(paths)).value?.profiles[profileId];
  if (!profile || (profile.api !== "openai-completions" && profile.api !== "openai-responses")) return;
  const loaded = await loadCache(paths);
  const cached = loaded.value?.profiles[profileId];
  if (!loaded.value || !cached) return;
  // A request that just failed contradicts any older acceptance for this
  // model: the previous accepted set (possibly including the very value that
  // just 400'd) is no longer trustworthy, so only the freshly advertised set
  // is kept.
  const existing = migrateLegacyReasoningCache(cached.reasoning) ?? {};
  existing[modelId] = {
    probedAt: new Date().toISOString(),
    modelId,
    accepted: [],
    // The wrapped pi error does not reliably carry the HTTP status - do not
    // invent one. value stays "unknown" because pi does not expose the wire
    // effort it sent; advertised drives the map either way.
    rejected: [{ value: "unknown", detail: failureDetail.slice(0, 300), effortRelated: true }],
    advertised: efforts,
    learnedFrom: "error-message",
    endpointIdentity: { api: profile.api, baseUrl: profile.baseUrl },
  };
  cached.reasoning = existing;
  await writeCache(paths, loaded.value);
  const managed = await loadManagedConfig(paths);
  if (managed.value) {
    const generated = await regenerateAndApply(pi, ctx, managed.value);
    for (const issue of generated.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  }
  ctx.ui.notify(`Learned reasoning efforts [${efforts.join(", ")}] from the failure — thinkingLevelMap updated.`, "info");
}

/** Persist the latest test outcome on the profile's cached health record. */
async function recordTestHealth(paths: ReturnType<typeof getConfigPaths>, profileId: string, modelId: string, result: TestMessageResult): Promise<void> {
  if (result.status === "cancelled") return; // user backed out — nothing to record
  const loaded = await loadCache(paths);
  if (!loaded.value) return;
  const cached = loaded.value.profiles[profileId];
  if (!cached) return;
  const health = cached.health ??= {};
  health.lastTestAt = new Date().toISOString();
  health.lastModelId = modelId;
  if (result.status === "success") {
    health.lastTestMs = result.latencyMs;
    health.lastError = undefined;
    health.failureCount = 0;
  } else {
    health.lastTestMs = undefined;
    health.lastError = result.status === "timeout" ? "timed out" : result.message;
    health.failureCount = (health.failureCount ?? 0) + 1;
  }
  await writeCache(paths, loaded.value);
}

/**
 * /endpoints probe-reasoning [id] — probe the endpoint for accepted
 * reasoning_effort values, cache the outcome, and re-register the generated
 * config so the thinkingLevelMap reflects the server's reality immediately.
 * Without an id, probes every enabled openai-completions profile.
 */
async function probeReasoningCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId?: string): Promise<void> {
  const paths = getConfigPaths();
  const managed = await loadManagedConfig(paths);
  if (!managed.value) {
    ctx.ui.notify(managed.error ?? "No bpx-endpoints.json found.", "error");
    return;
  }
  let targets = Object.values(managed.value.profiles).filter((profile) => profile.enabled && supportsEffortPolicy(profile.api));
  if (profileId) {
    const profile = managed.value.profiles[profileId];
    if (!profile) {
      ctx.ui.notify(`Profile ${profileId} not found`, "error");
      return;
    }
    targets = supportsEffortPolicy(profile.api) ? [profile] : [];
  }
  if (targets.length === 0) {
    ctx.ui.notify(profileId ? `Profile ${profileId} does not support effort probing (openai-completions / openai-responses only).` : "No enabled endpoints supporting effort probing.", "warning");
    return;
  }
  let succeeded = 0;
  for (const profile of targets) {
    try {
      const result = await probeReasoningAndRegenerate(pi, ctx, profile.id, undefined, undefined);
      if (result === undefined) continue;
      succeeded += 1;
      const accepted = result.accepted.length > 0 ? result.accepted.join(", ") : "none";
      ctx.ui.notify(result.error ? `Reasoning probe failed for ${profile.id}: ${result.error}` : `Reasoning probe for ${profile.id}: accepted [${accepted}] — applied to this session.`, result.error ? "error" : "info");
    } catch (error) {
      ctx.ui.notify(`Reasoning probe failed for ${profile.id}: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }
  if (targets.length > 1) ctx.ui.notify(`${succeeded}/${targets.length} profile(s) probed.`, succeeded === targets.length ? "info" : "warning");
}

/** Probe one profile, persist the outcome to its cache entry, regenerate, and re-register. */
async function probeReasoningAndRegenerate(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  profileId: string,
  modelId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Awaited<ReturnType<typeof probeReasoningEfforts>> | undefined> {
  const paths = getConfigPaths();
  const managed = await loadManagedConfig(paths);
  const profile = managed.value?.profiles[profileId];
  if (!profile) {
    ctx.ui.notify(profileId ? `Profile ${profileId} not found` : "No bpx-endpoints.json found.", "error");
    return undefined;
  }
  const cached = (await loadCache(paths)).value?.profiles[profileId];
  if (!cached || Object.keys(cached.models).length === 0) {
    ctx.ui.notify(`No cached models for ${profileId}. Refresh first.`, "warning");
    return undefined;
  }
  const targetModelId = modelId ?? (Object.keys(cached.models).find((id) => cached.models[id]?.available) ?? Object.keys(cached.models)[0]);
  if (!targetModelId) {
    ctx.ui.notify(`No cached models for ${profileId}. Refresh first.`, "warning");
    return undefined;
  }
  const idleTimeoutMs = managed.value?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  let probeFetcher: typeof fetch | undefined = signal ? fetchWithSignal(signal) : undefined;
  const probeModelApi = profile.modelOverrides?.[targetModelId]?.api ?? profile.api;
  if (resolveEndpointQueueConfig(profile) && queueTransportMode(probeModelApi) === "lease") {
    ctx.ui.notify(`Reasoning probe skipped for ${profileId}: ${probeModelApi} uses lease-mode queueing and has no fetch probe path.`, "info");
    return undefined;
  }
  if (resolveEndpointQueueConfig(profile)) {
    try {
      const probeProviderId = probeModelApi !== profile.api ? derivedProviderId(profileId, probeModelApi) : profileId;
      const queued = await createQueuedFetchForProfile({ profile, paths: getSchedulerPaths(), idleTimeoutMs, model: targetModelId, api: probeModelApi, providerId: probeProviderId });
      probeFetcher = signal ? fetchWithSignal(signal, queued) : queued;
    } catch (error) {
      ctx.ui.notify(`Reasoning probe skipped for ${profileId}: queueing is enabled but the scheduler is unavailable (${error instanceof Error ? error.message : String(error)}).`, "error");
      return undefined;
    }
  }
  const result = await probeReasoningEfforts({ profile, modelId: targetModelId, fetcher: probeFetcher });
  const cache = (await loadCache(paths)).value ?? { version: 1, profiles: {} };
  if (!cache.profiles[profileId]) {
    ctx.ui.notify(`No cached profile ${profileId}. Refresh first.`, "warning");
    return undefined;
  }
  cache.profiles[profileId].reasoning = (() => {
    const existing = migrateLegacyReasoningCache(cache.profiles[profileId].reasoning) ?? {};
    return { ...existing, [result.modelId]: result };
  })();
  await writeCache(paths, cache);
  const generated = await regenerateAndApply(pi, ctx, managed.value!);
  for (const issue of generated.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  return result;
}

/**
 * /endpoints test [profile] [model] — one-off connectivity + stream test;
 * /endpoints test --all — batch-check every enabled profile (one confirm,
 * paid API calls). Discovery-only probing stays a separate free operation.
 */
async function testCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string[]): Promise<void> {
  if (args[0] === "--all" || args[0] === "-a") {
    const paths = getConfigPaths();
    const managed = await loadManagedConfig(paths);
    const enabled = managed.value ? Object.values(managed.value.profiles).filter((profile) => profile.enabled) : [];
    if (enabled.length === 0) {
      ctx.ui.notify("No enabled Endpoints configured.", "warning");
      return;
    }
    const confirmed = await ctx.ui.confirm("Test all endpoints", `Send a test message to the first available model of each of ${enabled.length} enabled Endpoint(s)? This makes real API calls and may incur token costs.`);
    if (!confirmed) return;
    ctx.ui.setStatus("bpx-endpoints", "testing endpoints…");
    let succeeded = 0;
    let failed = 0;
    for (const profile of enabled) {
      const modelId = await firstCachedModelId(profile);
      if (!modelId) {
        failed += 1;
        ctx.ui.notify(`No cached models for ${profile.id}. Refresh first.`, "warning");
        continue;
      }
      const result = await testSpecificProfileModel(pi, ctx, profile.id, modelId, undefined, false);
      if (result?.status === "success") succeeded += 1;
      else failed += 1;
    }
    ctx.ui.setStatus("bpx-endpoints", undefined);
    ctx.ui.notify(failed === 0 ? `All ${succeeded} Endpoint(s) tested OK.` : `${succeeded} ok, ${failed} failed.`, failed === 0 ? "info" : "warning");
    return;
  }
  const profileId = args[0];
  if (!profileId) {
    ctx.ui.notify("Usage: /endpoints test <profile> [model]  ·  /endpoints test --all", "error");
    return;
  }
  const paths = getConfigPaths();
  const profile = (await loadManagedConfig(paths)).value?.profiles[profileId];
  if (!profile) {
    ctx.ui.notify(`Profile ${profileId} not found`, "error");
    return;
  }
  const modelId = args[1] ?? (await firstCachedModelId(profile));
  if (!modelId) {
    ctx.ui.notify(`No cached models for ${profileId}. Refresh first.`, "warning");
    return;
  }
  await testSpecificProfileModel(pi, ctx, profileId, modelId);
}

/** First available cached model id for a profile (list view and batch tests). */
async function firstCachedModelId(profile: EndpointProfile): Promise<string | undefined> {
  const cached = (await loadCache(getConfigPaths())).value?.profiles[profile.id];
  if (!cached) return undefined;
  for (const [id, model] of Object.entries(cached.models)) {
    if (model.available) return id;
  }
  return Object.keys(cached.models)[0];
}

/** After a successful test, close the loop: offer to make the tested model the session model. */
async function offerModelSwitch(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string, modelId: string): Promise<void> {
  if (ctx.model?.provider === profileId && ctx.model?.id === modelId) return;
  const model = ctx.modelRegistry.find(profileId, modelId);
  if (!model) return;
  const ok = await ctx.ui.confirm("Switch model?", `Use ${profileId}/${modelId} as the current session model?`);
  if (!ok) return;
  const switched = await pi.setModel(model);
  if (switched) ctx.ui.notify(`Switched current model to ${profileId}/${modelId}.`, "info");
  else ctx.ui.notify(`Could not switch to ${profileId}/${modelId}: no API key available.`, "error");
}

async function editModelFields(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string, modelId: string): Promise<void> {
  const paths = getConfigPaths();
  const managed = await loadManagedConfig(paths);
  if (!managed.value) {
    ctx.ui.notify(managed.error ?? "No bpx-endpoints.json found", "error");
    return;
  }
  if (!managed.value.profiles[profileId]) {
    ctx.ui.notify(`Profile ${profileId} not found`, "error");
    return;
  }
  const loadedCustom = await loadModelsConfig(paths.custom);
  if (loadedCustom.error) {
    ctx.ui.notify(loadedCustom.error, "error");
    return;
  }
  const custom = loadedCustom.value ?? { providers: {} };
  const existing = custom.providers[profileId]?.modelOverrides?.[modelId];
  const contextWindow = await promptPositiveInteger(ctx, "Context window", existing?.contextWindow);
  if (contextWindow === undefined) return;
  const maxTokens = await promptPositiveInteger(ctx, "Max output tokens", existing?.maxTokens);
  if (maxTokens === undefined) return;
  const inputCost = await promptNonNegativeNumber(ctx, "Cost input", existing?.cost?.input);
  if (inputCost === undefined) return;
  const outputCost = await promptNonNegativeNumber(ctx, "Cost output", existing?.cost?.output);
  if (outputCost === undefined) return;
  const reasoningChoice = await ctx.ui.select("Reasoning", existing?.reasoning === false ? ["false", "true"] : ["true", "false"]);
  if (reasoningChoice === undefined) return;
  const imageChoice = await ctx.ui.select("Image input", existing?.input?.includes("image") ? ["true", "false"] : ["false", "true"]);
  if (imageChoice === undefined) return;

  const provider = custom.providers[profileId] ?? {};
  const modelOverrides = { ...provider.modelOverrides };
  const previous = modelOverrides[modelId] ?? {};
  modelOverrides[modelId] = {
    ...previous,
    contextWindow,
    maxTokens,
    cost: { ...previous.cost, input: inputCost, output: outputCost } as ModelConfig["cost"],
    reasoning: reasoningChoice === "true",
    input: imageChoice === "true" ? ["text", "image"] : ["text"],
  };
  custom.providers[profileId] = { ...provider, modelOverrides };
  await writeModelsConfig(paths, custom);
  const generated = await regenerateAndApply(pi, ctx, managed.value);
  for (const issue of generated.issues) ctx.ui.notify(issue.message, issue.level === "info" ? "info" : "warning");
  ctx.ui.notify(`Saved model fields for ${modelId} — applied to this session.`, "info");
}

/** Persist buffered model edits, then regenerate and re-register so they apply now, not at the next refresh. */
async function saveModelChanges(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string, changes: ModelOverlayChanges): Promise<void> {
  const paths = getConfigPaths();
  const loaded = await loadManagedConfig(paths);
  if (!loaded.value) {
    ctx.ui.notify(loaded.error ?? "No bpx-endpoints.json found", "error");
    return;
  }
  const profile = loaded.value.profiles[profileId];
  if (!profile) {
    ctx.ui.notify(`Profile ${profileId} not found`, "error");
    return;
  }
  profile.modelPolicy = changes.policy;
  profile.parameterSourceSelections = Object.keys(changes.sources).length > 0 ? changes.sources : undefined;
  await writeManagedConfig(paths, loaded.value);
  const generated = await regenerateAndApply(pi, ctx, loaded.value);
  for (const issue of generated.issues) ctx.ui.notify(issue.message, issue.level === "info" ? "info" : "warning");
  ctx.ui.notify(`Saved model settings for ${profileId} — applied to this session.`, "info");
}

async function editCustomOverrides(ctx: ExtensionCommandContext): Promise<void> {
  const paths = getConfigPaths();
  await ensureCustomOverrideFile(paths);
  const current = (await loadModelsConfig(paths.custom)).value ?? { providers: {} };
  const edited = await ctx.ui.editor("Edit models.custom.json", JSON.stringify(current, null, 2));
  if (!edited) return;
  try {
    const parsed = JSON.parse(edited) as unknown;
    if (!isModelsConfig(parsed)) throw new Error("Expected { providers: {...} }");
    await writeModelsConfig(paths, parsed);
  } catch (error) {
    ctx.ui.notify(`models.custom.json edit rejected: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

async function refreshCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId?: string, signal?: AbortSignal): Promise<void> {
  const paths = getConfigPaths();
  const operationSignal = signal ?? new AbortController().signal;
  const managed = await loadManagedConfig(paths);
  if (!managed.value) {
    ctx.ui.notify(managed.missing ? "No bpx-endpoints.json found. Run /endpoints to add an endpoint." : managed.error ?? "Invalid bpx-endpoints.json", managed.missing ? "warning" : "error");
    return;
  }
  const runtime = filterRuntimeProviderModels(getRuntimeCapabilities(ctx), Object.keys(managed.value.profiles));
  const previousCache = (await loadCache(paths)).value ?? { version: 1, profiles: {} };
  const profiles = Object.values(managed.value.profiles).filter((profile) => profile.enabled && (!profileId || profile.id === profileId));
  if (profiles.length === 0) {
    ctx.ui.notify(profileId ? `No enabled profile ${profileId}` : "No enabled Endpoints configured.", "warning");
    return;
  }
  ctx.ui.setStatus("bpx-endpoints", "refreshing endpoints…");
  let modelsDevModels: Awaited<ReturnType<typeof fetchModelsDevCatalogCached>>["records"] = [];
  const issues: DoctorIssue[] = [];
  try {
    try {
      const modelsDev = await fetchModelsDevCatalogCached({ paths, fetcher: fetchWithSignal(operationSignal) });
      modelsDevModels = modelsDev.records;
      if (modelsDev.warning) issues.push({ level: "warning", code: "models_dev_sync_failed", message: modelsDev.warning });
    } catch (error) {
      issues.push({ level: "warning", code: "models_dev_sync_failed", message: `models.dev sync failed: ${error instanceof Error ? error.message : String(error)}` });
    }
    const nextCache: DiscoveryCache = { version: 1, profiles: { ...previousCache.profiles } };
    let succeeded = 0;
    const refreshIdleTimeoutMs = managed.value?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
    for (const profile of profiles) {
      try {
        const probe = await resolveInferenceProbeFetcher(profile, refreshIdleTimeoutMs, operationSignal);
        if (probe.error) {
          issues.push({ level: "warning", code: "queue_probe_unavailable", profileId: profile.id, message: `Profile ${profile.id}: reasoning probe skipped because the queue scheduler is unavailable (${probe.error}).` });
        }
        nextCache.profiles[profile.id] = await refreshProfileCache({
          profile,
          runtime,
          modelsDevModels,
          previous: previousCache.profiles[profile.id],
          fetcher: fetchWithSignal(operationSignal),
          probeFetcher: probe.fetcher,
        });
        succeeded += 1;
      } catch (error) {
        issues.push({ level: "warning", code: "endpoint_discovery_failed", profileId: profile.id, message: `Endpoint discovery failed for ${profile.id}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    const previousGenerated = await loadModelsConfig(paths.generated);
    const generated = generateModelsConfig(managed.value, nextCache, runtime);
    await registerEffectiveProviders(pi, generated.config, ctx, previousGenerated.value, managed.value);
    await writeCache(paths, nextCache);
    await writeGeneratedConfig(paths, generated.config);
    for (const issue of [...issues, ...generated.issues]) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
    const failed = profiles.length - succeeded;
    ctx.ui.notify(
      failed === 0
        ? `Refreshed ${succeeded} Endpoint(s).`
        : `Refreshed ${succeeded} of ${profiles.length} Endpoint(s); ${failed} failed. Previous cache retained for failures.`,
      failed === 0 ? "info" : "warning",
    );
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  } finally {
    ctx.ui.setStatus("bpx-endpoints", undefined);
  }
}

async function saveEndpointProfile(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  profile: EndpointProfile,
  originalId: string | undefined,
  discovery: EndpointDiscoveryResult | undefined,
  signal: AbortSignal,
): Promise<{ data: EndpointManagerData; profileId: string; modelCount: number }> {
  const paths = getConfigPaths();
  const config = await ensureManagedConfig(paths);
  if (config.profiles[profile.id] && profile.id !== originalId) throw new Error(`Endpoint id ${profile.id} already exists`);
  if (originalId && isProfileInUse(ctx.model, originalId) && !profile.enabled) {
    throw new Error(`Cannot disable ${originalId}: the current session is using this endpoint. Switch model first.`);
  }
  if (originalId && originalId !== profile.id) {
    if (isProfileInUse(ctx.model, originalId)) throw new Error(`Cannot rename ${originalId}: the current session is using this endpoint`);
    delete config.profiles[originalId];
    await removeProfileFromGenerated(paths, originalId);
    await removeProfileFromCache(paths, originalId);
    unregisterProfileProviders(pi, originalId);
  }
  config.profiles[profile.id] = profile;
  await writeManagedConfig(paths, config);

  const runtime = filterRuntimeProviderModels(getRuntimeCapabilities(ctx), Object.keys(config.profiles));
  let modelsDevModels: Awaited<ReturnType<typeof fetchModelsDevCatalogCached>>["records"] = [];
  try {
    const modelsDev = await fetchModelsDevCatalogCached({ paths, fetcher: fetchWithSignal(signal) });
    modelsDevModels = modelsDev.records;
    if (modelsDev.warning) ctx.ui.notify(modelsDev.warning, "warning");
  } catch (error) {
    ctx.ui.notify(`models.dev sync failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
  }
  const previousCache = (await loadCache(paths)).value ?? { version: 1, profiles: {} };
  const nextCache: DiscoveryCache = { version: 1, profiles: { ...previousCache.profiles } };
  const saveIdleTimeoutMs = config.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  const saveProbe = await resolveInferenceProbeFetcher(profile, saveIdleTimeoutMs, signal);
  if (saveProbe.error) {
    ctx.ui.notify(`Reasoning probe skipped for ${profile.id}: queue scheduler unavailable (${saveProbe.error}).`, "warning");
  }
  nextCache.profiles[profile.id] = await refreshProfileCache({
    profile,
    runtime,
    modelsDevModels,
    discoveryResult: discovery,
    previous: previousCache.profiles[profile.id],
    fetcher: fetchWithSignal(signal),
    probeFetcher: saveProbe.fetcher,
  });
  await writeCache(paths, nextCache);
  const previousGenerated = await loadModelsConfig(paths.generated);
  const generated = generateModelsConfig(config, nextCache, runtime);
  await writeGeneratedConfig(paths, generated.config);
  await registerEffectiveProviders(pi, generated.config, ctx, previousGenerated.value, config);
  for (const issue of generated.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  const data = requiredEndpointManagerData(await loadEndpointManagerData(ctx));
  return { data, profileId: profile.id, modelCount: Object.keys(nextCache.profiles[profile.id].models).length };
}

async function registerEffectiveProviders(
  pi: ExtensionAPI,
  generated: ModelsConfig,
  ctx: ExtensionCommandContext,
  previousGenerated: ModelsConfig | undefined,
  managedConfig: ManagedConfig,
): Promise<void> {
  const paths = getConfigPaths();
  const custom = await loadModelsConfig(paths.custom);
  const effective = mergeModelsConfig(generated, custom.value);
  const idleTimeoutMs = managedConfig.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  const applied = await applyProviderRegistrations({
    pi,
    effective,
    managed: managedConfig,
    idleTimeoutMs,
    schedulerPaths: getSchedulerPaths(),
  });
  for (const issue of applied.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  for (const providerId of Object.keys(previousGenerated?.providers ?? {})) {
    if (!applied.registeredIds.has(providerId)) {
      pi.unregisterProvider(providerId);
      clearQueueRuntimeForProvider(providerId);
      unregisterProviderStreamSimple(providerId);
    }
  }
}

async function regenerateAndApply(pi: ExtensionAPI, ctx: ExtensionCommandContext, config: ManagedConfig): Promise<ReturnType<typeof generateModelsConfig>> {
  const paths = getConfigPaths();
  const previousGenerated = await loadModelsConfig(paths.generated);
  const runtime = filterRuntimeProviderModels(getRuntimeCapabilities(ctx), Object.keys(config.profiles));
  const cache = (await loadCache(paths)).value ?? { version: 1, profiles: {} };
  const generated = generateModelsConfig(config, cache, runtime);
  await writeGeneratedConfig(paths, generated.config);
  await registerEffectiveProviders(pi, generated.config, ctx, previousGenerated.value, config);
  return generated;
}

/**
 * Enable or disable a profile and apply the change to the running session
 * without re-running discovery: the generated config is rebuilt from the
 * existing cache, so disabled providers unregister and enabled ones come
 * back with their previously discovered models.
 */
async function setProfileEnabled(pi: ExtensionAPI, ctx: ExtensionCommandContext, profileId: string, enable: boolean): Promise<{ changed: boolean; modelCount: number }> {
  const paths = getConfigPaths();
  const loaded = await loadManagedConfig(paths);
  if (!loaded.value) throw new Error(loaded.missing ? "No bpx-endpoints.json found. Run /endpoints to add an endpoint." : loaded.error ?? "Invalid bpx-endpoints.json");
  const config = loaded.value;
  const profile = config.profiles[profileId];
  if (!profile) throw new Error(`Profile ${profileId} not found`);
  if (profile.enabled === enable) return { changed: false, modelCount: 0 };
  if (!enable && isProfileInUse(ctx.model, profileId)) throw new Error(`Cannot disable ${profileId}: the current session is using this endpoint. Switch model first.`);
  profile.enabled = enable;
  await writeManagedConfig(paths, config);
  const generated = await regenerateAndApply(pi, ctx, config);
  for (const issue of generated.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  const cache = (await loadCache(paths)).value;
  const modelCount = cache?.profiles[profileId] ? Object.keys(cache.profiles[profileId]!.models).length : 0;
  return { changed: true, modelCount };
}

async function toggleProfileEnabledCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, enable: boolean, profileId?: string): Promise<void> {
  if (!profileId) return ctx.ui.notify("Usage: /endpoints on|off <profile-id>  (ids: /endpoints list)", "warning");
  try {
    const result = await setProfileEnabled(pi, ctx, profileId, enable);
    if (!result.changed) return ctx.ui.notify(`Endpoint ${profileId} is already ${enable ? "enabled" : "disabled"}.`, "info");
    ctx.ui.notify(
      enable
        ? `Endpoint ${profileId} enabled — ${result.modelCount} model(s) back in the picker.`
        : `Endpoint ${profileId} disabled — models removed from the picker.`,
      "info",
    );
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

const REQUEST_LIMIT_ASSIGNMENT_KEYS = new Set([
  "enabled",
  "maxBodyMiB",
  "maxBodyBytes",
  "warningPercent",
  "autoCompactPercent",
  "targetPercent",
  "autoCompact",
  "maxCompactionAttempts",
  "showNotifications",
]);

function formatLimitConfig(profile: EndpointProfile, modelMaxRequestBytes?: number): string[] {
  const resolved = resolveRequestLimits(profile, modelMaxRequestBytes);
  if (!resolved.enabled || resolved.maxBodyBytes === undefined) {
    const configured = profile.requestLimits !== undefined;
    return [
      `${profile.id}: ${configured ? "disabled" : "no requestLimits configured"}`,
      ...(configured ? ["  Run /endpoints limits " + profile.id + " maxBodyMiB=8 to enable a cap."] : []),
    ];
  }
  const lines = [
    `${profile.id}: cap ${formatBytes(resolved.maxBodyBytes)} (${resolved.maxBodyBytes} bytes, source ${resolved.capSource ?? "profile"})`,
    `  thresholds: warning ${resolved.warningPercent}% · auto-compact ${resolved.autoCompactPercent}% · target ${resolved.targetPercent}%`,
    `  autoCompact ${resolved.autoCompact ? "on" : "off"} · maxAttempts ${resolved.maxCompactionAttempts} · notifications ${resolved.showNotifications ? "on" : "off"}`,
  ];
  const stats = getRequestLimitStats(profile.id);
  if (stats) {
    lines.push(
      `  stats: requests ${stats.requests} · last ${stats.lastBytes !== undefined ? formatBytes(stats.lastBytes) : "n/a"} · max ${formatBytes(stats.maxObservedBytes)}`,
      `  warnings ${stats.warnings} · compactions ${stats.compactions} · blocked ${stats.blocked} · attempts ${stats.attempts}`,
    );
    if (stats.lastCompaction) {
      lines.push(
        `  last compaction: ${formatBytes(stats.lastCompaction.beforeBytes)} -> ${formatBytes(stats.lastCompaction.afterBytes)} (${new Date(stats.lastCompaction.at).toISOString()})`,
      );
    }
    const categories = stats.lastCategories;
    if (categories) {
      lines.push(
        `  last payload: total ${formatBytes(categories.total)} · images ${formatBytes(categories.images)} · tool results ${formatBytes(categories.toolResults)} · messages ${formatBytes(categories.messages)} · system ${formatBytes(categories.system)} · tools ${formatBytes(categories.tools)}`,
      );
    }
  } else {
    lines.push("  stats: no requests measured in this process yet");
  }
  return lines;
}

function activeModelLimitForProfile(ctx: ExtensionCommandContext, profileId: string, generated: ModelsConfig | undefined): number | undefined {
  if (ctx.model && resolveProfileIdForProvider(ctx.model.provider, ctx.model.id) === profileId) {
    const limit = (ctx.model as { inputLimits?: { maxRequestBytes?: number } }).inputLimits?.maxRequestBytes;
    if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) return limit;
  }
  const provider = generated?.providers?.[profileId];
  const limits = (provider?.models ?? [])
    .map((model) => model.inputLimits?.maxRequestBytes)
    .filter((limit): limit is number => typeof limit === "number" && Number.isFinite(limit) && limit > 0);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

async function runRequestLimitsCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, rest: string[]): Promise<void> {
  const paths = getConfigPaths();
  const loaded = await loadManagedConfig(paths);
  if (!loaded.value) {
    ctx.ui.notify(loaded.missing ? "No bpx-endpoints.json found. Run /endpoints to add an endpoint." : loaded.error ?? "Invalid bpx-endpoints.json", loaded.missing ? "warning" : "error");
    return;
  }
  const config = loaded.value;
  const generated = (await loadModelsConfig(paths.generated)).value;
  const profileId = rest[0];
  if (!profileId) {
    if (Object.keys(config.profiles).length === 0) {
      ctx.ui.notify("No Endpoints configured. Run /endpoints add first.", "warning");
      return;
    }
    const lines: string[] = [];
    for (const profile of Object.values(config.profiles)) {
      lines.push(...formatLimitConfig(profile, activeModelLimitForProfile(ctx, profile.id, generated)), "");
    }
    ctx.ui.notify(lines.join("\n").trimEnd(), "info");
    return;
  }
  const profile = config.profiles[profileId];
  if (!profile) {
    ctx.ui.notify(`Profile ${profileId} not found. Run /endpoints list for ids.`, "error");
    return;
  }
  const assignments = rest.slice(1);
  if (assignments.length === 0) {
    ctx.ui.notify(formatLimitConfig(profile, activeModelLimitForProfile(ctx, profile.id, generated)).join("\n"), "info");
    return;
  }
  const raw: Record<string, unknown> = { ...(profile.requestLimits ?? {}) };
  try {
    for (const assignment of assignments) {
      const eq = assignment.indexOf("=");
      if (eq <= 0) throw new Error(`Expected key=value, got ${assignment}`);
      const key = assignment.slice(0, eq);
      const value = assignment.slice(eq + 1);
      if (!REQUEST_LIMIT_ASSIGNMENT_KEYS.has(key)) {
        throw new Error(`Unknown requestLimits key ${key}`);
      }
      if (key === "maxBodyBytes" || key === "maxBodyMiB") {
        if (value === "none" || value === "off" || value === "") {
          delete raw.maxBodyBytes;
          delete raw.maxBodyMiB;
          continue;
        }
      }
      if (key === "enabled" || key === "autoCompact" || key === "showNotifications") {
        if (value !== "true" && value !== "false") throw new Error(`${key} must be true or false`);
        raw[key] = value === "true";
        continue;
      }
      if (key === "maxCompactionAttempts" || key === "maxBodyBytes" || key === "warningPercent" || key === "autoCompactPercent" || key === "targetPercent") {
        const number = Number(value);
        if (!Number.isFinite(number)) throw new Error(`${key} must be a number`);
        raw[key] = number;
        if (key === "maxBodyBytes") delete raw.maxBodyMiB;
        continue;
      }
      if (key === "maxBodyMiB") {
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) throw new Error("maxBodyMiB must be a positive number");
        raw.maxBodyMiB = number;
        delete raw.maxBodyBytes;
        continue;
      }
    }
    const normalized = normalizeRequestLimitsConfig(raw, profile.id);
    if (normalized === undefined) delete profile.requestLimits;
    else profile.requestLimits = normalized;
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }
  await writeManagedConfig(paths, config);
  const regenerated = await regenerateAndApply(pi, ctx, config);
  for (const issue of regenerated.issues) ctx.ui.notify(issue.message, notifyTypeForIssue(issue));
  const updated = regenerated.config.providers[profile.id];
  ctx.ui.notify(`Saved requestLimits for ${profile.id}.\n${formatLimitConfig(profile, activeModelLimitForProfile(ctx, profile.id, regenerated.config)).join("\n")}`, "info");
}

function runRequestCompactCommand(ctx: ExtensionCommandContext, rest: string[]): void {
  const targetProfile = rest[0];
  const activeProfile = ctx.model ? resolveProfileIdForProvider(ctx.model.provider, ctx.model.id) : undefined;
  if (!ctx.model) {
    ctx.ui.notify("No active model selected; cannot compact.", "error");
    return;
  }
  if (targetProfile && targetProfile !== activeProfile) {
    ctx.ui.notify(`Current model belongs to ${activeProfile ?? "another provider"}, not ${targetProfile}. Switch model first.`, "warning");
    return;
  }
  ctx.compact({
    onComplete: (result) => {
      const before = result.tokensBefore;
      const after = result.estimatedTokensAfter;
      ctx.ui.notify(
        `Compacted ${activeProfile ?? ctx.model?.provider}/${ctx.model?.id}: ${before} -> ${after ?? "?"} tokens.`,
        "info",
      );
    },
    onError: (error) => ctx.ui.notify(`Compaction failed: ${error.message}`, "error"),
  });
  ctx.ui.notify("Compaction started.", "info");
}

async function handleQueueCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, rest: string[]): Promise<void> {
  if (rest[0] === "doctor") return notifyDoctor(ctx);
  await runQueueCommand(ctx, rest);
}

function queueRegistrationIssues(managed: ManagedConfig | undefined, generated: ModelsConfig | undefined): DoctorIssue[] {
  if (!managed) return [];
  const issues: DoctorIssue[] = [];
  for (const profile of Object.values(managed.profiles)) {
    if (!profile.enabled) continue;
    if (!resolveEndpointQueueConfig(profile)) continue;
    if (!generated?.providers?.[profile.id]) continue;
    if (getQueueRuntimeForProvider(profile.id)) continue;
    issues.push({
      level: "warning",
      code: "queue_registration_bypassed",
      profileId: profile.id,
      message: `Profile ${profile.id} has queueing enabled but this process has not registered a queued provider for it. Requests could bypass the scheduler — run /endpoints refresh ${profile.id} or check /endpoints queue doctor.`,
    });
  }
  return issues;
}

async function queueConnectivityIssues(paths: ReturnType<typeof getConfigPaths>, managed: ManagedConfig | undefined): Promise<DoctorIssue[]> {
  const schedulerPaths = getSchedulerPaths();
  const issues: DoctorIssue[] = [];
  const queuedProfiles = managed ? Object.values(managed.profiles).filter((profile) => profile.enabled && resolveEndpointQueueConfig(profile)) : [];
  const idleTimeoutMs = managed?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
  const state = readDaemonState(schedulerPaths);
  const live = await getLiveDaemonState(schedulerPaths);
  if (state && !live) {
    issues.push({
      level: "warning",
      code: "queue_stale_daemon",
      message: `Scheduler state file ${schedulerPaths.state} points at a dead or unhealthy daemon. The next queued request will replace it automatically.`,
    });
  }
  if (queuedProfiles.length > 0 && !live && !state) {
    issues.push({
      level: "info",
      code: "queue_scheduler_not_running",
      message: "Queueing is configured but the scheduler is not running right now. It starts on demand with the next queued inference request and exits after inactivity.",
    });
  }
  if (live) {
    const status = await new SchedulerRuntime({ paths: schedulerPaths, idleTimeoutMs, routes: [] }).getStatus();
    if (!status) {
      issues.push({
        level: "warning",
        code: "queue_scheduler_unreachable",
        message: "Scheduler daemon state is present but the status endpoint did not respond.",
      });
    } else {
      for (const group of status.groups) {
        for (const active of group.active) {
          if (active.ageMs > 15 * 60 * 1000) {
            issues.push({
              level: "warning",
              code: "queue_stalled_request",
              profileId: active.profileId,
              message: `Request ${active.id} for ${active.profileId} has been active for ${Math.round(active.ageMs / 60000)}m. Inspect with /endpoints queue status and cancel with /endpoints queue cancel ${active.id} if hung.`,
            });
          }
        }
      }
    }
  }
  return issues;
}

async function notifyDoctor(ctx: ExtensionCommandContext): Promise<void> {
  const paths = getConfigPaths();
  const state = await loadState(paths);
  const extraIssues = await queueConnectivityIssues(paths, state.managed.value);
  const report = buildDoctorReport({
    configDir: paths.dir,
    managed: state.managed,
    cache: state.cache,
    generated: state.generated,
    custom: state.custom,
    runtimeAdapters: getRuntimeCapabilities(ctx).adapters,
    queueDiagnostics: [...getQueueRegistrationDiagnostics(), ...queueRegistrationIssues(state.managed.value, state.generated.value)],
    extraIssues,
  });
  await ctx.ui.custom<void>((_tui, theme, _keybindings, close) => new DoctorReportOverlay(report, close, overlayThemeFromPi(theme)), { overlay: true, overlayOptions: centeredOverlayOptions(110, 80) });
}

async function notifyList(ctx: ExtensionCommandContext): Promise<void> {
  const paths = getConfigPaths();
  const config = (await loadManagedConfig(paths)).value;
  if (!config) return ctx.ui.notify("No valid bpx-endpoints.json found.", "warning");
  const lines = Object.values(config.profiles).map((profile) => `${profile.enabled ? "✓" : "-"} ${profile.id}  api=${profile.api}  baseUrl=${profile.baseUrl}`);
  await showReadOnlyText(ctx, "Endpoints", lines.length ? lines.join("\n") : "No Endpoints configured.");
}

async function exportEffective(ctx: ExtensionCommandContext, outputPath?: string): Promise<void> {
  const paths = getConfigPaths();
  const generated = await loadModelsConfig(paths.generated);
  if (!generated.value) return ctx.ui.notify(generated.error ?? "No models.generated.json found.", "error");
  const custom = await loadModelsConfig(paths.custom);
  const effective = mergeModelsConfig(generated.value, custom.value);
  const content = `${JSON.stringify(maskEffectiveConfig(effective), null, 2)}\n`;
  if (!outputPath) {
    await showReadOnlyText(ctx, "Effective models config", content.trimEnd());
    return;
  }
  try {
    const absolutePath = resolveExportPath(outputPath);
    await writeFile(absolutePath, content, "utf8");
    ctx.ui.notify(`Exported effective models config to ${absolutePath}`, "info");
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

async function openConfigDirectory(ctx: ExtensionCommandContext): Promise<void> {
  const paths = getConfigPaths();
  await ensureConfigDir(paths);
  ctx.ui.notify(`Config: ${paths.config}\nState: ${paths.dir}`, "info");
}

async function showReadOnlyText(ctx: ExtensionCommandContext, title: string, content: string): Promise<void> {
  await ctx.ui.custom<void>((_tui, theme, _keybindings, close) => new ReadOnlyTextOverlay(title, content, close, overlayThemeFromPi(theme)), { overlay: true, overlayOptions: centeredOverlayOptions(120, 80) });
}

export function renderEndpointSummary(profile: EndpointProfile, extraLine?: string): string {
  const apiKey = profile.apiKey === undefined ? "none" : maskSecret(profile.apiKey);
  const headers = Object.entries(profile.headers ?? {});
  const policy = profile.modelPolicy.mode === "includeOnly" ? `includeOnly (${profile.modelPolicy.include?.length ?? 0} included)` : `includeAll (${profile.modelPolicy.exclude?.length ?? 0} excluded)`;
  const lines = [
    `id: ${profile.id}`,
    `name: ${profile.name}`,
    `enabled: ${String(profile.enabled)}`,
    `api: ${profile.api}`,
    `baseUrl: ${profile.baseUrl}`,
    `apiKey: ${apiKey}`,
    `discovery: ${profile.discovery.mode}`,
    `modelsPath: ${profile.discovery.modelsPath}`,
    `policy: ${policy}`,
  ];
  if (supportsEffortPolicy(profile.api)) {
    if (profile.reasoningEfforts && profile.reasoningEfforts.length > 0) lines.push(`reasoningEfforts: manual [${profile.reasoningEfforts.join(", ")}]`);
    lines.push(`reasoningProbe: ${profile.discovery.reasoningProbe ? "on" : "off"}`);
  }
  for (const [name, value] of headers) lines.push(`header "${name}": ${maskSecret(value)}`);
  if (profile.discovery.mode === "manual") lines.push(`modelIds: ${profile.discovery.modelIds?.join(", ") ?? ""}`);
  if (extraLine) lines.push(extraLine);
  if (profile.apiKey?.startsWith("!")) lines.push(`⚠ This profile will execute a shell command: ${profile.apiKey.slice(1)}`);
  for (const [name, value] of headers) {
    if (value.startsWith("!")) lines.push(`⚠ This profile will execute a shell command for header "${name}": ${value.slice(1)}`);
  }
  return lines.join("\n");
}

async function promptPositiveInteger(ctx: ExtensionCommandContext, title: string, current?: number): Promise<number | undefined> {
  while (true) {
    const raw = await ctx.ui.input(title, current === undefined ? "" : String(current));
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (Number.isInteger(value) && value > 0) return value;
    ctx.ui.notify(`${title} must be a positive integer. Press escape to cancel.`, "error");
  }
}

async function promptNonNegativeNumber(ctx: ExtensionCommandContext, title: string, current?: number): Promise<number | undefined> {
  while (true) {
    const raw = await ctx.ui.input(title, current === undefined ? "" : String(current));
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
    ctx.ui.notify(`${title} must be a non-negative number. Press escape to cancel.`, "error");
  }
}

function resolveExportPath(outputPath: string): string {
  const expanded = outputPath.startsWith("~/") ? `${homedir()}${outputPath.slice(1)}` : outputPath;
  return resolve(process.cwd(), expanded);
}

function notifyTypeForIssue(issue: DoctorIssue): "info" | "warning" | "error" {
  if (issue.level === "info") return "info";
  if (issue.level === "error") return "warning";
  return "warning";
}

function isModelsConfig(value: unknown): value is ModelsConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "providers" in value;
}
