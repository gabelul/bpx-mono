import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import type { EndpointDiscoveryResult, EndpointManagerData, EndpointManagerOperations, EndpointProfile, EndpointSaveResult } from "../src/types.js";

function baseProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "endpoint", modelsPath: "/models" },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function createManager(options: {
  profile?: EndpointProfile;
  profileId?: string;
  initialView?: "list" | "add";
  runtimeApis?: string[];
  knownProviderIds?: string[];
  testConnection?: () => Promise<EndpointDiscoveryResult>;
  onSave?: (profile: EndpointProfile, originalId: string | undefined, discovery: EndpointDiscoveryResult | undefined) => void;
} = {}): { overlay: EndpointManagerSessionOverlay; done: { value: boolean }; render(width?: number): string } {
  const profileId = options.profileId ?? "p";
  const profile = options.profile ?? baseProfile({ id: profileId });
  const data: EndpointManagerData = {
    config: { version: 1, profiles: { [profileId]: profile } },
    doctor: { issues: [] } as never,
    runtimeApis: options.runtimeApis ?? ["openai-completions", "openai-responses", "anthropic-messages"],
    knownProviderIds: options.knownProviderIds,
  };
  const done = { value: false };
  const operations = {
    testConnection: options.testConnection ?? (async () => ({ models: [], warnings: [] })),
    saveProfile: async (next: EndpointProfile, originalId: string | undefined, discovery: EndpointDiscoveryResult | undefined): Promise<EndpointSaveResult> => {
      options.onSave?.(next, originalId, discovery);
      return {
        data: { ...data, config: { version: 1, profiles: { ...data.config.profiles, [next.id]: next } } },
        profileId: next.id,
        modelCount: 1,
      };
    },
    refresh: async () => data,
    deleteProfile: async () => data,
    cloneProfile: async () => data,
    saveModelChanges: async () => data,
    editCustomOverrides: async () => data,
    sendTestMessage: async () => undefined,
    probeReasoning: async () => data,
    toggleProfileEnabled: async () => data,
  } as unknown as EndpointManagerOperations;
  const overlay = new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations,
    done: () => { done.value = true; },
    initialView: options.initialView,
  });
  return { overlay, done, render: (width = 110) => overlay.render(width).join("\n") };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function clearInput(overlay: EndpointManagerSessionOverlay, chars = 60): void {
  for (let i = 0; i < chars; i += 1) overlay.handleInput("\x7f");
}

function selectFieldForWidth(overlay: EndpointManagerSessionOverlay, label: string, width: number): void {
  overlay.handleInput("1");
  for (let i = 0; i < 45; i += 1) {
    if (overlay.render(width).join("\n").includes(`→ ${label}`)) return;
    overlay.handleInput("j");
  }
  throw new Error(`Could not select field ${label}`);
}

function selectField(overlay: EndpointManagerSessionOverlay, label: string): void {
  overlay.handleInput("1"); // jump to Connection section first
  for (let i = 0; i < 45; i += 1) {
    if (overlay.render(110).join("\n").includes(`→ ${label}`)) return;
    overlay.handleInput("j");
  }
  throw new Error(`Could not select field ${label}: ${overlay.render(110).join("\n")}`);
}

function selectOption(overlay: EndpointManagerSessionOverlay, label: string): void {
  for (let i = 0; i < 15; i += 1) {
    if (overlay.render(110).join("\n").split("\n").some((line) => line.includes(`→ ${label}`))) return;
    overlay.handleInput("j");
  }
  throw new Error(`Could not select option ${label}: ${overlay.render(110).join("\n")}`);
}

describe("Endpoint Manager add presets and IDs", () => {
  it("applies preset values, opens protocol confirmation with the suggested API, and fills env auth without literals", () => {
    const m = createManager({ initialView: "add" });
    expect(m.render()).toContain("Preset");
    m.overlay.handleInput("\r"); // Preset row is selected first in add mode.
    expect(m.render()).toContain("Select endpoint preset");
    selectOption(m.overlay, "OpenAI");
    m.overlay.handleInput("\r");
    let view = m.render();
    expect(view).toContain("Select API protocol");
    expect(view).toContain("→ openai-completions");
    expect(view).toContain("OpenAI preset filled");

    m.overlay.handleInput("\r"); // Confirm suggested API.
    view = m.render();
    expect(view).toContain("Preset");
    expect(view).toContain("OpenAI");
    expect(view).toContain("openai-completions");
    expect(view).toContain("https://api.openai.com/v1");
    expect(view).toContain("Environment · $OPENAI_API_KEY");
    expect(view).toContain("openai-endpoint");
    expect(view).not.toContain("sk-");
  });

  it("blocks save/test until the preset protocol is confirmed, and requires confirmation to replace existing connection details", () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({ initialView: "add", onSave: (p) => { saved = p; } });
    m.overlay.handleInput("\r");
    selectOption(m.overlay, "OpenAI");
    m.overlay.handleInput("\r"); // Apply preset -> protocol view.
    expect(m.render()).toContain("Select API protocol");
    m.overlay.handleInput("\x1b"); // Back without confirming.
    expect(m.render()).toContain("OpenAI preset filled — confirm the API protocol");
    m.overlay.handleInput("\x13"); // Ctrl+S blocked -> protocol chooser.
    let view = m.render();
    expect(view).toContain("Select API protocol");
    expect(view).toContain("Confirm the preset's API protocol");
    expect(saved).toBeUndefined();
    m.overlay.handleInput("\r"); // Confirm OpenAI protocol.

    // Choosing another preset now requires a second Enter because connection details are meaningful.
    selectField(m.overlay, "Preset");
    m.overlay.handleInput("\r");
    selectOption(m.overlay, "Ollama");
    m.overlay.handleInput("\r");
    view = m.render();
    expect(view).toContain("Press enter again to replace current connection details");
    expect(view).toContain("Select endpoint preset");
    m.overlay.handleInput("\r"); // Confirm replacement.
    view = m.render();
    expect(view).toContain("Select API protocol");
    expect(view).toContain("Ollama preset filled");
    m.overlay.handleInput("\r"); // Confirm Ollama protocol -> form.
    view = m.render();
    expect(view).toContain("http://localhost:11434/v1");
  });

  it("uses Anthropic's real base URL and manual discovery default", () => {
    const m = createManager({ initialView: "add" });
    m.overlay.handleInput("\r");
    selectOption(m.overlay, "Anthropic");
    m.overlay.handleInput("\r");
    let view = m.render();
    expect(view).toContain("Select API protocol");
    expect(view).toContain("→ anthropic-messages");
    m.overlay.handleInput("\r");
    view = m.render();
    expect(view).toContain("https://api.anthropic.com");
    expect(view).toContain("Manual model IDs");
    expect(view).toContain("$ANTHROPIC_API_KEY");
    expect(view).toContain("anthropic-endpoint");
  });

  it("auto-suggests endpoint ids from name and host, avoids built-ins/collisions, and stops after manual edit", () => {
    const m = createManager({ initialView: "add" });
    expect(m.render()).toContain("localhost");
    selectField(m.overlay, "Display name");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("My Local");
    m.overlay.handleInput("\r");
    let view = m.render();
    expect(view).toContain("my-local");
    expect(view).toContain("available");

    selectField(m.overlay, "Base URL");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("https://api.openai.com/v1");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("my-local"); // Name still drives the suggestion.

    selectField(m.overlay, "Endpoint ID");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("custom-id");
    m.overlay.handleInput("\r");
    selectField(m.overlay, "Display name");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("Renamed");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("custom-id");
    expect(m.render()).toContain("available");
  });

  it("shows inline duplicate id status and focuses invalid fields on save errors", () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({
      profile: baseProfile({ id: "p", name: "Profile" }),
      initialView: "add",
      onSave: (p) => { saved = p; },
    });
    // Save with missing API protocol jumps focus to API protocol.
    m.overlay.handleInput("\x13");
    let view = m.render();
    expect(view).toContain("api is required");
    expect(view).toContain("→ API protocol");
    expect(saved).toBeUndefined();

    // Pick a protocol so api is no longer the first invalid field.
    selectField(m.overlay, "API protocol");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\r"); // Confirm openai-completions.

    // Set a duplicate id inline -> warning + focus on save.
    selectField(m.overlay, "Endpoint ID");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("p");
    m.overlay.handleInput("\r");
    view = m.render();
    expect(view).toContain("already in use");
    m.overlay.handleInput("\x13");
    view = m.render();
    expect(view).toContain("Endpoint id p already exists");
    expect(view).toContain("→ Endpoint ID");
  });

  it("focuses queue validation errors into the queue subview", () => {
    let saved: EndpointProfile | undefined;
    const profile = baseProfile({
      queue: {
        enabled: true,
        maxConcurrent: 1,
        maxQueueSize: 64,
        queueTimeoutMs: 600000,
        strategy: "fifo",
        retryOnBusy: true,
        maxRetries: 3,
        retryDelayMs: 5000,
      },
    });
    const m = createManager({ profile, onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    selectField(m.overlay, "Queue & Concurrency");
    m.overlay.handleInput("\r");
    // queue subview row 0 enabled, row 1 maxConcurrent
    m.overlay.handleInput("j");
    m.overlay.handleInput("\r");
    clearInput(m.overlay);
    m.overlay.handleInput("0");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\x13");
    const view = m.render();
    expect(saved).toBeUndefined();
    expect(view).toContain("Queue & Concurrency · p");
    expect(view).toContain("→ Max concurrent");
    expect(view).toContain("queue.maxConcurrent");
  });
});

describe("Endpoint Manager secret auth editing", () => {
  it("masks literal keys, keeps existing on blank, and isolates undo/yank history", async () => {
    let saved: EndpointProfile | undefined;
    const profile = baseProfile({ apiKey: "sk-old-secret" });
    const m = createManager({ profile, onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    selectField(m.overlay, "Authentication");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("Select authentication");
    m.overlay.handleInput("\r"); // API key same mode.
    let view = m.render();
    expect(view).toContain("blank keeps stored key");
    expect(view).not.toContain("sk-old-secret");
    m.overlay.handleInput("sk-new-secret");
    expect(m.render()).not.toContain("sk-new-secret");
    m.overlay.handleInput("\r");
    view = m.render();
    expect(view).toContain("API key · configured");
    expect(view).not.toContain("sk-new-secret");

    // Reopen same mode and submit blank: keeps new secret.
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\r");
    expect(m.render()).not.toContain("sk-new-secret");

    // Sanity: literal mode used for a new kill/yank isolation test with existing key.
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.apiKey).toBe("sk-new-secret");

    const profile2 = baseProfile({ apiKey: "sk-existing" });
    let saved2: EndpointProfile | undefined;
    const m2 = createManager({ profile: profile2, onSave: (p) => { saved2 = p; } });
    m2.overlay.handleInput("e");
    selectField(m2.overlay, "Authentication");
    m2.overlay.handleInput("\r");
    m2.overlay.handleInput("\r"); // Same literal mode.
    m2.overlay.handleInput("sk-leak-token");
    m2.overlay.handleInput("\x17"); // ctrl+w -> kill ring of secret input.
    m2.overlay.handleInput("\r"); // Blank keeps existing; secret input discarded.
    expect(m2.render()).not.toContain("sk-leak-token");
    // Edit base URL (normal input) and yank; must not paste the secret.
    selectField(m2.overlay, "Base URL");
    expect(m2.render()).toContain("→ Base URL");
    m2.overlay.handleInput("\r");
    m2.overlay.handleInput("\x19");
    expect(m2.render()).not.toContain("sk-leak-token");
    m2.overlay.handleInput("\x1b");
    expect(m2.render()).not.toContain("sk-leak-token");
  });

  it("restores the previous auth mode/value on escape and treats ?/1 inside credentials as text", async () => {
    let saved: EndpointProfile | undefined;
    const profile = baseProfile({ apiKey: "$ENV_KEY" });
    const m = createManager({ profile, onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    selectField(m.overlay, "Authentication");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("Select authentication");
    // Environment (current, index 1) -> move to Literal index 2.
    m.overlay.handleInput("j");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("(type value)");
    m.overlay.handleInput("?1sk-secret");
    expect(m.render()).not.toContain("Help · Endpoint Manager");
    expect(m.render()).not.toContain("→ Queue & Concurrency");
    expect(m.render()).not.toContain("sk-secret");
    m.overlay.handleInput("\x1b"); // Cancel staging -> restore Environment $ENV_KEY.
    expect(m.render()).toContain("Environment · $ENV_KEY");
    expect(m.render()).not.toContain("Literal");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.apiKey).toBe("$ENV_KEY");
  });
});

describe("Endpoint Manager discovered models preview", () => {
  const discovered: EndpointDiscoveryResult = {
    models: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }],
    warnings: [],
  };

  it("tests connection without mutating policy, previews discovered ids, and applies include-only selection", async () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({ profile: baseProfile(), testConnection: async () => discovered, onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    selectField(m.overlay, "Discovered models");
    m.overlay.handleInput("\r");
    await settle();
    let view = m.render();
    expect(view).toContain("Connected · 3 models discovered");
    expect(view).toContain("3 discovered · enter preview");

    m.overlay.handleInput("\r"); // Open preview.
    view = m.render();
    expect(view).toContain("Discovered Models · p");
    expect(view).toContain("[x] alpha");
    expect(view).toContain("[x] beta");
    expect(view).toContain("[x] gamma");

    // Escape dismisses without changing policy.
    m.overlay.handleInput("\x1b");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.modelPolicy).toEqual({ mode: "includeAll", exclude: [] });

    // Reopen preview, uncheck beta, apply include-only.
    let saved2: EndpointProfile | undefined;
    const m2 = createManager({ profile: baseProfile(), testConnection: async () => discovered, onSave: (p) => { saved2 = p; } });
    m2.overlay.handleInput("e");
    selectField(m2.overlay, "Discovered models");
    m2.overlay.handleInput("\r");
    await settle();
    m2.overlay.handleInput("\r");
    m2.overlay.handleInput("j"); // beta
    m2.overlay.handleInput(" "); // uncheck
    expect(m2.render()).toContain("[ ] beta");
    m2.overlay.handleInput("i");
    view = m2.render();
    expect(view).toContain("Applied include-only for 2 discovered models");
    m2.overlay.handleInput("\x13");
    await settle();
    expect(saved2?.modelPolicy).toEqual({ mode: "includeOnly", include: ["alpha", "gamma"] });
  });

  it("preserves previously selected absent ids and refuses empty include-only selections", async () => {
    let saved: EndpointProfile | undefined;
    const profile = baseProfile({ modelPolicy: { mode: "includeOnly", include: ["old-absent", "alpha"] } });
    const m = createManager({ profile, testConnection: async () => discovered, onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    selectField(m.overlay, "Discovered models");
    m.overlay.handleInput("\r");
    await settle();
    m.overlay.handleInput("\r");
    let view = m.render();
    expect(view).toContain("[x] alpha");
    expect(view).not.toContain("[x] beta");
    expect(view).toContain("1 previously selected absent id");

    m.overlay.handleInput("n"); // none.
    m.overlay.handleInput("i");
    view = m.render();
    expect(view).toContain("Select at least one model before applying include-only");
    expect(view).toContain("Discovered Models · p");

    m.overlay.handleInput("a");
    m.overlay.handleInput("i");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.modelPolicy).toEqual({ mode: "includeOnly", include: ["alpha", "beta", "gamma", "old-absent"] });
  });
});

describe("connection test errors are shown in full", () => {
  it("wraps a long discovery failure instead of clipping it mid-sentence", async () => {
    const message =
      "Endpoint model discovery failed for limitless: HTTP 401 at https://reseller.neonode.cloud/v1/models. Server said: {\"error\":{\"message\":\"invalid api key\"}} Check the apiKey source (literal key). This only tests model discovery; the chat protocol may still work. Switch Model discovery to Manual model IDs if this endpoint does not expose /models.";
    const m = createManager({ initialView: "add", testConnection: async () => { throw new Error(message); } });
    selectField(m.overlay, "API protocol");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\r"); // Confirm openai-completions.
    m.overlay.handleInput("\x14"); // ctrl+t test connection
    await settle();
    const view = m.render();
    expect(view).toContain("HTTP 401 at https://reseller.neonode.cloud/v1/models.");
    expect(view).toContain("invalid api key");
    // The tail is the part that says what to do next — it must survive.
    expect(view).toContain("Manual model IDs");
  });

  it("wraps inside the dialog at a narrow width, keeping the whole hint", async () => {
    const message =
      "Endpoint model discovery failed for limitless: HTTP 401 at https://reseller.neonode.cloud/v1/models. Server said: {\"error\":{\"message\":\"invalid api key\"}} Check the apiKey source (literal key). This only tests model discovery; the chat protocol may still work. Switch Model discovery to Manual model IDs if this endpoint does not expose /models.";
    const m = createManager({ initialView: "add", testConnection: async () => { throw new Error(message); } });
    selectFieldForWidth(m.overlay, "API protocol", 72);
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\x14");
    await settle();
    const lines = m.overlay.render(72);
    const widest = Math.max(...lines.map((line) => line.length));
    expect(widest).toBeLessThanOrEqual(80); // dialog minWidth wins over the requested 72
    const noticeRows = lines.filter((line) => /HTTP 401|Server said|apiKey source|Manual model IDs/.test(line));
    expect(noticeRows.length).toBeGreaterThan(1);
    expect(lines.join("\n")).toContain("Manual model IDs");
  });
});

describe("pasted keys cannot be saved as a variable reference", () => {
  /** Open the auth picker on a given mode, whatever the current mode is. */
  const chooseAuthMode = (overlay: EndpointManagerSessionOverlay, label: string): void => {
    selectField(overlay, "Authentication");
    overlay.handleInput("\r"); // open the auth picker
    const onLabel = () => overlay.render(110).join("\n").split("\n").some((line) => line.includes(`→ ${label}`));
    // The picker opens on the current mode, so walk up first, then down.
    for (let i = 0; i < 4 && !onLabel(); i += 1) overlay.handleInput("k");
    for (let i = 0; i < 4 && !onLabel(); i += 1) overlay.handleInput("j");
    overlay.handleInput("\r"); // choose: begins editing the value
  };

  it("refuses a key typed into Environment variable mode and names the fix", async () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({ profile: baseProfile(), onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    chooseAuthMode(m.overlay, "Environment variable");
    m.overlay.handleInput("sk-res-4f9a2c7b1d8e3f605a4b2c9d8e7f6a5b4c3d2e1f");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("looks like a key, not a variable · use API key");
    m.overlay.handleInput("\x13"); // save
    await settle();
    expect(saved).toBeUndefined();
    expect(m.render()).toContain("Switch Authentication to API key");
  });

  it("carries a key pasted into Environment mode over to API key instead of dropping it", async () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({ profile: baseProfile({ apiKey: "$sk-res-4f9a2c7b1d8e3f605a4b2c9d8e7f6a5b4c3d2e1f" }), onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    expect(m.render()).toContain("looks like a key, not a variable · use API key");
    chooseAuthMode(m.overlay, "API key");
    // The key came along: the field offers to keep it, and saving writes it as a plain key.
    expect(m.render()).toContain("blank keeps stored key");
    m.overlay.handleInput("\r");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.apiKey).toBe("sk-res-4f9a2c7b1d8e3f605a4b2c9d8e7f6a5b4c3d2e1f");
  });

  it("accepts an unusual but real variable name", async () => {
    // process.env is not limited to shell identifiers: an existing config with
    // an odd name must keep working rather than fail save-time validation.
    let saved: EndpointProfile | undefined;
    const m = createManager({ profile: baseProfile({ apiKey: "$Vendor.Key-1" }), onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    expect(m.render()).toContain("Environment · $Vendor.Key-1");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.apiKey).toBe("$Vendor.Key-1");
  });

  it("accepts a real variable name in the same mode", async () => {
    let saved: EndpointProfile | undefined;
    const m = createManager({ profile: baseProfile(), onSave: (p) => { saved = p; } });
    m.overlay.handleInput("e");
    chooseAuthMode(m.overlay, "Environment variable");
    m.overlay.handleInput("NEONODE_API_KEY");
    m.overlay.handleInput("\r");
    expect(m.render()).toContain("Environment · $NEONODE_API_KEY");
    m.overlay.handleInput("\x13");
    await settle();
    expect(saved?.apiKey).toBe("$NEONODE_API_KEY");
  });
});
