# Changelog

All notable changes to @booplex/bpx-consult are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.2](https://github.com/gabelul/bpx-mono/compare/v1.0.1...v1.0.2) (2026-12-29)


### Bug Fixes

* hide the whole command, and keep cached URLs on their own host ([5e67ec6](https://github.com/gabelul/bpx-mono/commit/5e67ec65268e44e5c9b2c72ccd49042a8e1d4d0f))
* keep failing commands and disabled saves off the wire ([cd1b5c2](https://github.com/gabelul/bpx-mono/commit/cd1b5c264ea6b8604560fc677ce5b42dc9ca0f8e))

## [1.0.1](https://github.com/gabelul/bpx-mono/compare/v1.0.0...v1.0.1) (2026-12-29)


### Bug Fixes

* address advisor review on reasoning promotion, refresh truth, prompts ([192070a](https://github.com/gabelul/bpx-mono/commit/192070a750998ddcea806296052a315302421b43))

## [1.0.0](https://github.com/gabelul/bpx-mono/compare/v0.11.0...v1.0.0) (2026-09-24)


### Features

* **bpx-consult:** add consented files and local results ([a050cfc](https://github.com/gabelul/bpx-mono/commit/a050cfc503ae0ec21907596550886a19934d5f3c))
* **bpx-consult:** support backend-aware consult routes ([e3c67a2](https://github.com/gabelul/bpx-mono/commit/e3c67a2243651e450daf336ca81fa501266ace90))


### Bug Fixes

* **bpx-consult:** correct picker and save feedback ([9168e5e](https://github.com/gabelul/bpx-mono/commit/9168e5ed79e4fcad321d65da14115070045681f4))


### Maintenance

* **bpx-consult:** prepare 1.0.0 release ([c0fe32c](https://github.com/gabelul/bpx-mono/commit/c0fe32c3756cf03b1c06493b1de72fe8110fe2bf))

## [0.11.0](https://github.com/gabelul/bpx-mono/compare/v0.10.2...v0.11.0) (2026-09-24)


### Features

* **bpx-consult:** add consented files and local results ([a050cfc](https://github.com/gabelul/bpx-mono/commit/a050cfc503ae0ec21907596550886a19934d5f3c))
* **bpx-consult:** support backend-aware consult routes ([e3c67a2](https://github.com/gabelul/bpx-mono/commit/e3c67a2243651e450daf336ca81fa501266ace90))


### Bug Fixes

* **bpx-consult:** correct picker and save feedback ([9168e5e](https://github.com/gabelul/bpx-mono/commit/9168e5ed79e4fcad321d65da14115070045681f4))

## [0.10.2](https://github.com/gabelul/bpx-mono/compare/v0.10.1...v0.10.2) (2026-07-21)


### Bug Fixes

* **debate+timeout:** withTimeout can't hang, synthesizer gets full transcript ([6dce881](https://github.com/gabelul/bpx-mono/commit/6dce8817edcfc8d743b5827149f2020699d6b44e))
* **debate:** mid-debate failure no longer discards completed rounds ([1ebe8af](https://github.com/gabelul/bpx-mono/commit/1ebe8af8282ae7d687cc0d7b9741d099d13529ba))
* **debate:** snapshot steps array at return to close timeout mutation race ([eb074b3](https://github.com/gabelul/bpx-mono/commit/eb074b3d414a6738d0838625e5e34c87f2e00fd1))
* **debate:** synthesizer stopReason check + flow tests for partial preservation ([11a44a6](https://github.com/gabelul/bpx-mono/commit/11a44a66ddfd221b245dfb9328458fde09f83cba))
* **timeout:** normalize sync throws so withTimeout can't leak ([b217d57](https://github.com/gabelul/bpx-mono/commit/b217d57ad7e03f6bbfe45f0ecb707bc495d2f472))
* **timeout:** remove abort listener from ctrl.signal when fn wins normally ([3b7428e](https://github.com/gabelul/bpx-mono/commit/3b7428e983819dc21f39ec9af18f70d33e5a6abe))

## [0.10.1](https://github.com/gabelul/bpx-mono/compare/v0.10.0...v0.10.1) (2026-07-17)


### Bug Fixes

* advisor no longer dies on long sessions — too-long retry + trailing user message ([376734c](https://github.com/gabelul/bpx-mono/commit/376734cc826b2c9c031b2ed097588b84b5c00e51))

## [0.10.0](https://github.com/gabelul/bpx-mono/compare/v0.9.0...v0.10.0) (2026-07-16)


### Features

* custom-CLI menu entry — route a seat to any installed CLI ([70fa04c](https://github.com/gabelul/bpx-mono/commit/70fa04cb77ff4cf4a54b91d6a9742fb2055a37cd))

## [0.9.0](https://github.com/gabelul/bpx-mono/compare/v0.8.0...v0.9.0) (2026-07-16)


### Features

* **consult-ui:** collapse main menu + test-before-assign for council models ([eb5ffb0](https://github.com/gabelul/bpx-mono/commit/eb5ffb054daf0d45d03446579792ed8d7b9f017a))

## [0.8.0](https://github.com/gabelul/bpx-mono/compare/v0.7.0...v0.8.0) (2026-07-16)


### Features

* test-probe works for inline models too — catch a 401 before assigning a seat ([763ab68](https://github.com/gabelul/bpx-mono/commit/763ab68b1a5e0def3231e88f1020d253c9cb1d27))

## [0.7.0](https://github.com/gabelul/bpx-mono/compare/v0.6.2...v0.7.0) (2026-07-16)


### Features

* CLI backend config in the /consult menu — persona-scoped routing ([2527570](https://github.com/gabelul/bpx-mono/commit/25275706a1393af00d9813cc8f241ed28f01057d))

## [0.6.2](https://github.com/gabelul/bpx-mono/compare/v0.6.1...v0.6.2) (2026-07-16)


### Bug Fixes

* **context:** run tool-pair repair unconditionally, not only on truncation ([657b96e](https://github.com/gabelul/bpx-mono/commit/657b96e33c07ec5af51767c7ceba26c93915a948))

## [0.6.1](https://github.com/gabelul/bpx-mono/compare/v0.6.0...v0.6.1) (2026-07-16)


### Bug Fixes

* **context:** repair tool_use/tool_result pairing after window-fit truncation ([d4fb37b](https://github.com/gabelul/bpx-mono/commit/d4fb37b1f19d5348443f0f65f6dfa8b8c1c1f9ef))

## [0.6.0](https://github.com/gabelul/bpx-mono/compare/v0.5.0...v0.6.0) (2026-07-16)


### Features

* mixed inline+CLI council — one provider dying no longer collapses it ([530ee35](https://github.com/gabelul/bpx-mono/commit/530ee353b49dcdb8a15f7f916526379bff7d249b))

## [0.5.0](https://github.com/gabelul/bpx-mono/compare/v0.4.0...v0.5.0) (2026-07-14)


### Features

* AI-generated council personas from a focus description ([916796c](https://github.com/gabelul/bpx-mono/commit/916796cfe5c87c8868bcbdd4eec6c69e760a30b7))

## [0.4.0](https://github.com/gabelul/bpx-mono/compare/v0.3.0...v0.4.0) (2026-07-14)


### Features

* council roster management in /consult + fix default-personas merge ([4854aed](https://github.com/gabelul/bpx-mono/commit/4854aed4a090209233f938c863bcb808645b0dc2))

## [0.3.0](https://github.com/gabelul/bpx-mono/compare/v0.2.0...v0.3.0) (2026-07-10)


### Features

* per-mode feedbackMode override ([ca794fa](https://github.com/gabelul/bpx-mono/commit/ca794fa68bc47424913a5f6c519816e9f191d872))

## [0.2.0](https://github.com/gabelul/bpx-mono/compare/v0.1.5...v0.2.0) (2026-07-08)


### Features

* evidence-aware context fit + audit ledger (SPEC §E.0/§E.1) ([4bd4d19](https://github.com/gabelul/bpx-mono/commit/4bd4d19e3309985d144f3bf8cceb6395f5569aa5))
* wire feedbackMode, add phrase triggers and per-turn consult cap ([44d9ef9](https://github.com/gabelul/bpx-mono/commit/44d9ef935235453b51e6dc53260ca5bacd781aaa))


### Bug Fixes

* phrase-trigger blocking, double-consult, and loose council match ([f199541](https://github.com/gabelul/bpx-mono/commit/f1995417d0397ecbf8c1436c202ac883dbb91b6a))

## [0.1.5](https://github.com/gabelul/bpx-mono/compare/v0.1.4...v0.1.5) (2026-07-07)


### Features

* interactive /consult configurator — set models, mode, triggers without editing a file ([c6aa5d4](https://github.com/gabelul/bpx-mono/commit/c6aa5d47e83272315e239cc80b7960677d3eb677))

## [0.1.4](https://github.com/gabelul/bpx-mono/compare/v0.1.3...v0.1.4) (2026-07-07)


### Bug Fixes

* remove external-tool attribution from source and docs ([d6bf90a](https://github.com/gabelul/bpx-mono/commit/d6bf90af03ed5bd516d942040f23277ddfd56519))

## [0.1.3](https://github.com/gabelul/bpx-mono/compare/v0.1.2...v0.1.3) (2026-07-06)


### Bug Fixes

* **deps:** move typebox to peerDependencies; add gallery preview image ([33da3b0](https://github.com/gabelul/bpx-mono/commit/33da3b0d5af2da3e1ab3e42216f4014e43a3126b))

## [0.1.2](https://github.com/gabelul/bpx-mono/compare/v0.1.1...v0.1.2) (2026-07-05)


### Bug Fixes

* **test:** invoke CLI fixtures via bash so CI doesn't depend on exec bit ([1026af2](https://github.com/gabelul/bpx-mono/commit/1026af285d6583dffb2fb969a067073294c63688))

## [0.1.1](https://github.com/gabelul/bpx-mono/compare/v0.1.0...v0.1.1) (2026-07-05)


### Bug Fixes

* **timeout:** remove AbortSignal listener leak + drop dead linkSignal ([e4fea8f](https://github.com/gabelul/bpx-mono/commit/e4fea8f40799a163981769654959bc9bc35b8fe5))
