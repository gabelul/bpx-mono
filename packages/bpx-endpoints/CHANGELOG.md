# Changelog

## [0.11.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.9...bpx-endpoints-v0.11.0) (2026-12-29)


### Features

* **bpx-endpoints:** reasoning evidence per model, error mining, responses coverage, true off ([152dec4](https://github.com/gabelul/bpx-mono/commit/152dec4d756d07822e083911ed1b5df19ba1adf0))
* **bpx-endpoints:** reasoning-effort probe + safe thinking maps ([e820ba6](https://github.com/gabelul/bpx-mono/commit/e820ba62bde340d7044c9a1681f963f1979b792b))
* **bpx-endpoints:** solid-card overlays, $ENV baseUrl references ([2913933](https://github.com/gabelul/bpx-mono/commit/2913933cf24e3c0aa6ecad69a8dbcb346505cac9))
* **endpoints:** /endpoints on|off command and manager list toggle ([95e5145](https://github.com/gabelul/bpx-mono/commit/95e51452d4e580848b3f370e66fe44af89e9f373))
* **endpoints:** add cross-process queue, fallback and coordinator ([ea55d51](https://github.com/gabelul/bpx-mono/commit/ea55d51ee63168f1a48242cde1e41e852f00d9ce))
* **endpoints:** add request-limits TUI editor and cancellation tests ([a11b174](https://github.com/gabelul/bpx-mono/commit/a11b17450aa4d2dfc421aa78f2805ba1e0c3cf64))
* **endpoints:** add retry editor to endpoint form ([a171da5](https://github.com/gabelul/bpx-mono/commit/a171da530cc981c390e3c05c122f500224b8c2b5))
* **endpoints:** edit fallback and coordinator in UI ([c348869](https://github.com/gabelul/bpx-mono/commit/c34886934c66b77219577310d79b2f4c3f8777f7))
* **endpoints:** enforce request limits and proactive compaction ([5d2c7bd](https://github.com/gabelul/bpx-mono/commit/5d2c7bdfecea6307983e1cc318d67239c38db86c))
* **endpoints:** expand endpoint and model editor UI ([6e048c2](https://github.com/gabelul/bpx-mono/commit/6e048c243edc60382654e4c42a107aa9324945a5))
* **endpoints:** honor reported limits and provider defaults ([5315bcc](https://github.com/gabelul/bpx-mono/commit/5315bcc79b41116dbc9375df26776c67ae4e48e0))
* **endpoints:** pick fallback targets from registered providers ([27400b5](https://github.com/gabelul/bpx-mono/commit/27400b525faf5d335a8d05de66fca1d45f81685c))
* **endpoints:** retry transient provider failures automatically ([62a23d0](https://github.com/gabelul/bpx-mono/commit/62a23d031d88a346886ea2042d4673d2ad5fc321))
* **endpoints:** support wildcard model overrides ([e72082a](https://github.com/gabelul/bpx-mono/commit/e72082a216ae9d45a5ab8383177bd92ea124bd28))


### Bug Fixes

* **bpx-endpoints:** close third-review gaps in reasoning evidence and gates ([96c4c2c](https://github.com/gabelul/bpx-mono/commit/96c4c2cb9b27a18f80c9e4166b0091d4d7f36cc1))
* **bpx-endpoints:** treat an empty manual reasoningEfforts list as unset ([00e81a1](https://github.com/gabelul/bpx-mono/commit/00e81a1363d7347883eefdd439ccfcbd089a69d0))
* **endpoints:** add cancel grace before requeue ([42d7033](https://github.com/gabelul/bpx-mono/commit/42d703370ed3920afbd5f5b881c13912ef9a2147))
* **endpoints:** ask delete/clone/test questions inside the panel ([56fab07](https://github.com/gabelul/bpx-mono/commit/56fab07c97048acd44e41b462139fb12aa9ba452))
* **endpoints:** call the pasted key an API key, not a "literal" ([63b877b](https://github.com/gabelul/bpx-mono/commit/63b877b69d8263c44f22aeeb3400bac66ae58e06))
* **endpoints:** capture daemon startup logs without inherited stdio ([88f0f52](https://github.com/gabelul/bpx-mono/commit/88f0f525c7f802af8c6d1beca9f87596a398eb7c))
* **endpoints:** correct Windows named-pipe path escaping ([a1759fe](https://github.com/gabelul/bpx-mono/commit/a1759fee068e2bbc556188989c92e3c79d6568e7))
* **endpoints:** explain a $-prefixed literal key without echoing it ([2257fd0](https://github.com/gabelul/bpx-mono/commit/2257fd0eba5463d2234f5af3d7372b3fcc59115d))
* **endpoints:** finish Windows test compatibility ([134d840](https://github.com/gabelul/bpx-mono/commit/134d84078706155cc721b378b343e2a776ecc8ec))
* **endpoints:** harden request-limit compaction and fallback scoping ([bb1b067](https://github.com/gabelul/bpx-mono/commit/bb1b067a4294236f76a9b9877e5079298f1d37d0))
* **endpoints:** make bundle builds cross-platform and executable ([9ecbb25](https://github.com/gabelul/bpx-mono/commit/9ecbb2599fd01abdf43853301d87be9307e7d837))
* **endpoints:** never echo the apiKey in discovery errors ([201ab9e](https://github.com/gabelul/bpx-mono/commit/201ab9ee6d69c48a9aa42ef41a6b94c95cb87c76))
* **endpoints:** probe ambiguous reasoning metadata ([2064a5e](https://github.com/gabelul/bpx-mono/commit/2064a5e4eb64937b9b25ed01b192055cd7c7f1b9))
* **endpoints:** retry provider concurrency-busy errors ([fa69c30](https://github.com/gabelul/bpx-mono/commit/fa69c30869ce58b36e271cd3db82618bf4c37d48))
* **endpoints:** retry queued upstream connection failures ([9fc95f3](https://github.com/gabelul/bpx-mono/commit/9fc95f361866c334b956cdff2c34dc5d454ef7dd))
* **endpoints:** show refresh outcome in the panel; deflake queue test 6 ([400d3e8](https://github.com/gabelul/bpx-mono/commit/400d3e8ea070b3270692162bb86273c9e96ecc6d))
* **endpoints:** show the full discovery error in the dialog ([1824643](https://github.com/gabelul/bpx-mono/commit/1824643c26bd73936af486a7e5575f50acab2e59))
* **endpoints:** stop saving a pasted key as $NAME ([cdcccfb](https://github.com/gabelul/bpx-mono/commit/cdcccfbe582753440e4e601c102c29e3e6f1c5a1))
* **endpoints:** tighten busy errors and retry status UI ([7ce5e27](https://github.com/gabelul/bpx-mono/commit/7ce5e2782ee4146a14cae824fdb5f987f8c258fc))
* **endpoints:** use endpoint model metadata ([88bd85f](https://github.com/gabelul/bpx-mono/commit/88bd85f2fa6c378e6cbdb54ed5dba03433d1740a))
* hide the whole command, and keep cached URLs on their own host ([5e67ec6](https://github.com/gabelul/bpx-mono/commit/5e67ec65268e44e5c9b2c72ccd49042a8e1d4d0f))
* keep failing commands and disabled saves off the wire ([cd1b5c2](https://github.com/gabelul/bpx-mono/commit/cd1b5c264ea6b8604560fc677ce5b42dc9ca0f8e))
* make live evidence the weakest voice on reasoning ([016fe6c](https://github.com/gabelul/bpx-mono/commit/016fe6cd8af6eead45eee525b5cdf662efb1ee20))

## [0.10.9](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.8...bpx-endpoints-v0.10.9) (2026-12-29)


### Bug Fixes

* address advisor review on reasoning promotion, refresh truth, prompts ([192070a](https://github.com/gabelul/bpx-mono/commit/192070a750998ddcea806296052a315302421b43))

## [0.10.8](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.7...bpx-endpoints-v0.10.8) (2026-12-29)


### Bug Fixes

* **endpoints:** show refresh outcome in the panel; deflake queue test 6 ([400d3e8](https://github.com/gabelul/bpx-mono/commit/400d3e8ea070b3270692162bb86273c9e96ecc6d))

## [0.10.7](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.6...bpx-endpoints-v0.10.7) (2026-12-29)


### Bug Fixes

* **endpoints:** ask delete/clone/test questions inside the panel ([56fab07](https://github.com/gabelul/bpx-mono/commit/56fab07c97048acd44e41b462139fb12aa9ba452))

## [0.10.6](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.5...bpx-endpoints-v0.10.6) (2026-12-29)


### Bug Fixes

* **endpoints:** stop saving a pasted key as $NAME ([cdcccfb](https://github.com/gabelul/bpx-mono/commit/cdcccfbe582753440e4e601c102c29e3e6f1c5a1))

## [0.10.5](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.4...bpx-endpoints-v0.10.5) (2026-12-29)


### Bug Fixes

* **endpoints:** call the pasted key an API key, not a "literal" ([63b877b](https://github.com/gabelul/bpx-mono/commit/63b877b69d8263c44f22aeeb3400bac66ae58e06))

## [0.10.4](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.3...bpx-endpoints-v0.10.4) (2026-12-29)


### Bug Fixes

* **endpoints:** explain a $-prefixed literal key without echoing it ([2257fd0](https://github.com/gabelul/bpx-mono/commit/2257fd0eba5463d2234f5af3d7372b3fcc59115d))

## [0.10.3](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.2...bpx-endpoints-v0.10.3) (2026-12-29)


### Bug Fixes

* **endpoints:** never echo the apiKey in discovery errors ([201ab9e](https://github.com/gabelul/bpx-mono/commit/201ab9ee6d69c48a9aa42ef41a6b94c95cb87c76))

## [0.10.2](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.1...bpx-endpoints-v0.10.2) (2026-12-29)


### Bug Fixes

* **endpoints:** show the full discovery error in the dialog ([1824643](https://github.com/gabelul/bpx-mono/commit/1824643c26bd73936af486a7e5575f50acab2e59))

## [0.10.1](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.10.0...bpx-endpoints-v0.10.1) (2026-12-29)


### Bug Fixes

* **endpoints:** probe ambiguous reasoning metadata ([2064a5e](https://github.com/gabelul/bpx-mono/commit/2064a5e4eb64937b9b25ed01b192055cd7c7f1b9))

## [0.10.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.9.0...bpx-endpoints-v0.10.0) (2026-12-28)


### Features

* **endpoints:** honor reported limits and provider defaults ([5315bcc](https://github.com/gabelul/bpx-mono/commit/5315bcc79b41116dbc9375df26776c67ae4e48e0))

## [0.9.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.8.0...bpx-endpoints-v0.9.0) (2026-12-26)

Fallback targets and queued retries both had a gap that only shows up when you need them. The fallback editor made you type provider and model names from memory. A provider reset a socket before sending headers and the queue turned it into a 502 on the first try. Both are fixed here.

### Pick fallback targets from what's actually registered

**Provider Fallback** add and edit now open a provider picker built from the live Pi registry snapshot intersected with enabled managed candidates, then a filterable model picker. Type to filter either list. Queued mixed-API profiles appear once under their logical endpoint, while the saved target uses the physical provider alias the resolver expects.

Disabled endpoints, the endpoint you're editing, excluded models and stale registry leftovers stay out of the lists. Enter on an existing target reopens the pickers with its provider and model selected. Adding a target still leaves fallback off until you toggle Enabled. The 16-target cap applies in the picker too. Manual `provider/model` entry is still available through the **Manual provider/model entry** row, or `m` in the fallback list. Duplicate checks canonicalize logical and physical references, so `queued/m2` and `queued--openai-responses/m2` can't coexist as two targets. Editing an endpoint keeps its enabled/disabled model policy, parameter sources and overrides.

### Queued connection failures retry instead of returning 502

The scheduler daemon, coordinator proxy and lease-mode wrapper now retry pre-header connection failures (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EPIPE`, `EAI_AGAIN`, `ENOTFOUND`, socket hangups and connection-reset wording) instead of immediately returning `502 ... upstream connection failed`.

- They reuse the existing queue budget: `retryOnBusy`, `maxRetries` and `retryDelayMs`, shared with 429 retries, with the same exponential backoff, group cooldown and per-request retry counter. Connection failures count in `retried`, not `upstream429`. Setting `retryOnBusy: false` or `maxRetries: 0` disables both.
- The buffered POST body is replayed unchanged, and only when no upstream response or client headers have started. Anything already streaming is never replayed, and client cancellation during backoff drops the retry. Exhausted retries still return the sanitized 502. Aborts, certificate failures, malformed URLs and permanent quota, billing or auth errors are not retried.
- The zero-delay requeue race in the existing 429 path is fixed as well. A retry can dispatch synchronously, and the old response handler was clearing the fresh attempt's state after it started.
- The queue form row is now **Retry on busy/error**, and the queue, lease and coordinator docs explain the shared budget.

Retrying before headers doesn't resume a half-streamed answer, and it doesn't promise exactly-once billing if the provider ran the POST before dropping the socket.

Verified before publish: typecheck clean, 82 test files / 829 tests passed (3 skipped for optional e2e/plugin environments), daemon and coordinator bundles rebuilt.

## [0.8.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.7.0...bpx-endpoints-v0.8.0) (2026-12-26)

Endpoint failures rarely arrive at a convenient moment. A socket drops halfway through a long session, or a provider says its one stream is busy, and the run dies before you get an answer. Most of this release is about not throwing away the work that came before that.

### Retry before anything streams

Unqueued profiles now retry transient provider failures by default: 2 retries with a 1000 ms base delay that doubles each attempt, plus a bit of jitter. Tune it per endpoint in **Automatic Retry**, or in a profile `retry` block:

```json
"retry": {
  "enabled": true,
  "maxRetries": 2,
  "baseDelayMs": 1000
}
```

- Retries connection resets and refusals, socket hangups, temporary DNS failures, explicit provider timeouts, 5xx and overloaded responses, and streams that end without a completion event.
- Capacity errors like `stream is busy` or OpenScale's `every agent ... is busy` get the same retry treatment, including when they arrive as a 429. Other 429s stay untouched for the scheduler's `Retry-After` handling or Pi's own agent retry.
- Once text, thinking or tool calls have streamed, nothing is replayed. Before that point the wrapper drains the failed attempt and tries again; caller cancellation aborts the wait.
- Auth, quota, billing, context overflow and local request-limit rejections pass straight through. SDK retries stay at zero, so the attempt count you see is the real number of upstream calls.

### Endpoint editor

The endpoint form groups fields into Connection, Models & Discovery, Request Handling and Status. `1` to `4` jumps between sections, `?` opens the key sheet, and `esc` twice discards unsaved changes. If a save fails validation, the form jumps to the field or subview that caused it.

- Presets for OpenAI, OpenRouter, Ollama, LM Studio and Anthropic fill the protocol, base URL, environment auth reference and discovery defaults. The preset's API protocol comes up for confirmation before test or save, and switching presets asks before replacing existing connection details. Suggested IDs follow the name or host and avoid built-in provider IDs and collisions.
- Literal API keys and shell-command credentials are masked while editing, through a disposable input so undo and yank can't pull them into another field. Blank input keeps the stored credential only when the auth mode stayed the same; `esc` restores the previous mode and value. The coordinator token uses the same protection and no longer appears in runtime error text.
- `ctrl+t` discovery unlocks a **Discovered models** preview with checkboxes. Applying include-only is an explicit `i` action, dismissing with `esc` changes nothing, and previously picked IDs missing from the current list stay selected.
- **Provider Fallback** has its own editor (toggle, add, edit, remove, reorder with `K`/`J`, max 16 targets), and **Remote Coordinator** handles Local/Remote mode, URL, route, masked token and CA file. The coordinator form and queue form both warn when a remote coordinator is paired with a lease-only API.

### Model manager

Models now live in one buffered view: policy, parameter sources, custom overrides and managed model API overrides save together on `ctrl+s`, with an unsaved marker and a prompt before discard.

- Search plus filters for all, included, excluded, unavailable, missing-source and overridden. Mark rows with `ctrl+g`, then use `ctrl+b` for batch include, include-only, exclude, source assignment and override clearing. Source assignment picks by source type and provider, resolving each model's own matching candidate and reporting assigned and skipped counts; clearing overrides keeps the wildcard `*`.
- `ctrl+e` opens the inline **Model Fields** editor with effective `· override` and `· inherited` values. Edit context window, max tokens, cost input/output, reasoning, image input and Model API, clear one field with `x` or blank input, or press `R` twice to reset editable fields while keeping advanced keys (`compat`, `thinkingLevelMap`, `inputLimits`, cache costs). Model API edits go to the managed profile and clear any shadowed custom `api` override.
- Saves write deltas against the loaded custom overrides and reject the write if `models.custom.json` changed underneath for a touched model. Wildcards, unknown keys, other providers and parameter-source selections for temporarily absent models stay intact. Save errors show inside the model view and keep edits pending; test and reasoning-probe actions wait until you save.
- Model names stay readable: IDs get the full width, a compact source sits beside them when there's room, and the selected row wraps the full source ID with context, max output, match and overrides. The overlay grows to 140 columns and adapts its row count to terminal height, while still fitting 60x20 with the selected row and footer on screen.

### Fixes

- Tightened the concurrency-busy patterns and made permanent errors (auth, quota, billing, context overflow) win over busy wording.
- Retry status in the endpoint form now reflects the effective state: queue-owned, defaults, or off with zero retries.
- `saveModelChanges` now writes managed config changes for policy-only and source-only edits, throws on a missing profile or invalid config instead of reporting success, and keeps source selections for absent models.

Verified before publish: typecheck clean, 38 test files and 392 tests passing (3 skipped for optional e2e/plugin environments), daemon and coordinator bundles unchanged.

## [0.7.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.6.0...bpx-endpoints-v0.7.0) (2026-12-19)


### Features

* **endpoints:** add request-limits TUI editor and cancellation tests ([a11b174](https://github.com/gabelul/bpx-mono/commit/a11b17450aa4d2dfc421aa78f2805ba1e0c3cf64))

## [0.6.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.5.0...bpx-endpoints-v0.6.0) (2026-12-19)


### Features

* **endpoints:** enforce request limits and proactive compaction ([5d2c7bd](https://github.com/gabelul/bpx-mono/commit/5d2c7bdfecea6307983e1cc318d67239c38db86c))


### Bug Fixes

* **endpoints:** harden request-limit compaction and fallback scoping ([bb1b067](https://github.com/gabelul/bpx-mono/commit/bb1b067a4294236f76a9b9877e5079298f1d37d0))

## [0.5.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.4.0...bpx-endpoints-v0.5.0) (2026-12-19)


### Features

* **endpoints:** support wildcard model overrides ([e72082a](https://github.com/gabelul/bpx-mono/commit/e72082a216ae9d45a5ab8383177bd92ea124bd28))


### Bug Fixes

* **endpoints:** add cancel grace before requeue ([42d7033](https://github.com/gabelul/bpx-mono/commit/42d703370ed3920afbd5f5b881c13912ef9a2147))

## [0.4.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.3.1...bpx-endpoints-v0.4.0) (2026-12-19)


### Features

* **endpoints:** /endpoints on|off command and manager list toggle ([95e5145](https://github.com/gabelul/bpx-mono/commit/95e51452d4e580848b3f370e66fe44af89e9f373))
* **endpoints:** add cross-process queue, fallback and coordinator ([ea55d51](https://github.com/gabelul/bpx-mono/commit/ea55d51ee63168f1a48242cde1e41e852f00d9ce))


### Bug Fixes

* **endpoints:** capture daemon startup logs without inherited stdio ([88f0f52](https://github.com/gabelul/bpx-mono/commit/88f0f525c7f802af8c6d1beca9f87596a398eb7c))
* **endpoints:** correct Windows named-pipe path escaping ([a1759fe](https://github.com/gabelul/bpx-mono/commit/a1759fee068e2bbc556188989c92e3c79d6568e7))
* **endpoints:** finish Windows test compatibility ([134d840](https://github.com/gabelul/bpx-mono/commit/134d84078706155cc721b378b343e2a776ecc8ec))
* **endpoints:** make bundle builds cross-platform and executable ([9ecbb25](https://github.com/gabelul/bpx-mono/commit/9ecbb2599fd01abdf43853301d87be9307e7d837))
* **endpoints:** use endpoint model metadata ([88bd85f](https://github.com/gabelul/bpx-mono/commit/88bd85f2fa6c378e6cbdb54ed5dba03433d1740a))

## [0.3.1](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.3.0...bpx-endpoints-v0.3.1) (2026-09-25)


### Bug Fixes

* **bpx-endpoints:** treat an empty manual reasoningEfforts list as unset ([00e81a1](https://github.com/gabelul/bpx-mono/commit/00e81a1363d7347883eefdd439ccfcbd089a69d0))

## [0.3.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.2.0...bpx-endpoints-v0.3.0) (2026-09-25)


### Features

* **bpx-endpoints:** reasoning evidence per model, error mining, responses coverage, true off ([152dec4](https://github.com/gabelul/bpx-mono/commit/152dec4d756d07822e083911ed1b5df19ba1adf0))


### Bug Fixes

* **bpx-endpoints:** close third-review gaps in reasoning evidence and gates ([96c4c2c](https://github.com/gabelul/bpx-mono/commit/96c4c2cb9b27a18f80c9e4166b0091d4d7f36cc1))

## 0.3.0 — 2026-09-25

### Fixes

- **Reasoning policy now covers `openai-responses` profiles.** v0.2.x skipped them entirely, so models behind a Responses-API endpoint (e.g. vLLM's `/v1/responses`) got no `thinkingLevelMap` at all — pi leaked its raw thinking level as the wire value and the endpoint 400'd. Both OpenAI APIs now share the full policy.
- **Evidence is per-model, not per-endpoint.** One model's probe result was previously applied to every model on the profile (and the probe ran on the first *available* model, which might not even reason). Evidence is now keyed by model id, only reasoning-flagged models are probed, and a sibling's accepted set is never reused. Legacy single-result caches migrate to their recorded model.
- **Timeouts are unknown, not accepted.** v0.2.x promoted timed-out probe values to accepted when the server showed any fast signal; queued servers and delayed validation make silence ambiguous. Timeouts are recorded as `timedOut` and excluded from the map. All-timeout-with-zero-signals remains fatal.
- **Explicit map precedence.** A user-authored `thinkingLevelMap` (models.custom.json override) always wins: complete maps pass through untouched, and partial maps keep their authored entries — including `null` values, which pi renders as unsupported levels — while only *missing* keys are filled. Previously any non-complete map (nulls included) was clobbered wholesale by probe/manual data or the canonical set.

### Features

- **Error-message mining.** When a probe request or test message dies on an effort-specific rejection, the body is mined for a declared supported set ("Supported types are xhigh (default), medium, and low"). Mining is guarded three ways: structured `error.message` fields are preferred over raw bodies, sentences that negate support ("reasoning_effort is not supported") are dropped so echoed request values can't be mistaken for declarations, and extraction windows require affirmative declaration phrases. Mined values are stored as `advertised` — safe to send, not exhaustive — and union with probe acceptances, minus anything the endpoint effort-rejected. A failed test message that yields a set teaches the profile immediately (evidence replaces any older acceptance for that model, since the endpoint just contradicted it) and re-registers the config. This is refresh/test-time learning; the extension is not inside pi's request path, so mid-conversation 400s are not intercepted.
- **True off via wire value.** The effort vocabulary now includes `none` and `minimal`. When an endpoint accepts `none`, pi's `off` level maps to it — zero reasoning tokens instead of a token-burning `low` (verified against a Qwen3.8-27B vLLM serving: 0 vs 52 thinking tokens on a trivial question).
- **Wider probe vocabulary** (`low`/`medium`/`high`/`xhigh`/`minimal`/`none`) with a per-refresh budget (max 3 models, oldest evidence first) and 24h evidence freshness keyed to the endpoint's identity (resolved baseUrl + api): repoint a profile at a different backend (configured URL change) and the old evidence is re-probed, not reused — note this validates configuration changes, not silent swaps behind an unchanged front URL, which nothing client-side can detect. Freshness is also re-checked at generate time, not only when refreshing. Migrated v0.2.x evidence (any record without a recorded endpoint identity) is flagged `degraded` — v0.2 promoted timeouts to acceptances, so migrated sets re-probe on the first refresh instead of riding on guessed values. Registering non-reasoning now requires the probe to have attempted the full effort vocabulary: a restricted candidate set leaves the model inconclusive (canonical map + a doctor note) instead of non-reasoning. Legacy caches normalize at the generation and TUI read boundaries, so old cache files are safe to load. The probe command, models-overlay status line, doctor lines, and manager form fields now cover responses profiles too, and models with a per-model API override are skipped by the probe rather than probed with the wrong payload.
- **Transport-verified true off.** The wire behavior is pinned by integration tests against pi-ai's real adapters (not just config generation): with a map routing `off → "none"`, the completions adapter sends `reasoning_effort: "none"` (both via an explicit `"off"` and via an omitted reasoning option — the public caller contract), the responses adapter sends `reasoning.effort: "none"`, and a map with `off: null` sends no effort field at all (level unsupported).
- The non-reasoning doctor note now points at pi's native escape hatch (`compat.supportsReasoningEffort: false` + a `thinkingFormat`) instead of implying non-reasoning is the only option.

### Breaking-ish

- Probe timeout semantics changed as above — cached v0.2.x evidence re-derives through the new rules on next refresh.

## 0.2.0 — 2026-09-05

### Features

- Solid-card overlays: every panel (endpoint manager, models, doctor, read-only views) draws a real box frame filled with the theme's floating-card color, and selected rows highlight with the theme selection color — the old borderless bands melted into the chat behind them. The manager sits centered at 104 columns (doctor 110, read-only 120).
- `baseUrl` accepts `$VAR`/`${VAR}` environment references and whole-value `!command`, like `apiKey` and `headers` already did. Mid-URL works (`http://${MY_HOST}:8080/v1`). Expansion happens at use time (discovery, reasoning probe, test messages, provider registration), so config files keep the reference and nothing resolved lands on disk. An unset variable fails fast with the profile id in the message.
- Reasoning-effort discovery: opt-in `discovery.reasoningProbe` probes the endpoint on refresh with tiny 1-token chat completions per candidate value (`low`/`medium`/`high`/`xhigh`), classifying acceptances, effort-related rejections, and timeouts (timeouts count as accepted when validation is eager — rejection is instant, generation is slow). Probe results are cached per profile and drive the generated `thinkingLevelMap`, mapping every pi thinking level to the nearest accepted effort.
- Manual `reasoningEfforts` per profile wins over probe results.
- `/endpoints probe-reasoning [id]` command, `ctrl+r` probe action in the models overlay, reasoning status line in the models overlay, and reasoning probe checks in `/endpoints doctor`.

### Fixed

- Doctor warns when a profile sets both `apiKey` and a custom `Authorization` header: pi appends the bearer token last and quietly overwrites the custom header.
- The startup reminder says "1 Endpoint has" instead of "1 Endpoint(s) have".
- Reasoning-effort 400s: generated configs for `openai-completions` reasoning models no longer copy metadata `thinkingLevelMap` verbatim. A null/missing entry made pi leak the raw thinking level ("high", "xhigh") as `reasoning_effort`, which strict servers reject (OpenAI accepts only `low`/`medium`/`high`; some self-hosted servers accept even less). bpx-endpoints now always emits a complete map from a canonical safe set unless live probing established the endpoint's actual accepted efforts.

### Housekeeping

- Removed dead `wizard.ts`; doctor gained its first tests and `baseUrl` resolution is covered by new tests (111 total, was 104).

## 0.1.0 — 2026-08-16

Initial release of `@booplex/bpx-endpoints`.

### Features

- `/endpoints` overlay for adding, editing, cloning, and deleting model endpoints
- Endpoint model discovery (endpoint or manual model ids) with connection testing
- Parameter metadata sync from pi's runtime registry and models.dev (cached locally, 24h TTL, offline fallback)
- Generated pi `models.json`-shaped config with live session registration
- Per-model parameter source selection and inclusion policies
- Custom override layer for advanced model field edits
- Test messages with provider error classification and hints
- `/endpoints doctor`, `list`, `refresh`, `export`, `open`, `test`, `settings`, `status` subcommands
- Full discovery URL override (`discovery.modelsUrl`) and opt-in path probing (`discovery.probe`) for non-standard endpoints like Ollama
- Bounded retries on transient discovery and models.dev failures (429/5xx/network, honoring Retry-After)
- Per-profile test health history surfaced in doctor and status
