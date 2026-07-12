/**
 * Harness unit tests — DFA-driven.
 *
 * Each describe block corresponds to one DFA state or transition group.
 * States: S0(EVAL) S1(ARMED_LOADING) S2(ARM_PENDING) S3(ARMED_READY)
 *         S4(FAILED_READY) S5(GAME_OVER) S6(AGE_TRANSITION)
 *
 * The harness is loaded via createRequire so the CJS export path activates
 * while keeping this test file as ESM. resetModules() is NOT needed because
 * createHarness() is a pure factory — each call gets a fresh closure.
 */

import { describe, expect, it, vi } from "vitest";
import {
  type DriverConfig,
  loadMod,
  type MockEngineBase,
  type MockLocalStorage,
  makeConfig,
  makeEngineBase,
  makeLocalStorage,
} from "./test-utils.js";

const { createHarness } = loadMod<{ createHarness: (deps: HarnessDeps) => void }>(
  "../../../mod/civretro-harness/ui/autoplay-harness.js",
);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MockAutoplay {
  isActive: boolean;
  setActive: ReturnType<typeof vi.fn>;
  setReturnAsPlayer: ReturnType<typeof vi.fn>;
  setObserveAsPlayer: ReturnType<typeof vi.fn>;
}

interface MockEngine extends MockEngineBase {
  whenReady: Promise<void>;
  resolveReady: () => void;
}

interface HarnessDeps {
  engine: MockEngine;
  Autoplay: MockAutoplay;
  UI: { notifyUIReady: ReturnType<typeof vi.fn> };
  Game: { turn: number } | null;
  Automation: { log: ReturnType<typeof vi.fn> };
  localStorage: MockLocalStorage;
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function makeAutoplay(isActive = false): MockAutoplay {
  const state = { isActive };
  return {
    get isActive() {
      return state.isActive;
    },
    setActive: vi.fn((v: boolean) => {
      state.isActive = v;
    }),
    setReturnAsPlayer: vi.fn(),
    setObserveAsPlayer: vi.fn(),
  };
}

function makeEngine(): MockEngine {
  let resolveReady!: () => void;
  const whenReady = new Promise<void>((res) => {
    resolveReady = res;
  });
  return {
    ...makeEngineBase(),
    whenReady,
    resolveReady: () => resolveReady(),
  };
}

function makeDeps(overrides: Partial<HarnessDeps> = {}, lsInit: Record<string, string> = {}): HarnessDeps {
  return {
    engine: makeEngine(),
    Autoplay: makeAutoplay(),
    UI: { notifyUIReady: vi.fn() },
    Game: { turn: 1 },
    Automation: { log: vi.fn() },
    localStorage: makeLocalStorage(lsInit),
    ...overrides,
  };
}

function config(turns = 10, extra: Partial<DriverConfig> = {}) {
  return makeConfig({ turns, ...extra });
}

function harnessState(turnsPlayed = 0, runId = "run1") {
  return JSON.stringify({ runId, turnsPlayed });
}

function gameOver(deps: HarnessDeps) {
  const raw = deps.localStorage.store["civretro:game_over"];
  return raw ? JSON.parse(raw) : null;
}

function harnessStateOf(deps: HarnessDeps): { turnsPlayed: number; runId?: string } {
  const raw = deps.localStorage.store["civretro:harness_state"];
  if (raw === undefined) throw new Error("civretro:harness_state not written");
  return JSON.parse(raw);
}

// ---------------------------------------------------------------------------
// S0 → S1 / S2 / S5  (eval-time arm)
// ---------------------------------------------------------------------------

describe("arm() at eval time", () => {
  it("S0+arm_ok → S1: arms Autoplay when Autoplay is available", () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
    expect(deps.Autoplay.isActive).toBe(true);
    expect(gameOver(deps)).toBeNull();
  });

  it("S0+arm_ok_stale → S1: resets turnsPlayed when runId mismatches", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10, { runId: "run-new" }),
        "civretro:harness_state": harnessState(7, "run-old"),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(0);
    expect(stored.runId).toBe("run-new");
    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
  });

  it("S0+arm_ok (matching runId) → S1: preserves existing turnsPlayed", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10),
        "civretro:harness_state": harnessState(4),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(4);
    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
  });

  it("S0+arm_fail → S2: silently catches when Autoplay.setActive throws", () => {
    const Autoplay = makeAutoplay();
    Autoplay.setActive.mockImplementation(() => {
      throw new Error("not ready");
    });
    const deps = makeDeps({ Autoplay }, { "civretro:config": config(10) });

    expect(() => createHarness(deps)).not.toThrow();
    expect(gameOver(deps)).toBeNull();
  });

  it("S0+arm_game_over → S5: writes game_over immediately when turn limit already met", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10),
        "civretro:harness_state": harnessState(10),
      },
    );
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
  });

  it("unlimited mode (turns=0): arms Autoplay without any turn limit tracking", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(0),
      },
    );
    createHarness(deps);

    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
    expect(gameOver(deps)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// S2 → S1  (PostGameInitialization fallback arm)
// ---------------------------------------------------------------------------

describe("PostGameInitialization fallback", () => {
  it("S2+PGI/arm_ok → S1: re-arms when Autoplay becomes available after initial failure", () => {
    // First call throws; after PGI Autoplay works
    let calls = 0;
    const Autoplay = makeAutoplay();
    Autoplay.setActive.mockImplementation(() => {
      if (calls++ === 0) throw new Error("not ready");
      Autoplay.isActive = true as never;
    });
    const deps = makeDeps({ Autoplay }, { "civretro:config": config(10) });
    createHarness(deps);

    expect(deps.Autoplay.isActive).toBe(false); // still S2

    deps.engine.trigger("PostGameInitialization");
    expect(deps.Autoplay.setActive).toHaveBeenLastCalledWith(true);
  });

  it("S3+PGI/arm_ok → S3: redundant re-arm in ARMED_READY is harmless", () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    const callsBefore = (deps.Autoplay.setActive as ReturnType<typeof vi.fn>).mock.calls.length;
    deps.engine.trigger("PostGameInitialization");
    expect((deps.Autoplay.setActive as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore + 1);
    expect(gameOver(deps)).toBeNull();
  });

  it("S2+PGI/arm_game_over → S5: detects limit met at eval-time arm (not PGI)", () => {
    const Autoplay = makeAutoplay();
    Autoplay.setActive.mockImplementation(() => {
      throw new Error("not ready");
    });
    const deps = makeDeps(
      { Autoplay },
      {
        "civretro:config": config(5),
        "civretro:harness_state": harnessState(5),
      },
    );
    createHarness(deps);
    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
  });
});

// ---------------------------------------------------------------------------
// S1 → S3 / S4  (engine.whenReady)
// ---------------------------------------------------------------------------

describe("engine.whenReady — begin screen bypass", () => {
  it("S1+whenReady_active → S3: calls notifyUIReady when Autoplay is active", async () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    deps.engine.resolveReady();
    await deps.engine.whenReady;

    expect(deps.UI.notifyUIReady).toHaveBeenCalledOnce();
  });

  it("S1+whenReady_inactive → S4: does NOT call notifyUIReady when Autoplay is inactive", async () => {
    // Autoplay unavailable at eval time → stays inactive
    const Autoplay = makeAutoplay();
    Autoplay.setActive.mockImplementation(() => {
      throw new Error("not ready");
    });
    const deps = makeDeps({ Autoplay }, { "civretro:config": config(10) });
    createHarness(deps);

    deps.engine.resolveReady();
    await deps.engine.whenReady;

    expect(deps.UI.notifyUIReady).not.toHaveBeenCalled();
  });

  it("notifyUIReady throwing is caught and logged — no crash", async () => {
    const UI = {
      notifyUIReady: vi.fn().mockImplementation(() => {
        throw new Error("ui not ready");
      }),
    };
    const deps = makeDeps({ UI }, { "civretro:config": config(10) });
    createHarness(deps);

    deps.engine.resolveReady();
    await expect(deps.engine.whenReady).resolves.toBeUndefined();
    expect(deps.Automation.log).toHaveBeenCalledWith(expect.stringContaining("notifyUIReady failed"));
  });

  it("autoplayArmed flag, not Autoplay.isActive, gates notifyUIReady", async () => {
    // setActive(true) is called (arm succeeds → autoplayArmed = true), but
    // Autoplay.isActive stays false — simulating C++ state lag. notifyUIReady
    // must still be called because the flag is checked, not isActive.
    const Autoplay = makeAutoplay();
    Object.defineProperty(Autoplay, "isActive", { get: () => false });
    const deps = makeDeps({ Autoplay }, { "civretro:config": config(10) });
    createHarness(deps);

    expect(Autoplay.setActive).toHaveBeenCalledWith(true); // arm succeeded
    deps.engine.resolveReady();
    await deps.engine.whenReady;

    expect(deps.UI.notifyUIReady).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// S3 ↔ S3  (TurnEnd counter — below target)
// S3 → S5  (TurnEnd counter — at target)
// ---------------------------------------------------------------------------

describe("TurnEnd counter", () => {
  it("below target: increments turnsPlayed by 1 per fire, no game_over", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(5),
        "civretro:harness_state": harnessState(0),
      },
    );
    createHarness(deps);

    deps.engine.trigger("TurnEnd");
    deps.engine.trigger("TurnEnd");
    deps.engine.trigger("TurnEnd");

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(3);
    expect(gameOver(deps)).toBeNull();
  });

  it("at target: sets Autoplay inactive and writes game_over exactly once", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(3),
        "civretro:harness_state": harnessState(2),
      },
    );
    createHarness(deps);

    deps.engine.trigger("TurnEnd"); // turnsPlayed → 3 === target

    expect(deps.Autoplay.setActive).toHaveBeenLastCalledWith(false);
    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
    expect(deps.localStorage.setItem).toHaveBeenCalledWith("civretro:game_over", expect.any(String));
  });

  it("unlimited (turns=0): TurnEnd is a no-op", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(0),
      },
    );
    createHarness(deps);

    const beforeKeys = { ...deps.localStorage.store };
    deps.engine.trigger("TurnEnd");
    deps.engine.trigger("TurnEnd");

    expect(deps.localStorage.store["civretro:harness_state"]).toBe(beforeKeys["civretro:harness_state"]);
    expect(gameOver(deps)).toBeNull();
  });

  it("past target: game_over written only once even if TurnEnd fires again", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(2),
        "civretro:harness_state": harnessState(1),
      },
    );
    createHarness(deps);

    deps.engine.trigger("TurnEnd"); // turnsPlayed → 2, game_over written
    deps.engine.trigger("TurnEnd"); // turnsPlayed → 3, game_over guard fires

    const setItemCalls = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([k]) => k === "civretro:game_over",
    );
    expect(setItemCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// AutoplayEnded guard
// ---------------------------------------------------------------------------

describe("AutoplayEnded guard", () => {
  it("fires with Autoplay.isActive=true (spam): no game_over written", () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);
    // Autoplay is active from arm()

    for (let i = 0; i < 50; i++) deps.engine.trigger("AutoplayEnded");

    expect(gameOver(deps)).toBeNull();
  });

  it("fires with Autoplay.isActive=false: writes game_over once with autoplay_ended reason", () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    deps.Autoplay.setActive(false); // simulate external deactivation
    deps.engine.trigger("AutoplayEnded");

    expect(gameOver(deps)).toMatchObject({ reason: "autoplay_ended" });
  });

  it("fires 50× with Autoplay.isActive=false: game_over written exactly once", () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    deps.Autoplay.setActive(false);
    for (let i = 0; i < 50; i++) deps.engine.trigger("AutoplayEnded");

    const calls = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([k]) => k === "civretro:game_over",
    );
    expect(calls).toHaveLength(1);
  });

  it("TurnEnd wins the race: reason is turn_limit when both fire in same context", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(2),
        "civretro:harness_state": harnessState(1),
      },
    );
    createHarness(deps);

    // TurnEnd fires first, sets Autoplay inactive, writes game_over
    deps.engine.trigger("TurnEnd");
    // AutoplayEnded fires after (Autoplay now inactive but gameOverWritten=true)
    deps.engine.trigger("AutoplayEnded");

    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
    const goWrites = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([k]) => k === "civretro:game_over",
    );
    expect(goWrites).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// writeGameOver idempotency
// ---------------------------------------------------------------------------

describe("writeGameOver idempotency", () => {
  it("game_over payload unchanged on repeated trigger", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(1),
        "civretro:harness_state": harnessState(0),
      },
    );
    createHarness(deps);

    deps.engine.trigger("TurnEnd"); // writes game_over (reason=turn_limit)

    const firstWrite = deps.localStorage.store["civretro:game_over"];

    // PGI fires again after game_over — arm_game_over path
    deps.engine.trigger("PostGameInitialization");

    expect(deps.localStorage.store["civretro:game_over"]).toBe(firstWrite);
  });
});

// ---------------------------------------------------------------------------
// Age transition (S3/S6 → S0[new] via ContextReload)
// ---------------------------------------------------------------------------

describe("age transition", () => {
  it("GAE re-arms Autoplay as belt-and-suspenders", () => {
    const deps = makeDeps({}, { "civretro:config": config(50) });
    createHarness(deps);

    const callsBefore = (deps.Autoplay.setActive as ReturnType<typeof vi.fn>).mock.calls.length;
    deps.engine.trigger("GameAgeEnded");
    expect((deps.Autoplay.setActive as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("new context (ContextReload): turnsPlayed persists and remaining turns are correct", () => {
    // Simulate: Antiquity played 6 turns of a 10-turn target, then age transition.
    // localStorage persists. New IIFE (new createHarness call) reads it.
    const sharedStore = {
      "civretro:config": config(10),
      "civretro:harness_state": harnessState(6),
    };
    const deps = makeDeps({}, sharedStore);
    createHarness(deps); // new context, fresh gameOverWritten=false

    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
    expect(gameOver(deps)).toBeNull();

    // Verify 4 more TurnEnds triggers game_over
    for (let i = 0; i < 4; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(10);
  });

  it("new context: if turnsPlayed >= target already, writes game_over at eval-time", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10),
        "civretro:harness_state": harnessState(10),
      },
    );
    createHarness(deps); // new context

    expect(gameOver(deps)).toMatchObject({ reason: "turn_limit" });
    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// runId stale state detection
// ---------------------------------------------------------------------------

describe("runId stale state detection", () => {
  it("matching runIds: turnsPlayed is preserved (no reset)", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10, { runId: "abc" }),
        "civretro:harness_state": JSON.stringify({ runId: "abc", turnsPlayed: 5 }),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(5);
  });

  it("mismatching runIds: turnsPlayed reset to 0 and runId updated", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10, { runId: "new-run" }),
        "civretro:harness_state": JSON.stringify({ runId: "old-run", turnsPlayed: 99 }),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(0);
    expect(stored.runId).toBe("new-run");
  });

  it("stateIsValid — non-numeric turnsPlayed: state reset, Autoplay still armed", () => {
    // Simulates a harness_state where turnsPlayed is a string (schema drift or bug).
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10, { runId: "run1" }),
        "civretro:harness_state": JSON.stringify({ runId: "run1", turnsPlayed: "5" }),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(0);
    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
  });

  it("stateIsValid — config fields contaminating state: state reset, Autoplay still armed", () => {
    // Simulates the production bug where civretro:config blob was written to
    // civretro:harness_state — state contains 'turns' and other config keys.
    const deps = makeDeps(
      {},
      {
        "civretro:config": config(10, { runId: "run1" }),
        "civretro:harness_state": JSON.stringify({ runId: "run1", turnsPlayed: 3, turns: 10, observeAs: -1 }),
      },
    );
    createHarness(deps);

    const stored = harnessStateOf(deps);
    expect(stored.turnsPlayed).toBe(0);
    expect("turns" in stored).toBe(false);
    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
  });
});

// ---------------------------------------------------------------------------
// game_over payload shape
// ---------------------------------------------------------------------------

describe("game_over payload", () => {
  it("contains reason, globalTurn, ageTurn, ts, and runId", () => {
    const deps = makeDeps(
      { Game: { turn: 7 } },
      {
        "civretro:config": config(1, { runId: "run-xyz" }),
        "civretro:harness_state": harnessState(0),
      },
    );
    createHarness(deps);
    deps.engine.trigger("TurnEnd");

    const go = gameOver(deps);
    expect(go).toMatchObject({
      reason: "turn_limit",
      ageTurn: 7,
      globalTurn: 1,
      runId: "run-xyz",
    });
    expect(typeof go.ts).toBe("number");
  });

  it("runId is null when config's runId is empty", () => {
    const deps = makeDeps(
      { Game: { turn: 1 } },
      {
        // runId must be typed string to pass isDriverConfig's shape gate
        // (an absent runId now leaves the harness passive — see the
        // "driver-config shape gate" describe block below), but an empty
        // string still exercises writeGameOver's `c.runId || null` fallback.
        "civretro:config": JSON.stringify({ turns: 1, observeAs: -1, returnAs: 0, runId: "" }),
      },
    );
    createHarness(deps);
    deps.engine.trigger("TurnEnd");

    expect(gameOver(deps).runId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// S4 (FAILED_READY) — documented as unreachable in normal flow
// ---------------------------------------------------------------------------

describe("S4 FAILED_READY — ordering violation", () => {
  it("late PGI after S4: Autoplay armed but notifyUIReady was never called — incomplete recovery", async () => {
    // First setActive call throws (arm fails at eval time -> S2); the second
    // (from the later PGI retry) succeeds.
    let calls = 0;
    const Autoplay = makeAutoplay();
    Autoplay.setActive.mockImplementation(() => {
      if (calls++ === 0) throw new Error("not ready");
    });
    const deps = makeDeps({ Autoplay }, { "civretro:config": config(10) });
    createHarness(deps);

    // whenReady resolves before any PGI arrives -> S4: autoplayArmed is still
    // false, so notifyUIReady is skipped.
    deps.engine.resolveReady();
    await deps.engine.whenReady;
    expect(deps.UI.notifyUIReady).not.toHaveBeenCalled();

    // Late PGI: arm() retries and this time Autoplay.setActive succeeds.
    deps.engine.trigger("PostGameInitialization");
    expect(deps.Autoplay.setActive).toHaveBeenLastCalledWith(true);

    // But engine.whenReady's .then() callback already fired once and will
    // never re-check autoplayArmed — notifyUIReady is never called, so the
    // game is stuck on the begin screen even though Autoplay is now armed.
    // This is the documented incomplete-recovery hazard of S4.
    expect(deps.UI.notifyUIReady).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Failsafe turn cap (S3 -> S5 via a context-local counter, independent of
// the localStorage-backed turnsPlayed path)
//
// The driver's own turn limit is authoritative in normal operation; this
// failsafe exists for when the driver process has died and nothing else
// stops Autoplay. To isolate it from the normal turn_limit path (which
// would otherwise always win the race first in these mocks), these tests
// use a localStorage double that silently drops writes to
// civretro:harness_state — simulating the Gameface per-context stale-read
// bug documented in tools/driver/CLAUDE.md, under which turnsPlayed can
// never advance. That leaves the plain in-memory contextTurnCount as the
// only thing that can still stop the game.
// ---------------------------------------------------------------------------

describe("failsafe turn cap", () => {
  function makeDeadStateLocalStorage(lsInit: Record<string, string> = {}): MockLocalStorage {
    const base = makeLocalStorage(lsInit);
    return {
      ...base,
      setItem: vi.fn((k: string, v: string) => {
        if (k === "civretro:harness_state") return; // dropped — simulates a broken/stale cache
        base.store[k] = v;
      }),
    };
  }

  it("fires at exactly threshold+1 (turns=20 -> margin=10 -> cap fires when counter exceeds 30)", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({ "civretro:config": config(20) }) });
    createHarness(deps);
    expect(deps.Autoplay.isActive).toBe(true);

    for (let i = 0; i < 30; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toBeNull();
    expect(deps.Autoplay.isActive).toBe(true);

    deps.engine.trigger("TurnEnd"); // 31st: counter now 31 > 20 + 10
    expect(deps.Autoplay.setActive).toHaveBeenLastCalledWith(false);
    expect(gameOver(deps)).toMatchObject({
      reason: "failsafe_cap",
      sessionId: null,
      globalTurn: null,
      runId: "run1",
    });
    expect(typeof gameOver(deps).ts).toBe("number");
    expect(deps.Automation.log).toHaveBeenCalledWith(expect.stringContaining("CIVRETRO:failsafe:cap"));
  });

  it("does NOT fire at/below threshold", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({ "civretro:config": config(20) }) });
    createHarness(deps);

    for (let i = 0; i < 30; i++) deps.engine.trigger("TurnEnd"); // exactly at threshold (20 + 10)
    expect(gameOver(deps)).toBeNull();
    expect(deps.Autoplay.isActive).toBe(true);
    expect(deps.Autoplay.setActive).not.toHaveBeenLastCalledWith(false);
  });

  it("disarmed when config.turns is 0: no failsafe regardless of TurnEnd count", () => {
    const deps = makeDeps({
      localStorage: makeDeadStateLocalStorage({ "civretro:config": config(0) }),
    });
    createHarness(deps);

    for (let i = 0; i < 60; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toBeNull();
    expect(deps.Autoplay.isActive).toBe(true);
  });

  it("disarmed when config is absent: no failsafe regardless of TurnEnd count", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({}) });
    createHarness(deps);

    for (let i = 0; i < 60; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toBeNull();
  });

  it("does not fire when Autoplay is already inactive", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({ "civretro:config": config(10) }) });
    createHarness(deps);
    expect(deps.Autoplay.isActive).toBe(true);

    deps.Autoplay.setActive(false); // simulate external deactivation before the cap is reached

    for (let i = 0; i < 30; i++) deps.engine.trigger("TurnEnd"); // well past target(10) + margin(10)

    expect(gameOver(deps)).toBeNull();
    expect(deps.Automation.log).not.toHaveBeenCalledWith(expect.stringContaining("CIVRETRO:failsafe:cap"));
  });

  it("margin math: turns=100 -> margin=25 (25%)", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({ "civretro:config": config(100) }) });
    createHarness(deps);

    for (let i = 0; i < 125; i++) deps.engine.trigger("TurnEnd"); // == threshold, not yet exceeded
    expect(gameOver(deps)).toBeNull();

    deps.engine.trigger("TurnEnd"); // 126th: exceeds 100 + 25
    expect(gameOver(deps)).toMatchObject({ reason: "failsafe_cap" });
  });

  it("margin math: turns=8 -> margin=10 (floor)", () => {
    const deps = makeDeps({ localStorage: makeDeadStateLocalStorage({ "civretro:config": config(8) }) });
    createHarness(deps);

    for (let i = 0; i < 18; i++) deps.engine.trigger("TurnEnd"); // == threshold, not yet exceeded
    expect(gameOver(deps)).toBeNull();

    deps.engine.trigger("TurnEnd"); // 19th: exceeds 8 + 10
    expect(gameOver(deps)).toMatchObject({ reason: "failsafe_cap" });
  });
});

// ---------------------------------------------------------------------------
// Driver-config shape gate (F13) — isDriverConfig() is evaluated exactly
// once at eval time and gates EVERYTHING: arm(), every engine.on() hook, and
// the whenReady begin-screen bypass. Only a well-shaped driver config
// ({turns, observeAs, returnAs, runId} all typed) arms the harness. Any
// other shape — absent, null, partial, or a same-key-space blob written by a
// different feature (harness_state, a driver heartbeat) — must leave the
// harness fully passive for the whole context, because Gameface's key-blind
// localStorage.getItem can hand back any of those shapes when
// civretro:config was never written (human games). See the "Human-game
// guard (F13)" comment in autoplay-harness.js.
// ---------------------------------------------------------------------------

describe("driver-config shape gate (F13)", () => {
  it("well-shaped config arms: setActive called, notifyUIReady fires, armed log line", async () => {
    const deps = makeDeps({}, { "civretro:config": config(10) });
    createHarness(deps);

    expect(deps.Autoplay.setActive).toHaveBeenCalledWith(true);
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:armed");

    deps.engine.resolveReady();
    await deps.engine.whenReady;
    expect(deps.UI.notifyUIReady).toHaveBeenCalledOnce();
  });

  it("heartbeat-shaped config ({sessionId, globalTurn, ts}) stays fully passive", async () => {
    const deps = makeDeps(
      {},
      { "civretro:config": JSON.stringify({ sessionId: "abc", globalTurn: 42, ts: Date.now() }) },
    );
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:passive (no driver config)");

    deps.engine.resolveReady();
    await deps.engine.whenReady;
    expect(deps.UI.notifyUIReady).not.toHaveBeenCalled();

    // No game_over on AutoplayEnded, even though Autoplay.isActive is false.
    deps.engine.trigger("AutoplayEnded");
    expect(gameOver(deps)).toBeNull();

    // No failsafe on TurnEnd floods — the failsafe hook was never registered.
    for (let i = 0; i < 200; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toBeNull();
    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
  });

  it("harness_state-shaped config ({runId, turnsPlayed}) stays fully passive", () => {
    const deps = makeDeps({}, { "civretro:config": JSON.stringify({ runId: "run1", turnsPlayed: 3 }) });
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:passive (no driver config)");

    for (let i = 0; i < 50; i++) deps.engine.trigger("TurnEnd");
    expect(gameOver(deps)).toBeNull();
  });

  it("absent config: stays fully passive", () => {
    const deps = makeDeps({}, {});
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:passive (no driver config)");
  });

  it("null config (civretro:config literally 'null'): stays fully passive", () => {
    const deps = makeDeps({}, { "civretro:config": "null" });
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:passive (no driver config)");
  });

  it("partial config ({turns: 10} only, missing observeAs/returnAs/runId): stays fully passive", () => {
    const deps = makeDeps({}, { "civretro:config": JSON.stringify({ turns: 10 }) });
    createHarness(deps);

    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:harness:passive (no driver config)");
  });

  it("passive mode logs the passive line exactly once, and no hooks fire on later events", () => {
    const deps = makeDeps({}, {});
    createHarness(deps);

    const passiveLogsAt = () =>
      deps.Automation.log.mock.calls.filter(([msg]) => msg === "CIVRETRO:harness:passive (no driver config)");
    expect(passiveLogsAt()).toHaveLength(1);

    deps.engine.trigger("PostGameInitialization");
    deps.engine.trigger("GameAgeEnded");
    deps.engine.trigger("TurnEnd");
    deps.engine.trigger("AutoplayEnded");

    expect(passiveLogsAt()).toHaveLength(1);
    expect(deps.Autoplay.setActive).not.toHaveBeenCalled();
    expect(gameOver(deps)).toBeNull();
  });
});
