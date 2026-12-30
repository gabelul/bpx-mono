/**
 * Extension-side queue runtime: turns a queued endpoint profile into a provider
 * config whose pi-ai adapter fetches through the shared scheduler daemon.
 *
 * The upstream baseUrl stays untouched in managed config and in the registered
 * provider — model.baseUrl keeps driving pi-ai's compatibility detection. The
 * queue is injected through pi-ai's per-request `fetch` option, which the
 * supported adapters honour for both streaming and non-streaming calls.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	anthropicMessagesApi,
	azureOpenAIResponsesApi,
	bedrockConverseStreamApi,
	createAssistantMessageEventStream,
	googleGenerativeAIApi,
	googleVertexApi,
	mistralConversationsApi,
	openAICodexResponsesApi,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import { effectiveEndpointQueueConfig, isQueueTransportSupported, queuePolicyFromConfig, queueTransportDiagnostic, queueTransportMode, resolveEndpointQueueConfig } from "./queue-config.js";
import { isCancellationMessage } from "./provider-errors.js";
import { profileRequestLimitBytes } from "./request-limits.js";
import { resolveApiKey, resolveProfileBaseUrl } from "./refresh.js";
import { createRetryingStreamSimple } from "./retry.js";
import { classifyRateLimit } from "./scheduler/errors.js";
import { runWithQueuedFetch } from "./queue-fetch-scope.js";
import { LeaseError, SchedulerRuntime, makeRouteId, type ClientMetadata, type ClientRouteSpec, type LeaseConnection } from "./scheduler/client.js";
import { CoordinatorRuntime } from "./coordinator/client.js";
import { getSchedulerPaths, type SchedulerPaths } from "./scheduler/state.js";
import { DEFAULT_SCHEDULER_IDLE_MS, type SchedulerQueuePolicy } from "./scheduler/protocol.js";
import type { EndpointProfile, ProviderConfig as LocalProviderConfig } from "./types.js";

export interface QueueRegistrationDiagnostic {
	level: "info" | "warning" | "error";
	code: string;
	message: string;
	profileId?: string;
}

export interface QueueableProviderConfig extends LocalProviderConfig {
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	[key: string]: unknown;
}

export interface QueueRuntimeLike {
	ensureReady(force?: boolean): Promise<unknown>;
	createFetch(fixedMeta?: ClientMetadata): typeof fetch;
}

interface RegisteredRuntime {
	runtime: QueueRuntimeLike;
	diagnostics: QueueRegistrationDiagnostic[];
}

const registeredRuntimes = new Map<string, RegisteredRuntime>();
let currentSessionMetadata: { sessionId?: string; project?: string } = { project: safeProjectName(process.cwd()) };

export function setQueueSessionMetadata(metadata: { sessionId?: string; cwd?: string }): void {
	currentSessionMetadata = {
		sessionId: metadata.sessionId,
		project: metadata.cwd ? safeProjectName(metadata.cwd) : currentSessionMetadata.project,
	};
}

export function getQueueMetricsMetadata(): ClientMetadata {
	return {
		sessionId: currentSessionMetadata.sessionId ?? process.env.PI_SESSION_ID,
		project: currentSessionMetadata.project,
	};
}

export function getQueueRegistrationDiagnostics(): QueueRegistrationDiagnostic[] {
	const diagnostics: QueueRegistrationDiagnostic[] = [];
	for (const [, entry] of registeredRuntimes) diagnostics.push(...entry.diagnostics);
	return diagnostics;
}

export function getQueueRuntimeForProvider(providerId: string): QueueRuntimeLike | undefined {
	return registeredRuntimes.get(providerId)?.runtime;
}

export function clearQueueRuntimeRegistry(): void {
	registeredRuntimes.clear();
}

export function clearQueueRuntimeForProvider(providerId: string): void {
	registeredRuntimes.delete(providerId);
}

async function createCoordinatorRuntimeForProfile(input: {
	profile: EndpointProfile;
	providerId?: string;
	upstreamBaseUrl?: string;
}): Promise<CoordinatorRuntime> {
	const coordinator = resolveEndpointQueueConfig(input.profile)?.coordinator;
	if (!coordinator) throw new Error(`Profile ${input.profile.id} has no queue coordinator configured`);
	const token = await resolveApiKey(coordinator.token, input.profile.id);
	if (!token) throw new Error(`Profile ${input.profile.id}: coordinator token did not resolve to a non-empty value`);
	let ca: string | undefined;
	if (coordinator.caFile) {
		const caPath = coordinator.caFile.startsWith("~/") ? join(homedir(), coordinator.caFile.slice(2)) : coordinator.caFile;
		ca = await readFile(caPath, "utf8");
	}
	const upstreamBaseUrl = input.upstreamBaseUrl ?? (await resolveProfileBaseUrl(input.profile));
	return new CoordinatorRuntime({
		url: coordinator.url,
		routeId: coordinator.routeId,
		token,
		ca,
		upstreamBaseUrl,
		profileId: input.providerId ?? input.profile.id,
		metadata: getQueueMetricsMetadata,
	});
}

/** Build route specs for a queued profile from the effective provider config. */
export async function buildQueueRoutes(input: {
	profile: EndpointProfile;
	providerConfig: Pick<LocalProviderConfig, "baseUrl" | "api" | "models">;
	/** Physical provider id used for route identity; defaults to the logical profile id. */
	routeProfileId?: string;
}): Promise<{ routes: ClientRouteSpec[]; policy: SchedulerQueuePolicy; providerApi: string } | { error: string }> {
	const queue = resolveEndpointQueueConfig(input.profile);
	if (!queue) return { error: "queue is not enabled" };
	const providerApi = input.providerConfig.api ?? input.profile.api;
	if (!isQueueTransportSupported(providerApi)) {
		return { error: queueTransportDiagnostic(providerApi) ?? `unsupported queue transport ${providerApi}` };
	}
	const upstreamBases = new Set<string>();
	const providerBase = input.providerConfig.baseUrl ?? input.profile.baseUrl;
	if (providerBase) upstreamBases.add(normalizeResolvedBase(providerBase));
	for (const model of input.providerConfig.models ?? []) {
		if (model.baseUrl) upstreamBases.add(normalizeResolvedBase(await resolveProfileBaseUrl({ id: input.profile.id, baseUrl: model.baseUrl })));
		if (model.api && model.api !== providerApi) {
			return {
				error: `Profile ${input.profile.id}: model ${model.id} uses api ${model.api}, which cannot share the queued provider extension api ${providerApi}. Remove the per-model api override or disable the queue.`,
			};
		}
	}
	if (upstreamBases.size === 0) return { error: `Profile ${input.profile.id} has no upstream baseUrl to register with the scheduler` };
	const policy = queuePolicyFromConfig(queue);
	const routeProfileId = input.routeProfileId ?? input.profile.id;
	const maxRequestBodyBytes = profileRequestLimitBytes(input.profile);
	const routes: ClientRouteSpec[] = [...upstreamBases].map((upstreamBaseUrl) => ({
		routeId: makeRouteId(routeProfileId, upstreamBaseUrl),
		profileId: input.profile.id,
		endpointLabel: input.profile.name,
		endpointApi: providerApi,
		upstreamBaseUrl,
		concurrencyGroup: queue.concurrencyGroup,
		...(maxRequestBodyBytes !== undefined ? { maxRequestBodyBytes } : {}),
		policy,
	}));
	return { routes, policy, providerApi };
}

/**
 * Attach the shared scheduler proxy to a provider config when its profile has
 * queueing enabled. Returns the original config untouched when disabled.
 */
export async function attachQueueToProvider(input: {
	providerId: string;
	profile: EndpointProfile | undefined;
	providerConfig: LocalProviderConfig;
	agentDir?: string;
	paths?: SchedulerPaths;
	idleTimeoutMs?: number;
	startDaemon?: boolean;
}): Promise<{ config: LocalProviderConfig; queued: boolean; diagnostics: QueueRegistrationDiagnostic[] }> {
	const { profile, providerId, providerConfig } = input;
	if (!profile) {
		registeredRuntimes.delete(providerId);
		return { config: providerConfig, queued: false, diagnostics: [] };
	}
	const queue = resolveEndpointQueueConfig(profile);
	if (!queue) {
		registeredRuntimes.delete(providerId);
		return { config: providerConfig, queued: false, diagnostics: [] };
	}
	if (queue.coordinator) {
		const providerApi = providerConfig.api ?? profile.api;
		const mode = queueTransportMode(providerApi);
		if (!mode) {
			const diagnostics: QueueRegistrationDiagnostic[] = [
				{ level: "error", code: "queue_unsupported_transport", profileId: profile.id, message: queueTransportDiagnostic(providerApi) ?? `unsupported queue transport ${providerApi}` },
			];
			registeredRuntimes.delete(providerId);
			return { config: providerConfig, queued: false, diagnostics };
		}
		if (mode !== "proxy") {
			const diagnostics: QueueRegistrationDiagnostic[] = [
				{
					level: "error",
					code: "queue_unsupported_transport",
					profileId: profile.id,
					message: `Endpoint ${profile.id}: coordinator mode only supports proxy transports; ${providerApi} uses lease mode and would bypass the coordinator. Use a fetch-injectable API or disable the queue.`,
				},
			];
			registeredRuntimes.delete(providerId);
			return { config: providerConfig, queued: false, diagnostics };
		}
		let runtime: CoordinatorRuntime;
		try {
			runtime = await createCoordinatorRuntimeForProfile({
				profile,
				providerId,
				upstreamBaseUrl: providerConfig.baseUrl ?? profile.baseUrl,
			});
		} catch (error) {
			const diagnostics: QueueRegistrationDiagnostic[] = [
				{
					level: "error",
					code: "queue_coordinator_config",
					profileId: profile.id,
					message: `Endpoint ${profile.id}: coordinator configuration failed (${error instanceof Error ? error.message : String(error)}). Provider not registered so requests cannot bypass the coordinator.`,
				},
			];
			registeredRuntimes.delete(providerId);
			return { config: providerConfig, queued: false, diagnostics };
		}
		const diagnostics: QueueRegistrationDiagnostic[] = [];
		if (input.startDaemon !== false) {
			try {
				await runtime.ensureReady();
			} catch (error) {
				diagnostics.push({
					level: "warning",
					code: "scheduler_unavailable",
					profileId: profile.id,
					message: `Profile ${profile.id}: remote coordinator is not reachable yet (${error instanceof Error ? error.message : String(error)}). Requests will fail closed until it is reachable.`,
				});
			}
		}
		const effective = effectiveEndpointQueueConfig(profile);
		const streamSimple = createQueuedStreamSimple(runtime, providerApi, effective.concurrencyGroup, effective.queueTimeoutMs, effective);
		const config: LocalProviderConfig = { ...providerConfig, api: providerApi, streamSimple } as LocalProviderConfig;
		registeredRuntimes.set(providerId, { runtime, diagnostics });
		return { config, queued: true, diagnostics };
	}
	const built = await buildQueueRoutes({ profile, providerConfig, routeProfileId: providerId });
	if ("error" in built) {
		const diagnostics: QueueRegistrationDiagnostic[] = [
			{ level: "error", code: "queue_unsupported_transport", profileId: profile.id, message: built.error },
		];
		registeredRuntimes.delete(providerId);
		return { config: providerConfig, queued: false, diagnostics };
	}
	const paths = input.paths ?? getSchedulerPaths(input.agentDir);
	const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
	const runtime = new SchedulerRuntime({
		paths,
		agentDir: input.agentDir,
		idleTimeoutMs,
		routes: built.routes,
		metadata: getQueueMetricsMetadata,
	});
	const diagnostics: QueueRegistrationDiagnostic[] = [];
	if (input.startDaemon !== false) {
		try {
			await runtime.ensureReady();
		} catch (error) {
			diagnostics.push({
				level: "warning",
				code: "scheduler_unavailable",
				profileId: profile.id,
				message: `Profile ${profile.id}: queueing is enabled but the scheduler could not be started yet (${error instanceof Error ? error.message : String(error)}). Requests will retry startup on demand.`,
			});
		}
	}
	const effective = effectiveEndpointQueueConfig(profile);
	const streamSimple =
		queueTransportMode(built.providerApi) === "lease"
			? createLeasedStreamSimple(runtime, built.providerApi, effective.concurrencyGroup, effective.queueTimeoutMs)
			: createQueuedStreamSimple(runtime, built.providerApi, effective.concurrencyGroup, effective.queueTimeoutMs, effective);
	const config: LocalProviderConfig = {
		...providerConfig,
		api: built.providerApi,
		streamSimple,
	} as LocalProviderConfig;
	registeredRuntimes.set(providerId, { runtime, diagnostics });
	return { config, queued: true, diagnostics };
}

/**
 * Build a queued fetch for an enabled profile outside the normal provider
 * registration path — used by /endpoints test and reasoning-effort probes so
 * their POST inference calls respect the same concurrency budget. Discovery
 * GETs keep using the direct upstream fetch.
 */
export async function createQueuedFetchForProfile(input: {
	profile: EndpointProfile;
	paths?: SchedulerPaths;
	agentDir?: string;
	idleTimeoutMs?: number;
	model?: string;
	api?: string;
	providerId?: string;
}): Promise<typeof globalThis.fetch> {
	const queue = resolveEndpointQueueConfig(input.profile);
	if (!queue) throw new Error(`Profile ${input.profile.id} does not have queueing enabled`);
	const api = input.api ?? input.profile.api;
	if (queueTransportMode(api) === "lease") {
		throw new Error(`Profile ${input.profile.id} uses ${api}, which is queued through a lease stream rather than fetch injection`);
	}
	if (queue.coordinator) {
		const existing = getQueueRuntimeForProvider(input.providerId ?? input.profile.id);
		const runtime = existing ?? (await createCoordinatorRuntimeForProfile({
			profile: input.profile,
			providerId: input.providerId,
			...(input.api ? { upstreamBaseUrl: await resolveProfileBaseUrl(input.profile) } : {}),
		}));
		await runtime.ensureReady();
		return runtime.createFetch({ model: input.model });
	}
	const paths = input.paths ?? getSchedulerPaths(input.agentDir);
	const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
	const existing = getQueueRuntimeForProvider(input.profile.id);
	if (existing) {
		await existing.ensureReady();
		return existing.createFetch({ model: input.model });
	}
	const resolvedBase = await resolveProfileBaseUrl(input.profile);
	const built = await buildQueueRoutes({
		profile: input.profile,
		providerConfig: { baseUrl: resolvedBase, api: input.profile.api, models: [] },
	});
	if ("error" in built) throw new Error(built.error);
	const runtime = new SchedulerRuntime({
		paths,
		agentDir: input.agentDir,
		idleTimeoutMs,
		routes: built.routes,
		metadata: getQueueMetricsMetadata,
	});
	await runtime.ensureReady();
	return runtime.createFetch({ model: input.model });
}

/** Build a queued streamSimple for diagnostic test messages; supports both proxy and lease APIs. */
export async function createQueuedStreamSimpleForProfile(input: {
	profile: EndpointProfile;
	paths?: SchedulerPaths;
	agentDir?: string;
	idleTimeoutMs?: number;
	model?: string;
	api?: string;
	providerId?: string;
}): Promise<(model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream> {
	const queue = resolveEndpointQueueConfig(input.profile);
	if (!queue) throw new Error(`Profile ${input.profile.id} does not have queueing enabled`);
	const paths = input.paths ?? getSchedulerPaths(input.agentDir);
	const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
	const effective = effectiveEndpointQueueConfig(input.profile);
	const api = input.api ?? input.profile.api;
	const providerId = input.providerId ?? input.profile.id;
	if (queue.coordinator) {
		if (queueTransportMode(api) !== "proxy") {
			throw new Error(`Profile ${input.profile.id} uses ${api}, which cannot run through a coordinator proxy`);
		}
		const existing = getQueueRuntimeForProvider(providerId);
		const coordinatorRuntime = existing ?? (await createCoordinatorRuntimeForProfile({ profile: input.profile, providerId }));
		await coordinatorRuntime.ensureReady();
		return createQueuedStreamSimple(coordinatorRuntime, api, effective.concurrencyGroup, effective.queueTimeoutMs, effective);
	}
	const existingRuntime = getQueueRuntimeForProvider(providerId);
	let runtime: SchedulerRuntime;
	if (existingRuntime instanceof SchedulerRuntime) {
		runtime = existingRuntime;
	} else {
		const resolvedBase = await resolveProfileBaseUrl(input.profile);
		const built = await buildQueueRoutes({
			profile: { ...input.profile, api },
			providerConfig: { baseUrl: resolvedBase, api, models: [] },
			routeProfileId: providerId,
		});
		if ("error" in built) throw new Error(built.error);
		runtime = new SchedulerRuntime({
			paths,
			agentDir: input.agentDir,
			idleTimeoutMs,
			routes: built.routes,
			metadata: getQueueMetricsMetadata,
		});
	}
	await runtime.ensureReady();
	if (queueTransportMode(api) === "lease") {
		return createLeasedStreamSimple(runtime, api, effective.concurrencyGroup, effective.queueTimeoutMs);
	}
	return createQueuedStreamSimple(runtime, api, effective.concurrencyGroup, effective.queueTimeoutMs, effective);
}

/** Direct adapter streamSimple for unqueued fallback targets; no scheduler wrapper. */
export function createDirectStreamSimple(
	api: string,
	options: { preserveRetries?: boolean } = {},
): ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream) | undefined {
	const adapter = (opts?: SimpleStreamOptions) =>
		(options.preserveRetries ? { ...(opts ?? {}) } : { ...(opts ?? {}), maxRetries: 0 }) as SimpleStreamOptions & { maxRetries?: number };
	const proxy = streamsForApi(api);
	if (proxy) {
		return (model, context, opts) => {
			return proxy.streamSimple(model, context as Parameters<typeof proxy.streamSimple>[1], adapter(opts));
		};
	}
	const lease = leaseStreamsForApi(api);
	if (lease) {
		return (model, context, opts) => {
			return lease.streamSimple(model, context, adapter(opts));
		};
	}
	return undefined;
}

export interface QueuedStreamErrorRetryPolicy {
	retryOnBusy: boolean;
	maxRetries: number;
	retryDelayMs: number;
}

function isEventStreamResponse(response: Response): boolean {
	if (response.status !== 200) return false;
	const contentType = response.headers?.get?.("content-type") ?? "";
	return contentType.toLowerCase().includes("text/event-stream");
}

/**
 * Busy errors delivered inside a 200 SSE stream never reach the daemon proxy,
 * which only inspects HTTP statuses. Only concurrency/capacity wording is
 * retried here: the scheduler already owns HTTP 429 and connection retries.
 */
function isRetryableInStreamBusyError(message: string, signal?: AbortSignal): boolean {
	if (signal?.aborted || isCancellationMessage(message)) return false;
	return classifyRateLimit(message).kind === "concurrency_busy";
}

/** Build the provider streamSimple hook that injects the scheduler fetch. */
export function createQueuedStreamSimple(
	runtime: QueueRuntimeLike,
	providerApi: string,
	concurrencyGroup: string,
	queueTimeoutMs: number,
	retryPolicy?: QueuedStreamErrorRetryPolicy,
): (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	return (model, context, options) => {
		const streams = streamsForApi(model.api ?? providerApi);
		if (!streams) {
			throw new Error(
				`bpx-endpoints queue: transport ${model.api ?? providerApi} cannot be queued (group ${concurrencyGroup}). Disable the queue for this profile or switch to a supported API.`,
			);
		}
		// Per-attempt marker: only SSE error frames on a 200 response are retried
		// here, so an HTTP status error the scheduler already gave up on is not
		// replayed again behind its back.
		let attemptSawEventStream = false;
		const runAttempt: Parameters<typeof createRetryingStreamSimple>[0]["stream"] = (attemptModel, attemptContext, attemptOptions) => {
			attemptSawEventStream = false;
			const baseFetch = runtime.createFetch({ model: attemptModel.id });
			const queuedFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const response = await baseFetch(input, init);
				if (isEventStreamResponse(response)) attemptSawEventStream = true;
				return response;
			}) as typeof fetch;
			// Pi forwards its HTTP/provider timeout (default 5 minutes) into the
			// adapter, and the SDK starts that clock before local queue waiting. Extend
			// the adapter timeout by the queue budget so a long local wait is governed
			// by queueTimeoutMs instead of aborting as a premature client timeout.
			const adapterOptions = { ...(attemptOptions ?? {}), fetch: queuedFetch } as SimpleStreamOptions & { timeoutMs?: number; maxRetries?: number };
			if (typeof adapterOptions.timeoutMs === "number" && adapterOptions.timeoutMs > 0) {
				adapterOptions.timeoutMs = adapterOptions.timeoutMs + Math.max(0, queueTimeoutMs);
			}
			// The scheduler owns retry policy (429 and pre-output connection failures: requeue, cooldown, bounded attempts).
			// Disable adapter/SDK retries so one failed request cannot multiply upstream
			// attempts behind the scheduler's back.
			adapterOptions.maxRetries = 0;
			return runWithQueuedFetch(queuedFetch, () =>
				streams.streamSimple(attemptModel, attemptContext as Parameters<typeof streams.streamSimple>[1], adapterOptions),
			);
		};
		const maxRetries = retryPolicy?.retryOnBusy ? Math.max(0, Math.floor(retryPolicy.maxRetries)) : 0;
		if (maxRetries <= 0) return runAttempt(model, context, options) as AssistantMessageEventStream;
		// Same retry budget as the scheduler's HTTP 429 handling, applied at the
		// adapter boundary: a retry starts a fresh queued request and re-enters the
		// queue normally (no daemon cooldown, no scheduler retry counter).
		return createRetryingStreamSimple({
			stream: runAttempt,
			label: `queue:${concurrencyGroup}`,
			maxRetries,
			baseDelayMs: retryPolicy?.retryDelayMs ?? 5_000,
			isRetryable: (message, signal) => attemptSawEventStream && isRetryableInStreamBusyError(message, signal),
		})(model, context, options) as AssistantMessageEventStream;
	};
}

function streamsForApi(api: string): ReturnType<typeof openAICompletionsApi> | undefined {
	switch (api) {
		case "openai-completions":
			return openAICompletionsApi();
		case "openai-responses":
			return openAIResponsesApi();
		case "anthropic-messages":
			return anthropicMessagesApi();
		case "azure-openai-responses":
			return azureOpenAIResponsesApi();
		case "mistral-conversations":
			return mistralConversationsApi();
		case "google-generative-ai":
			return googleGenerativeAIApi();
		case "google-vertex":
			return googleVertexApi();
		default:
			return undefined;
	}
}

export interface LeasedStreams {
	streamSimple: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
}

export type LeasedStreamsLoader = (api: string) => LeasedStreams | undefined;

/**
 * Build the provider streamSimple hook for transports that cannot use fetch
 * (WebSocket Codex responses, AWS Bedrock). The daemon grants a lease slot,
 * the native stream runs, and the open control channel frees the slot on
 * completion, cancellation or process death. A 429-style error before any
 * output is reported back to the scheduler for bounded retry/cooldown.
 */
export function createLeasedStreamSimple(
	runtime: SchedulerRuntime,
	providerApi: string,
	concurrencyGroup: string,
	queueTimeoutMs: number,
	loadStreams: LeasedStreamsLoader = leaseStreamsForApi,
): (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	return (model, context, options) => {
		const outer = createAssistantMessageEventStream();
		void pumpLeasedStream({
			runtime,
			providerApi,
			concurrencyGroup,
			queueTimeoutMs,
			loadStreams,
			model,
			context,
			options,
			outer,
		});
		return outer;
	};
}

function leaseStreamsForApi(api: string): LeasedStreams | undefined {
	switch (api) {
		case "openai-codex-responses":
			return openAICodexResponsesApi() as unknown as LeasedStreams;
		case "bedrock-converse-stream":
			return bedrockConverseStreamApi() as unknown as LeasedStreams;
		default:
			return undefined;
	}
}

function streamErrorEvent(model: Model<Api>, message: string): Parameters<AssistantMessageEventStream["push"]>[0] {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: message,
			timestamp: Date.now(),
		},
	};
}

async function pumpLeasedStream(input: {
	runtime: SchedulerRuntime;
	providerApi: string;
	concurrencyGroup: string;
	queueTimeoutMs: number;
	loadStreams: LeasedStreamsLoader;
	model: Model<Api>;
	context: Context;
	options?: SimpleStreamOptions;
	outer: AssistantMessageEventStream;
}): Promise<void> {
	const { runtime, providerApi, concurrencyGroup, queueTimeoutMs, loadStreams, model, context, options, outer } = input;
	let lease: LeaseConnection | undefined;
	let outcome: "completed" | "failed" | "canceled" = "failed";
	let terminalPushed = false;
	let deferredTerminal: Parameters<AssistantMessageEventStream["push"]>[0] | undefined;
	let outputStarted = false;
	let cancelReason: Error | undefined;
	let offCancel: (() => void) | undefined;
	let offClose: (() => void) | undefined;
	const controller = new AbortController();
	const externalSignal = options?.signal;
	const onExternalAbort = () => {
		if (!cancelReason) cancelReason = abortError();
		controller.abort(cancelReason);
	};
	if (externalSignal?.aborted) onExternalAbort();
	else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
	try {
		if (controller.signal.aborted) throw cancelReason ?? abortError();
		const baseUrl = model.baseUrl ?? "";
		lease = await runtime.openLeaseForUrl(baseUrl, { model: model.id }, controller.signal);
		offCancel = lease.onCancel((error) => {
			if (!cancelReason) cancelReason = error;
			controller.abort(error);
		});
		offClose = lease.onUnexpectedClose((error) => {
			if (!cancelReason) cancelReason = error;
			controller.abort(error);
		});
		for (;;) {
			if (controller.signal.aborted) throw cancelReason ?? abortError();
			const streams = loadStreams(model.api ?? providerApi);
			if (!streams) {
				throw new Error(
					`bpx-endpoints queue: transport ${model.api ?? providerApi} has no lease stream loader (group ${concurrencyGroup}). Disable the queue for this profile.`,
				);
			}
			const adapterOptions = { ...(options ?? {}), signal: controller.signal, maxRetries: 0 } as SimpleStreamOptions & {
				timeoutMs?: number;
				maxRetries?: number;
			};
			if (typeof adapterOptions.timeoutMs === "number" && adapterOptions.timeoutMs > 0) {
				adapterOptions.timeoutMs += Math.max(0, queueTimeoutMs);
			}
			const inner = streams.streamSimple(model, context, adapterOptions);
			let innerError: Extract<Parameters<AssistantMessageEventStream["push"]>[0], { type: "error" }> | undefined;
			let innerDone = false;
			const pendingStart: Array<Parameters<AssistantMessageEventStream["push"]>[0]> = [];
			const flushPending = () => {
				while (pendingStart.length > 0) outer.push(pendingStart.shift()!);
			};
			for await (const event of inner) {
				if (cancelReason) throw cancelReason;
				if (event.type === "start") {
					pendingStart.push(event);
					continue;
				}
				if (event.type === "error") {
					innerError = event;
					break;
				}
				if (event.type === "done") {
					flushPending();
					// Defer the terminal event until the lease is released in finally,
					// so a fallback wrapper cannot start its target before this slot is free.
					deferredTerminal = event;
					terminalPushed = true;
					innerDone = true;
					break;
				}
				// A content event is now visible to the consumer; retries after this
				// point would replay streamed output, so they are forbidden.
				outputStarted = true;
				flushPending();
				outer.push(event);
			}
			if (cancelReason) throw cancelReason;
			if (innerError) {
				const errorText = innerError.error.errorMessage ?? "";
				const aborted = innerError.reason === "aborted" || innerError.error.stopReason === "aborted";
				if (!outputStarted && !aborted) {
					let busy: { retried: boolean; retries: number; delayMs?: number } | undefined;
					try {
						busy = await lease.reportBusy(errorText);
					} catch {
						busy = undefined;
					}
					if (busy?.retried) {
						await waitForGrantOrAbort(lease, controller.signal);
						continue;
					}
				}
				flushPending();
				deferredTerminal = innerError;
				terminalPushed = true;
				outcome = "failed";
				break;
			}
			if (innerDone) {
				outcome = "completed";
				break;
			}
			// Stream ended without a terminal event: never mark the request completed.
			throw new Error(`bpx-endpoints queue: ${model.id} stream ended without a completion event`);
		}
	} catch (error) {
		const message = cancelReason ? cancelReason.message : error instanceof Error ? error.message : String(error);
		if (cancelReason) {
			outcome = "canceled";
		} else if (error instanceof LeaseError && error.code === "lease_timeout") {
			outcome = "failed";
		}
		if (!terminalPushed) {
			deferredTerminal = streamErrorEvent(model, message);
			terminalPushed = true;
		}
	} finally {
		offCancel?.();
		offClose?.();
		externalSignal?.removeEventListener("abort", onExternalAbort);
		if (lease) {
			try {
				await lease.release(outcome);
			} catch {
				lease.close();
			}
		}
		if (deferredTerminal !== undefined) outer.push(deferredTerminal);
		outer.end();
	}
}

async function waitForGrantOrAbort(lease: LeaseConnection, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw abortError();
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			cleanup();
			reject(abortError());
		};
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		signal.addEventListener("abort", onAbort, { once: true });
		lease.waitForGrant(0).then(
			() => {
				cleanup();
				resolve();
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
	});
}

function abortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

function normalizeResolvedBase(value: string): string {
	const parsed = new URL(value);
	parsed.hash = "";
	parsed.search = "";
	// Keep the path (e.g. /v1) but drop trailing slash noise so route ids stay stable.
	if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
	return parsed.href;
}

function safeProjectName(cwd: string): string | undefined {
	const name = basename(cwd);
	if (!name || name === "." || name === "/") return undefined;
	return name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || undefined;
}
