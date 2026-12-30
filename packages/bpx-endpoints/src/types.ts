export const KNOWN_APIS = [
  "openai-completions",
  "mistral-conversations",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
] as const;

export type KnownApi = (typeof KNOWN_APIS)[number];
export type ModelInput = "text" | "image";

export interface CostConfig {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelInputLimits {
  /** Hard request-body cap in bytes; carried to pi, enforced by client-side guards where configured. */
  maxRequestBytes?: number;
  images?: {
    maxPerMessage?: number;
    maxPerRequest?: number;
    resize?: {
      maxWidth?: number;
      maxHeight?: number;
      /** Maximum base64-encoded image payload in bytes. */
      maxBytes?: number;
      jpegQuality?: number;
    };
  };
}

export interface ModelConfig {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input: ModelInput[];
  cost: CostConfig;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  inputLimits?: ModelInputLimits;
}

export interface ProviderConfig {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: ModelConfig[];
  modelOverrides?: Record<string, Partial<ModelConfig>>;
}

export interface ModelsConfig {
  providers: Record<string, ProviderConfig>;
}

export interface ModelPolicy {
  mode: "includeAll" | "includeOnly";
  include?: string[];
  exclude?: string[];
}

export interface DiscoveryConfig {
  mode: "endpoint" | "manual";
  modelsPath: string;
  /** Full discovery URL override. Wins over baseUrl + modelsPath (e.g. Ollama's http://host:11434/api/tags). */
  modelsUrl?: string;
  /** Opt-in: when the configured URL 404s, shape-misses, or returns empty, probe common paths. */
  probe?: boolean;
  /** Opt-in: probe the endpoint for accepted reasoning effort values on refresh (openai-completions / openai-responses profiles). */
  reasoningProbe?: boolean;
  modelIds?: string[];
}

export type QueueStrategy = "fifo" | "round-robin";

export interface QueueCoordinatorConfig {
  /** Coordinator base URL (https required except loopback). */
  url: string;
  /** Admin-defined route id this profile maps to. */
  routeId: string;
  /** Client token, supporting $VAR / !command resolution at use time. */
  token: string;
  /** Optional PEM CA file for a private/self-signed TLS certificate. */
  caFile?: string;
}

export interface EndpointQueueConfig {
  enabled: boolean;
  maxConcurrent: number;
  maxQueueSize: number;
  queueTimeoutMs: number;
  strategy: QueueStrategy;
  concurrencyGroup?: string;
  retryOnBusy: boolean;
  maxRetries: number;
  retryDelayMs: number;
  /** Optional remote coordinator; server owns routes, limits and upstream connections. */
  coordinator?: QueueCoordinatorConfig;
}

export interface FallbackTarget {
  provider: string;
  model: string;
}

export interface EndpointFallbackConfig {
  enabled: boolean;
  targets: FallbackTarget[];
}

export interface EndpointRetryConfig {
  /** Default true; false passes provider errors through unchanged. */
  enabled?: boolean;
  /** Same-provider retries after the first failed attempt (default 2). */
  maxRetries?: number;
  /** First backoff delay in ms, doubled per retry (default 1000). */
  baseDelayMs?: number;
}

export interface RequestLimitsConfig {
  /** Explicitly turn request-limit handling on or off. Absent requestLimits means off unless a model inputLimits cap exists. */
  enabled?: boolean;
  /** Hard serialized request-body cap in bytes (wins over maxBodyMiB when both are set). */
  maxBodyBytes?: number;
  /** Hard serialized request-body cap in binary MiB (1 MiB = 1,048,576 bytes). */
  maxBodyMiB?: number;
  /** Percentage of the cap that first emits a warning (default 75). */
  warningPercent?: number;
  /** Percentage of the cap that triggers proactive compaction (default 85). */
  autoCompactPercent?: number;
  /** Percentage of the cap a proactive compaction should leave behind (default 55). */
  targetPercent?: number;
  /** Enable proactive automatic compaction before a request crosses the cap (default true). */
  autoCompact?: boolean;
  /** Maximum consecutive proactive compaction attempts before backing off (default 2). */
  maxCompactionAttempts?: number;
  /** Show warning/compaction/blocked notifications (default true). */
  showNotifications?: boolean;
}

export interface EndpointProfile {
  id: string;
  enabled: boolean;
  name: string;
  api: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  discovery: DiscoveryConfig;
  modelPolicy: ModelPolicy;
  parameterSourceSelections?: Record<string, string>;
  modelOverrides?: Record<string, Partial<ModelConfig>>;
  /** Manual reasoning_effort values the endpoint accepts; wins over probe results. */
  reasoningEfforts?: string[];
  /** Optional request-body byte cap and proactive compaction policy. */
  requestLimits?: RequestLimitsConfig;
  /** Optional cross-process request concurrency and queue settings. */
  queue?: EndpointQueueConfig;
  /** Optional explicit ordered provider/model fallback targets. */
  fallback?: EndpointFallbackConfig;
  /** Optional same-provider automatic retry for pre-output transient failures. */
  retry?: EndpointRetryConfig;
}

export type EndpointAuthMode = "none" | "environment" | "literal" | "command";

export interface EndpointDraft {
  originalId?: string;
  id: string;
  name: string;
  enabled: boolean;
  api?: string;
  baseUrl: string;
  authMode: EndpointAuthMode;
  authValue: string;
  discoveryMode: "endpoint" | "manual";
  modelsPath: string;
  modelsUrl: string;
  probe: boolean;
  reasoningProbe: boolean;
  reasoningEfforts: string;
  modelIds: string;
  /** Provider-wide limit defaults, persisted as the profile "*" model override. */
  defaultContextWindow: string;
  defaultMaxTokens: string;
  headersJson: string;
  queueConfigured: boolean;
  queueEnabled: boolean;
  queueMaxConcurrent: string;
  queueMaxQueueSize: string;
  queueTimeoutMs: string;
  queueStrategy: string;
  queueConcurrencyGroup: string;
  queueRetryOnBusy: boolean;
  queueMaxRetries: string;
  queueRetryDelayMs: string;
  /** Draft coordinator mode; "remote" saves queueCoordinator, "local" omits it. */
  queueCoordinatorMode: "local" | "remote";
  /** Draft coordinator values; may be incomplete while editing. */
  queueCoordinator?: QueueCoordinatorConfig;
  fallback?: EndpointFallbackConfig;
  retry?: EndpointRetryConfig;
  requestLimits?: RequestLimitsConfig;
  /** Preserved while editing endpoint form fields. */
  modelPolicy?: EndpointProfile["modelPolicy"];
  parameterSourceSelections?: EndpointProfile["parameterSourceSelections"];
  modelOverrides?: EndpointProfile["modelOverrides"];
}

export interface EndpointManagerData {
  config: ManagedConfig;
  cache?: DiscoveryCache;
  /** Parsed models.custom.json (ui-only override metadata); malformed file is surfaced as undefined. */
  custom?: ModelsConfig;
  doctor: DoctorReport;
  runtimeApis: string[];
  /** Provider ids already known to Pi (built-in + custom), used to avoid auto-suggested id collisions. */
  knownProviderIds?: string[];
  /** Actual Pi registry snapshot (provider id -> registered model ids); undefined when the registry could not be read. */
  registeredProviderModels?: Record<string, string[]>;
}

export interface EndpointSaveResult {
  data: EndpointManagerData;
  profileId: string;
  modelCount: number;
}

/**
 * Questions an operation needs answered while the manager screen owns input.
 * ctx.ui dialogs render UNDER a focused custom overlay, so operations called
 * from this screen ask through these hooks instead of Pi's own prompts.
 */
export interface ManagerPrompts {
  confirm(title: string, message: string): Promise<boolean>;
  input(title: string, initial?: string): Promise<string | undefined>;
}

export interface EndpointManagerOperations {
  testConnection(profile: EndpointProfile, signal: AbortSignal): Promise<EndpointDiscoveryResult>;
  saveProfile(profile: EndpointProfile, originalId: string | undefined, discovery: EndpointDiscoveryResult | undefined, signal: AbortSignal): Promise<EndpointSaveResult>;
  refresh(profileId: string | undefined, signal: AbortSignal): Promise<EndpointManagerData>;
  deleteProfile(profileId: string, prompts?: ManagerPrompts): Promise<EndpointManagerData>;
  cloneProfile(profileId: string, prompts?: ManagerPrompts): Promise<EndpointManagerData>;
  saveModelChanges(profileId: string, changes: {
    policy: ModelPolicy;
    sources: Record<string, string>;
    overrideChanges?: Record<string, Partial<ModelConfig> | null>;
    overridePrevious?: Record<string, Partial<ModelConfig> | null>;
    apiChanges?: Record<string, string | null>;
  }): Promise<EndpointManagerData>;
  editCustomOverrides(): Promise<EndpointManagerData>;
  sendTestMessage(profileId: string, modelId: string, signal: AbortSignal, prompts?: ManagerPrompts): Promise<TestMessageResult | undefined>;
  probeReasoning(profileId: string, modelId: string | undefined, signal: AbortSignal): Promise<EndpointManagerData>;
  toggleProfileEnabled(profileId: string): Promise<EndpointManagerData>;
  /** Live scheduler snapshot for the endpoint list; undefined when no daemon is running. */
  queueStatus?: () => Promise<import("./scheduler/protocol.js").SchedulerStatus | undefined>;
}

export interface ManagedConfig {
  version: 1;
  profiles: Record<string, EndpointProfile>;
  modelOverrides?: Record<string, Partial<ModelConfig>>;
  settings?: {
    staleReminder?: boolean;
    staleReminderDays?: number;
    /** Scheduler daemon inactivity timeout in milliseconds (default 5 minutes). */
    schedulerIdleTimeoutMs?: number;
  };
}

export interface EndpointModel {
  id: string;
  name?: string;
  available?: boolean;
  metadata?: Record<string, unknown>;
}

export interface EndpointDiscoveryResult {
  models: EndpointModel[];
  warnings: string[];
  /** The URL that actually returned the model list (after probing, when enabled). */
  discoveryUrl?: string;
}

export type TestMessageResult =
  | { status: "success"; latencyMs: number; replyPreview: string }
  | { status: "cancelled" }
  | { status: "timeout" }
  | { status: "failed"; message: string; /** Effort set mined from an effort-specific rejection body, when the endpoint declared one. */ learnedEfforts?: string[] };

export interface ProfileHealth {
  lastTestAt?: string;
  lastTestMs?: number;
  lastModelId?: string;
  failureCount?: number;
  lastError?: string;
}

export type ParameterSourceType = "pi-built-in" | "models.dev" | "endpoint-metadata" | "generated-default";
export type MatchKind = "exact" | "normalized" | "fuzzy" | "none";

export interface ParameterSourceCandidate {
  sourceId: string;
  sourceType: ParameterSourceType;
  provider?: string;
  modelId: string;
  match: MatchKind;
  model: ModelConfig;
  /**
   * Limits the endpoint itself reported in its /models response. Unset fields
   * were not reported — they must never be replaced with defaults here, since
   * the generator fills them from the best parameter source instead.
   */
  reportedLimits?: { contextWindow?: number; maxTokens?: number };
}

export interface CachedModel {
  id: string;
  name?: string;
  available: boolean;
  candidates: ParameterSourceCandidate[];
}

export interface CachedProfile {
  refreshedAt: string;
  endpointModels: EndpointModel[];
  models: Record<string, CachedModel>;
  warnings: string[];
  /** Resolved discovery URL after probing (so later refreshes skip the guessing game). */
  discoveryUrl?: string;
  /** Per-profile test health history, updated on every test message. */
  health?: ProfileHealth;
  /**
   * Per-model reasoning-effort evidence (openai-completions / openai-responses
   * profiles with discovery.reasoningProbe, or mined from test-message 400s).
   * Evidence is model-scoped: one model's accepted set is never reused for its
   * siblings — launchers validate per model, and heterogeneous models behind
   * one URL are the norm, not the exception.
   */
  reasoning?: Record<string, ReasoningProbeResult>;
}

/** Outcome of probing an endpoint for accepted reasoning_effort values. */
export interface ReasoningProbeResult {
  probedAt: string;
  /** Model id the evidence belongs to. */
  modelId: string;
  /** Effort values the endpoint accepted (HTTP 2xx). */
  accepted: string[];
  /** Effort values the endpoint rejected with 400/422, with the reason. */
  rejected: Array<{ value: string; status?: number; detail: string; effortRelated: boolean }>;
  /**
   * Effort values the endpoint DECLARED as supported in a rejection body
   * ("Supported types are xhigh, medium, and low"). Advertised sets are safe
   * to send but not exhaustive — unlisted values are unknown, not rejected.
   */
  advertised?: string[];
  /** How the advertised set was obtained, when it was. */
  learnedFrom?: "probe" | "error-message";
  /** Values whose outcome is unknown (timed out) — neither accepted nor rejected. */
  timedOut?: string[];
  /** Values whose probe request failed (network error, abort without a timeout name, or a non-400 status) while other values still answered. */
  failed?: string[];
  /**
   * Identity of the endpoint the evidence was captured from. Evidence whose
   * identity no longer matches the profile's resolved baseUrl + api is stale
   * even if fresh in time — a stable front URL can silently switch backends.
   */
  endpointIdentity?: { api: string; baseUrl: string };
  /** True for v0.2.x-migrated evidence: shape-migrated, but its accepted set may contain timeout guesses — re-probe on first opportunity. */
  degraded?: boolean;
  /** Fatal failure (auth, network, non-400 status) — the probe never completed. */
  error?: string;
}

export interface DiscoveryCache {
  version: 1;
  profiles: Record<string, CachedProfile>;
}

export interface BuiltInModelRecord extends ModelConfig {
  provider: string;
  api: string;
}

export interface ModelsDevRecord extends ModelConfig {
  provider: string;
}

export interface RuntimeCapabilities {
  adapters: string[];
  builtInModels: BuiltInModelRecord[];
}

export interface FileLoadResult<T> {
  value?: T;
  error?: string;
  missing: boolean;
}

export interface DoctorIssue {
  level: "info" | "warning" | "error";
  code: string;
  message: string;
  profileId?: string;
}

export interface DoctorReport {
  configDir: string;
  issues: DoctorIssue[];
}
