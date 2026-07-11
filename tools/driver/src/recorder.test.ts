/**
 * Recorder unit tests.
 *
 * The recorder is loaded via createRequire so the CJS export path activates
 * while keeping this test file as ESM (same trick as harness.test.ts).
 * createRecorder() is a pure factory — each call gets a fresh closure — so
 * resetModules() is not needed between tests.
 *
 * Two describe groups:
 *   - "initSession matrix" / "turn capture" / "session meta" / "age markers"
 *     exercise createRecorder(deps) end-to-end via mocked localStorage +
 *     engine, pinning the CURRENT session-detection and persistence
 *     semantics (including the 20-minute same-age resume window).
 *   - "buildSnapshot" calls the pure per-turn snapshot builder directly,
 *     with no localStorage/engine involved at all.
 */

import { createRequire } from "module";
import { describe, it, expect, vi } from "vitest";

const require = createRequire(import.meta.url);
// biome-ignore lint/suspicious/noExplicitAny: buildSnapshot's return is a plain data bag inspected
// field-by-field in tests below (same convention as JSON.parse elsewhere in this test suite).
const { createRecorder, buildSnapshot } = require("../../../mod/civretro/ui/recorder.js") as {
  createRecorder: (deps: RecorderDeps) => void;
  buildSnapshot:  (api: BuildSnapshotApi) => any;
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MockEngine {
  on:      ReturnType<typeof vi.fn>;
  trigger: (event: string, ...args: unknown[]) => void;
}

interface MockLocalStorage {
  getItem:    ReturnType<typeof vi.fn>;
  setItem:    ReturnType<typeof vi.fn>;
  removeItem: ReturnType<typeof vi.fn>;
  store:      Record<string, string>;
}

interface MockGame {
  turn: number;
  age:  string;
  VictoryManager?: {
    getVictoryProgress?: ReturnType<typeof vi.fn>;
    getVictories?:       ReturnType<typeof vi.fn>;
  };
}

interface RecorderDeps {
  localStorage: MockLocalStorage;
  Automation:   { log: ReturnType<typeof vi.fn> };
  engine:       MockEngine;
  Game:         MockGame;
  GameContext:  { localPlayerID: number };
  Players:      { getAliveMajorIds: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  YieldTypes:   Record<string, number>;
  GameplayMap:  {
    getGridWidth:    ReturnType<typeof vi.fn>;
    getGridHeight:   ReturnType<typeof vi.fn>;
    getTerrainType:  ReturnType<typeof vi.fn>;
    getResourceType: ReturnType<typeof vi.fn>;
    getFeatureType:  ReturnType<typeof vi.fn>;
  };
  MapOwnership: { getOwner: ReturnType<typeof vi.fn> };
  Locale?:      { compose: ReturnType<typeof vi.fn> };
  UI:           { isInShell: ReturnType<typeof vi.fn> };
  Network?:     { getServerType: ReturnType<typeof vi.fn> };
  now:          () => number;
  setInterval:  ReturnType<typeof vi.fn>;
}

interface BuildSnapshotApi {
  Game:         MockGame;
  GameContext:  { localPlayerID: number };
  Players:      { getAliveMajorIds: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  YieldTypes:   Record<string, number>;
  GameplayMap:  RecorderDeps["GameplayMap"];
  MapOwnership: { getOwner: ReturnType<typeof vi.fn> };
  Locale?:      { compose: ReturnType<typeof vi.fn> };
  globalTurn:   number;
  ageTurn:      number | undefined;
  now:          () => number;
  log?:         ReturnType<typeof vi.fn>;
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function makeEngine(): MockEngine {
  const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      (handlers[event] ??= []).push(fn);
    }),
    trigger: (event: string, ...args: unknown[]) => {
      (handlers[event] ?? []).forEach(fn => fn(...args));
    },
  };
}

function makeLocalStorage(initial: Record<string, string> = {}): MockLocalStorage {
  const store: Record<string, string> = { ...initial };
  return {
    getItem:    vi.fn((k: string) => store[k] ?? null),
    setItem:    vi.fn((k: string, v: string) => { store[k] = v; }),
    removeItem: vi.fn((k: string) => { delete store[k]; }),
    store,
  };
}

function makeGameplayMap(w = 2, h = 2) {
  return {
    getGridWidth:    vi.fn(() => w),
    getGridHeight:   vi.fn(() => h),
    getTerrainType:  vi.fn(() => "TERRAIN_FLAT"),
    getResourceType: vi.fn(() => -1),
    getFeatureType:  vi.fn(() => -1),
  };
}

function makePlayer(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "PLAYER_NAME_" + id,
    civilizationType: "CIVILIZATION_ROME",
    leaderType: "LEADER_AUGUSTUS",
    isHuman: false,
    isAlive: true,
    Treasury: { goldBalance: 100 * id },
    Stats: {
      numCities: 1,
      getNetYield: vi.fn(() => 5),
    },
    Cities: {
      getCities: vi.fn(() => [
        {
          name: "CITY_" + id,
          location: { x: id, y: id },
          population: 3,
          isCapital: true,
          isTown: false,
          owner: id,
          BuildQueue: { CurrentProductionTypeHash: 12345 },
        },
      ]),
    },
    Units: {
      getUnits: vi.fn(() => [
        { typeName: "UNIT_WARRIOR", location: { x: id, y: id }, Health: { damage: 0 }, owner: id },
      ]),
    },
    LegacyPaths: { getScore: vi.fn(() => 42) },
    Techs: { getResearched: vi.fn(() => ["TECH_POTTERY"]) },
    Civics: { getResearched: vi.fn(() => ["CIVIC_CODE_OF_LAWS"]) },
    Diplomacy: {
      isAtWarWith:          vi.fn(() => false),
      hasAllied:             vi.fn(() => false),
      hasMet:                vi.fn(() => true),
      getRelationshipLevel:  vi.fn(() => 0),
      getNumFavors:          vi.fn(() => 1),
      getNumGrievances:      vi.fn(() => 0),
    },
    ...overrides,
  };
}

function makePlayers(ids: number[], playerOverrides: Record<number, Record<string, unknown>> = {}) {
  const players: Record<number, Record<string, unknown>> = {};
  for (const id of ids) players[id] = makePlayer(id, playerOverrides[id] ?? {});
  return {
    getAliveMajorIds: vi.fn(() => ids.slice()),
    get: vi.fn((id: number) => players[id]),
  };
}

function makeDeps(overrides: Partial<RecorderDeps> = {}, lsInit: Record<string, string> = {}): RecorderDeps {
  return {
    localStorage: makeLocalStorage(lsInit),
    Automation:   { log: vi.fn() },
    engine:       makeEngine(),
    Game:         { turn: 1, age: "AGE_ANTIQUITY" },
    GameContext:  { localPlayerID: 0 },
    Players:      makePlayers([0, 1]),
    YieldTypes:   { YIELD_FOOD: 1, YIELD_PRODUCTION: 2, YIELD_GOLD: 3, YIELD_SCIENCE: 4, YIELD_CULTURE: 5, YIELD_HAPPINESS: 6, YIELD_DIPLOMACY: 7 },
    GameplayMap:  makeGameplayMap(),
    MapOwnership: { getOwner: vi.fn(() => -1) },
    UI:           { isInShell: vi.fn(() => true) },
    now:          () => 1700000000000,
    setInterval:  vi.fn(),
    ...overrides,
  };
}

function config(runId: string | null, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ runId, ...extra });
}

function index(fields: Record<string, unknown>) {
  return JSON.stringify({ sessionId: "sOld", turns: [1], totalTurns: 1, latest: 1, lastTs: 0, ages: [], ...fields });
}

function sessionLogLines(deps: RecorderDeps): string[] {
  return (deps.Automation.log as ReturnType<typeof vi.fn>).mock.calls
    .map(call => call[0] as string)
    .filter(msg => msg.indexOf("CIVRETRO:session:") === 0);
}

// ---------------------------------------------------------------------------
// initSession matrix
// ---------------------------------------------------------------------------

describe("initSession matrix", () => {
  it("no civretro:config (human game): new session — sameRun requires configRunId", () => {
    const deps = makeDeps({}, {
      "civretro:index": index({ runId: "run1", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: 1699999000000 }),
    });
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=null$/);
  });

  it("runId matches, totalTurns > 0, age changed: resume with idx.sessionId/globalTurn regardless of staleness", () => {
    const deps = makeDeps({ Game: { turn: 1, age: "AGE_EXPLORATION" }, now: () => 2000000000000 }, {
      "civretro:config": config("run1"),
      "civretro:index": index({ runId: "run1", sessionId: "sOld", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: 0 }),
    });
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CIVRETRO:session:resume id=sOld globalTurn=5 ageChanged=true");
  });

  it("runId matches, age unchanged, lastTs fresh (< 20 min): resume", () => {
    const now = () => 1700000000000;
    const deps = makeDeps({ Game: { turn: 1, age: "AGE_ANTIQUITY" }, now }, {
      "civretro:config": config("run1"),
      "civretro:index": index({ runId: "run1", sessionId: "sOld", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: now() - 5 * 60 * 1000 }),
    });
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CIVRETRO:session:resume id=sOld globalTurn=5 ageChanged=false");
  });

  it("runId matches, age unchanged, lastTs stale (> 20 min): new session", () => {
    const now = () => 1700000000000;
    const deps = makeDeps({ Game: { turn: 1, age: "AGE_ANTIQUITY" }, now }, {
      "civretro:config": config("run1"),
      "civretro:index": index({ runId: "run1", sessionId: "sOld", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: now() - 25 * 60 * 1000 }),
    });
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run1$/);
  });

  it("config.runId differs from idx.runId (stale previous game in sqlite): new session", () => {
    const deps = makeDeps({}, {
      "civretro:config": config("run-new"),
      "civretro:index": index({ runId: "run-old", sessionId: "sOld", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: 1699999999000 }),
    });
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run-new$/);
  });

  it("malformed JSON in civretro:config: no throw, new session", () => {
    const deps = makeDeps({}, { "civretro:config": "{not json" });
    expect(() => createRecorder(deps)).not.toThrow();

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=null$/);
  });

  it("malformed JSON in civretro:index: no throw, new session", () => {
    const deps = makeDeps({}, {
      "civretro:config": config("run1"),
      "civretro:index": "{not json",
    });
    expect(() => createRecorder(deps)).not.toThrow();

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run1$/);
  });
});

// ---------------------------------------------------------------------------
// Turn capture
// ---------------------------------------------------------------------------

describe("turn capture (onTurnEnd)", () => {
  it("writes civretro:{sessionId}:t:{globalTurn} and updates the index", () => {
    const deps = makeDeps({}, { "civretro:config": config("run1") });
    createRecorder(deps);

    deps.engine.trigger("TurnEnd", { turn: 1 });

    const sessionId = Object.keys(deps.localStorage.store)
      .find(k => /^civretro:s[a-z0-9]+:t:1$/.test(k));
    expect(sessionId).toBeDefined();

    const snap = JSON.parse(deps.localStorage.store[sessionId as string] as string);
    expect(snap.globalTurn).toBe(1);
    expect(snap.ageTurn).toBe(1);

    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.turns).toEqual([1]);
    expect(idx.totalTurns).toBe(1);
    expect(idx.latest).toBe(1);
    expect(idx.lastAge).toBe("AGE_ANTIQUITY");
    expect(idx.runId).toBe("run1");
    expect(typeof idx.lastTs).toBe("number");
  });

  it("globalTurn increments across multiple TurnEnd events; runId omitted from index when config has none", () => {
    const deps = makeDeps({}); // no civretro:config at all
    createRecorder(deps);

    deps.engine.trigger("TurnEnd", { turn: 1 });
    deps.engine.trigger("TurnEnd", { turn: 2 });

    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.turns).toEqual([1, 2]);
    expect(idx.totalTurns).toBe(2);
    expect(idx.latest).toBe(2);
    expect("runId" in idx).toBe(false);
  });

  it("writes civretro:firstTurn only on globalTurn === 1", () => {
    const deps = makeDeps({});
    createRecorder(deps);

    deps.engine.trigger("TurnEnd", { turn: 1 });
    expect(deps.localStorage.store["civretro:firstTurn"]).toBeDefined();

    const setItemCallsBefore = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls.length;
    deps.engine.trigger("TurnEnd", { turn: 2 });
    const firstTurnCalls = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls
      .slice(setItemCallsBefore)
      .filter(([k]) => k === "civretro:firstTurn");
    expect(firstTurnCalls).toHaveLength(0);
  });

  it("ageTurn falls back to Game.turn when TurnEnd data has no turn field", () => {
    const deps = makeDeps({ Game: { turn: 7, age: "AGE_ANTIQUITY" } });
    createRecorder(deps);

    deps.engine.trigger("TurnEnd", {});

    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    // ageTurn isn't stored directly in the index, but the log line pins it.
    expect(deps.Automation.log).toHaveBeenCalledWith("CIVRETRO:turn:7 global=1");
    expect(idx.totalTurns).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Session meta on new game
// ---------------------------------------------------------------------------

describe("session meta write (onGameStarted)", () => {
  it("writes civretro:session with id, runId, startTurn, age, ts, localPlayerId, isMP on a new game", () => {
    const deps = makeDeps({
      Game: { turn: 1, age: "AGE_ANTIQUITY" },
      GameContext: { localPlayerID: 3 },
      now: () => 1700000000000,
    }, { "civretro:config": config("run1") });
    createRecorder(deps);

    deps.engine.trigger("GameStarted");

    const meta = JSON.parse(deps.localStorage.store["civretro:session"] as string);
    expect(meta).toMatchObject({
      runId: "run1",
      startTurn: 1,
      age: "AGE_ANTIQUITY",
      ts: 1700000000000,
      localPlayerId: 3,
      isMP: false,
    });
    expect(typeof meta.id).toBe("string");

    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx).toMatchObject({ sessionId: meta.id, turns: [], totalTurns: 0, latest: null, lastTs: 0, ages: [] });
  });

  it("does not rewrite civretro:session/civretro:index once globalTurn > 0 (age-transition re-entry)", () => {
    const deps = makeDeps({}, {
      "civretro:config": config("run1"),
      "civretro:index": index({ runId: "run1", sessionId: "sOld", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: 1699999999000 }),
    });
    createRecorder(deps); // resumes -> globalTurn = 5

    deps.engine.trigger("GameStarted");

    expect(deps.localStorage.store["civretro:session"]).toBeUndefined();
    // civretro:index is untouched by onGameStarted itself (only updateIndex/turn writes it)
    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.totalTurns).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Age-transition markers in updateIndex
// ---------------------------------------------------------------------------

describe("age markers in updateIndex", () => {
  it("first turn records the starting age without pushing a transition marker; a later age change pushes one", () => {
    const game: MockGame = { turn: 1, age: "AGE_ANTIQUITY" };
    const deps = makeDeps({ Game: game });
    createRecorder(deps);

    deps.engine.trigger("TurnEnd", { turn: 1 });
    let idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.ages).toEqual([]);

    deps.engine.trigger("TurnEnd", { turn: 2 });
    idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.ages).toEqual([]);

    game.age = "AGE_EXPLORATION"; // mutate the same Game object the factory closed over
    deps.engine.trigger("TurnEnd", { turn: 1 });
    idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.ages).toHaveLength(1);
    expect(idx.ages[0]).toMatchObject({ age: "AGE_EXPLORATION", atGlobalTurn: 3 });
    expect(typeof idx.ages[0].ts).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// buildSnapshot — pure per-turn snapshot builder
// ---------------------------------------------------------------------------

describe("buildSnapshot", () => {
  function baseApi(overrides: Partial<BuildSnapshotApi> = {}): BuildSnapshotApi {
    return {
      Game: { turn: 4, age: "AGE_ANTIQUITY", VictoryManager: { getVictoryProgress: vi.fn(() => 0.5), getVictories: vi.fn(() => []) } },
      GameContext: { localPlayerID: 0 },
      Players: makePlayers([0, 1]),
      YieldTypes: { YIELD_FOOD: 1, YIELD_PRODUCTION: 2, YIELD_GOLD: 3, YIELD_SCIENCE: 4, YIELD_CULTURE: 5, YIELD_HAPPINESS: 6, YIELD_DIPLOMACY: 7 },
      GameplayMap: makeGameplayMap(),
      MapOwnership: { getOwner: vi.fn(() => -1) },
      globalTurn: 10,
      ageTurn: 4,
      now: () => 1700000000000,
      ...overrides,
    };
  }

  it("returns the expected shape for well-formed inputs", () => {
    const api = baseApi();
    const snap = buildSnapshot(api);

    expect(snap).toMatchObject({
      globalTurn: 10,
      ageTurn: 4,
      age: "AGE_ANTIQUITY",
      ts: 1700000000000,
      mapW: 2,
      mapH: 2,
      localPlayerId: 0,
    });
    expect(Array.isArray(snap.players)).toBe(true);
    expect(snap.players.length).toBe(2);
    expect(Array.isArray(snap.owners)).toBe(true);
    expect(snap.owners.length).toBe(4);

    const p0 = snap.players[0];
    expect(p0).toMatchObject({
      id: 0,
      name: "PLAYER_NAME_0",
      civType: "CIVILIZATION_ROME",
      leaderType: "LEADER_AUGUSTUS",
      isHuman: false,
      isAlive: true,
      gold: 0,
      numCities: 1,
      legacyScore: 42,
    });
    expect(p0.techs).toEqual(["TECH_POTTERY"]);
    expect(p0.civics).toEqual(["CIVIC_CODE_OF_LAWS"]);
    expect(p0.victories).toEqual({ progress: 0.5, victories: [] });
  });

  it("is pure: called twice with identical inputs (fixed `now`) produces equal results", () => {
    const api1 = baseApi();
    const api2 = baseApi();

    const snap1 = buildSnapshot(api1);
    const snap2 = buildSnapshot(api2);

    expect(snap1).toEqual(snap2);
  });

  it("does not call an injected log for well-formed inputs (no localStorage/Automation dependency at all)", () => {
    const log = vi.fn();
    buildSnapshot(baseApi({ log }));
    expect(log).not.toHaveBeenCalled();
  });

  it("defaults ageTurn to Game.turn when ageTurn is undefined", () => {
    const snap = buildSnapshot(baseApi({ ageTurn: undefined, Game: { turn: 9, age: "AGE_ANTIQUITY" } }));
    expect(snap.ageTurn).toBe(9);
  });

  it("falls back to an error snapshot when Players throws, without leaking a real exception", () => {
    const Players = { getAliveMajorIds: vi.fn(() => { throw new Error("boom"); }), get: vi.fn() };
    const snap = buildSnapshot(baseApi({ Players, globalTurn: 3, ageTurn: undefined }));
    expect(snap).toMatchObject({ globalTurn: 3, ageTurn: -1, error: "boom", ts: 1700000000000 });
  });

  it("pins the schema-drift diagnostic: logs (via the optional `log` param) when a player's Techs/Civics object has no known enum accessor", () => {
    const log = vi.fn();
    const players = makePlayers([0], { 0: { Techs: {}, Civics: {} } });
    const snap = buildSnapshot(baseApi({ Players: players, log }));

    const p0 = snap.players[0];
    expect(p0.techs).toBeNull();
    expect(p0.civics).toBeNull();
    expect(log).toHaveBeenCalledWith("CIVRETRO:probe:Techs no enum on p0");
    expect(log).toHaveBeenCalledWith("CIVRETRO:probe:Civics no enum on p0");
  });
});
