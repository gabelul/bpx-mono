/**
 * API-wide streamSimple dispatcher keyed by model.provider.
 *
 * pi-ai's compatibility registry stores one streamSimple per API string, while
 * pi registers a custom provider's streamSimple against its config.api. With
 * several managed providers sharing an API, the last registration would
 * otherwise intercept every one of them. This dispatcher keeps one handler per
 * provider id and delegates unmatched models to the previously registered API
 * provider (normally the built-in adapter).
 */

import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";

export type ProviderStreamSimple = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

interface DispatchState {
	previous?: ProviderStreamSimple;
	handlers: Map<string, ProviderStreamSimple>;
	dispatcher: ProviderStreamSimple;
}

const dispatchStates = new Map<string, DispatchState>();

function stateFor(api: string): DispatchState {
	let state = dispatchStates.get(api);
	if (state) return state;
	const previous = getApiProvider(api)?.streamSimple as unknown as ProviderStreamSimple | undefined;
	const handlers = new Map<string, ProviderStreamSimple>();
	const dispatcher: ProviderStreamSimple = (model, context, options) => {
		const handler = handlers.get(model.provider);
		if (handler) return handler(model, context, options);
		if (previous) return previous(model, context, options);
		throw new Error(`No API provider registered for api: ${api}`);
	};
	state = { previous, handlers, dispatcher };
	dispatchStates.set(api, state);
	return state;
}

/** Register a provider's streamSimple handler and return the API dispatcher to pass to pi. */
export function registerProviderStreamSimple(providerId: string, api: string, handler: ProviderStreamSimple): ProviderStreamSimple {
	const state = stateFor(api);
	state.handlers.set(providerId, handler);
	return state.dispatcher;
}

/** Remove a provider's handler after unregistering or failing to register it. */
export function unregisterProviderStreamSimple(providerId: string): void {
	for (const state of dispatchStates.values()) state.handlers.delete(providerId);
}

/** Test isolation: drop cached per-API dispatcher state. */
export function resetProviderStreamDispatchForTests(): void {
	dispatchStates.clear();
}
