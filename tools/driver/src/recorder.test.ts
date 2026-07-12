/**
 * Recorder unit tests.
 *
 * The recorder is loaded via createRequire so the CJS export path activates
 * while keeping this test file as ESM (same trick as harness.test.ts).
 * createRecorder() is a pure factory — each call gets a fresh closure — so
 * resetModules() is not needed between tests.
 *
 * Two kinds of describe groups:
 *   - "initSession matrix" / "turn capture" / "session meta" / "age markers"
 *     plus the "schema v2" groups exercise createRecorder(deps) end-to-end
 *     via mocked localStorage + engine, pinning the session-detection and
 *     schema v2 persistence semantics: per-session meta with observed-index
 *     capture, session-namespaced map keys, the civretro:errors ring buffer,
 *     version fields, and the 20-minute same-age resume window.
 *   - "buildSnapshot" calls the pure per-turn snapshot builder directly,
 *     with no localStorage/engine involved at all.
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

const { createRecorder, buildSnapshot } = loadMod<{
  createRecorder: (deps: RecorderDeps) => void;
  // biome-ignore lint/suspicious/noExplicitAny: buildSnapshot's return is a plain data bag inspected field-by-field in tests below.
  buildSnapshot: (api: BuildSnapshotApi) => any;
}>("../../../mod/civretro/ui/recorder.js");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MockGame {
  turn: number;
  age: string;
  VictoryManager?: {
    getVictoryProgress?: ReturnType<typeof vi.fn>;
    getVictories?: ReturnType<typeof vi.fn>;
  };
}

interface RecorderDeps {
  localStorage: MockLocalStorage;
  Automation: { log: ReturnType<typeof vi.fn> };
  engine: MockEngineBase;
  Game: MockGame;
  GameContext: { localPlayerID: number };
  Players: { getAliveMajorIds: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  YieldTypes: Record<string, number>;
  GameplayMap: {
    getGridWidth: ReturnType<typeof vi.fn>;
    getGridHeight: ReturnType<typeof vi.fn>;
    getTerrainType: ReturnType<typeof vi.fn>;
    getResourceType: ReturnType<typeof vi.fn>;
    getFeatureType: ReturnType<typeof vi.fn>;
  };
  MapOwnership: { getOwner: ReturnType<typeof vi.fn> };
  Locale?: { compose: ReturnType<typeof vi.fn> };
  UI: { isInShell: ReturnType<typeof vi.fn> };
  Network?: { getServerType: ReturnType<typeof vi.fn> };
  now: () => number;
  setInterval: ReturnType<typeof vi.fn>;
}

interface BuildSnapshotApi {
  Game: MockGame;
  GameContext: { localPlayerID: number };
  Players: { getAliveMajorIds: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  YieldTypes: Record<string, number>;
  GameplayMap: RecorderDeps["GameplayMap"];
  MapOwnership: { getOwner: ReturnType<typeof vi.fn> };
  Locale?: { compose: ReturnType<typeof vi.fn> };
  globalTurn: number;
  ageTurn: number | undefined;
  now: () => number;
  log?: ReturnType<typeof vi.fn>;
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function makeGameplayMap(w = 2, h = 2) {
  return {
    getGridWidth: vi.fn(() => w),
    getGridHeight: vi.fn(() => h),
    getTerrainType: vi.fn(() => "TERRAIN_FLAT"),
    getResourceType: vi.fn(() => -1),
    getFeatureType: vi.fn(() => -1),
  };
}

function makeBuildQueue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    currentProductionTypeHash: 12345,
    getProductionTypeName: vi.fn((hash: number) => "TYPE_" + hash),
    getQueue: vi.fn(() => [{ type: 12345, orderType: 2, kind: -1, instance: { owner: 0, id: 999, type: 2 } }]),
    ...overrides,
  };
}

function makePlayer(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "PLAYER_NAME_" + id,
    civilizationType: "CIVILIZATION_ROME",
    civilizationFullName: "LOC_CIVILIZATION_ROME_FULLNAME",
    civilizationName: "LOC_CIVILIZATION_ROME_NAME",
    civilizationAdjective: "LOC_CIVILIZATION_ROME_ADJECTIVE",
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
          BuildQueue: makeBuildQueue(),
        },
      ]),
    },
    Units: {
      getUnits: vi.fn(() => [
        {
          typeName: "UNIT_WARRIOR",
          location: { x: id, y: id },
          Health: { damage: 0 },
          owner: id,
          localId: 100000 + id,
        },
      ]),
    },
    // Live shape (probe-verified): getScore(pathId) takes a legacy-path-id arg;
    // getEnabledLegacyPaths() enumerates the real ids to sum over.
    LegacyPaths: {
      getEnabledLegacyPaths: vi.fn(() => [1, 2]),
      getScore: vi.fn((pathId: number) => (pathId === 1 ? 20 : 22)),
    },
    Techs: { getResearched: vi.fn(() => ["TECH_POTTERY"]) },
    // p.Civics doesn't exist on the live player object; p.Culture.getResearched()
    // is the civics-tree analog (probe-verified — same node shape as Techs).
    Culture: { getResearched: vi.fn(() => ["CIVIC_CODE_OF_LAWS"]) },
    Diplomacy: {
      isAtWarWith: vi.fn(() => false),
      hasAllied: vi.fn(() => false),
      hasMet: vi.fn(() => true),
      getRelationshipLevel: vi.fn(() => 0),
      getNumFavors: vi.fn(() => 1),
      getNumGrievances: vi.fn(() => 0),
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
    Automation: { log: vi.fn() },
    engine: makeEngineBase(),
    Game: { turn: 1, age: "AGE_ANTIQUITY" },
    GameContext: { localPlayerID: 0 },
    Players: makePlayers([0, 1]),
    YieldTypes: {
      YIELD_FOOD: 1,
      YIELD_PRODUCTION: 2,
      YIELD_GOLD: 3,
      YIELD_SCIENCE: 4,
      YIELD_CULTURE: 5,
      YIELD_HAPPINESS: 6,
      YIELD_DIPLOMACY: 7,
    },
    GameplayMap: makeGameplayMap(),
    MapOwnership: { getOwner: vi.fn(() => -1) },
    UI: { isInShell: vi.fn(() => true) },
    now: () => 1700000000000,
    setInterval: vi.fn(),
    ...overrides,
  };
}

function config(runId: string, extra: Partial<DriverConfig> = {}) {
  return makeConfig({ runId, ...extra });
}

function index(fields: Record<string, unknown>) {
  return JSON.stringify({ sessionId: "sOld", turns: [1], totalTurns: 1, latest: 1, lastTs: 0, ages: [], ...fields });
}

function logLines(deps: RecorderDeps, prefix: string): string[] {
  return (deps.Automation.log as ReturnType<typeof vi.fn>).mock.calls
    .map((call) => call[0] as string)
    .filter((msg) => msg.indexOf(prefix) === 0);
}

function sessionLogLines(deps: RecorderDeps): string[] {
  return logLines(deps, "CIVRETRO:session:");
}

/** Extract the sessionId minted by a CIVRETRO:session:new log line. */
function newSessionId(deps: RecorderDeps): string {
  const line = logLines(deps, "CIVRETRO:session:new")[0] ?? "";
  const sid = line.match(/ id=(s[a-z0-9]+) /)?.[1] ?? "";
  expect(sid).not.toBe("");
  return sid;
}

// biome-ignore lint/suspicious/noExplicitAny: error-buffer entries are plain data bags inspected field-by-field.
function errorEntries(ls: MockLocalStorage): any[] {
  const raw = ls.store["civretro:errors"];
  if (!raw) return [];
  const buf = JSON.parse(raw);
  expect(buf.v).toBe(2);
  return buf.entries;
}

// ---------------------------------------------------------------------------
// initSession matrix
// ---------------------------------------------------------------------------

describe("initSession matrix", () => {
  it("no civretro:config (human game): new session — sameRun requires configRunId", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:index": index({ runId: "run1", totalTurns: 5, lastAge: "AGE_ANTIQUITY", lastTs: 1699999000000 }),
      },
    );
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=null$/);
  });

  it("runId matches, totalTurns > 0, age changed: resume with idx.sessionId/globalTurn regardless of staleness", () => {
    const deps = makeDeps(
      { Game: { turn: 1, age: "AGE_EXPLORATION" }, now: () => 2000000000000 },
      {
        "civretro:config": config("run1"),
        "civretro:index": index({
          runId: "run1",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: 0,
        }),
      },
    );
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CIVRETRO:session:resume id=sOld globalTurn=5 ageChanged=true");
  });

  it("runId matches, age unchanged, lastTs fresh (< 20 min): resume", () => {
    const now = () => 1700000000000;
    const deps = makeDeps(
      { Game: { turn: 1, age: "AGE_ANTIQUITY" }, now },
      {
        "civretro:config": config("run1"),
        "civretro:index": index({
          runId: "run1",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: now() - 5 * 60 * 1000,
        }),
      },
    );
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("CIVRETRO:session:resume id=sOld globalTurn=5 ageChanged=false");
  });

  it("runId matches, age unchanged, lastTs stale (> 20 min): new session", () => {
    const now = () => 1700000000000;
    const deps = makeDeps(
      { Game: { turn: 1, age: "AGE_ANTIQUITY" }, now },
      {
        "civretro:config": config("run1"),
        "civretro:index": index({
          runId: "run1",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: now() - 25 * 60 * 1000,
        }),
      },
    );
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run1$/);
  });

  it("config.runId differs from idx.runId (stale previous game in sqlite): new session", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config("run-new"),
        "civretro:index": index({
          runId: "run-old",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: 1699999999000,
        }),
      },
    );
    createRecorder(deps);

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run-new$/);
  });

  it("malformed JSON in civretro:config: no throw, new session, error reported (v2)", () => {
    const deps = makeDeps({}, { "civretro:config": "{not json" });
    expect(() => createRecorder(deps)).not.toThrow();

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=null$/);

    // v2: readJson routes the parse failure to the error channel instead of swallowing it.
    const entries = errorEntries(deps.localStorage);
    expect(entries.some((e) => e.where === "readJson:civretro:config")).toBe(true);
    expect(logLines(deps, "CIVRETRO:error readJson:civretro:config")).toHaveLength(1);
  });

  it("malformed JSON in civretro:index: no throw, new session, error reported (v2)", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config("run1"),
        "civretro:index": "{not json",
      },
    );
    expect(() => createRecorder(deps)).not.toThrow();

    const lines = sessionLogLines(deps);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^CIVRETRO:session:new id=s[a-z0-9]+ runId=run1$/);

    const entries = errorEntries(deps.localStorage);
    expect(entries.some((e) => e.where === "readJson:civretro:index")).toBe(true);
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

    const sessionId = Object.keys(deps.localStorage.store).find((k) => /^civretro:s[a-z0-9]+:t:1$/.test(k));
    expect(sessionId).toBeDefined();

    const snap = JSON.parse(deps.localStorage.store[sessionId as string] as string);
    expect(snap.globalTurn).toBe(1);
    expect(snap.ageTurn).toBe(1);

    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.v).toBe(2); // schema v2 version stamp — pre-v2 fields below are unchanged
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
    const deps = makeDeps(
      {
        Game: { turn: 1, age: "AGE_ANTIQUITY" },
        GameContext: { localPlayerID: 3 },
        now: () => 1700000000000,
      },
      { "civretro:config": config("run1") },
    );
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
    expect(idx).toMatchObject({
      v: 2,
      sessionId: meta.id,
      turns: [],
      totalTurns: 0,
      latest: null,
      lastTs: 0,
      ages: [],
    });
  });

  it("does not rewrite civretro:session/civretro:index once globalTurn > 0 (age-transition re-entry)", () => {
    const deps = makeDeps(
      {},
      {
        "civretro:config": config("run1"),
        "civretro:index": index({
          runId: "run1",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: 1699999999000,
        }),
      },
    );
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
// Schema v2: per-session meta key (civretro:{sessionId}:meta)
// ---------------------------------------------------------------------------

describe("schema v2: session meta key", () => {
  it("writes civretro:{sid}:meta at session creation with all v2 fields; observed = the raw pre-boot index", () => {
    const prevIndex = {
      sessionId: "sGame1",
      turns: [1, 2],
      totalTurns: 2,
      latest: 2,
      lastTs: 1600000000000,
      lastAge: "AGE_ANTIQUITY",
      ages: [],
      runId: "run-old",
    };
    const deps = makeDeps(
      {
        Game: { turn: 3, age: "AGE_ANTIQUITY" },
        GameContext: { localPlayerID: 7 },
        now: () => 1700000000000,
      },
      {
        "civretro:config": config("run-new"),
        "civretro:index": JSON.stringify(prevIndex),
      },
    );
    createRecorder(deps);

    const sid = newSessionId(deps);
    const meta = JSON.parse(deps.localStorage.store[`civretro:${sid}:meta`] as string);
    expect(meta).toEqual({
      v: 2,
      recorder: "2.1.0",
      id: sid,
      runId: "run-new",
      createdTs: 1700000000000,
      age: "AGE_ANTIQUITY",
      startGameTurn: 3,
      localPlayerId: 7,
      isMP: false,
      observed: prevIndex, // verbatim capture of what this boot saw, pre-overwrite
    });
  });

  it("meta.observed captures a quirk-corrupted index verbatim (no normalization)", () => {
    // Observed live: after 29 recorded turns, index.turns = [29] (single element —
    // the Gameface array-push quirk) and ages = []. The stitcher relies on
    // totalTurns/lastAge/lastTs/runId, so observed must be a verbatim copy of
    // whatever was there, never a repair of the untrustworthy arrays.
    const corruptIndex = {
      sessionId: "sGame1",
      turns: [29],
      totalTurns: 29,
      latest: 29,
      lastTs: 1699990000000,
      lastAge: -610349106,
      ages: [],
      runId: "run-old",
    };
    const deps = makeDeps(
      {},
      {
        "civretro:config": config("run-new"),
        "civretro:index": JSON.stringify(corruptIndex),
      },
    );
    createRecorder(deps);

    const sid = newSessionId(deps);
    const meta = JSON.parse(deps.localStorage.store[`civretro:${sid}:meta`] as string);
    expect(meta.observed).toEqual(corruptIndex);
  });

  it("meta.observed is null when no index existed at boot", () => {
    const deps = makeDeps({}, { "civretro:config": config("run1") });
    createRecorder(deps);

    const sid = newSessionId(deps);
    const meta = JSON.parse(deps.localStorage.store[`civretro:${sid}:meta`] as string);
    expect(meta.observed).toBeNull();
  });

  it("human game (no civretro:config): new session, meta.runId null, observed still captures the stale index", () => {
    const prevIndex = {
      sessionId: "sGame1",
      turns: [9],
      totalTurns: 9,
      latest: 9,
      lastTs: 1699990000000,
      lastAge: "AGE_MODERN",
      ages: [],
      runId: "run-old",
    };
    const deps = makeDeps({}, { "civretro:index": JSON.stringify(prevIndex) });
    createRecorder(deps);

    const sid = newSessionId(deps);
    const meta = JSON.parse(deps.localStorage.store[`civretro:${sid}:meta`] as string);
    expect(meta.runId).toBeNull();
    expect(meta.observed).toEqual(prevIndex);
  });

  it("resume path (same runId, age transition) does NOT rewrite the session's meta key", () => {
    const metaSentinel = JSON.stringify({ v: 2, recorder: "2.0.0", id: "sOld", sentinel: true });
    const deps = makeDeps(
      { Game: { turn: 1, age: "AGE_EXPLORATION" } },
      {
        "civretro:config": config("run1"),
        "civretro:index": index({
          runId: "run1",
          sessionId: "sOld",
          totalTurns: 5,
          lastAge: "AGE_ANTIQUITY",
          lastTs: 0,
        }),
        "civretro:sOld:meta": metaSentinel,
      },
    );
    createRecorder(deps);
    deps.engine.trigger("GameStarted"); // age-transition re-entry

    expect(sessionLogLines(deps)[0]).toContain("CIVRETRO:session:resume id=sOld");
    expect(deps.localStorage.store["civretro:sOld:meta"]).toBe(metaSentinel);
    const metaWrites = (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([k]) => typeof k === "string" && k.endsWith(":meta"),
    );
    expect(metaWrites).toHaveLength(0);
  });

  it("version fields: meta.v === 2, meta.recorder === '2.1.0', index.v === 2", () => {
    const deps = makeDeps({}, { "civretro:config": config("run1") });
    createRecorder(deps);
    deps.engine.trigger("TurnEnd", { turn: 1 });

    const sid = newSessionId(deps);
    const meta = JSON.parse(deps.localStorage.store[`civretro:${sid}:meta`] as string);
    expect(meta.v).toBe(2);
    expect(meta.recorder).toBe("2.1.0");
    const idx = JSON.parse(deps.localStorage.store["civretro:index"] as string);
    expect(idx.v).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Schema v2: second-game isolation (leakage guard)
// ---------------------------------------------------------------------------

describe("schema v2: second game does not clobber the first", () => {
  it("game 2 leaves game 1's meta/turn/map keys untouched and links back via meta.observed", () => {
    // --- Game 1 (driver run runA): 2 turns ---
    const ls = makeLocalStorage({ "civretro:config": config("runA") });
    const deps1 = makeDeps({ localStorage: ls, now: () => 1700000000000 });
    createRecorder(deps1);
    deps1.engine.trigger("GameStarted");
    deps1.engine.trigger("TurnEnd", { turn: 1 });
    deps1.engine.trigger("TurnEnd", { turn: 2 });

    const sid1 = newSessionId(deps1);
    const game1Keys = [
      `civretro:${sid1}:meta`,
      `civretro:${sid1}:t:1`,
      `civretro:${sid1}:t:2`,
      `civretro:${sid1}:map:AGE_ANTIQUITY`,
    ];
    const game1Values: Record<string, string> = {};
    for (const k of game1Keys) {
      expect(ls.store[k]).toBeDefined();
      game1Values[k] = ls.store[k] as string;
    }
    const game1FinalIndex = ls.store["civretro:index"] as string;

    // --- Game 2: driver writes a new runId, context reboots into a new recorder ---
    ls.store["civretro:config"] = config("runB");
    const deps2 = makeDeps({ localStorage: ls, now: () => 1800000000000 });
    createRecorder(deps2);
    deps2.engine.trigger("GameStarted");
    deps2.engine.trigger("TurnEnd", { turn: 1 });

    const sid2 = newSessionId(deps2);
    expect(sid2).not.toBe(sid1);

    // Leakage guard: every game 1 key is byte-identical to before game 2 ran.
    for (const k of game1Keys) expect(ls.store[k]).toBe(game1Values[k]);

    // Game 2 got its own namespaced keys; the shared index now points at it.
    expect(ls.store[`civretro:${sid2}:meta`]).toBeDefined();
    expect(ls.store[`civretro:${sid2}:t:1`]).toBeDefined();
    expect(JSON.parse(ls.store["civretro:index"] as string).sessionId).toBe(sid2);

    // Stitching hook: session 2 observed game 1's final index at boot.
    const meta2 = JSON.parse(ls.store[`civretro:${sid2}:meta`] as string);
    expect(meta2.observed).toEqual(JSON.parse(game1FinalIndex));
    expect(meta2.observed.sessionId).toBe(sid1);
  });

  it("map keys are namespaced per session: two sessions in the same age never overwrite each other, and the v1 civretro:map:{age} key is never written", () => {
    const ls = makeLocalStorage({ "civretro:config": config("runA") });
    const deps1 = makeDeps({ localStorage: ls, now: () => 1700000000000 });
    createRecorder(deps1);
    deps1.engine.trigger("GameStarted");
    const sid1 = newSessionId(deps1);

    ls.store["civretro:config"] = config("runB");
    const deps2 = makeDeps({ localStorage: ls, now: () => 1800000000000 });
    createRecorder(deps2);
    deps2.engine.trigger("GameStarted");
    const sid2 = newSessionId(deps2);

    const key1 = `civretro:${sid1}:map:AGE_ANTIQUITY`;
    const key2 = `civretro:${sid2}:map:AGE_ANTIQUITY`;
    expect(key1).not.toBe(key2);
    expect(JSON.parse(ls.store[key1] as string).sessionId).toBe(sid1);
    expect(JSON.parse(ls.store[key2] as string).sessionId).toBe(sid2);
    expect(ls.store["civretro:map:AGE_ANTIQUITY"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Schema v2: error channel (civretro:errors ring buffer + CIVRETRO:error log)
// ---------------------------------------------------------------------------

describe("schema v2: error channel", () => {
  it("a throwing localStorage.setItem is reported (entry + CIVRETRO:error log) and the recorder keeps working", () => {
    const deps = makeDeps({}, { "civretro:config": config("run1") });
    createRecorder(deps);
    const sid = newSessionId(deps);

    // Fail exactly one write: the turn-1 snapshot.
    const store = deps.localStorage.store;
    let failNext = true;
    (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mockImplementation((k: string, v: string) => {
      if (failNext && k.indexOf(":t:") !== -1) {
        failNext = false;
        throw new Error("disk full");
      }
      store[k] = v;
    });
    deps.engine.trigger("TurnEnd", { turn: 1 });

    const entries = errorEntries(deps.localStorage);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      sid,
      where: `writeJson:civretro:${sid}:t:1`,
      msg: "disk full",
    });
    expect(typeof entries[0].ts).toBe("number");
    expect(logLines(deps, `CIVRETRO:error writeJson:civretro:${sid}:t:1: disk full`)).toHaveLength(1);

    // The failed write did not abort the turn: index advanced and the next turn records fine.
    expect(JSON.parse(store["civretro:index"] as string).totalTurns).toBe(1);
    deps.engine.trigger("TurnEnd", { turn: 2 });
    expect(store[`civretro:${sid}:t:2`]).toBeDefined();
    expect(JSON.parse(store["civretro:index"] as string).totalTurns).toBe(2);
  });

  it("ring buffer caps at 25 entries, dropping the oldest", () => {
    const deps = makeDeps({}, { "civretro:config": config("run1") });
    createRecorder(deps);
    const sid = newSessionId(deps);

    const store = deps.localStorage.store;
    (deps.localStorage.setItem as ReturnType<typeof vi.fn>).mockImplementation((k: string, v: string) => {
      if (k.indexOf(":t:") !== -1) throw new Error("boom");
      store[k] = v;
    });
    for (let t = 1; t <= 26; t++) deps.engine.trigger("TurnEnd", { turn: t });

    const entries = errorEntries(deps.localStorage);
    expect(entries).toHaveLength(25);
    expect(entries[0].where).toBe(`writeJson:civretro:${sid}:t:2`); // t:1 was dropped
    expect(entries[24].where).toBe(`writeJson:civretro:${sid}:t:26`);
    expect(entries.every((e) => e.msg === "boom" && e.sid === sid)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildSnapshot — pure per-turn snapshot builder
// ---------------------------------------------------------------------------

describe("buildSnapshot", () => {
  function baseApi(overrides: Partial<BuildSnapshotApi> = {}): BuildSnapshotApi {
    return {
      Game: {
        turn: 4,
        age: "AGE_ANTIQUITY",
        VictoryManager: { getVictoryProgress: vi.fn(() => 0.5), getVictories: vi.fn(() => []) },
      },
      GameContext: { localPlayerID: 0 },
      Players: makePlayers([0, 1]),
      YieldTypes: {
        YIELD_FOOD: 1,
        YIELD_PRODUCTION: 2,
        YIELD_GOLD: 3,
        YIELD_SCIENCE: 4,
        YIELD_CULTURE: 5,
        YIELD_HAPPINESS: 6,
        YIELD_DIPLOMACY: 7,
      },
      GameplayMap: makeGameplayMap(),
      MapOwnership: { getOwner: vi.fn(() => -1) },
      Locale: { compose: vi.fn((key: string) => "Composed(" + key + ")") },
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
    const Players = {
      getAliveMajorIds: vi.fn(() => {
        throw new Error("boom");
      }),
      get: vi.fn(),
    };
    const snap = buildSnapshot(baseApi({ Players, globalTurn: 3, ageTurn: undefined }));
    expect(snap).toMatchObject({ globalTurn: 3, ageTurn: -1, error: "boom", ts: 1700000000000 });
  });

  it("pins the schema-drift diagnostic: logs (via the optional `log` param) when a player's Techs/Culture object has no known enum accessor", () => {
    const log = vi.fn();
    const players = makePlayers([0], { 0: { Techs: {}, Culture: {} } });
    const snap = buildSnapshot(baseApi({ Players: players, log }));

    const p0 = snap.players[0];
    expect(p0.techs).toBeNull();
    expect(p0.civics).toBeNull();
    expect(log).toHaveBeenCalledWith("CIVRETRO:probe:Techs no enum on p0");
    expect(log).toHaveBeenCalledWith("CIVRETRO:probe:Culture no enum on p0");
  });

  it("legacyScore sums getScore(pathId) over getEnabledLegacyPaths() (live shape: getScore takes a path-id arg)", () => {
    const players = makePlayers([0]);
    const snap = buildSnapshot(baseApi({ Players: players, globalTurn: 1, ageTurn: 1 }));
    expect(snap.players[0].legacyScore).toBe(42); // 20 + 22, per makePlayer's mock
  });

  it("legacyScore falls back to the zero-arg getScore() when getEnabledLegacyPaths is absent or empty", () => {
    const players = makePlayers([0], { 0: { LegacyPaths: { getScore: vi.fn(() => 7) } } });
    const snap = buildSnapshot(baseApi({ Players: players, globalTurn: 1, ageTurn: 1 }));
    expect(snap.players[0].legacyScore).toBe(7);

    const playersEmpty = makePlayers([0], {
      0: { LegacyPaths: { getEnabledLegacyPaths: vi.fn(() => []), getScore: vi.fn(() => 3) } },
    });
    const snapEmpty = buildSnapshot(baseApi({ Players: playersEmpty, globalTurn: 1, ageTurn: 1 }));
    expect(snapEmpty.players[0].legacyScore).toBe(3);
  });

  // -------------------------------------------------------------------------
  // Recorder 2.1.0 — UI-readiness capture gaps (probe-verified additive fields)
  // -------------------------------------------------------------------------

  it("cities[].displayName composes the raw loc-key name via Locale.compose, keeping raw name", () => {
    const snap = buildSnapshot(baseApi());
    const city = snap.players[0].cities[0];
    expect(city.name).toBe("CITY_0");
    expect(city.displayName).toBe("Composed(CITY_0)");
  });

  it("cities[].displayName falls back to the raw name when Locale is absent", () => {
    const snap = buildSnapshot(baseApi({ Locale: undefined }));
    expect(snap.players[0].cities[0].displayName).toBe("CITY_0");
  });

  it("players[].civName/civAdjective compose the loc-key civ strings, keeping raw civType", () => {
    const snap = buildSnapshot(baseApi());
    const p0 = snap.players[0];
    expect(p0.civType).toBe("CIVILIZATION_ROME");
    expect(p0.civName).toBe("Composed(LOC_CIVILIZATION_ROME_FULLNAME)");
    expect(p0.civAdjective).toBe("Composed(LOC_CIVILIZATION_ROME_ADJECTIVE)");
  });

  it("civName falls back to civilizationName when civilizationFullName is absent", () => {
    const players = makePlayers([0], { 0: { civilizationFullName: undefined } });
    const snap = buildSnapshot(baseApi({ Players: players }));
    expect(snap.players[0].civName).toBe("Composed(LOC_CIVILIZATION_ROME_NAME)");
  });

  it("civName/civAdjective are null when the underlying properties are absent", () => {
    const players = makePlayers([0], {
      0: { civilizationFullName: undefined, civilizationName: undefined, civilizationAdjective: undefined },
    });
    const snap = buildSnapshot(baseApi({ Players: players }));
    expect(snap.players[0].civName).toBeNull();
    expect(snap.players[0].civAdjective).toBeNull();
  });

  it("cities[].productionName resolves the current production hash via BuildQueue.getProductionTypeName(hash)", () => {
    const snap = buildSnapshot(baseApi());
    const city = snap.players[0].cities[0];
    expect(city.currentProduction).toBe(12345);
    expect(city.productionName).toBe("TYPE_12345");
  });

  it("cities[].queue projects BuildQueue.getQueue() entries down to {type, orderType, name}", () => {
    const snap = buildSnapshot(baseApi());
    const city = snap.players[0].cities[0];
    expect(city.queue).toEqual([{ type: 12345, orderType: 2, name: "TYPE_12345" }]);
  });

  it("cities[].queue is null when BuildQueue.getQueue is absent", () => {
    const players = makePlayers([0], {
      0: {
        Cities: {
          getCities: vi.fn(() => [
            {
              name: "CITY_0",
              location: { x: 0, y: 0 },
              population: 3,
              isCapital: true,
              isTown: false,
              owner: 0,
              BuildQueue: makeBuildQueue({ getQueue: undefined }),
            },
          ]),
        },
      },
    });
    const snap = buildSnapshot(baseApi({ Players: players }));
    expect(snap.players[0].cities[0].queue).toBeNull();
  });

  it("units[].id carries the stable per-unit identity (u.localId)", () => {
    const snap = buildSnapshot(baseApi());
    expect(snap.players[0].units[0].id).toBe(100000);
    expect(snap.players[1].units[0].id).toBe(100001);
  });

  it("units[].id is null when localId is absent (no fabricated id)", () => {
    const players = makePlayers([0], {
      0: {
        Units: {
          getUnits: vi.fn(() => [
            { typeName: "UNIT_WARRIOR", location: { x: 0, y: 0 }, Health: { damage: 0 }, owner: 0 },
          ]),
        },
      },
    });
    const snap = buildSnapshot(baseApi({ Players: players }));
    expect(snap.players[0].units[0].id).toBeNull();
  });
});
