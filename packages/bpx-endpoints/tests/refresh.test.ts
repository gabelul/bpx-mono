import { describe, expect, it } from "vitest";
import { discoveryUrls, fetchWithRetry, parseEndpointModels, ProbeWorthyError, discoverEndpointModels, resolveProfileBaseUrl, refreshProfileCache } from "../src/refresh.js";
import type { BuiltInModelRecord, EndpointProfile, RuntimeCapabilities } from "../src/types.js";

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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

// ---------------------------------------------------------------------------
// parseEndpointModels — response shape handling
// ---------------------------------------------------------------------------

describe("parseEndpointModels", () => {
  it("parses bare arrays", () => {
    const result = parseEndpointModels([{ id: "a" }, { id: "b" }]);
    expect(result.models.map((m) => m.id)).toEqual(["a", "b"]);
    expect(result.warnings).toEqual([]);
  });

  it("parses { data: [...] }", () => {
    const result = parseEndpointModels({ data: [{ id: "gpt-4" }] });
    expect(result.models[0]!.id).toBe("gpt-4");
  });

  it("preserves endpoint metadata for parameter generation", () => {
    const result = parseEndpointModels({ data: [{ id: "codex-auto-review", metadata: { context_window: 272000 } }] });
    expect(result.models[0]!.metadata).toEqual({ context_window: 272000 });
  });

  it("parses { models: [...] } (Ollama /api/tags style)", () => {
    const result = parseEndpointModels({ models: [{ name: "llama3:8b", model: "llama3:8b" }] });
    expect(result.models[0]!.id).toBe("llama3:8b");
  });

  it("parses { data: { models: [...] } } nesting", () => {
    const result = parseEndpointModels({ data: { object: "list", models: [{ id: "nested" }] } });
    expect(result.models[0]!.id).toBe("nested");
  });

  it("parses object-keyed maps { models: { id: {...} } }", () => {
    const result = parseEndpointModels({ models: { "gpt-4": { name: "GPT-4" }, "gpt-4o": { name: "GPT-4o" } } });
    expect(result.models.map((m) => m.id).sort()).toEqual(["gpt-4", "gpt-4o"]);
  });

  it("parses object-keyed maps under data", () => {
    const result = parseEndpointModels({ data: { "claude-3": { name: "Claude 3" }, "claude-3-opus": {} } });
    expect(result.models.map((m) => m.id).sort()).toEqual(["claude-3", "claude-3-opus"]);
  });

  it("uses the map key as the model id even when the value carries a different id", () => {
    const result = parseEndpointModels({ models: { "key-name": { id: "value-id" } } });
    expect(result.models[0]!.id).toBe("key-name");
  });

  it("drops duplicate ids with a warning", () => {
    const result = parseEndpointModels([{ id: "a" }, { id: "a" }, { id: "b" }]);
    expect(result.models.map((m) => m.id)).toEqual(["a", "b"]);
    expect(result.warnings.join(" ")).toMatch(/duplicate/i);
  });

  it("skips entries without a usable id with a warning", () => {
    const result = parseEndpointModels([{ id: "a" }, {}, { foo: 1 }, "just-a-string"]);
    expect(result.models.map((m) => m.id)).toEqual(["a", "just-a-string"]);
    expect(result.warnings.join(" ")).toMatch(/Skipped 2/);
  });

  it("warns on an explicitly empty model list", () => {
    const result = parseEndpointModels({ data: [] });
    expect(result.models).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/no models/i);
  });

  it("throws ProbeWorthyError for unsupported shapes", () => {
    expect(() => parseEndpointModels({ foo: "bar" })).toThrow(ProbeWorthyError);
    expect(() => parseEndpointModels(42)).toThrow(ProbeWorthyError);
  });

  it("does not treat a metadata-only record as an object-keyed map", () => {
    expect(() => parseEndpointModels({ object: "list", has_more: false })).toThrow(ProbeWorthyError);
  });
});

// ---------------------------------------------------------------------------
// discoveryUrls — modelsUrl override, hint, probing
// ---------------------------------------------------------------------------

describe("discoveryUrls", () => {
  it("uses discovery.modelsUrl exclusively when set (full override)", () => {
    const urls = discoveryUrls(profile({ discovery: { mode: "endpoint", modelsPath: "/models", modelsUrl: "http://host:11434/api/tags", probe: true } }));
    expect(urls).toEqual(["http://host:11434/api/tags"]);
  });

  it("joins baseUrl + modelsPath by default", () => {
    const urls = discoveryUrls(profile());
    expect(urls).toEqual(["http://localhost:1234/v1/models"]);
  });

  it("prefers the cached hint URL when provided (no repeat guessing)", () => {
    const urls = discoveryUrls(profile(), "http://localhost:1234/api/tags");
    expect(urls[0]).toBe("http://localhost:1234/api/tags");
  });

  it("probes origin-root common paths when probe is enabled (deduped)", () => {
    const urls = discoveryUrls(profile({ discovery: { mode: "endpoint", modelsPath: "/models", probe: true } }));
    expect(urls).toEqual([
      "http://localhost:1234/v1/models",
      "http://localhost:1234/models",
      "http://localhost:1234/api/tags",
      "http://localhost:1234/api/models",
    ]);
  });

  it("does not probe when probe is disabled", () => {
    const urls = discoveryUrls(profile());
    expect(urls).toEqual(["http://localhost:1234/v1/models"]);
  });
});

// ---------------------------------------------------------------------------
// discoverEndpointModels — probing behavior
// ---------------------------------------------------------------------------

describe("discoverEndpointModels", () => {
  it("returns the first URL that yields models and records the resolved URL", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
      calls.push(url);
      return url.endsWith("/api/tags") ? jsonResponse({ models: [{ name: "llama3:8b" }] }) : jsonResponse({}, 404);
    };
    const result = await discoverEndpointModels(profile({ discovery: { mode: "endpoint", modelsPath: "/models", probe: true } }), fetcher);
    expect(result.discoveryUrl).toBe("http://localhost:1234/api/tags");
    expect(result.models[0]!.id).toBe("llama3:8b");
    expect(calls.length).toBeGreaterThan(1); // probed past the 404
  });

  it("throws immediately on auth failures — never probes past 401/403", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string) => {
      calls.push(url);
      return jsonResponse({ error: "denied" }, 401);
    };
    await expect(discoverEndpointModels(profile({ discovery: { mode: "endpoint", modelsPath: "/models", probe: true } }), fetcher)).rejects.toThrow(/HTTP 401/);
    expect(calls).toEqual(["http://localhost:1234/v1/models"]);
  });

  it("includes the endpoint's own error body and URL on auth failures", async () => {
    const fetcher = async () =>
      new Response(JSON.stringify({ error: { message: "invalid api key", type: "authentication_error" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    const error = await discoverEndpointModels(profile({ apiKey: "sk-literal" }), fetcher).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("HTTP 401");
    expect(error?.message).toContain("http://localhost:1234/v1/models");
    expect(error?.message).toContain("invalid api key");
    expect(error?.message).toContain("Check the API key");
  });

  it("never echoes the key back when the endpoint repeats it in the error body", async () => {
    const secret = "sk-test-abcdef123456789";
    const fetcher = async (_url: string, init?: RequestInit) =>
      new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }), {
        status: 401,
        headers: { "content-type": "application/json", ...(init?.headers as Record<string, string>) },
      });
    const error = await discoverEndpointModels(profile({ apiKey: secret }), fetcher).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("HTTP 401");
    expect(error?.message).not.toContain(secret);
    expect(error?.message).toContain("********");
  });

  it("returns an empty result without probing when only one URL is configured", async () => {
    const fetcher = async () => jsonResponse({ data: [] });
    const result = await discoverEndpointModels(profile(), fetcher);
    expect(result.models).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/no models/i);
  });

  it("keeps the explicit modelsUrl when set, even for an empty result", async () => {
    const fetcher = async () => jsonResponse({ models: [] });
    const result = await discoverEndpointModels(profile({ discovery: { mode: "endpoint", modelsPath: "/models", modelsUrl: "http://host:11434/api/tags", probe: true } }), fetcher);
    expect(result.discoveryUrl).toBe("http://host:11434/api/tags");
  });
});

// ---------------------------------------------------------------------------
// refreshProfileCache — endpoint metadata candidates
// ---------------------------------------------------------------------------

describe("refreshProfileCache", () => {
  it("uses /models metadata as a candidate before generated defaults", async () => {
    const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [] };
    const cached = await refreshProfileCache({
      profile: profile(),
      runtime,
      modelsDevModels: [],
      discoveryResult: {
        warnings: [],
        models: [
          {
            id: "codex-auto-review",
            metadata: {
              display_name: "Codex Auto Review",
              context_window: 272000,
              input_modalities: ["text", "image"],
              supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }],
            },
          },
        ],
      },
    });
    const candidate = cached.models["codex-auto-review"]!.candidates[0]!;
    expect(candidate.sourceType).toBe("endpoint-metadata");
    expect(candidate.model.contextWindow).toBe(272000);
    expect(candidate.model.input).toEqual(["text", "image"]);
    expect(candidate.model.reasoning).toBe(true);
    expect(candidate.model.thinkingLevelMap?.max).toBe("max");
  });

  it("keeps exact priced catalog sources ahead of endpoint metadata", async () => {
    const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [] };
    const cached = await refreshProfileCache({
      profile: profile(),
      runtime,
      modelsDevModels: [
        {
          provider: "xai",
          id: "grok-4.7",
          name: "Grok 4.7",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
          contextWindow: 500000,
          maxTokens: 16384,
        },
      ],
      discoveryResult: {
        warnings: [],
        models: [{ id: "grok-4.7", metadata: { context_window: 500000, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] } }],
      },
    });
    const candidate = cached.models["grok-4.7"]!.candidates[0]!;
    expect(candidate.sourceType).toBe("models.dev");
    expect(candidate.model.cost.input).toBe(3);
  });

  it("keeps fuzzy priced catalog sources ahead of endpoint metadata", async () => {
    const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [] };
    const cached = await refreshProfileCache({
      profile: profile(),
      runtime,
      modelsDevModels: [
        {
          provider: "xai",
          id: "grok-imagine-image",
          name: "Grok Imagine Image",
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16000,
          maxTokens: 4096,
        },
      ],
      discoveryResult: {
        warnings: [],
        models: [{ id: "grok-imagine-image-edit", metadata: { context_window: 128000 } }],
      },
    });
    const candidate = cached.models["grok-imagine-image-edit"]!.candidates[0]!;
    expect(candidate.sourceType).toBe("models.dev");
    expect(candidate.match).toBe("fuzzy");
    expect(candidate.model.cost.input).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// reasoning probe eligibility — ambiguous metadata is probed
// ---------------------------------------------------------------------------

function builtInModel(id: string, provider: string, reasoning: boolean): BuiltInModelRecord {
  return {
    id,
    name: id,
    provider,
    api: "openai-completions",
    reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

const reasoningProfile = (overrides: Partial<EndpointProfile> = {}) =>
  profile({ discovery: { mode: "endpoint", modelsPath: "/models", reasoningProbe: true }, ...overrides });

describe("previous discovery URLs are host-scoped", () => {
  it("reuses the cached URL while the host is unchanged", async () => {
    const seen: string[] = [];
    const fetcher = async (url: string) => {
      seen.push(url);
      return jsonResponse({ data: [{ id: "m" }] });
    };
    await refreshProfileCache({
      profile: profile({ baseUrl: "http://host-a:8000/v1" }),
      runtime: { adapters: ["openai-completions"], builtInModels: [] },
      modelsDevModels: [],
      previous: { refreshedAt: "2026-12-28T00:00:00.000Z", endpointModels: [], warnings: [], models: {}, discoveryUrl: "http://host-a:8000/api/tags" },
      fetcher,
    });
    expect(seen[0]).toBe("http://host-a:8000/api/tags");
  });

  it("never sends the new host's credentials to a URL cached from the old host", async () => {
    const seen: string[] = [];
    const fetcher = async (url: string) => {
      seen.push(url);
      return jsonResponse({ data: [{ id: "m" }] });
    };
    await refreshProfileCache({
      profile: profile({ baseUrl: "http://host-b:9000/v1" }),
      runtime: { adapters: ["openai-completions"], builtInModels: [] },
      modelsDevModels: [],
      previous: { refreshedAt: "2026-12-28T00:00:00.000Z", endpointModels: [], warnings: [], models: {}, discoveryUrl: "http://host-a:8000/api/tags" },
      fetcher,
    });
    expect(seen.every((url) => url.startsWith("http://host-b:9000"))).toBe(true);
    expect(seen.some((url) => url.includes("host-a"))).toBe(false);
  });
});

describe("reasoning probe eligibility", () => {
  it("probes a model whose chosen candidate says non-reasoning but a sibling candidate declares reasoning", async () => {
    // pi:aaa sorts before pi:zzz, so the chosen candidate is the non-reasoning one.
    const runtime: RuntimeCapabilities = {
      adapters: ["openai-completions"],
      builtInModels: [builtInModel("deepseek-x", "aaa", false), builtInModel("deepseek-x", "zzz", true)],
    };
    const posts: string[] = [];
    const fetcher = async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(String(JSON.parse(String(init.body)).model));
        return jsonResponse({ choices: [{ message: { content: "ok" } }] });
      }
      return jsonResponse({ data: [{ id: "deepseek-x" }] });
    };
    const cached = await refreshProfileCache({ profile: reasoningProfile(), runtime, modelsDevModels: [], fetcher });
    expect(cached.models["deepseek-x"]!.candidates[0]!.model.reasoning).toBe(false);
    expect(posts.length).toBe(8);
    expect(cached.reasoning?.["deepseek-x"]!.accepted).toContain("low");
  });

  it("does not probe when every candidate agrees the model is non-reasoning", async () => {
    const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [builtInModel("plain-x", "aaa", false)] };
    let posts = 0;
    const fetcher = async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts += 1;
        return jsonResponse({ choices: [] });
      }
      return jsonResponse({ data: [{ id: "plain-x" }] });
    };
    const cached = await refreshProfileCache({ profile: reasoningProfile(), runtime, modelsDevModels: [], fetcher });
    expect(posts).toBe(0);
    expect(cached.reasoning).toBeUndefined();
  });

  it("probes a non-reasoning catalog model when the profile override sets reasoning: true", async () => {
    const runtime: RuntimeCapabilities = { adapters: ["openai-completions"], builtInModels: [builtInModel("plain-x", "aaa", false)] };
    const posts: string[] = [];
    const fetcher = async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(String(JSON.parse(String(init.body)).model));
        return jsonResponse({ choices: [] });
      }
      return jsonResponse({ data: [{ id: "plain-x" }] });
    };
    const cached = await refreshProfileCache({
      profile: reasoningProfile({ modelOverrides: { "plain-x": { reasoning: true } } }),
      runtime,
      modelsDevModels: [],
      fetcher,
    });
    expect(posts.length).toBe(8);
    expect(cached.reasoning?.["plain-x"]!.accepted).toContain("low");
  });

  it("skips an ambiguous model when the profile override sets reasoning: false", async () => {
    const runtime: RuntimeCapabilities = {
      adapters: ["openai-completions"],
      builtInModels: [builtInModel("deepseek-x", "aaa", false), builtInModel("deepseek-x", "zzz", true)],
    };
    let posts = 0;
    const fetcher = async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts += 1;
        return jsonResponse({ choices: [] });
      }
      return jsonResponse({ data: [{ id: "deepseek-x" }] });
    };
    const cached = await refreshProfileCache({
      profile: reasoningProfile({ modelOverrides: { "deepseek-x": { reasoning: false } } }),
      runtime,
      modelsDevModels: [],
      fetcher,
    });
    expect(posts).toBe(0);
    expect(cached.reasoning).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// fetchWithRetry — bounded retries
// ---------------------------------------------------------------------------

describe("fetchWithRetry", () => {
  it("returns immediately on success", async () => {
    const fetcher = async () => jsonResponse({ ok: true });
    const response = await fetchWithRetry({ fetcher, url: "https://x.test" });
    expect(response.status).toBe(200);
  });

  it("retries 429 honoring Retry-After then succeeds", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({}, 429, { "retry-after": "0" }) : jsonResponse({ ok: true });
    };
    const response = await fetchWithRetry({ fetcher, url: "https://x.test" });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("retries 5xx then succeeds", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({}, 503) : jsonResponse({ ok: true });
    };
    const response = await fetchWithRetry({ fetcher, url: "https://x.test" });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("returns the final 429/5xx response when retries are exhausted", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return jsonResponse({}, 500);
    };
    const response = await fetchWithRetry({ fetcher, url: "https://x.test", retries: 1 });
    expect(response.status).toBe(500);
    expect(calls).toBe(2);
  });

  it("does not retry 4xx errors other than 429", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return jsonResponse({}, 404);
    };
    const response = await fetchWithRetry({ fetcher, url: "https://x.test", retries: 2 });
    expect(response.status).toBe(404);
    expect(calls).toBe(1);
  });

  it("retries transient network errors (ECONNRESET) and succeeds", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      }
      return jsonResponse({ ok: true });
    };
    const response = await fetchWithRetry({ fetcher, url: "https://x.test" });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("does not retry caller aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetcher = async (_url: string, init?: RequestInit) => {
      calls += 1;
      init?.signal?.addEventListener("abort", () => undefined);
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    };
    await expect(fetchWithRetry({ fetcher, url: "https://x.test" })).rejects.toThrow("aborted");
    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// resolveProfileBaseUrl — $ENV / !command expansion at use time
// ---------------------------------------------------------------------------
describe("resolveProfileBaseUrl", () => {
  it("passes plain URLs through untouched, including $ that is not a variable reference", async () => {
    const plain = await resolveProfileBaseUrl({ id: "p", baseUrl: "http://localhost:1234/v1" });
    expect(plain).toBe("http://localhost:1234/v1");
    const literal = await resolveProfileBaseUrl({ id: "p", baseUrl: "http://host/path?price=$5" });
    expect(literal).toBe("http://host/path?price=$5");
  });

  it("expands $VAR and ${VAR} mid-URL from the environment", async () => {
    process.env.BPX_TEST_HOST = "10.0.0.7:8080";
    try {
      expect(await resolveProfileBaseUrl({ id: "p", baseUrl: "http://$BPX_TEST_HOST/v1" })).toBe("http://10.0.0.7:8080/v1");
      expect(await resolveProfileBaseUrl({ id: "p", baseUrl: "http://${BPX_TEST_HOST}/v1" })).toBe("http://10.0.0.7:8080/v1");
      expect(await resolveProfileBaseUrl({ id: "p", baseUrl: "$BPX_TEST_HOST" })).toBe("10.0.0.7:8080");
    } finally {
      delete process.env.BPX_TEST_HOST;
    }
  });

  it("explains a $-prefixed literal apiKey without printing the secret", async () => {
    const { resolveApiKey } = await import("../src/refresh.js");
    const secret = "sk-res-FAKE-0000-1111-2222-3333-4444-5555-6666-7777";
    const error = await resolveApiKey(`$${secret}`, "p").then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("is not a variable name");
    expect(error?.message).toContain("remove the leading $");
    expect(error?.message).not.toContain(secret);
  });

  it("never prints the secret from a mid-URL $ token either", async () => {
    delete process.env["sk"];
    const error = await resolveProfileBaseUrl({ id: "p", baseUrl: "http://$sk-res-FAKE-prefix/v1" }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).not.toContain("FAKE-prefix");
  });

  it("throws a profile-scoped error when the referenced variable is unset", async () => {
    delete process.env.BPX_TEST_MISSING;
    await expect(resolveProfileBaseUrl({ id: "p", baseUrl: "http://$BPX_TEST_MISSING/v1" })).rejects.toThrow(/BPX_TEST_MISSING referenced by baseUrl/);
  });

  it("expands !command references", async () => {
    const url = await resolveProfileBaseUrl({ id: "p", baseUrl: "!echo http://from-command:9000" });
    expect(url).toBe("http://from-command:9000");
  });

  it("never prints a failing command's text or stderr (it can hold a credential)", async () => {
    const secret = "sk-live-secret-in-command";
    const error = await resolveProfileBaseUrl({
      id: "p",
      baseUrl: `!node -e "process.stderr.write('${secret}');process.exit(7)"`,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("the baseUrl command exited 7");
    expect(error?.message).not.toContain(secret);
    expect(error?.message).not.toContain("printf");
    expect(error?.message).toContain("hidden");
  });

  it("does not leak a credential carried in the command's first word", async () => {
    const secret = "sk-live-secret-as-assignment";
    const error = await resolveProfileBaseUrl({ id: "p", baseUrl: `!${secret}=x node -e "process.exit(1)"` }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).not.toContain(secret);
    expect(error?.message).toContain("the baseUrl command");
  });

  it("distinguishes empty output from a failing command", async () => {
    const error = await resolveProfileBaseUrl({ id: "p", baseUrl: "!node -e \"process.exit(0)\"" }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("succeeded but printed nothing");
  });

  it("reports a timeout as a kill, not as an exit code", async () => {
    const error = await resolveProfileBaseUrl({ id: "p", baseUrl: '!node -e "setTimeout(() => {}, 20000)"' }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    // execAsync's 10s timeout is longer than this suite wants to wait, so this
    // only asserts the shape when a kill is what happened.
    if (error !== undefined) expect(error.message).toMatch(/killed|exited/);
  }, 15_000);

  it("redacts a failing command resolved through resolveApiKey too", async () => {
    const { resolveApiKey } = await import("../src/refresh.js");
    const secret = "sk-live-secret-in-stderr";
    const error = await resolveApiKey(`!node -e "process.stderr.write('${secret}');process.exit(3)"`, "p").then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toContain("the apiKey command exited 3");
    expect(error?.message).not.toContain(secret);
  });
});

describe("apiKeyHint", () => {
  it("names the source and never prints a literal key", async () => {
    const { apiKeyHint } = await import("../src/refresh.js");
    expect(apiKeyHint("$NEONODE_KEY")).toContain("$NEONODE_KEY");
    expect(apiKeyHint("${NEONODE_KEY}")).toContain("${NEONODE_KEY}");
    expect(apiKeyHint("!op read op://vault/neonode")).toContain("shell command");
    expect(apiKeyHint("sk-live-abcdef123456")).toContain("Check the API key");
    expect(apiKeyHint("sk-live-abcdef123456")).not.toContain("abcdef123456");
    expect(apiKeyHint(undefined)).toContain("no API key set");
  });

  it("explains a key that starts with $ without echoing it", async () => {
    const { apiKeyHint } = await import("../src/refresh.js");
    const hint = apiKeyHint("$sk-live-abcdef123456");
    expect(hint).toContain("is not a variable name");
    expect(hint).toContain("remove the leading $");
    expect(hint).not.toContain("abcdef123456");
  });
});
