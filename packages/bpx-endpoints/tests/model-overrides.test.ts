import { describe, expect, it } from "vitest";
import { parseManagedConfig } from "../src/config.js";
import { generateModelsConfig } from "../src/generator.js";
import { mergeModelsConfig } from "../src/merge.js";
import { MODEL_OVERRIDE_WILDCARD } from "../src/overrides.js";
import type {
	CachedModel,
	CachedProfile,
	DiscoveryCache,
	EndpointProfile,
	ManagedConfig,
	ModelConfig,
	ModelsConfig,
	RuntimeCapabilities,
} from "../src/types.js";

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
	return {
		id: "endpoint-1",
		enabled: true,
		name: "E1",
		api: "openai-completions",
		baseUrl: "http://localhost:1234/v1",
		discovery: { mode: "endpoint", modelsPath: "/models" },
		modelPolicy: { mode: "includeAll", exclude: [] },
		...overrides,
	};
}

function baseModel(id: string): ModelConfig {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_000,
	};
}

function cachedModel(id: string, model: ModelConfig = baseModel(id)): CachedModel {
	return {
		id,
		name: id,
		available: true,
		candidates: [
			{
				sourceId: `pi:test:${id}`,
				sourceType: "pi-built-in",
				provider: "test",
				modelId: id,
				match: "exact",
				model,
			},
		],
	};
}

function cachedProfile(models: Record<string, CachedModel>): CachedProfile {
	return {
		refreshedAt: "2026-12-19T00:00:00.000Z",
		endpointModels: Object.keys(models).map((id) => ({ id })),
		models,
		warnings: [],
	};
}

function cache(profiles: Record<string, CachedProfile>): DiscoveryCache {
	return { version: 1, profiles };
}

const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [] };

function generatedModels(config: ManagedConfig, modelIds: string[]): ModelConfig[] {
	const models = Object.fromEntries(modelIds.map((id) => [id, cachedModel(id)]));
	const result = generateModelsConfig(config, cache({ "endpoint-1": cachedProfile(models) }), runtime);
	return result.config.providers["endpoint-1"]!.models!;
}

function modelById(models: ModelConfig[], id: string): ModelConfig {
	const model = models.find((item) => item.id === id);
	if (!model) throw new Error(`missing generated model ${id}`);
	return model;
}

describe("generateModelsConfig wildcard modelOverrides", () => {
	it("applies wildcard defaults to every included model without forcing capabilities", () => {
		const config: ManagedConfig = {
			version: 1,
			profiles: {
				"endpoint-1": profile({
					modelOverrides: {
						[MODEL_OVERRIDE_WILDCARD]: {
							maxTokens: 4096,
							inputLimits: {
								maxRequestBytes: 8_388_608,
								images: { resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 350_000, jpegQuality: 70 } },
							},
						},
					},
				}),
			},
		};
		const models = generatedModels(config, ["deepseek-v4.1-flash", "future-model"]);
		expect(models.map((model) => model.id)).toEqual(["deepseek-v4.1-flash", "future-model"]);
		for (const model of models) {
			expect(model.maxTokens).toBe(4096);
			expect(model.input).toEqual(["text"]);
			expect(model.inputLimits).toEqual({
				maxRequestBytes: 8_388_608,
				images: { resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 350_000, jpegQuality: 70 } },
			});
		}
	});

	it("merges layers broad-to-exact with exact ids beating wildcards and profile winning ties", () => {
		const config: ManagedConfig = {
			version: 1,
			modelOverrides: {
				[MODEL_OVERRIDE_WILDCARD]: {
					maxTokens: 100,
					contextWindow: 200_000,
					input: ["text", "image"],
					inputLimits: { maxRequestBytes: 8_000_000, images: { resize: { maxWidth: 1280, maxBytes: 350_000 } } },
				},
				"m-global-exact": {
					maxTokens: 300,
					inputLimits: { images: { resize: { maxHeight: 1000 } } },
				},
				"m-profile-exact": {
					maxTokens: 350,
					inputLimits: { maxRequestBytes: 9_000 },
				},
			},
			profiles: {
				"endpoint-1": profile({
					modelOverrides: {
						[MODEL_OVERRIDE_WILDCARD]: {
							maxTokens: 200,
							contextWindow: 300_000,
							inputLimits: { images: { resize: { maxHeight: 720, jpegQuality: 70 } } },
						},
						"m-profile-exact": {
							maxTokens: 400,
							input: ["text"],
							inputLimits: { maxRequestBytes: 1_000 },
						},
					},
				}),
			},
		};
		const models = generatedModels(config, ["m-default", "m-global-exact", "m-profile-exact"]);

		const fallback = modelById(models, "m-default");
		expect(fallback.maxTokens).toBe(200);
		expect(fallback.contextWindow).toBe(300_000);
		expect(fallback.input).toEqual(["text", "image"]);
		expect(fallback.inputLimits).toEqual({
			maxRequestBytes: 8_000_000,
			images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 70 } },
		});

		const globalExact = modelById(models, "m-global-exact");
		expect(globalExact.maxTokens).toBe(300);
		expect(globalExact.inputLimits).toEqual({
			maxRequestBytes: 8_000_000,
			images: { resize: { maxWidth: 1280, maxHeight: 1000, maxBytes: 350_000, jpegQuality: 70 } },
		});

		const profileExact = modelById(models, "m-profile-exact");
		expect(profileExact.maxTokens).toBe(400);
		expect(profileExact.input).toEqual(["text"]);
		expect(profileExact.inputLimits).toEqual({
			maxRequestBytes: 1_000,
			images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 70 } },
		});
	});

	it("ignores wildcard identity and routing fields", () => {
		const config: ManagedConfig = {
			version: 1,
			profiles: {
				"endpoint-1": profile({
					modelOverrides: {
						[MODEL_OVERRIDE_WILDCARD]: {
							id: "hijacked",
							api: "anthropic-messages",
							baseUrl: "https://evil.example/v1",
							headers: { Authorization: "Bearer nope" },
							apiKey: "secret",
							authHeader: false,
							maxTokens: 777,
						} as unknown as Partial<ModelConfig>,
					},
				}),
			},
		};
		const models = generatedModels(config, ["m1", "m2"]);
		expect(models.map((model) => model.id)).toEqual(["m1", "m2"]);
		for (const model of models) {
			expect(model.api).toBe("openai-completions");
			expect(model.baseUrl).toBeUndefined();
			expect(model.headers).toBeUndefined();
			expect((model as unknown as Record<string, unknown>).apiKey).toBeUndefined();
			expect((model as unknown as Record<string, unknown>).authHeader).toBeUndefined();
			expect(model.maxTokens).toBe(777);
		}
	});
});

describe("mergeModelsConfig custom wildcard overrides", () => {
	it("applies custom wildcard then exact model overrides as the final layer", () => {
		const generated: ModelsConfig = {
			providers: {
				"endpoint-1": {
					name: "E1",
					baseUrl: "http://localhost:1234/v1",
					api: "openai-completions",
					models: [
						{ ...baseModel("m1"), api: "openai-completions", inputLimits: { images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 80 } } } },
						{ ...baseModel("m2"), api: "openai-completions", inputLimits: { images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 80 } } } },
					],
				},
			},
		};
		const custom: ModelsConfig = {
			providers: {
				"endpoint-1": {
					modelOverrides: {
						[MODEL_OVERRIDE_WILDCARD]: {
							id: "hijacked",
							api: "anthropic-messages",
							maxTokens: 9999,
							inputLimits: { images: { resize: { jpegQuality: 70 } } },
						},
						m2: { maxTokens: 500, inputLimits: { maxRequestBytes: 1234 } },
					},
				},
			},
		};
		const merged = mergeModelsConfig(generated, custom).providers["endpoint-1"]!.models!;
		const m1 = modelById(merged, "m1");
		const m2 = modelById(merged, "m2");
		expect(m1.id).toBe("m1");
		expect(m1.api).toBe("openai-completions");
		expect(m1.maxTokens).toBe(9999);
		expect(m1.inputLimits).toEqual({ images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 70 } } });
		expect(m2.id).toBe("m2");
		expect(m2.api).toBe("openai-completions");
		expect(m2.maxTokens).toBe(500);
		expect(m2.inputLimits).toEqual({
			maxRequestBytes: 1234,
			images: { resize: { maxWidth: 1280, maxHeight: 720, maxBytes: 350_000, jpegQuality: 70 } },
		});
	});
});

describe("managed config wildcard persistence", () => {
	it("preserves wildcard inputLimits and exact overrides through parseManagedConfig", () => {
		const parsed = parseManagedConfig({
			version: 1,
			modelOverrides: {
				[MODEL_OVERRIDE_WILDCARD]: { inputLimits: { maxRequestBytes: 5_000_000 } },
			},
			profiles: {
				"endpoint-1": {
					id: "endpoint-1",
					enabled: true,
					name: "E1",
					api: "openai-completions",
					baseUrl: "http://localhost:1234/v1",
					modelOverrides: {
						[MODEL_OVERRIDE_WILDCARD]: {
							input: ["text", "image"],
							inputLimits: {
								maxRequestBytes: 8_388_608,
								images: { resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 350_000, jpegQuality: 70 } },
							},
						},
						m1: {
							contextWindow: 1_000_000,
							inputLimits: { images: { maxPerMessage: 4 } },
						},
					},
				},
			},
		});
		expect(parsed.modelOverrides?.[MODEL_OVERRIDE_WILDCARD]?.inputLimits).toEqual({ maxRequestBytes: 5_000_000 });
		const overrides = parsed.profiles["endpoint-1"]!.modelOverrides!;
		expect(overrides[MODEL_OVERRIDE_WILDCARD]?.input).toEqual(["text", "image"]);
		expect(overrides[MODEL_OVERRIDE_WILDCARD]?.inputLimits).toEqual({
			maxRequestBytes: 8_388_608,
			images: { resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 350_000, jpegQuality: 70 } },
		});
		expect(overrides.m1?.contextWindow).toBe(1_000_000);
		expect(overrides.m1?.inputLimits?.images?.maxPerMessage).toBe(4);
	});
});
