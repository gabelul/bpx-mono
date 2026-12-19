/**
 * AsyncLocalStorage-scoped fetch override.
 *
 * Modern pi-ai adapters honour `options.fetch`, which is the primary injection
 * path. Older pi-ai builds (0.80.x) call `globalThis.fetch` directly and expose
 * no fetch option, so the queued provider stream runs inside an ALS scope that
 * redirects those calls to the scheduler fetch. Calls outside a queued provider
 * stream always delegate to the original fetch untouched.
 */

import { AsyncLocalStorage } from "node:async_hooks";

type FetchFunction = typeof globalThis.fetch;

const scope = new AsyncLocalStorage<FetchFunction>();
const nativeFetch = globalThis.fetch.bind(globalThis);
let installed = false;

export function installQueuedFetchScope(): void {
	if (installed) return;
	installed = true;
	const scoped = ((input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]) => {
		const override = scope.getStore();
		if (override) return override(input, init);
		return nativeFetch(input, init);
	}) as FetchFunction;
	globalThis.fetch = scoped;
}

export function runWithQueuedFetch<T>(fetchFn: FetchFunction, run: () => T): T {
	installQueuedFetchScope();
	return scope.run(fetchFn, run);
}

/** Fetch implementation that always bypasses the ALS override (used to call the loopback daemon). */
export function rawFetch(input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]): ReturnType<FetchFunction> {
	return nativeFetch(input, init);
}
