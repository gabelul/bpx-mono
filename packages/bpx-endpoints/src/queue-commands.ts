/**
 * /endpoints queue — status, stats, clear, cancel, pause, resume, reset-stats.
 *
 * UI-facing handlers live here; the daemon protocol and queue math stay in
 * src/scheduler/*. No prompts, completions, API keys or headers are displayed.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { overlayThemeFromPi, ReadOnlyTextOverlay } from "./tui.js";
import { getConfigPaths, loadManagedConfig } from "./io.js";
import { effectiveEndpointQueueConfig } from "./queue-config.js";
import { SchedulerRuntime } from "./scheduler/client.js";
import { getSchedulerPaths } from "./scheduler/state.js";
import { DEFAULT_SCHEDULER_IDLE_MS, type GroupStatus, type RequestInfo, type SchedulerStatus } from "./scheduler/protocol.js";
import type { ManagedConfig } from "./types.js";

const SUBCOMMANDS = ["status", "stats", "clear", "cancel", "pause", "resume", "reset-stats", "doctor"];

export function queueSubcommands(): string[] {
	return SUBCOMMANDS;
}

export async function runQueueCommand(ctx: ExtensionCommandContext, args: string[]): Promise<void> {
	const subcommand = args[0] ?? "status";
	const paths = getConfigPaths();
	const managed = (await loadManagedConfig(paths)).value;
	const idleTimeoutMs = managed?.settings?.schedulerIdleTimeoutMs ?? DEFAULT_SCHEDULER_IDLE_MS;
	const runtime = new SchedulerRuntime({ paths: getSchedulerPaths(), idleTimeoutMs, routes: [] });
	if (subcommand === "status") {
		const status = await runtime.getStatus();
		await showText(ctx, "Queue status", formatQueueStatus(status, managed, idleTimeoutMs));
		return;
	}
	if (subcommand === "stats") {
		const status = await runtime.getStatus();
		await showText(ctx, "Queue stats", formatQueueStats(status));
		return;
	}
	if (subcommand === "pause" || subcommand === "resume") {
		const endpointId = args[1];
		if (!endpointId) return ctx.ui.notify(`Usage: /endpoints queue ${subcommand} <endpoint-id>`, "warning");
		const result = await runtime.command(subcommand, { endpointId });
		ctx.ui.notify(result.ok ? `${subcommand === "pause" ? "Paused" : "Resumed"} queue for ${endpointId}.` : `Queue ${subcommand} failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
		return;
	}
	if (subcommand === "clear") {
		const endpointId = args[1];
		if (!endpointId) return ctx.ui.notify("Usage: /endpoints queue clear <endpoint-id>", "warning");
		const status = await runtime.getStatus();
		const pending = status ? waitingRequestsForEndpoint(status, endpointId).length : 0;
		const confirmed = await ctx.ui.confirm(
			"Clear pending queue",
			`Cancel ${pending} pending request${pending === 1 ? "" : "s"} for ${endpointId}? Active requests are not interrupted.`,
		);
		if (!confirmed) return;
		const result = await runtime.command("clear", { endpointId });
		ctx.ui.notify(result.ok ? `Canceled ${result.count ?? 0} pending request${result.count === 1 ? "" : "s"} for ${endpointId}.` : `Queue clear failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
		return;
	}
	if (subcommand === "cancel") {
		const requestId = args[1];
		if (!requestId) return ctx.ui.notify("Usage: /endpoints queue cancel <request-id>", "warning");
		const status = await runtime.getStatus();
		const active = status ? findRequest(status, requestId)?.state === "active" : false;
		if (active) {
			const confirmed = await ctx.ui.confirm(
				"Cancel active request",
				`Request ${requestId} is actively streaming to the provider. Cancel it and abort the upstream request?`,
			);
			if (!confirmed) return;
		}
		const result = await runtime.command("cancel", { requestId, allowActive: active });
		ctx.ui.notify(result.ok ? `Canceled ${active ? "active" : "queued"} request ${requestId}.` : `Queue cancel failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
		return;
	}
	if (subcommand === "reset-stats") {
		const confirmed = await ctx.ui.confirm("Reset queue stats", "Reset completed, canceled, 429 and wait-time counters for all concurrency groups?");
		if (!confirmed) return;
		const result = await runtime.command("reset-stats", {});
		ctx.ui.notify(result.ok ? "Queue stats reset." : `Reset failed: ${result.error ?? "unknown error"}`, result.ok ? "info" : "error");
		return;
	}
	ctx.ui.notify(`Unknown /endpoints queue command: ${subcommand}. Try: ${SUBCOMMANDS.join(", ")}`, "error");
}

export function formatQueueStatus(status: SchedulerStatus | undefined, managed: ManagedConfig | undefined, idleTimeoutMs: number): string {
	if (!status) {
		const lines = [
			"bpx-endpoints queue status",
			"Scheduler: not running (starts automatically on the next queued inference request).",
			`Idle shutdown: ${formatDuration(idleTimeoutMs)}`,
		];
		const queuedProfiles = managed ? Object.values(managed.profiles).filter((profile) => profile.queue?.enabled) : [];
		if (queuedProfiles.length > 0) {
			lines.push("", "Configured queue profiles:");
			for (const profile of queuedProfiles) {
				const effective = effectiveEndpointQueueConfig(profile);
				lines.push(
					`  ${profile.id}: maxConcurrent=${effective.maxConcurrent} maxQueue=${effective.maxQueueSize} timeout=${formatDuration(effective.queueTimeoutMs)} group=${effective.concurrencyGroup} strategy=${effective.strategy} retryOnBusy=${effective.retryOnBusy ? "on" : "off"} maxRetries=${effective.maxRetries} retryDelay=${formatDuration(effective.retryDelayMs)}`,
				);
			}
		}
		return lines.join("\n");
	}
	const lines = [
		"bpx-endpoints queue status",
		`Scheduler: pid ${status.pid} · uptime ${formatDuration(status.uptimeMs)} · idle timeout ${formatDuration(status.idleTimeoutMs)}`,
		`Totals: ${status.totals.groups} group${status.totals.groups === 1 ? "" : "s"} · ${status.totals.active} active · ${status.totals.waiting} waiting`,
	];
	if (status.groups.length === 0) {
		lines.push("", "No concurrency groups registered yet. Send an inference request to register the endpoint routes.");
		return lines.join("\n");
	}
	for (const group of status.groups) {
		lines.push("", formatGroup(group));
	}
	return lines.join("\n");
}

export function formatQueueStats(status: SchedulerStatus | undefined): string {
	if (!status) return "bpx-endpoints queue stats\nScheduler is not running.";
	const lines = ["bpx-endpoints queue stats"];
	if (status.groups.length === 0) lines.push("No groups registered.");
	for (const group of status.groups) {
		lines.push(
			`${group.id}: completed=${group.stats.completed} failed=${group.stats.failed} canceled=${group.stats.canceled} timedOut=${group.stats.timedOut} upstream429=${group.stats.upstream429} retried=${group.stats.retried} avgWait=${group.stats.avgWaitMs}ms p95Wait=${group.stats.p95WaitMs}ms`,
		);
	}
	return lines.join("\n");
}

function formatGroup(group: GroupStatus): string {
	const lines: string[] = [];
	const title = `${group.id}  active ${group.activeCount}/${group.policy.maxConcurrent}  waiting ${group.waitingCount}/${group.policy.maxQueueSize}${group.paused ? "  PAUSED" : ""}${group.cooldownRemainingMs > 0 ? `  cooldown ${formatDuration(group.cooldownRemainingMs)}` : ""}`;
	lines.push(title);
	lines.push(`  profiles: ${group.profileIds.join(", ") || "(none)"}  strategy=${group.policy.strategy}  timeout=${formatDuration(group.policy.queueTimeoutMs)}`);
	if (group.conflicts.length > 0) lines.push(`  conflicts: ${group.conflicts.join("; ")}`);
	lines.push(
		`  stats: completed=${group.stats.completed} failed=${group.stats.failed} canceled=${group.stats.canceled} timedOut=${group.stats.timedOut} upstream429=${group.stats.upstream429} retried=${group.stats.retried} avgWait=${group.stats.avgWaitMs}ms p95=${group.stats.p95WaitMs}ms`,
	);
	if (group.active.length === 0 && group.waiting.length === 0) {
		lines.push("  (idle)");
		return lines.join("\n");
	}
	if (group.active.length > 0) {
		lines.push("  active:");
		for (const request of group.active) lines.push(`    ${formatRequest(request)}`);
	}
	if (group.waiting.length > 0) {
		lines.push("  waiting:");
		for (const request of group.waiting) lines.push(`    ${formatRequest(request)}`);
	}
	return lines.join("\n");
}

function formatRequest(request: RequestInfo): string {
	const position = request.queuePosition !== undefined ? `#${request.queuePosition} ` : "";
	const parts = [
		`${position}${request.id}`,
		`model=${request.model ?? "?"}`,
		`pid=${request.clientPid ?? "?"}`,
		request.sessionId ? `session=${request.sessionId}` : undefined,
		request.project ? `project=${request.project}` : undefined,
		`retries=${request.retries}`,
		`age=${formatDuration(request.ageMs)}`,
		`wait=${formatDuration(request.waitMs)}`,
	].filter((part): part is string => part !== undefined);
	return parts.join("  ");
}

export function waitingRequestsForEndpoint(status: SchedulerStatus, endpointId: string): RequestInfo[] {
	return status.groups.filter((group) => group.profileIds.includes(endpointId)).flatMap((group) => group.waiting);
}

export function findRequest(status: SchedulerStatus, requestId: string): { request: RequestInfo; state: "active" | "waiting" } | undefined {
	for (const group of status.groups) {
		const active = group.active.find((request) => request.id === requestId);
		if (active) return { request: active, state: "active" };
		const waiting = group.waiting.find((request) => request.id === requestId);
		if (waiting) return { request: waiting, state: "waiting" };
	}
	return undefined;
}

function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
	const minutes = Math.floor(seconds / 60);
	const restSeconds = Math.round(seconds % 60);
	if (minutes < 60) return restSeconds > 0 ? `${minutes}m${restSeconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${minutes % 60}m`;
}

async function showText(ctx: ExtensionCommandContext, title: string, content: string): Promise<void> {
	const width = Math.min(120, Math.floor((process.stdout.columns || 100) * 0.9));
	await ctx.ui.custom<void>(
		(_tui, theme, _keybindings, close) => new ReadOnlyTextOverlay(title, content, close, overlayThemeFromPi(theme)),
		{ overlay: true, overlayOptions: () => ({ width, minWidth: 80, maxHeight: "85%" }) },
	);
}
