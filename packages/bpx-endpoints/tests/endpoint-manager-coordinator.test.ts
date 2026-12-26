import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import type { EndpointManagerData, EndpointManagerOperations, EndpointProfile, EndpointSaveResult } from "../src/types.js";

function editableProfile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
  return {
    id: "p",
    enabled: true,
    name: "Profile",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "unused",
    discovery: { mode: "manual", modelsPath: "/models", modelIds: ["m"] },
    modelPolicy: { mode: "includeAll", exclude: [] },
    ...overrides,
  };
}

function queueConfig(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    maxConcurrent: 1,
    maxQueueSize: 64,
    queueTimeoutMs: 600000,
    strategy: "fifo" as const,
    retryOnBusy: true,
    maxRetries: 3,
    retryDelayMs: 5000,
    ...overrides,
  };
}

function makeOverlay(profile: EndpointProfile, onSave: (profile: EndpointProfile) => void): EndpointManagerSessionOverlay {
  const data: EndpointManagerData = {
    config: { version: 1, profiles: { p: profile } },
    doctor: { issues: [] } as never,
    runtimeApis: ["openai-completions"],
  };
  const operations = {
    saveProfile: async (next: EndpointProfile): Promise<EndpointSaveResult> => {
      onSave(next);
      return {
        data: { ...data, config: { version: 1, profiles: { [next.id]: next } } },
        profileId: next.id,
        modelCount: 1,
      };
    },
  } as unknown as EndpointManagerOperations;
  return new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations,
    done: () => undefined,
  });
}

function openQueueSubview(overlay: EndpointManagerSessionOverlay): void {
  overlay.handleInput("e");
  for (let step = 0; step < 40; step++) {
    if (overlay.render(110).join("\n").includes("→ Queue & Concurrency")) break;
    overlay.handleInput("j");
  }
  expect(overlay.render(110).join("\n")).toContain("→ Queue & Concurrency");
  overlay.handleInput("\r");
  expect(overlay.render(110).join("\n")).toContain("Queue & Concurrency · p");
}

function openCoordinatorSubview(overlay: EndpointManagerSessionOverlay): void {
  openQueueSubview(overlay);
  for (let step = 0; step < 20; step++) {
    if (overlay.render(110).join("\n").includes("→ Remote Coordinator")) break;
    overlay.handleInput("j");
  }
  expect(overlay.render(110).join("\n")).toContain("→ Remote Coordinator");
  overlay.handleInput("\r");
  expect(overlay.render(110).join("\n")).toContain("Remote Coordinator · p");
}

function clearInput(overlay: EndpointManagerSessionOverlay, chars = 80): void {
  for (let i = 0; i < chars; i++) overlay.handleInput("\x7f");
}

describe("Endpoint Manager remote coordinator editor", () => {
  it("configures remote coordinator fields, masks the token, returns to queue, and saves", async () => {
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(editableProfile({ queue: queueConfig() }), (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("Local");
    expect(overlay.render(110).join("\n")).toContain("Local scheduler selected");

    // Mode -> Remote.
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Remote");

    // Coordinator URL.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("https://coordinator.example:8443/");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("https://coordinator.example:8443");

    // Route ID.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("shared");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("shared");

    // Client token: never rendered, blank keeps stored.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("$COORD_TOKEN");
    expect(overlay.render(110).join("\n")).not.toContain("$COORD_TOKEN");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Configured · hidden");
    expect(overlay.render(110).join("\n")).not.toContain("$COORD_TOKEN");

    // CA file.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("/tmp/ca.pem");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("/tmp/ca.pem");

    // Escape returns to queue, not the main form.
    overlay.handleInput("\x1b");
    let queueView = overlay.render(110).join("\n");
    expect(queueView).toContain("Queue & Concurrency · p");
    expect(queueView).toContain("Remote · https://coordinator.example:8443 · route shared");
    expect(queueView).toContain("server-managed");

    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.queue?.coordinator).toEqual({
      url: "https://coordinator.example:8443",
      routeId: "shared",
      token: "$COORD_TOKEN",
      caFile: "/tmp/ca.pem",
    });
    expect(savedProfile?.queue?.enabled).toBe(true);
  });

  it("rejects invalid remote settings at save instead of silently using local mode", () => {
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(editableProfile({ queue: queueConfig() }), (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Remote with empty URL.
    overlay.handleInput("\x13");
    expect(savedProfile).toBeUndefined();
    expect(overlay.render(110).join("\n")).toContain("queue.coordinator.url must be a valid URL");

    // Focus jumped to the invalid URL field; fix it to non-loopback HTTP and fill the rest.
    overlay.handleInput("\r");
    overlay.handleInput("http://coordinator.example:8443");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("shared");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("tok");
    overlay.handleInput("\r");
    overlay.handleInput("\x13");
    expect(savedProfile).toBeUndefined();
    expect(overlay.render(110).join("\n")).toContain("queue.coordinator.url must use https for non-loopback hosts");
  });

  it("requires a token when enabling a fresh remote coordinator", () => {
    let savedProfile: EndpointProfile | undefined;
    const overlay = makeOverlay(editableProfile({ queue: queueConfig() }), (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Remote.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("https://coord.example:8443");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("shared");
    overlay.handleInput("\r");
    overlay.handleInput("\x13");
    expect(savedProfile).toBeUndefined();
    expect(overlay.render(110).join("\n")).toContain("queue.coordinator.token is required");
  });

  it("switches back to local mode (omitting coordinator) and preserves other queue fields", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile({
      queue: queueConfig({
        coordinator: { url: "https://coord.example:8443", routeId: "shared", token: "$OLD_TOKEN" },
      }),
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    expect(overlay.render(110).join("\n")).toContain("Remote");
    overlay.handleInput("\r"); // Mode -> Local.
    expect(overlay.render(110).join("\n")).toContain("Local");
    overlay.handleInput("\x1b"); // Back to queue; local fields are editable again.
    expect(overlay.render(110).join("\n")).not.toContain("server-managed");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.queue?.coordinator).toBeUndefined();
    expect(savedProfile?.queue).toMatchObject({ enabled: true, maxConcurrent: 1, maxQueueSize: 64, queueTimeoutMs: 600000 });
  });

  it("clears an optional CA file and keeps the existing token when token editing is blank", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile({
      queue: queueConfig({
        coordinator: {
          url: "https://coord.example:8443",
          routeId: "shared",
          token: "$OLD_SECRET",
          caFile: "/tmp/old-ca.pem",
        },
      }),
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    expect(overlay.render(110).join("\n")).not.toContain("$OLD_SECRET");
    expect(overlay.render(110).join("\n")).toContain("Configured · hidden");

    // Navigate to CA file and clear it.
    for (let i = 0; i < 4; i++) overlay.handleInput("j");
    overlay.handleInput("\r");
    clearInput(overlay);
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("System trust store");

    // Navigate to Client token, submit blank to keep the stored token.
    overlay.handleInput("k");
    overlay.handleInput("\r");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Configured · hidden");

    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.queue?.coordinator).toEqual({
      url: "https://coord.example:8443",
      routeId: "shared",
      token: "$OLD_SECRET",
    });
  });

  it("allows configuring remote coordinator while the queue is disabled and shows inactive state", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile({ queue: queueConfig({ enabled: false }) });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Remote.
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("https://coord.example:8443");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("r1");
    overlay.handleInput("\r");
    overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("tok");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Inactive · queue disabled");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).toContain("Inactive · queue disabled");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.queue?.enabled).toBe(false);
    expect(savedProfile?.queue?.coordinator).toMatchObject({ url: "https://coord.example:8443", routeId: "r1", token: "tok" });
  });

  it("uses isolated token input so undo/yank history cannot leak into visible fields", () => {
    const overlay = makeOverlay(editableProfile({ queue: queueConfig() }), () => undefined);
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Remote.
    // Navigate to Client token and type a secret, then kill it into the token input's kill ring.
    for (let i = 0; i < 3; i++) overlay.handleInput("j");
    overlay.handleInput("\r");
    overlay.handleInput("sk-secret-token");
    overlay.handleInput("\x17"); // ctrl+w: delete word into kill ring.
    overlay.handleInput("\r"); // Submit blank: token required, token input discarded.
    expect(overlay.render(110).join("\n")).not.toContain("sk-secret-token");

    // Move to Coordinator URL and attempt yank in the normal input.
    overlay.handleInput("k");
    overlay.handleInput("k");
    overlay.handleInput("\r");
    overlay.handleInput("\x19"); // ctrl+y: yank.
    expect(overlay.render(110).join("\n")).not.toContain("sk-secret-token");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).not.toContain("sk-secret-token");
  });

  it("keeps remote coordinator fields read-only in local mode and preserves values across mode toggles", async () => {
    let savedProfile: EndpointProfile | undefined;
    const original = editableProfile({
      queue: queueConfig({ coordinator: { url: "https://coord.example:8443", routeId: "shared", token: "$TOKEN" } }),
    });
    const overlay = makeOverlay(original, (profile) => { savedProfile = profile; });
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Mode -> Local.
    overlay.handleInput("j"); // URL row.
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("Switch Mode to Remote to edit coordinator settings");
    // Toggle back to remote and verify preserved values are still there.
    overlay.handleInput("k");
    overlay.handleInput("\r");
    expect(overlay.render(110).join("\n")).toContain("https://coord.example:8443");
    overlay.handleInput("\x13");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(savedProfile?.queue?.coordinator).toEqual({ url: "https://coord.example:8443", routeId: "shared", token: "$TOKEN" });
  });

  it("warns when a remote coordinator is paired with a lease-mode API", () => {
    const overlay = makeOverlay(
      editableProfile({ api: "openai-codex-responses", queue: queueConfig() }),
      () => undefined,
    );
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Mode -> Remote.
    expect(overlay.render(110).join("\n")).toContain("uses lease mode and cannot run through a remote coordinator");
    overlay.handleInput("\x1b");
    expect(overlay.render(110).join("\n")).toContain("uses lease mode and cannot run through a remote coordinator");
  });

  it("canceling coordinator edits leaves the profile untouched", () => {
    const original = editableProfile({
      queue: queueConfig({ coordinator: { url: "https://coord.example:8443", routeId: "shared", token: "$TOKEN" } }),
    });
    const overlay = makeOverlay(original, () => undefined);
    openCoordinatorSubview(overlay);
    overlay.handleInput("\r"); // Local.
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    overlay.handleInput("\x1b");
    expect(original.queue?.coordinator).toEqual({ url: "https://coord.example:8443", routeId: "shared", token: "$TOKEN" });
  });
});
