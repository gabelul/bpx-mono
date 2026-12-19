import type { EndpointProfile, ModelConfig } from "./types.js";

/** Reserved modelOverrides key that applies defaults to every included model. */
export const MODEL_OVERRIDE_WILDCARD = "*";

/**
 * Fields a wildcard override must never change. Identity and transport routing
 * are per-model decisions; a wildcard default applies model metadata only.
 */
const WILDCARD_IGNORED_FIELDS = ["id", "api", "baseUrl", "headers", "apiKey", "authHeader"] as const;

type ModelOverride = Partial<ModelConfig>;

/**
 * Return a copy of a wildcard override without identity or routing fields.
 * Exact model-id overrides keep their existing behavior.
 */
export function sanitizeWildcardOverride(override: ModelOverride | undefined): ModelOverride | undefined {
	if (!override) return undefined;
	const sanitized = { ...override };
	for (const field of WILDCARD_IGNORED_FIELDS) delete (sanitized as Record<string, unknown>)[field];
	return sanitized;
}

/**
 * Build the managed override merge chain for a model. Broad defaults apply
 * first, exact model ids last; at equal specificity the profile beats global.
 * Order: global["*"] -> profile["*"] -> global[id] -> profile[id].
 */
export function managedModelOverrideLayers(
	globalOverrides: Record<string, ModelOverride> | undefined,
	profile: EndpointProfile | undefined,
	modelId: string,
): ModelOverride[] {
	const layers = [
		sanitizeWildcardOverride(globalOverrides?.[MODEL_OVERRIDE_WILDCARD]),
		sanitizeWildcardOverride(profile?.modelOverrides?.[MODEL_OVERRIDE_WILDCARD]),
		globalOverrides?.[modelId],
		profile?.modelOverrides?.[modelId],
	];
	return layers.filter((layer): layer is ModelOverride => layer !== undefined);
}

/**
 * Build the models.custom.json override chain for a model. Custom overrides
 * are the final layer, wildcard default before exact model id.
 */
export function customModelOverrideLayers(
	overrides: Record<string, ModelOverride> | undefined,
	modelId: string,
): ModelOverride[] {
	const layers = [
		sanitizeWildcardOverride(overrides?.[MODEL_OVERRIDE_WILDCARD]),
		overrides?.[modelId],
	];
	return layers.filter((layer): layer is ModelOverride => layer !== undefined);
}
