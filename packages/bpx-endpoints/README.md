# bpx-endpoints — every model endpoint, one command | pi extension

<p align="center">
  <img src="https://raw.githubusercontent.com/gabelul/bpx-mono/main/packages/bpx-endpoints/.github/assets/hero.png" alt="A small clay robot at a workshop desk, plugged by a thick braided cable into a patch panel of colorful endpoint cables and three tiny homelab machines" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@booplex/bpx-endpoints"><img src="https://img.shields.io/npm/v/@booplex/bpx-endpoints?color=a855f7&labelColor=1a1a2e&logo=npm&logoColor=white" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@booplex/bpx-endpoints"><img src="https://img.shields.io/npm/dm/@booplex/bpx-endpoints?color=2dd4bf&labelColor=1a1a2e" alt="npm downloads"></a>
  <a href="https://github.com/gabelul/bpx-mono/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/gabelul/bpx-mono/ci.yml?branch=main&label=CI&labelColor=1a1a2e&color=a855f7" alt="CI"></a>
</p>

pi ships with presets for the big hosted providers, and that's fine until your models live somewhere pi has never heard of. A load balancer in front of your model accounts. The vLLM box under the desk. A regional gateway with its own key dance. The stock answer is hand-editing `~/.pi/agent/models.json`, then hand-updating it every time the endpoint's model list changes — which is exactly the kind of chore I build tools to kill.

`bpx-endpoints` puts all of it behind one command: `/endpoints`. Point an endpoint at pi and it discovers the model list, pulls parameter metadata from pi's registry plus [models.dev](https://models.dev), generates the config, and registers the endpoint into your live session. One pi-native panel holds the model-by-model knobs; refresh and doctor keep it honest over time. When a provider enforces concurrency limits — one stream per purchased slot, say — an optional shared queue coordinates inference across every Pi process and subagent without touching prompts or models.

Works in [pi](https://pi.dev) (the coding agent, v0.80+).

## What it's for

pi's built-in presets already cover the known providers with correct base URLs and metadata, so this extension doesn't duplicate a preset catalog. It covers everything the presets don't:

- OpenAI-compatible proxies and load balancers
- Self-hosted endpoints (LM Studio, Ollama, vLLM)
- Regional gateways
- Any deployment where you supply the base URL, protocol, and key yourself

## Install

```bash
pi install npm:@booplex/bpx-endpoints
```

## Quick start

1. Run `/endpoints` and press `a` to add an endpoint.
2. Optionally pick a **Preset** first (OpenAI, OpenRouter, Ollama, LM Studio, Anthropic) to fill the protocol, base URL, env-var auth reference and discovery defaults, then confirm or change the preselected **API protocol**. The endpoint id is suggested from the name/host, avoids built-in provider ids, and shows available/already in use inline; type into **Endpoint ID** to stop auto-suggesting. Fill in the key (Authentication → API key), or None for open local endpoints. Pasted API keys and shell-command output are masked while editing, blank keeps an existing key only when staying in the same auth mode, and value edits not visible in public fields use a disposable input so undo/yank cannot leak them.
3. Choose how models are discovered: the endpoint's own `/models` list (default) or manual ids. Press `ctrl+t` to test model discovery free. A successful test unlocks **Discovered models**: preview the returned ids, toggle checkboxes, and press `i` on an explicit action to apply an include-only selection (dismissing with `esc` changes nothing; ids selected earlier but absent from the current list are preserved). Open **Queue & Concurrency** if the provider limits concurrent requests (with nested **Remote Coordinator** for the coordinator-owned proxy), **Request Limits** to set a request-body byte cap and auto-compaction policy, **Automatic Retry** to tune same-provider retries, or **Provider Fallback** to add ordered provider/model fallback targets. Press `ctrl+s` to save.

That's it. The models register into your running pi session immediately — no restart, no hand-written JSON. From the manager you can refresh (`r`, or `R` for every enabled endpoint — disabled profiles are skipped and say so), edit, clone (`y`), delete (`x`), toggle on/off (`o`, or `/endpoints on|off <id>`), drill into per-model settings, or open advanced `models.custom.json` overrides with `c` (labeled advanced overrides). Destructive asks (delete) and prompts (clone id, test message, model switch) appear inside the panel — Pi's own dialogs would render underneath it.

### Model manager

Inside a profile, models are managed in one buffered view (policy, parameter sources, custom overrides and managed model API overrides save together on `ctrl+s`; unsaved changes prompt before discard):

- Type to search, `ctrl+f` cycles filter presets (`all`, `included`, `excluded`, `unavailable`, `missing-source`, `overridden`), and the selected row shows context window, max output, chosen source, match, override count/keys and a `*n` override badge. Model ids get full-width priority with a compact source beside them when there is room; the selected row wraps the full source id and metadata instead of truncating the name.
- `enter` / `space` toggles include; `tab` opens **Parameter Source**; `ctrl+g` marks models; `ctrl+b` opens **Batch Actions** for marked/filtered/all include, include-only and exclude; assign parameter source by source type + provider (each model resolves its own matching source id and skipped models keep their selection, reported as assigned/skipped); and clear custom overrides (including advanced keys) plus managed API overrides with a second `enter` confirmation. The wildcard `*` override is preserved.
- `ctrl+e` opens the inline **Model Fields** editor instead of sequential prompts. It shows effective `· override` vs `· inherited` values (including managed/wildcard/source layers), edits context window, max tokens, cost input/output, reasoning, image input and **Model API**, clears a field with `x` or blank/inherited input, and `R` twice resets editable override fields while keeping advanced keys (`compat`, `thinkingLevelMap`, `inputLimits`, cache costs). Editing cost input/output clears only that subkey. Model API edits are written to the managed profile override; choosing an API explicitly clears any shadowed custom exact `api` override first.
- Save writes a delta against the entries loaded in the editor; if `models.custom.json` changed concurrently for a touched model, the save is rejected instead of overwriting it. Save failures and notices render inside the model view and keep pending edits. Reasoning probe and test-message actions are blocked while dirty (test messages use saved settings, so save first).
- `?` opens the in-view help overlay.

## Commands

```text
/endpoints                 Open the Endpoint Manager
/endpoints add             Add an endpoint through interactive prompts
/endpoints settings        Edit extension settings (same picker as /consult)
/endpoints status          Print a config / cache / generated read-out
/endpoints list            List endpoints
/endpoints refresh         Refresh all enabled endpoints
/endpoints refresh <id>    Refresh a single endpoint
/endpoints test <id> [model]   Send a test message (streams, reports latency)
/endpoints test --all          Batch-test all enabled endpoints (one confirm)
/endpoints probe-reasoning [id]  Probe accepted reasoning_effort values
/endpoints on <id>         Enable an endpoint — models return to the picker
/endpoints off <id>        Disable an endpoint — models leave the picker

/endpoints limits [id]     Show request-body limits, live byte stats and payload breakdown
/endpoints limits <id> maxBodyMiB=8 autoCompactPercent=85 targetPercent=55
                           Set/update a profile's requestLimits and apply immediately
/endpoints compact [id]    Compact the active profile's session with byte-aware compaction
/endpoints doctor          Diagnose config / cache / generated / custom + queue state
/endpoints export [path]   Write masked effective generated + custom config
/endpoints open            Show the config file + state directory paths

/endpoints queue              Detailed live queue view (active, waiting, stats)
/endpoints queue status       Same detail as the bare command
/endpoints queue stats        Compact completed / canceled / 429 / wait counters
/endpoints queue clear <id>   Cancel pending requests for an endpoint (confirms)
/endpoints queue cancel <req> Cancel one request (active cancel asks first)
/endpoints queue pause <id>   Stop dispatching new requests; active ones finish
/endpoints queue resume <id>  Resume dispatch for an endpoint / group
/endpoints queue reset-stats  Reset counters and wait-time samples
/endpoints queue doctor       Full doctor report including queue diagnostics
```

The manager is the primary interface; the subcommands are shortcuts for scripting and recovery. It renders as a framed, solid panel centered at up to 140 columns (90% of the terminal width, capped at 140) — filled with your theme's card background, selected rows highlighted — so it reads as a dialog instead of more chat text. Model management, refresh, and completion happen inside the same panel session; the advanced override layer is one keystroke away.

## Request concurrency and cross-process queueing

Providers like Baudwell, OpenScale and Kourier count **concurrent** inference requests, not tokens or requests per minute. Baudwell's one-stream plan is the sharpest example: two parallel calls get `Your stream is busy with another request.` and the second one dies with a 429. Subagents, extra terminals and independent Pi sessions all hit the same endpoint, so a semaphore inside one extension instance does nothing.

The optional queue makes the limit real across the whole machine.

```json
{
  "profiles": {
    "baudwell": {
      "queue": {
        "enabled": true,
        "maxConcurrent": 1,
        "maxQueueSize": 64,
        "queueTimeoutMs": 600000,
        "strategy": "fifo",
        "concurrencyGroup": "baudwell-main",
        "retryOnBusy": true,
        "maxRetries": 3,
        "retryDelayMs": 5000
      }
    }
  }
}
```

Defaults when `queue.enabled` is true: `maxConcurrent: 1`, `maxQueueSize: 64`, `queueTimeoutMs: 600000` (10 minutes), `strategy: "fifo"`, `concurrencyGroup` = the endpoint id, `retryOnBusy: true`, `maxRetries: 3`, `retryDelayMs: 5000` (`retryOnBusy` enables both 429 and pre-header connection-failure retries). `strategy` accepts `"fifo"` or `"round-robin"`. A profile without a `queue` block behaves exactly as it did before — no daemon, no wrapper, no queue.

### How it works

The extension starts a small local scheduler daemon on demand over a private Unix socket (macOS/Linux) or Windows named pipe:

- One daemon per Pi configuration namespace (`$PI_CODING_AGENT_DIR`, default `~/.pi/agent`), under `bpx-endpoints/scheduler/`. Every Pi process, terminal, working directory and session that uses that namespace discovers and reuses the same daemon.
- Startup races are settled with an exclusive lock file; only one daemon wins and writes `daemon.json` (`0600`). Clients verify the PID **and** the authenticated health endpoint, so PID reuse and stale state files can't fool them.
- There is no TCP listener. The daemon listens on an owner-only (`0600`) Unix socket at `/tmp/bpx-sched-<hash>.sock` (hash of the runtime directory, kept short for the platform socket path limit) or a Windows named pipe `\\.\pipe\bpx-endpoints-<hash>`, and still requires a random 64-character per-instance token on every request. Runtime files live in a `0700` directory; `daemon.log` holds short operational lines only.
- It exits after a configurable inactivity timeout — `settings.schedulerIdleTimeoutMs` (default 300000 = 5 minutes) or `/endpoints settings` — but never while something is active or waiting. Closing one Pi session does not stop the daemon for the others. A crashed daemon is replaced on the next request (or by a stale-state check), with routes re-registered automatically.
- No Docker, Redis, database, cloud service, manual daemon start or global npm install. Node.js built-ins only; macOS and Linux use Unix sockets, Windows uses a named pipe. Aggregate counters and bounded wait samples persist in `stats.json` (`0600`) across restarts and idle shutdown; request metadata and bodies are never persisted.

Provider registration is where the queue gets wired in. The managed config, `models.generated.json` and the registered provider keep the **original upstream `baseUrl`** — model compatibility detection, metadata, reasoning maps, headers, auth, tool calling and multimodal inputs stay on the same path. For a fetch-injectable queued profile the extension adds a `streamSimple` hook that hands pi-ai a scheduler-aware `fetch`; the request is rewritten to the daemon's `/proxy/<routeId>/<path>` route, the daemon acquires a slot and forwards the exact path, query string, method, headers and body upstream. For WebSocket/AWS SDK profiles, the hook opens a lease control channel instead and the daemon grants a slot before the native stream starts. Discovery, refresh, health checks and model-list requests keep using the direct upstream URL and never consume an inference slot.

Older pi-ai builds (0.80.x) ignore a custom `fetch` option and call `globalThis.fetch` directly; the hook runs those streams inside an `AsyncLocalStorage` scope that redirects only calls made by that queued provider stream, so the same implementation works on pi 0.80+ and current pi releases. Loopback proxy traffic itself uses `node:http`, not undici, so Pi's default 5-minute HTTP idle timeout can't kill a request that is legitimately waiting in the local queue. The adapter timeout passed into the provider is extended by `queueTimeoutMs` for the same reason; local waiting is governed by the queue timeout.

A slot is acquired before the request body is read and released only when the upstream response finishes completely — headers, body and the end of an SSE stream. A client abort or disconnect (including a killed Pi process) closes the proxy connection, which aborts the upstream request and frees the slot; a queued request canceled before dispatch never reaches the provider. Streaming is piped with backpressure, never buffered whole. Only requests that hold an active slot buffer their body (so a 429 or a pre-header connection failure can be replayed with the same payload); waiting requests stay paused in the client socket. Exception: a profile with a `requestLimits` byte cap rejects a declared `Content-Length` over the cap with `413 payload_too_large` before queue admission, without holding a slot or waiting in line; chunked uploads without a declared length are bounded while streaming at dispatch. The default active-body cap is 128 MB per request; override with `BPX_SCHEDULER_MAX_BODY_BYTES` for larger multimodal bodies.

### Concurrency groups

`concurrencyGroup` is the shared budget key. Two endpoints that name the same group share one active-request pool even if they have different ids, model ids or API keys. The default is the endpoint id, so separate endpoints stay independent by default. Raw API keys are never used as identifiers.

If two enabled profiles share a group but disagree on settings, nothing silently multiplies capacity: `/endpoints doctor` and `/endpoints queue doctor` report the conflict, and the scheduler runs with conservative limits (`maxConcurrent`, `maxQueueSize`, `queueTimeoutMs`, `maxRetries` take the minimum, `retryOnBusy` requires every member to allow it, `retryDelayMs` takes the maximum, and mixed strategies resolve to `fifo`).

### Scheduling strategies

- **`fifo`** (default): waiting requests dispatch in arrival order. A 429 or connection-failure retry returns to the front of the waiting queue after the group cooldown.
- **`round-robin`**: waiting requests are grouped into lanes by session id (falling back to client PID, then a single anonymous lane). Each lane gets a turn, while requests inside one lane stay FIFO. A 429 or connection-failure retry returns its lane to the front after the cooldown. Lane identity is best-effort metadata from the client — in-process subagents that share a session id share one lane.

Queue size, timeout budgets, cancellation and capacity accounting are identical for both strategies.

### 429 and connection-failure handling

The daemon inspects non-2xx `429` responses before forwarding them and classifies them: concurrent stream/agent-slot exhaustion (`stream is busy`, `too many concurrent`, `every agent ... is busy`, `model is temporarily at capacity`), rate limits, tokens/requests per minute, quota, billing and auth failures. Proxy mode only classifies HTTP `429` responses; a provider capacity busy error embedded inside an HTTP `200` SSE stream is never seen by the daemon and is retried by the queued stream wrapper instead (see below).

It also retries pre-header upstream connection failures — resets, refused connections, connection timeouts, broken pipes, temporary DNS failures and socket hangups (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EPIPE`, `EAI_AGAIN`, `ENOTFOUND`) — instead of immediately returning the `502 ... upstream connection failed` body.

- Transient concurrency/rate-limit 429s and pre-header connection failures requeue the request with a bounded retry count, exponential backoff with jitter, and a group-wide cooldown so several Pi processes don't stampede the provider in lockstep. Both share the same `retryOnBusy`, `maxRetries` and `retryDelayMs` budget and `entry.retries` counter; setting `retryOnBusy: false` or `maxRetries: 0` disables both.
- Connection failures retry the buffered request body unchanged and do not count as `upstream429`; only `stats.retried` increments. A retry temporarily cools down the shared concurrency group, just like a 429.
- `Retry-After` and `retry-after-ms` headers are respected when present (seconds or HTTP date); the group waits at least that long.
- If retries are exhausted or the error looks permanent (monthly/daily quota, billing, insufficient credits, invalid key), the original 429 response is forwarded unchanged. Quota and billing failures are never hidden behind the queue. Exhausted connection retries keep the existing sanitized `502 upstream_error` response. Aborts, certificate failures, malformed URLs and permanent provider errors are not retried.
- Retries only happen before any response bytes reach the client (and, for connection failures, before an upstream response starts). Once streaming content or headers have started it is never automatically replayed.
- Lease mode reports pre-output stream errors to the daemon; the same classification/requeue/cooldown policy applies using the error text, including `Connection error` / `ECONNRESET` wording, and quota/billing/auth wording still passes through. Errors marked aborted are not retried.
- Proxy mode retries capacity busy and interrupted-stream error frames that arrive inside an HTTP `200` `text/event-stream` response before any content event. The retry happens in the queued stream wrapper at the adapter boundary, using the same `retryOnBusy`, `maxRetries` and `retryDelayMs` profile budget. It only fires for concurrency/capacity wording (for example `every agent ... is busy` or `stream is busy`) and interrupted-stream wording (for example `sorry, the response was interrupted, please retry`), starts a fresh queued request that re-enters the queue normally, does not add a group cooldown and does not increment `stats.retried`. HTTP status errors the daemon already retried, quota/billing/auth frames, generic transport errors and streams that already forwarded text or a tool call pass through untouched.
- The scheduler and the in-stream wrapper keep independent attempt counts: a stream-level retry re-enters the queue and gets its own scheduler retry budget, so in the worst case one provider request can spend both budgets (scheduler retries inside each stream attempt, then the stream retry budget). Nothing retries forever; aborts stop both loops immediately.
- The coordinator proxy retries the same pre-header connection failures under its route's policy.
- Adapter/SDK retries are explicitly disabled (`maxRetries: 0`) for queued providers so the scheduler's attempt count is the real upstream count; Pi's own agent-level auto-retry still applies after a forwarded error, bounded by Pi's settings.
- Same-provider retry (below) is skipped for queue-enabled profiles so the scheduler remains the primary retry owner there; the narrower in-stream capacity busy retry above is the only queued exception, because the daemon cannot inspect a `200` SSE body.
- This retries an interrupted request before output; it does not resume a partially generated response. Even before response headers, the upstream may already have processed the POST, so exactly-once billing or execution is not guaranteed.

### Supported transports

Queueing works in two modes:

**Proxy mode** — pi-ai adapters that accept an injectable `fetch`: `openai-completions`, `openai-responses`, `anthropic-messages`, `azure-openai-responses`, `mistral-conversations`, `google-generative-ai` and `google-vertex`. Paths, query strings, status codes, SSE frames, tool-call deltas and usage metadata pass through untouched.

**Lease mode** — transports that cannot take a custom fetch: `openai-codex-responses` (WebSocket) and `bedrock-converse-stream` (AWS SDK). The wrapper opens a long-lived lease control channel to the daemon. The daemon grants a slot through the same queue engine, strategy and cooldown policy, then the client starts the native stream:

- The control channel stays open for the whole stream. If the client process dies or its connection drops, the daemon releases the slot immediately; if the daemon dies, the client aborts the native stream instead of running unaccounted.
- Scheduler cancel writes a `canceled` line on the control channel; the wrapper aborts the native stream and releases the slot.
- An error before any streamed output is reported to the daemon as a possible 429 or connection failure. Concurrency/rate-limit text and connection errors (`Connection error`, `ECONNRESET`, socket reset/refused/timeout wording) requeue through the scheduler with cooldown and bounded retries; plain `retry after` hints in the error text are honored. Aborted errors are not retried. Quota, billing and auth errors pass through unchanged and are never retried. Output already streamed is never replayed.
- Lease-profile reasoning-effort probes are skipped with an info message; `/endpoints test` uses the lease wrapper, so test messages share the same slot budget.

Any transport not listed above (currently `pi-messages`) is refused, not quietly bypassed: queued profile produces a `queue_unsupported_transport` error in `/endpoints doctor` and refresh, and the generated provider is omitted.

### Mixed APIs on one profile

Per-model `api` overrides are supported while queueing is on. After generated and custom config merge, a queued profile with models on more than one API is expanded into physical provider registrations, one per API:

- The profile's configured API keeps the original provider id (`baudwell`).
- Other APIs register as deterministic aliases (`baudwell--openai-responses`, `baudwell--anthropic-messages`).
- Every physical registration keeps the logical profile's queue settings, `concurrencyGroup` and resolved auth/URL, so mixed APIs share one slot budget.
- Model selection shows alias providers with a `(api)` suffix; models stay editable through the original profile.
- Refresh, disable, delete and rename register the current physical set and unregister stale aliases.
- A derived id collision (`queue_provider_id_collision`) blocks that profile's generation rather than overwriting another provider.
- Every model API must be proxy- or lease-supported; an unsupported per-model API blocks the profile with `queue_unsupported_transport`.

Per-model `baseUrl` overrides are stripped from generated config as before; provider-level `baseUrl` is used for the route.

### Automatic retry for transient provider failures

Unqueued managed endpoints retry pre-output transport failures on the same provider. This is on by default with **2 retries** and a **1000 ms** base delay that doubles each attempt (with slight jitter). Edit it per endpoint from `/endpoints` → edit → **Automatic Retry**, or override per profile in `bpx-endpoints.json`:

```json
"retry": {
  "enabled": true,
  "maxRetries": 2,
  "baseDelayMs": 1000
}
```

`maxRetries` is 0–10; `baseDelayMs` is 0–60000. Set `"enabled": false` to turn it off for a paid endpoint you'd rather fail fast on.

- Retries connection resets/refusals, socket hangups, temporary DNS failures, explicit provider timeouts, 5xx/overloaded errors and streams that end without a completion event. Auth, billing, quota, context overflow, cancellation and local request-limit failures pass through untouched.
- Provider capacity/concurrency-busy responses (for example `stream is busy`, `every agent ... is busy` or `temporarily at capacity`) and interrupted-stream errors (for example `sorry, the response was interrupted, please retry`) are retried with the same delayed backoff even when they arrive as 429s. Transient 429 rate limits (requests per minute, tokens per minute, plain `too many requests`) are retried under the same budget too. Quota, billing and auth 429s and unknown 429s without a retry hint still pass through to Pi's agent policy; queued profiles leave all 429s to the scheduler's own classification and retry handling.
- Only failures before any content event are retried. The wrapper buffers the provider's `start` event, discards it on a failed attempt, drains the failed stream (releasing any queue slot before the next attempt), and never replays streamed text, thinking or tool calls.
- Caller cancellation aborts the in-flight attempt and any backoff sleep. Adapter retries stay at `maxRetries: 0` while this wrapper runs, so its attempt count is the real provider-attempt count.
- Pi's own agent-level auto-retry still applies after a forwarded final error, bounded by Pi's `retry` settings (default 3 tries with a 2s base delay). Our transport retries sit inside one Pi attempt, so the worst-case request count is their product; a prolonged outage still surfaces an error rather than retrying forever.
- Stream handlers register through one API-wide dispatcher keyed by `model.provider`; endpoints sharing an API keep their own retry/limit/fallback wrappers, and non-managed providers on that API fall through to the built-in adapter.
- Queue-enabled profiles do not use this wrapper; they get the narrower in-stream capacity busy retry at the queued adapter boundary under the queue retry budget (see 429 and connection-failure handling above).

### Cross-provider fallback

Fallback is explicit opt-in per profile. Edit it from `/endpoints` → edit → **Provider Fallback**: `a` or Enter on **+ Add target** opens a provider picker built from the live Pi registry snapshot intersected with enabled managed candidates (disabled profiles, the endpoint being edited and excluded models are hidden), then a filterable model picker. Type to filter either list; Enter on an existing target reopens the pickers with its provider and model preselected. Choose the **Manual provider/model entry** row (or press `m` in the fallback list) for manual `provider/model` input, `x` to remove, `K`/`J` to reorder, max 16 targets. Queued mixed-API profiles appear once as their logical endpoint; the saved target uses the physical provider alias for that model, and duplicate checks canonicalize logical/physical references to the same target. Or add a `fallback` block to the managed profile:

```json
"fallback": {
  "enabled": true,
  "targets": ["backup/claude-sonnet-4-5", { "provider": "backup", "model": "gpt-4.1" }]
}
```

- Targets are ordered `provider/model` strings (or `{ provider, model }` objects), max 16, resolved after provider registration. A missing/unsupported target emits `fallback_target_missing` or `fallback_target_unresolved` and is skipped; the primary provider still works.
- Fallback happens only after a classified transient failure before any output is forwarded: concurrency-busy, rate-limit/TPM, 429/5xx, overloaded, timeout, network reset/refused/DNS. Auth, quota, billing, invalid key, cancellation and unknown non-transient errors never fall back.
- Streaming output is forwarded immediately; once any content event is forwarded the source error is passed through and no fallback is attempted.
- The source stream is fully drained — including its queue lease/proxy slot release — before the next target starts. Source and target slots are never held at once.
- Each target uses its own resolved `apiKey`, `headers`, base URL and (if queued) its own queue wrapper/group. Source `authorization`/headers/`fetch` are stripped before the target receives the request. Target credentials resolve per attempt (so rotating an env var/command takes effect without restart); resolved secrets stay in memory only.
- One overall `timeoutMs` budget is shared across attempts (each attempt gets the remaining time); duplicate target labels are skipped and targets are never nested (a target's own fallback list is ignored during this attempt).
- Targets whose `input` lacks `image` are skipped for image contexts; an obviously oversized context is skipped by a conservative token estimate. Tool-call compatibility is not pre-validated beyond Pi's normal adapter behavior.
- Successful target events carry the target provider/model and usage in Pi's normal done/event stream. A missing target or exhausted attempts forwards the error; there is no silent provider switch.

### Remote coordinator (cross-user / cross-machine)

The local daemon is per agent dir. For concurrency limits shared across machines or OS users, run the separate coordinator-owned proxy: `bpx-coordinator` owns route definitions, admin limits, client ACLs and all upstream connections. Clients send inference over authenticated TLS; the coordinator enforces hard concurrency even across network partitions because disconnected clients have no direct upstream path.

Client profile config uses `queue.coordinator` instead of local route registration. Edit it from `/endpoints` → edit → **Queue & Concurrency** → **Remote Coordinator**: switch Mode between Local and Remote, then set Coordinator URL, Route ID, Client token and optional CA file. Tokens stay masked and are never displayed; submitting a blank token keeps the stored one. Remote fields are read-only in Local mode (switching back to Remote restores any preserved values), and saving in Local mode omits `queue.coordinator`. The editor and queue form also warn when Remote Coordinator is paired with a lease-only API, which coordinator routing rejects.

```json
"queue": {
  "enabled": true,
  "queueTimeoutMs": 600000,
  "coordinator": {
    "url": "https://coordinator.example:8443",
    "routeId": "baudwell",
    "token": "$BPX_COORDINATOR_TOKEN",
    "caFile": "/path/to/private-ca.pem"
  }
}
```

`token` supports the same `$VAR` / `!command` resolution as other secrets; `caFile` is optional for a private/self-signed CA. Non-loopback coordinator URLs must use `https:`; loopback HTTP is allowed only for local testing. Coordinator profiles use proxy-mode APIs only; WebSocket/AWS SDK lease transports are refused with `queue_unsupported_transport` rather than bypassing the coordinator. Local queue policy fields are not used to register remote limits; the coordinator's admin route policy wins (keep client `queueTimeoutMs` at least as large as the coordinator route timeout so the adapter timeout padding covers the wait). Local `concurrencyGroup` conflict warnings are skipped for coordinator profiles.

Server config (must be mode `0600`):

```json
{
  "version": 1,
  "host": "0.0.0.0",
  "port": 8443,
  "tls": { "certFile": "/etc/bpx/cert.pem", "keyFile": "/etc/bpx/key.pem" },
  "routes": [
    {
      "id": "baudwell",
      "upstreamBaseUrl": "https://baudwell.com/v1",
      "groupId": "baudwell-main",
      "allowedMethods": ["POST"],
      "allowedPaths": ["/v1/chat/completions", "/v1/responses"],
      "policy": { "maxConcurrent": 1, "maxQueueSize": 64, "queueTimeoutMs": 600000, "strategy": "fifo", "retryOnBusy": true, "maxRetries": 3, "retryDelayMs": 5000 },
      "headers": { "authorization": "Bearer $BPX_UPSTREAM_KEY" }
    }
  ],
  "clients": [
    { "id": "gabi-laptop", "tokenSha256": "<sha256 hex>", "routes": ["baudwell"], "groups": ["baudwell-main"] },
    { "id": "ops", "token": "a-long-random-token-here", "admin": true, "routes": ["*"], "groups": ["*"] }
  ]
}
```

Run `bpx-coordinator --config /etc/bpx/coordinator.json` (or set `BPX_COORDINATOR_CONFIG`). TLS is mandatory unless `host` is loopback and `allowInsecureLoopback: true`; upstream URLs must also be HTTPS unless loopback with `allowInsecureLoopback` (for local testing). Each route requires explicit `allowedPaths` (exact paths or a trailing `/*` prefix) and defaults `allowedMethods` to `["POST"]`; other methods/paths are rejected before queuing. Client tokens are stored hashed in memory; config file permissions are checked. `routes`/`groups` ACLs gate every proxy request; `admin: true` gates `/v1/status` and `/v1/admin/{pause,resume,clear,reset-stats}`. Normal clients cannot register routes, change limits or read status. `/v1/health` returns only protocol/pid/start-time. Admin route `headers` are merged over client headers (server-side provider credentials can stay off clients); reserved transport/control headers are rejected and `$VAR` references in route header values resolve from the coordinator process environment (missing variables fail config load without printing values). The coordinator sees request paths, headers (including any client-supplied provider credentials) and bodies because it owns the upstream connection; terminate TLS and run it on a trusted host. Aggregate queue counters and bounded wait samples persist to `statsFile` (default `coordinator-stats.json` beside the config file; `0600`, no prompts/bodies/headers/upstream URLs) periodically and on graceful shutdown; `POST /v1/admin/reset-stats` clears them. Config changes require restart. Clients fail closed when the coordinator is unreachable; they never fall back to a local daemon. Client health checks and TCP/TLS connection setup are time-bounded; queued inference requests have no fixed response-header cap and are governed by the request's queue and upstream timeouts. Request bodies are capped at 128MB while streaming with cancellation. A failed forced `statsFile` write is logged with only the error name/code and makes `reset-stats` answer `500 stats_persist_failed` instead of claiming the reset can survive a restart.

### Subagents and bypass paths

Every path that goes through Pi's `modelRegistry.streamSimple` with a provider config that carries the queued hook hits the scheduler:

- Independent Pi processes (separate terminals, `pi -e`, spawned subagent CLIs) load the extension and share the same daemon.
- Subagent implementations that replay or reuse the parent's registered provider config inherit the hook. `@gotgenes/pi-subagents` copies every runtime provider config via `inheritRegisteredProviders`; `@nicknisi/pi-shared` either reuses the parent `ModelRuntime` or replays registered configs.
- Real `AgentSession` parent → child → grandchild sessions (separate Pi `ModelRegistry` instances carrying the same queued provider config) are exercised against a hard-limit-1 mock, along with the actual `@gotgenes/pi-subagents` `inheritRegisteredProviders` function and lease/proxy wrapper tests. When `@gotgenes/pi-subagents` and a compatible managed Pi are installed, a real `pi -p` test dispatches three sibling subagents from a tool and proves two children queue behind the active one in the shared daemon. Plugin-specific registry bypasses remain outside the extension's control.
- Subagents or tools that bypass Pi's model registry/provider registration are not covered.

Known bypasses, documented rather than hidden:

- Discovery `GET /models` (and discovery URL probing) is a direct upstream call by design and does not consume an inference slot. Reasoning-effort probes and `/endpoints test` POSTs *are* inference requests and now go through the queue when the profile has queueing enabled; if the scheduler can't start they fail locally instead of falling back to a direct POST.
- Extensions or tools that call an external CLI (Codex CLI, Claude CLI) or make their own HTTP requests outside Pi's model registry/`pi-ai` are outside BPX Endpoints' reach. Configure or queue those at the CLI/gateway level.
- External transports not in proxy or lease mode (`pi-messages`). Discovery GETs and non-inference calls stay direct by design.

### TUI controls

In `/endpoints`, edit an endpoint and open **Queue & Concurrency**. It holds the same nine local settings as the JSON block plus a **Remote Coordinator** row for `queue.coordinator`. While an endpoint is enabled, the list shows compact live state after the usual metadata — e.g. `1/1 active · 4 queued`, with `paused` or `cooldown` when relevant. The endpoint list polls the daemon every couple of seconds and redraws only when counts change, so it doesn't flicker.

The **Request Limits** section in the same edit form edits the profile's byte cap, warning/auto-compact/target percentages, max attempts, and notification toggle without touching JSON. The **Automatic Retry** section edits the profile's enable toggle, retry count, and base delay. **Provider Fallback** edits the ordered fallback target list through provider and model pickers (`m` for manual entry); fallback stays off when you add a target until you explicitly toggle Enabled. Editing an endpoint preserves its model policy (enabled/disabled models), parameter sources and model overrides. In Remote Coordinator mode, concurrency, strategy and retry fields display as server-managed, while `queueTimeoutMs` stays editable for client wait padding. The main edit form groups fields into Connection, Models & Discovery, Request Handling and Status sections: press `1`-`4` to jump to a section, `?` for a contextual key cheatsheet, and `esc` twice to discard unsaved changes (the title shows `● unsaved changes`). Forms and subviews fit Pi's 85% overlay max-height at 60x20 with the selected row and footer visible, and list rows show badges for configured queue/coordinator/retry/fallback plus doctor issue codes and health failure counts.

`/endpoints queue` opens a detailed read-only view with per-group active/waiting counts, queue positions, model, request age and wait time, client PID, Pi session id where available, project basename where safely available, retry count, cooldown, completed/failed/canceled/timed-out counts, upstream 429 count, retry count, and average/p95 queue wait. It never shows prompts, completions, API keys or request headers.

`pause` stops dispatching new requests without touching active ones. `clear` only cancels pending requests and asks for confirmation. `cancel` on an active request asks explicitly before aborting the upstream stream; canceling a queued request is immediate.

### Profiles that match real plans

These are starting points, not hardcoded provider policy:

```json
{
  "profiles": {
    "baudwell": {
      "queue": { "enabled": true, "maxConcurrent": 1, "concurrencyGroup": "baudwell-main" }
    },
    "kourier-pro": {
      "queue": { "enabled": true, "maxConcurrent": 3, "concurrencyGroup": "kourier-pro" }
    },
    "openscale-plus": {
      "queue": { "enabled": true, "maxConcurrent": 4, "concurrencyGroup": "openscale-plus" }
    },
    "local-qwen": {
      "queue": {
        "enabled": true,
        "maxConcurrent": 2,
        "concurrencyGroup": "local-qwen",
        "retryOnBusy": true,
        "maxRetries": 2,
        "retryDelayMs": 1000
      }
    }
  }
}
```

For a self-hosted inference box, pick `maxConcurrent` from a quick benchmark — batches the GPU handles without queuing at the server — instead of guessing. If two aliases front the same purchase or box, put them in the same `concurrencyGroup`.

### Disable, recover, troubleshoot

To disable queueing for one endpoint, set `queue.enabled: false` (or toggle it off in the editor) and save/refresh. For all endpoints, remove the `queue` blocks or turn each off; the next registration uses the untouched legacy provider path.

- **Scheduler won't start**: check `/endpoints queue doctor` and `~/.pi/agent/bpx-endpoints/scheduler/daemon.log` (path honours `PI_CODING_AGENT_DIR`). Ensure Node.js 22.19+ is on `PATH`, or set `BPX_SCHEDULER_NODE` to a Node 22.19+ binary if Pi is a bundled binary. A missing/non-executable `BPX_SCHEDULER_NODE` now fails immediately with that path named instead of waiting out the startup timeout.
- **Stale daemon state**: `daemon.json` pointing at a dead PID is detected by PID + authenticated health checks; the next request replaces it. `doctor` warns with `queue_stale_daemon`. Once the daemon has exited (or `daemon.json` is absent), removing `bpx-endpoints/scheduler/` is safe. Do not delete the scheduler directory while a daemon is running: that can orphan the process and create two uncoordinated pools.
- **Requests waiting forever**: check `/endpoints queue status`; the per-request queue timeout is `queueTimeoutMs`. Pause a group if a provider is enforcing an unexpected limit; clear pending requests or cancel the active id from the detailed view. `doctor` flags requests active over 15 minutes as stalled. Three different timers apply: queue wait (`queueTimeoutMs`, default 10 min, answers 504), request-body upload (`BPX_SCHEDULER_UPLOAD_TIMEOUT_MS`, default 120s, starts only after dispatch, answers 408), and upstream inactivity after dispatch (`BPX_SCHEDULER_UPSTREAM_IDLE_MS`, default 30 min, 0 disables, answers/destroys on 504 `upstream_timeout`). Daemon env overrides take effect on its next start.
- **429 storm**: verify the provider really allows `maxConcurrent`; aliases sharing one purchase belong in one `concurrencyGroup`. Quota/billing 429s are shown as-is and not retried.
- **Mixed Chat Completions and Responses models at one provider**: use one queued profile with per-model `api` overrides. Registration expands them into `profile` + `profile--<api>` provider aliases sharing the profile's queue group. Pick the alias provider for the secondary-API models; editing stays under the original profile. Separate profiles with a shared `concurrencyGroup` remain supported too.
- **Unsupported transport**: switch off `pi-messages` or disable the queue; provider generation is blocked rather than bypassing the limit. Proxy and lease APIs can share a `concurrencyGroup`.
- **Lease stream cancelled or daemon restarted**: scheduler cancel aborts the native stream within a couple of seconds; a daemon crash closes the control channel and the client aborts the stream rather than reconnecting unqueued. Retry manually or let Pi's bounded agent retry handle it.
- **Bypass warning**: `queue_registration_bypassed` means a queued profile isn't wrapped in this session — refresh the endpoint or check `/endpoints doctor`.
- **Different agent dirs**: the daemon is shared per Pi config namespace. Two processes using different `PI_CODING_AGENT_DIR` values intentionally run separate daemons and separate concurrency pools; point them at the same agent dir to share a limit.
- **Crash recovery**: if the daemon dies, the next request starts a replacement. In-flight streams and already-queued requests from the dead daemon are not preserved; the client retries only requests that never had response bytes and whose body is replayable.
- **Orphaned daemon**: the daemon exits after `schedulerIdleTimeoutMs` (default 5 minutes) with active/waiting zero. Check `/endpoints queue status` before killing anything: only stop/kill the PID in `daemon.json` after active and waiting are zero. Killing it while requests are active aborts those requests. State is rebuilt on demand. `BPX_SCHEDULER_IDLE_MS` overrides the idle timeout for manually launched/advanced setups.

### Security and privacy

The scheduler is a local service for the current OS user, not a network listener. It listens only on an owner-only (`0600`) Unix socket or Windows named pipe, requires the per-instance token from `daemon.json` (`0600` in a `0700` directory), and only forwards to upstream roots registered through that authenticated control API, restricted to each route's base path with traversal rejected. Before sending provider credentials the client asks the listener to prove it knows the daemon token via an HMAC challenge-response. This rejects a stale cached socket path reused by another local listener instead of sending headers or bodies to it. Challenge and proxy request use separate local connections, so this is a stale-address check rather than a connection-bound attestation; the token still gates every proxy and control request, and the same OS user could read `daemon.json` anyway. Lease mode never sends provider credentials through the daemon: the client opens the native WebSocket/AWS stream itself and only the control channel carries route/metadata. The proxy never follows redirects, so provider credentials can't be forwarded to another host. `x-bpx-*` request metadata (model, PID, session, project) is stripped before upstream forwarding; credentials and custom headers are forwarded only to the registered upstream and never written to logs, state files, queue snapshots or diagnostics. Request bodies and model responses are never written to disk.

### Known limitations

- Cross-provider fallback is opt-in and explicit; it never switches silently. Tool/context compatibility is only conservatively checked (images and rough context size), not model-behaviorally validated. GPU provisioning and a web dashboard remain separate features.
- Strategies are `fifo` and `round-robin`; priority/deadline strategies are not implemented. Transient 429 retries return to the front of the queue (or their lane's front in round-robin) and impose a group cooldown. Mixed strategies in one group resolve to `fifo` with a conflict warning.
- Mixed-API queued profiles expose derived provider ids (`profile--api`) for secondary APIs, so secondary models appear under a different provider name in Pi's model picker. Provider-id collisions block that profile's generation instead of silently merging. Real plugin-dispatched nested sessions are tested when `@gotgenes/pi-subagents` and a compatible managed Pi are installed locally (the test skips otherwise). Cross-user/cross-machine coordination uses the separate coordinator-owned proxy above, not the local daemon; the coordinator is not HA and requires restart to load config changes, though aggregate stats persist across restarts.
- Lease mode (`openai-codex-responses`, `bedrock-converse-stream`) classifies 429-style stream errors from error text, not HTTP headers; it parses plain `retry after Ns/ms` text when present, and routes without recognizable rate-limit wording are forwarded without scheduler retry. Proxy-mode 429 handling keeps full status/header/body classification.
- Active leases are tracked by an open local control channel; a killed client process frees its slot immediately. A daemon crash aborts the client stream rather than resuming it; the next request starts a fresh daemon and re-registers routes.
- Queue stats are persisted as aggregate counters and bounded wait samples in `bpx-endpoints/scheduler/stats.json` (`0600`) and survive daemon restarts and idle shutdown. They contain no prompts, bodies, credentials, headers, model ids, session/project metadata or upstream URLs; group ids (often endpoint ids) and aggregate counters/wait samples are stored. Flushes happen every second while counts change and on graceful shutdown; a hard kill can lose up to the last second. `/endpoints queue reset-stats` clears live and persisted counters. Wait samples are capped at the latest 1000 per group, so avg/p95 reflect that bounded window. Old group ids stay in the stats file until reset or deleted with the scheduler directory while idle.
- Active-request queue metadata (session/project) is best-effort: in-process subagents inherit the parent process/session metadata where Pi doesn't expose a child id.
- The local scheduler is per OS user and per `PI_CODING_AGENT_DIR` namespace; the remote coordinator shares limits across those boundaries.
- Discovery GETs (model list, refresh URL probing) bypass slots by design; inference POSTs from test messages and reasoning probes queue when enabled. Tools that bypass Pi's model registry / `pi-ai` (external CLIs, direct HTTP) are outside this layer.
- Timeouts: queue wait defaults to 10 minutes (`queueTimeoutMs`, 504); body upload defaults to 120 seconds (`BPX_SCHEDULER_UPLOAD_TIMEOUT_MS`, 408); upstream inactivity defaults to 30 minutes (`BPX_SCHEDULER_UPSTREAM_IDLE_MS`, 0 disables). Override via daemon environment; changes apply when the daemon next starts.
- Dispatched request bodies are buffered in memory for 429 replay (default cap 128 MB, `BPX_SCHEDULER_MAX_BODY_BYTES`); responses stream and are never buffered whole.
- Crash recovery means the next request can start a replacement daemon; it does not resume interrupted streams or queued requests from the failed daemon.
- Local transport uses Unix sockets on macOS/Linux and named pipes on Windows with token auth plus a stale-address HMAC check. Linux CI covers Node 22/24; a Windows Node 22 CI job covers the named-pipe path and coordinator tests. Local macOS verification cannot replace the Windows runner; its first CI run is the Windows proof.
- Automated subagent coverage includes real parent/child/grandchild `AgentSession` instances with separate model registries, the actual `@gotgenes/pi-subagents` provider-inheritance function, and (when the plugin and a managed Pi are installed) a real Pi `-p` run where a tool spawns three concurrent plugin subagents that serialize through one endpoint slot. Plugin-dispatched coverage skips in environments without the plugin. Coordinator tests cover TLS auth, route/group ACLs, method/path limits, admin-only status/control, header stripping, shared serialization, stats persistence, config validation and queued profile attachment. Packed-tarball smoke (`npm run smoke:pack`) extracts the published package and exercises the coordinator bin, daemon idle start and executable bits on Linux/macOS.

## Discovery, metadata, and refresh

Discovery runs in two modes: the endpoint's own model list (`discovery.mode: "endpoint"` + `modelsPath`) or manual entry (`discovery.mode: "manual"` + `modelIds`). A few things worth knowing about how discovery behaves:

- **Full URL override**: `discovery.modelsUrl` bypasses baseUrl + path entirely — for endpoints like Ollama whose chat API lives at `.../v1` but model list at `http://host:11434/api/tags`.
- **Path probing** (`discovery.probe: true`): when the configured URL 404s or returns something unexpected, bpx-endpoints tries the common variants (`/models`, `/v1/models`, `/api/tags`, `/api/models`) at the origin. Never on auth failures — 401/403 are reported, not guessed around. The resolved URL is cached per profile.
- **Response shapes**: bare arrays, `data[]`, `models[]`, `data.models[]` nesting, and object-keyed maps all parse. Duplicate ids drop, id-less entries skip — both counted in warnings you'll see in doctor.
- **Retries**: transient network errors, 429 (honoring `Retry-After`), and 5xx retry with backoff. Auth failures don't.
- **Parameter sources** come from pi's built-in metadata plus a [models.dev](https://models.dev) sync cached locally (24h TTL, offline fallback), so refresh works when you're offline. Fuzzy matches surface as warnings; you can pick a different source per model from the manager.
- **Endpoint-reported limits win.** When a `/models` entry reports its own limits — top-level `context_length`, `context_window`, `max_output_tokens`, `max_tokens`, or the same keys inside a `metadata` object — those values overlay the context window and max output of whichever parameter source matched the id. Only the fields the endpoint actually reported are overlaid; the rest stays with the matched source, which can still be pi's 128k / 16k placeholder when nothing matched (set a provider default below in that case). Pinning a parameter source chooses the metadata donor, not the operational limits: the endpoint keeps winning on the limits it reports. Model overrides still win over everything.
- **Inclusion policy** is include-all with exclusions by default, or `includeOnly` with an explicit list.

## Model overrides

Two override layers survive into the generated pi model cards:

- `modelOverrides` in `bpx-endpoints.json` — top-level applies to every profile; `profiles.<id>.modelOverrides` applies to that profile only.
- `providers.<id>.modelOverrides` in `models.custom.json` — merged after the generated config as the final layer.

Keys are model IDs. The reserved key `"*"` is a wildcard default for every included model in that scope; exact model ID keys always win. Managed precedence, broad to exact: top-level `"*"` → profile `"*"` → top-level `model-id` → profile `model-id`. Custom overrides apply last in the same `"*"` → exact order.

Wildcard entries apply model metadata only (`input`, `inputLimits`, `contextWindow`, `maxTokens`, `cost`, `reasoning`, `thinkingLevelMap`, `compat`, sampling params). Identity and routing fields (`id`, `api`, `baseUrl`, `headers`, `apiKey`, `authHeader`) are ignored on `"*"`; use an exact model ID override for per-model API routing.

In `/endpoints`, the **Default context** and **Default max output** rows in **Models & Discovery** edit the profile's `"*"` wildcard `contextWindow` and `maxTokens`. Blank removes that limit and lets source metadata (or the endpoint) decide; other wildcard keys such as `inputLimits` are left alone, and exact per-model overrides in the model manager still beat the provider default.

Example: give every model on a profile the same request-body budget and image resize cap, including models discovered later:

```json
"baudwll-1": {
  "modelOverrides": {
    "*": {
      "inputLimits": {
        "maxRequestBytes": 8388608,
        "images": {
          "resize": { "maxWidth": 1280, "maxHeight": 1280, "maxBytes": 200000, "jpegQuality": 70 }
        }
      }
    }
  }
}
```

Pi applies `inputLimits.images.resize` when encoding new images and bpx-endpoints enforces `inputLimits.maxRequestBytes` on the serialized provider payload before it is sent. Pin capabilities such as `input: ["text"]` or `["text", "image"]` with an exact model ID override when the catalog guess needs correcting.

## Request body limits and proactive compaction

Providers can enforce an undocumented request-body cap that is independent of the advertised context window. Baudwell's upstream provider for `deepseek-v4.1-flash-1214`, for example, rejects requests above 8 MiB while the model advertises a 1M-token context; Baudwell's own gateway accepts up to 32 MB. The upstream returns HTTP 400 `Request body exceeds the 8 MiB limit.` — a long session of base64 screenshots blows past the byte cap even though token-based compaction never sees a problem. Baudwell's own guidance is 1280px JPEG/WebP screenshots around 100–200 KB each, which the example `inputLimits.images.resize` cap above matches.

`requestLimits` makes the byte budget explicit and handles it at two layers:

```json
{
  "profiles": {
    "baudwll-1": {
      "requestLimits": {
        "enabled": true,
        "maxBodyMiB": 8,
        "warningPercent": 75,
        "autoCompactPercent": 85,
        "targetPercent": 55,
        "autoCompact": true,
        "maxCompactionAttempts": 2,
        "showNotifications": true
      }
    }
  }
}
```

- **Exact guard** — `maxBodyMiB` is binary (8 MiB = 8,388,608 bytes). The effective cap is the lower of the profile cap and the model card's `inputLimits.maxRequestBytes`, so existing wildcard overrides keep working. Every request whose final provider payload exceeds the cap is rejected locally with an overflow-classified `413` error; nothing oversized reaches the upstream. Queued profiles also get a pre-admission daemon check for oversized `Content-Length` and bounded streaming validation at dispatch, both returning `413 payload_too_large`. A model with `inputLimits.maxRequestBytes` but no `requestLimits` block still gets the exact guard; an explicit `enabled: false` turns all request-limit handling off for that profile.
- **Proactive compaction** — on each completed turn, the next request's bytes are estimated from the last exact payload plus the provider-neutral message delta. At `warningPercent` a notification fires once per episode. At `autoCompactPercent` bpx-endpoints plans a byte-aware compaction, summarizes old messages in bounded chunks (so the summarization request itself stays under the cap), and installs a compaction checkpoint at the `turn_end` boundary on Pi 1.10+ (or via `session_before_compact` on older builds and on overflow recovery). The target is `targetPercent` of the cap; if the newest tool output or image alone cannot fit the target, automatic compaction is skipped with a clear notice instead of silently dropping what the user is working on. `maxCompactionAttempts` bounds retries when a compacted request is still over the threshold.
- **Recovery** — local limit rejections use Pi's overflow-classified `413 request_too_large` error, and Pi's recognized overflow errors (HTTP 413 or a body-size message matching its overflow detector) route into the same byte-aware planner through `session_before_compact`. Local byte-overflow respects `autoCompact` and `maxCompactionAttempts`; native manual/threshold compaction is never cancelled just because the byte planner declines a cut. Summarization calls use the profile's provider/queue and are themselves guarded, so a compaction request cannot hold a queue slot while waiting on itself or bypass the cap. Vendor-specific byte-error text that Pi does not recognize as overflow will not trigger automatic recovery; the proactive guard keeps such requests from being sent.
- **Diagnostics** — `/endpoints limits` prints the effective cap/source, thresholds, live request/blocked/compaction counters, last payload category breakdown (images, tool results, messages, system, tools), and the last compaction result. `/endpoints limits <id> key=value...` edits a profile (`enabled`, `maxBodyMiB`, `maxBodyBytes`, `warningPercent`, `autoCompactPercent`, `targetPercent`, `autoCompact`, `maxCompactionAttempts`, `showNotifications`), applies it immediately, and persists it. The edit form's **Request Limits** subview edits the same settings. `/endpoints compact` triggers manual compaction using the same byte-aware planner.

Proactive `turn_end` boundary compaction needs Pi 1.10+ (where boundary drafts exist); older Pi builds still load the extension and use the exact guard plus byte-aware `session_before_compact` on manual/overflow compaction. A compacted request that is still over the cap after `maxCompactionAttempts` stops with a notice suggesting `/compact` — text and tool schemas alone can exceed a cap even with an empty conversation.

## Reasoning efforts

OpenAI-compatible endpoints reject unknown `reasoning_effort` values, and pi's thinking levels (`low` through `xhigh`) don't map onto every server's schema. So bpx-endpoints never copies a metadata source's `thinkingLevelMap` verbatim; it always emits a complete map:

- **Unknown endpoint** → a canonical `low`/`medium`/`high` map that no pi level can leak through.
- **Live probe** (`discovery.reasoningProbe: true`, or `ctrl+r` in the models view) → tiny 1-token requests per candidate value (`low`/`medium`/`high`/`xhigh`/`minimal`/`none`, max 3 models per refresh) record which values the endpoint actually accepts, and the map picks the nearest accepted value for every pi level. Evidence caches per model — one model's result is never reused for its siblings.
- **Ambiguous metadata is probed.** Equal-ranked metadata candidates tie-break alphabetically, so one provider row that says `reasoning: false` can hide a model every other row declares as reasoning. A model is probe-eligible when its chosen candidate is reasoning, when any non-fuzzy candidate declares reasoning, or when a profile model override sets `reasoning: true`. An explicit override `reasoning: false` opts the model out of probing.
- **Error mining** → when a probe or test message 400s with an effort-specific rejection that *declares* its supported set ("Supported types are xhigh (default), medium, and low"), the declared values are mined and unioned into the map. A failed test message that teaches the profile something updates the map immediately.
- **Manual override** (`reasoningEfforts: ["low", "medium"]`) → wins over probe results.
- An endpoint that accepts *no* effort value registers its reasoning models as non-reasoning, with a doctor note pointing at the pi-native alternative (`compat.supportsReasoningEffort: false` + a `thinkingFormat`).

When the endpoint accepts `none`, pi's `off` level maps to it — a real zero-thinking setting, not "think a little".

Precedence, explicit: your authored `thinkingLevelMap` (models.custom.json override) always wins. Complete maps pass through untouched; partial maps keep their authored entries — `null` values included, which pi hides from the level picker — and only missing keys are filled from the best evidence available. Then manual `reasoningEfforts`, then per-model probe evidence, then canonical.

Probe evidence also promotes a model that metadata registered as non-reasoning: if the endpoint accepted (or advertised) any effort value, the generated model is registered as reasoning with the nearest map and the doctor notes it. A user-authored `reasoning: false` override is never overridden this way, and a model whose evidence is inconclusive stays non-reasoning. The Model Fields editor resolves the same policy, so it shows the same reasoning flag and map the generator emits.

## Keys, headers, and baseUrl references

Endpoints authenticate with `apiKey` (sent as `Authorization: Bearer ...`) unless you choose None and provide auth through custom headers. Secrets don't have to be literals in the config:

- `$VAR` and `${VAR}` expand from the environment; `!command` runs a shell command and uses its stdout. Header values and `apiKey` accept both; `baseUrl` accepts them too, including mid-URL: `"baseUrl": "http://${MY_HOST}:8080/v1"`.
- Expansion happens at use time — discovery, tests, and registration — so config files keep the reference and nothing resolved lands on disk. An unset variable fails fast with the profile id in the message. `!command` must be the whole value.
- A profile setting both `apiKey` and a custom `Authorization` header gets a doctor warning: pi appends the bearer token last, so it would silently win.

## Configuration

Managed config lives in a single flat file at `~/.pi/agent/bpx-endpoints.json` (the pi-native path, beside pi's own state) — TypeBox-schema validated, fail-soft on load, crash-resistant on save. Derived state lives under `~/.pi/agent/bpx-endpoints/`:

| File | Purpose |
| --- | --- |
| `bpx-endpoints.json` | Managed user intent: endpoint profiles + settings |
| `cache.json` | Discovered models, metadata candidates, per-profile test health |
| `models.generated.json` | Generated pi `models.json`-shaped config |
| `models.custom.json` | Unrestricted override layer, merged after the generated config |
| `models.dev.json` | Local models.dev catalog cache |
| `scheduler/` | Runtime state for the optional queue daemon: `daemon.json` (socketPath, token, pid, `0600`), locks, `daemon.log`, `stats.json` (aggregate counters and wait samples only, `0600`); the socket itself lives at `/tmp/bpx-sched-<hash>.sock` or a Windows named pipe; safe to remove runtime state when idle |

The config directory is created `0700`; extension-owned JSON files are written `0600`. The extension never writes to pi's native `~/.pi/agent/models.json` — that file stays yours.

On first run, existing state migrates automatically (from `bpx-endpoints/config.json` or the legacy `~/.pi/agent/custom-provider/` directory), so existing endpoints survive the switch. Startup never touches the network; it merges and registers locally. Caches older than the stale threshold (default 7 days, `settings.staleReminderDays`) trigger a gentle reminder and a doctor warning.

## Error handling

| Situation | Behavior |
| --- | --- |
| Missing `models.generated.json` | Normal onboarding; no endpoints registered |
| Invalid `models.generated.json` | Registration skipped, but `/endpoints`, refresh, doctor, and recovery still work |
| Invalid `models.custom.json` | Ignored with a warning; generated endpoints still register |
| Invalid `bpx-endpoints.json` | Already-generated endpoints still register, but edit/refresh enter recovery until fixed; `/endpoints settings` refuses to open over a broken file rather than overwrite it |
| Unresolved API protocol | The affected endpoint is invalid — not generated, not registered, no silent fallback |
| Queue enabled on an unsupported transport (e.g. `pi-messages`) | Error `queue_unsupported_transport`; provider not generated so limits can't be bypassed silently. Proxy and lease transports are supported |
| Scheduler daemon down | The next queued request starts/replaces it and re-registers routes; doctor reports stale state |
| Queue full / queue timeout | Local `429 queue_full` / `504 queue_timeout` JSON error; nothing forwarded upstream |
| Provider busy 429 | Bounded requeue + cooldown honoring `Retry-After` in proxy mode or `retry after` text in lease mode; permanent quota/billing 429 passed through unchanged |
| Request body over `requestLimits` cap | Local overflow-classified `413` before send (or daemon `413 payload_too_large` pre-admission); proactive compaction runs before the next request, overflow recovery uses the same byte-aware plan |
| Automatic compaction cannot fit the newest turn | Skipped with a notification; recent tool output/image is preserved rather than silently stripped |

## Development

```bash
git clone https://github.com/gabelul/bpx-mono
cd bpx-mono
npm install
npm run check   # typecheck + tests, monorepo-wide
```

Issues and PRs at [gabelul/bpx-mono](https://github.com/gabelul/bpx-mono/issues).
