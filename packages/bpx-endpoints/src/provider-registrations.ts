/**
 * Expand a logical queued endpoint profile into physical provider
 * registrations when its models use more than one API transport.
 *
 * Pi dispatches an extension's streamSimple only for models whose api equals
 * the provider's registered api. A queued profile with mixed per-model api
 * overrides therefore needs one provider entry per API; all derived entries
 * keep the logical profile's queue settings and concurrency group.
 */

import { resolveEndpointQueueConfig } from "./queue-config.js";
import type { DoctorIssue, EndpointProfile, ManagedConfig, ModelConfig, ModelsConfig, ProviderConfig } from "./types.js";

export interface PhysicalProviderRegistration {
	providerId: string;
	logicalProfileId: string;
	api: string;
	providerConfig: ProviderConfig;
	profile: EndpointProfile | undefined;
}

export interface ProviderExpansionResult {
	registrations: PhysicalProviderRegistration[];
	issues: DoctorIssue[];
}

/** Deterministic alias for a non-primary API of a queued logical profile. */
export function derivedProviderId(profileId: string, api: string): string {
	const safeApi = api.replace(/[^A-Za-z0-9._-]+/g, "-");
	return `${profileId}--${safeApi}`;
}

export function expandQueuedProviderRegistrations(effective: ModelsConfig, managed: ManagedConfig | undefined): ProviderExpansionResult {
	const registrations: PhysicalProviderRegistration[] = [];
	const issues: DoctorIssue[] = [];
	const reservedIds = new Set(Object.keys(effective.providers));

	for (const [providerId, providerConfig] of Object.entries(effective.providers)) {
		const profile = managed?.profiles[providerId];
		if (!profile || !resolveEndpointQueueConfig(profile)) {
			registrations.push({
				providerId,
				logicalProfileId: providerId,
				api: providerConfig.api ?? profile?.api ?? "",
				providerConfig,
				profile,
			});
			continue;
		}
		const providerApi = providerConfig.api ?? profile.api;
		const models = providerConfig.models ?? [];
		if (models.length === 0) {
			registrations.push({ providerId, logicalProfileId: providerId, api: providerApi, providerConfig, profile });
			continue;
		}
		const groups = new Map<string, ModelConfig[]>();
		for (const model of models) {
			const api = model.api ?? providerApi;
			const list = groups.get(api) ?? [];
			list.push(model);
			groups.set(api, list);
		}
		const apis = [...groups.keys()].sort((a, b) => a.localeCompare(b));
		const primaryApi = groups.has(providerApi) ? providerApi : apis[0]!;
		const orderedApis = [primaryApi, ...apis.filter((api) => api !== primaryApi)];
		const planned = orderedApis.map((api) => ({
			api,
			providerId: api === primaryApi ? providerId : derivedProviderId(providerId, api),
		}));
		const plannedIds = planned.map((entry) => entry.providerId);
		const duplicate = plannedIds.find((id, index) => plannedIds.indexOf(id) !== index);
		const collision = planned.find((entry) => entry.providerId !== providerId && reservedIds.has(entry.providerId));
		if (duplicate || collision) {
			const conflictId = duplicate ?? collision!.providerId;
			issues.push({
				level: "error",
				code: "queue_provider_id_collision",
				profileId: profile.id,
				message: `Endpoint ${profile.id}: derived provider id ${conflictId} collides with another provider. Rename the profile or model api so queued mixed-API registrations have unique ids. Provider not generated.`,
			});
			for (const entry of planned) reservedIds.add(entry.providerId);
			continue;
		}
		for (const entry of planned) {
			const modelsForApi = groups.get(entry.api) ?? [];
			const isPrimary = entry.providerId === providerId;
			const physicalName = isPrimary ? providerConfig.name : `${providerConfig.name ?? providerId} (${entry.api})`;
			const physicalConfig: ProviderConfig = {
				...providerConfig,
				...(physicalName !== undefined ? { name: physicalName } : {}),
				api: entry.api,
				models: modelsForApi.map((model) => ({ ...model })),
			};
			registrations.push({
				providerId: entry.providerId,
				logicalProfileId: profile.id,
				api: entry.api,
				providerConfig: physicalConfig,
				profile,
			});
			reservedIds.add(entry.providerId);
		}
	}
	return { registrations, issues };
}
