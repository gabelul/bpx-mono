import { describe, expect, it } from "vitest";
import { EndpointManagerSessionOverlay } from "../src/endpoint-manager.js";
import type { EndpointManagerData, EndpointManagerOperations, EndpointProfile, ManagerPrompts } from "../src/types.js";

function profile(overrides: Partial<EndpointProfile> = {}): EndpointProfile {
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

function cacheEntry(refreshedAt: string, models: number) {
  const entries: Record<string, unknown> = {};
  for (let index = 0; index < models; index += 1) entries[`m${index}`] = { id: `m${index}`, name: `m${index}`, available: true, candidates: [] };
  return { refreshedAt, endpointModels: [], warnings: [], models: entries } as never;
}

function freshData(cache: Record<string, unknown>, extraProfiles: Record<string, EndpointProfile> = {}): EndpointManagerData {
  const profiles: Record<string, EndpointProfile> = { p: profile(), ...extraProfiles };
  return {
    config: { version: 1, profiles },
    cache: { version: 1, profiles: cache } as never,
    doctor: { issues: [] } as never,
    runtimeApis: ["openai-completions"],
  };
}

function makeOverlay(
  operations: Partial<EndpointManagerOperations>,
  profileOverrides: Partial<EndpointProfile> = {},
  initialCache?: Record<string, unknown>,
): {
  overlay: EndpointManagerSessionOverlay;
  render(): string;
  deleted: string[];
  answers: Array<boolean | string | undefined>;
} {
  const deleted: string[] = [];
  const answers: Array<boolean | string | undefined> = [];
  const data: EndpointManagerData = {
    config: { version: 1, profiles: { p: profile(profileOverrides) } },
    ...(initialCache ? { cache: { version: 1, profiles: { p: initialCache.p, ...initialCache } } as never } : {}),
    doctor: { issues: [] } as never,
    runtimeApis: ["openai-completions"],
  };
  const merged = {
    deleteProfile: async (profileId: string, prompts?: ManagerPrompts) => {
      // The manager must ask through its own UI: ctx.ui dialogs render under it.
      const ok = await prompts!.confirm("Delete Endpoint", `Delete ${profileId}? This removes the profile, its cached models and its generated provider entry.`);
      answers.push(ok);
      if (ok) deleted.push(profileId);
      return data;
    },
    cloneProfile: async (_profileId: string, prompts?: ManagerPrompts) => {
      const answer = await prompts!.input("New profile id", "p-copy");
      answers.push(answer);
      return data;
    },
    ...operations,
  } as unknown as EndpointManagerOperations;
  const overlay = new EndpointManagerSessionOverlay({
    tui: { requestRender: () => undefined } as never,
    data,
    operations: merged,
    done: () => undefined,
  });
  return { overlay, render: () => overlay.render(110).join("\n"), deleted, answers };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("endpoint manager asks destructive questions in its own UI", () => {
  it("renders the delete confirmation instead of the list", async () => {
    const m = makeOverlay({});
    m.overlay.handleInput("x");
    const view = m.render();
    expect(view).toContain("Delete Endpoint");
    expect(view).toContain("Delete p?");
    // Destructive asks default to No: an accidental Enter must not delete.
    expect(view).toContain("→ No");
    expect(view).toContain("No");
    // The list is covered while the question is up.
    expect(view).not.toContain("enter models · a add");
  });

  it("deletes only when Yes is chosen", async () => {
    const confirmed = makeOverlay({});
    confirmed.overlay.handleInput("x");
    confirmed.overlay.handleInput("k"); // No -> Yes
    confirmed.overlay.handleInput("\r");
    await settle();
    expect(confirmed.answers).toEqual([true]);
    expect(confirmed.deleted).toEqual(["p"]);

    const accidentalEnter = makeOverlay({});
    accidentalEnter.overlay.handleInput("x");
    accidentalEnter.overlay.handleInput("\r"); // default row is No
    await settle();
    expect(accidentalEnter.answers).toEqual([false]);
    expect(accidentalEnter.deleted).toEqual([]);

    const declined = makeOverlay({});
    declined.overlay.handleInput("x");
    declined.overlay.handleInput("n");
    await settle();
    expect(declined.answers).toEqual([false]);
    expect(declined.deleted).toEqual([]);

    const escaped = makeOverlay({});
    escaped.overlay.handleInput("x");
    escaped.overlay.handleInput("\x1b");
    await settle();
    expect(escaped.answers).toEqual([false]);
  });

  it("moves between Yes and No with the arrows", async () => {
    const m = makeOverlay({});
    m.overlay.handleInput("x");
    expect(m.render()).toContain("→ No");
    m.overlay.handleInput("k");
    expect(m.render()).toContain("→ Yes");
    m.overlay.handleInput("j");
    expect(m.render()).toContain("→ No");
    m.overlay.handleInput("\r");
    await settle();
    expect(m.answers).toEqual([false]);
  });

  it("asks the clone id in the overlay and returns the typed value", async () => {
    const m = makeOverlay({});
    m.overlay.handleInput("y");
    expect(m.render()).toContain("New profile id");
    expect(m.render()).toContain("enter apply · esc cancel");
    m.overlay.handleInput("-2");
    m.overlay.handleInput("\r");
    await settle();
    // Prefilled with the default id, cursor at the end: typing appends.
    expect(m.answers).toEqual(["p-copy-2"]);
  });

  it("cancels a clone prompt with esc", async () => {
    const m = makeOverlay({});
    m.overlay.handleInput("y");
    m.overlay.handleInput("\x1b");
    await settle();
    expect(m.answers).toEqual([undefined]);
  });
});

describe("refresh from the list", () => {
  it("says why a disabled endpoint was not refreshed instead of refreshing it", async () => {
    let refreshes = 0;
    const m = makeOverlay(
      {
        refresh: async () => {
          refreshes += 1;
          return undefined as never;
        },
      },
      { enabled: false },
    );
    m.overlay.handleInput("r");
    await settle();
    expect(refreshes).toBe(0);
    expect(m.render()).toContain("is disabled — nothing was refreshed");
  });

  it("reports the model count when the cache timestamp moved", async () => {
    let refreshId: string | undefined;
    const m = makeOverlay({
      refresh: async (profileId) => {
        refreshId = profileId;
        return freshData({ p: cacheEntry("2026-12-29T12:00:00.000Z", 2) });
      },
    });
    m.overlay.handleInput("r");
    await settle();
    expect(refreshId).toBe("p");
    expect(m.render()).toContain("Refreshed p · 2 models");
  });

  it("reports a failed refresh instead of claiming success on the stale cache", async () => {
    // Discovery failed: the command layer keeps the previous cache entry, so the
    // timestamp does not move. That must not read as a successful refresh.
    const m = makeOverlay(
      {
        refresh: async () => freshData({ p: cacheEntry("2026-12-20T09:00:00.000Z", 1) }),
      },
      {},
      { p: cacheEntry("2026-12-20T09:00:00.000Z", 1) },
    );
    m.overlay.handleInput("r");
    await settle();
    const view = m.render();
    expect(view).toContain("Refresh failed for p");
    expect(view).toContain("previous cache kept");
    expect(view).not.toContain("Refreshed p ·");
  });

  it("counts only endpoints whose cache actually moved in a bulk refresh", async () => {
    let calls = 0;
    const m = makeOverlay(
      {
        refresh: async (profileId) => {
          calls += 1;
          expect(profileId).toBeUndefined(); // bulk refresh names no profile
          return freshData({ p: cacheEntry("2026-12-29T12:00:00.000Z", 2), q: cacheEntry("2026-12-01T00:00:00.000Z", 1) }, { q: profile({ id: "q", name: "Q" }) });
        },
      },
      {},
      { p: cacheEntry("2026-12-20T00:00:00.000Z", 1), q: cacheEntry("2026-12-01T00:00:00.000Z", 1) },
    );
    m.overlay.handleInput("R");
    await settle();
    expect(calls).toBe(1);
    const view = m.render();
    expect(view).toContain("Refreshed 1 of 2 enabled endpoints");
    expect(view).toContain("1 failed");
  });
});
