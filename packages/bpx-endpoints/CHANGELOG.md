# Changelog

## [0.8.0](https://github.com/gabelul/bpx-mono/compare/bpx-endpoints-v0.7.0...bpx-endpoints-v0.8.0) (2026-12-26)


### Features

* **endpoints:** add retry editor to endpoint form ([a171da5](https://github.com/gabelul/bpx-mono/commit/a171da530cc981c390e3c05c122f500224b8c2b5))
* **endpoints:** edit fallback and coordinator in UI ([c348869](https://github.com/gabelul/bpx-mono/commit/c34886934c66b77219577310d79b2f4c3f8777f7))
* **endpoints:** expand endpoint and model editor UI ([6e048c2](https://github.com/gabelul/bpx-mono/commit/6e048c243edc60382654e4c42a107aa9324945a5))
* **endpoints:** retry transient provider failures automatically ([62a23d0](https://github.com/gabelul/bpx-mono/commit/62a23d031d88a346886ea2042d4673d2ad5fc321))


### Bug Fixes

* **endpoints:** retry provider concurrency-busy errors ([fa69c30](https://github.com/gabelul/bpx-mono/commit/fa69c30869ce58b36e271cd3db82618bf4c37d48))
* **endpoints:** tighten busy errors and retry status UI ([7ce5e27](https://github.com/gabelul/bpx-mono/commit/7ce5e2782ee4146a14cae824fdb5f987f8c258fc))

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
