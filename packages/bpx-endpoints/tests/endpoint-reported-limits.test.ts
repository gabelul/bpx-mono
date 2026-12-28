import { describe, expect, it } from "vitest";
import { buildParameterCandidates } from "../src/candidates.js";
import { generateModelsConfig } from "../src/generator.js";
import { resolveInheritedModel } from "../src/model-editor.js";
import { MODEL_OVERRIDE_WILDCARD } from "../src/overrides.js";
import { parseEndpointModels, refreshProfileCache } from "../src/refresh.js";
import type {
	BuiltInModelRecord,
	CachedModel,
	CachedProfile,
	DiscoveryCache,
	EndpointProfile,
	ManagedConfig,
	ModelConfig,
	ParameterSourceCandidate,
	RuntimeCapabilities,
} from "../src/types.js";

function builtIn(provider: string, contextWindow: number, maxTokens: number): BuiltInModelRecord {
	return {
		id: "deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		provider,
		api: "openai-completions",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
}

function candidate(sourceId: string, sourceType: ParameterSourceCandidate["sourceType"], model: Partial<ModelConfig>, reportedLimits?: ParameterSourceCandidate["reportedLimits"]): ParameterSourceCandidate {
	return {
		sourceId,
		sourceType,
		modelId: "deepseek-v4.1-flash",
		match: "exact",
		model: {
			id: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 8_000,
			...model,
		},
		...(reportedLimits ? { reportedLimits } : {}),
	};
}

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
	return {
		id: "baudwll-1",
		enabled: true,
		name: "baudwell",
		api: "openai-completions",
		baseUrl: "https://baudwell.com/v1",
		discovery: { mode: "endpoint", modelsPath: "/models" },
		modelPolicy: { mode: "includeAll", exclude: [] },
		...overrides,
	};
}

const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [] };

function generatedModel(candidates: ParameterSourceCandidate[], profileOverrides: Partial<EndpointProfile> = {}): ModelConfig {
	const cached: CachedModel = { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", available: true, candidates };
	const cachedProfile: CachedProfile = {
		refreshedAt: "2026-12-28T00:00:00.000Z",
		endpointModels: [{ id: "deepseek-v4.1-flash" }],
		models: { "deepseek-v4.1-flash": cached },
		warnings: [],
	};
	const cache: DiscoveryCache = { version: 1, profiles: { "baudwll-1": cachedProfile } };
	const config: ManagedConfig = { version: 1, profiles: { "baudwll-1": profile(profileOverrides) } };
	const result = generateModelsConfig(config, cache, runtime);
	const model = result.config.providers["baudwll-1"]?.models?.[0];
	if (!model) throw new Error("model was not generated");
	return model;
}

describe("endpoint-reported limits in /models", () => {
	it("lifts limit fields reported next to the model id", () => {
		const result = parseEndpointModels({
			data: [
				{
					id: "deepseek-v4.1-flash",
					object: "model",
					owned_by: "baudwell",
					context_length: 1_000_000,
					supported_parameters: ["max_tokens", "tools"],
					plan_note: "Included in your plan",
				},
			],
		});
		expect(result.models[0]!.metadata).toEqual({ context_length: 1_000_000 });
	});

	it("prefers a nested metadata object over top-level fields for the same key", () => {
		const result = parseEndpointModels({
			data: [{ id: "m", context_length: 1_000, metadata: { context_length: 272_000, max_output_tokens: 32_000 } }],
		});
		expect(result.models[0]!.metadata).toEqual({ context_length: 272_000, max_output_tokens: 32_000 });
	});

	it("records only the limits the endpoint actually reported", () => {
		const candidates = buildParameterCandidates({
			endpointModelId: "deepseek-v4.1-flash",
			endpointModel: { id: "deepseek-v4.1-flash", metadata: { context_length: 1_000_000 } },
			api: "openai-completions",
			builtInModels: [builtIn("malibu", 128_000, 16_384), builtIn("opencode-go", 1_000_000, 384_000)],
			modelsDevModels: [],
		});
		const endpointCandidate = candidates.find((item) => item.sourceType === "endpoint-metadata");
		expect(endpointCandidate?.reportedLimits).toEqual({ contextWindow: 1_000_000 });
		// The candidate's own ModelConfig still carries its placeholders; the generator
		// is what fills unreported fields from a real source.
		expect(endpointCandidate?.model.maxTokens).toBe(16_384);
	});
});

describe("generated limits with endpoint-reported metadata", () => {
	it("beats a third-party 128k placeholder with the endpoint's own context window", () => {
		const model = generatedModel([
			candidate("pi:malibu:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 128_000, maxTokens: 16_384 }),
			candidate("pi:opencode-go:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 1_000_000, maxTokens: 384_000 }),
			candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 1_000_000, maxTokens: 16_384 }, { contextWindow: 1_000_000 }),
		]);
		expect(model.contextWindow).toBe(1_000_000);
	});

	it("overlays every limit the endpoint reports", () => {
		const model = generatedModel([
			candidate("pi:opencode-go:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 1_000_000, maxTokens: 384_000 }),
			candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 774_000, maxTokens: 123_000 }, { contextWindow: 774_000, maxTokens: 123_000 }),
		]);
		expect(model.contextWindow).toBe(774_000);
		expect(model.maxTokens).toBe(123_000);
	});

	it("fills an unreported half from a real source when the endpoint source is selected", () => {
		const model = generatedModel(
			[
				candidate("pi:opencode-go:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 1_000_000, maxTokens: 384_000 }),
				candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 1_000_000, maxTokens: 16_384 }, { contextWindow: 1_000_000 }),
			],
			{ parameterSourceSelections: { "deepseek-v4.1-flash": "endpoint-metadata:deepseek-v4.1-flash" } },
		);
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(384_000);
	});

	it("lets the profile wildcard override still win over endpoint-reported limits", () => {
		const model = generatedModel(
			[
				candidate("pi:opencode-go:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 1_000_000, maxTokens: 384_000 }),
				candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 1_000_000, maxTokens: 16_384 }, { contextWindow: 1_000_000 }),
			],
			{ modelOverrides: { [MODEL_OVERRIDE_WILDCARD]: { contextWindow: 500_000, maxTokens: 32_000 } } },
		);
		expect(model.contextWindow).toBe(500_000);
		expect(model.maxTokens).toBe(32_000);
	});
});

describe("metadata lifting stays narrow", () => {
	it("ignores top-level non-limit fields so an unknown model stays unsourced", () => {
		const result = parseEndpointModels({
			data: [{ id: "mystery", name: "Mystery", owned_by: "acme", input_cost: 1, pricing: { input: 1 }, modalities: ["text"] }],
		});
		expect(result.models[0]!.metadata).toBeUndefined();
	});

	it("ignores limits that are not positive safe integers", () => {
		const candidates = buildParameterCandidates({
			endpointModelId: "m",
			endpointModel: { id: "m", metadata: { context_length: -5, max_output_tokens: 12.5 } },
			api: "openai-completions",
			builtInModels: [],
			modelsDevModels: [],
		});
		const endpointCandidate = candidates.find((item) => item.sourceType === "endpoint-metadata");
		expect(endpointCandidate?.reportedLimits).toBeUndefined();
		expect(endpointCandidate?.model.contextWindow).toBe(128_000);
	});
});

describe("model manager and generator agree on endpoint limits", () => {
	it("uses endpoint-reported context for the inherited baseline the editor clears against", () => {
		const cached: CachedModel = {
			id: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			available: true,
			candidates: [
				candidate("pi:malibu:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 128_000, maxTokens: 16_384 }),
				candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 1_000_000, maxTokens: 16_384 }, { contextWindow: 1_000_000 }),
			],
		};
		const inherited = resolveInheritedModel({ profile: profile(), cacheModel: cached });
		expect(inherited.contextWindow).toBe(1_000_000);
	});

	it("carries baudwell's reported context through discovery, refresh, generation and the manager", async () => {
		const discovery = parseEndpointModels({
			data: [
				{
					id: "deepseek-v4.1-flash",
					object: "model",
					owned_by: "baudwell",
					context_length: 1_000_000,
					supported_parameters: ["max_tokens"],
				},
			],
		});
		const baudwell = profile();
		const builtIns = [builtIn("malibu", 128_000, 16_384), builtIn("opencode-go", 1_000_000, 384_000)];
		const cache = await refreshProfileCache({
			profile: baudwell,
			runtime: { adapters: ["openai-completions"], builtInModels: builtIns },
			modelsDevModels: [],
			discoveryResult: { models: discovery.models, warnings: discovery.warnings },
		});
		const config: ManagedConfig = { version: 1, profiles: { "baudwll-1": baudwell } };
		const generated = generateModelsConfig(config, { profiles: { "baudwll-1": cache } }, runtime);
		const model = generated.config.providers["baudwll-1"]!.models![0]!;
		expect(model.contextWindow).toBe(1_000_000);
		const inherited = resolveInheritedModel({ profile: baudwell, cacheModel: cache.models["deepseek-v4.1-flash"]! });
		expect(inherited.contextWindow).toBe(model.contextWindow);
		expect(inherited.maxTokens).toBe(model.maxTokens);
	});

	it("keeps endpoint limits when a third-party parameter source is pinned", () => {
		const model = generatedModel(
			[
				candidate("pi:malibu:deepseek-v4.1-flash", "pi-built-in", { contextWindow: 128_000, maxTokens: 16_384 }),
				candidate("endpoint-metadata:deepseek-v4.1-flash", "endpoint-metadata", { contextWindow: 1_000_000, maxTokens: 16_384 }, { contextWindow: 1_000_000 }),
			],
			{ parameterSourceSelections: { "deepseek-v4.1-flash": "pi:malibu:deepseek-v4.1-flash" } },
		);
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(16_384);
	});
});
