/**
 * stitch unit tests — pure logic only, no sqlite/fs involved.
 *
 * Mirrors invariants.test.ts: construct in-memory SessionFacts fixtures and
 * assert on the resulting StitchResult. See stitch.ts's header comment for
 * the normative rule spec each of these cases exercises.
 */

import { describe, expect, it } from "vitest";
import { type SessionFacts, stitchSessions } from "./stitch.js";
import { meta, observed } from "./test-utils.js";

// ---------------------------------------------------------------------------
// Real Game.age hashes — must match stitch.ts's AGE_ORDER exactly. Age-
// transition fixtures (observed rule 2a, temporal T1) must use these: the G2
// age-order guard makes an unrecognized hash ineligible, so arbitrary
// placeholder ints like age:1/age:2 no longer exercise a transition.
// load_resume fixtures (2b, T2) only compare ages for equality, so they keep
// using arbitrary placeholders.
// ---------------------------------------------------------------------------
const ANTIQUITY = 2077444219;
const EXPLORATION = -610349106;
const MODERN = 1907737892;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function facts(overrides: Partial<SessionFacts> & { sessionId: string }): SessionFacts {
  return {
    meta: null,
    turnCount: 0,
    firstRecordedGameTurn: null,
    lastRecordedGameTurn: null,
    lastSnapshotTs: null,
    ...overrides,
  };
}

function findGame(result: ReturnType<typeof stitchSessions>, sessionId: string) {
  return result.games.find((g) => g.sessions.some((s) => s.sessionId === sessionId));
}

function edgeFor(result: ReturnType<typeof stitchSessions>, sessionId: string) {
  const game = findGame(result, sessionId);
  return game?.sessions.find((s) => s.sessionId === sessionId)?.edge;
}

// ---------------------------------------------------------------------------
// Rule 1: same_run
// ---------------------------------------------------------------------------

describe("stitchSessions — same_run", () => {
  it("groups a driver game's age-transition sessions sharing one runId into a single game", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", runId: "r1", createdTs: 100, age: 1 }),
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", runId: "r1", createdTs: 200, age: 2 }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([
      { sessionId: "sA", edge: "root" },
      { sessionId: "sB", edge: "same_run" },
    ]);
    expect(result.orphans).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Rule 3: single-session root
// ---------------------------------------------------------------------------

describe("stitchSessions — root", () => {
  it("treats a human single-session game as its own root", () => {
    const s = facts({ sessionId: "s1", meta: meta({ id: "s1", createdTs: 100 }) });

    const result = stitchSessions({ sessions: [s] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([{ sessionId: "s1", edge: "root" }]);
    expect(result.games[0]?.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Rule 2a: age_transition
// ---------------------------------------------------------------------------

describe("stitchSessions — age_transition", () => {
  it("chains a human game across an age boundary via observed", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: ANTIQUITY, observed: null }),
      lastRecordedGameTurn: 40,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 200,
        age: EXPLORATION, // age changed across the reload — one forward AGE_ORDER step
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: ANTIQUITY, totalTurns: 40 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([
      { sessionId: "sA", edge: "root" },
      { sessionId: "sB", edge: "age_transition" },
    ]);
    expect(result.orphans).toEqual([]);
  });

  it("still chains a session whose own runId is unmatched (rule 1 doesn't consume it)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: ANTIQUITY }),
      lastRecordedGameTurn: 10,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        runId: "stray-runid", // present, but shared by no one else
        createdTs: 200,
        age: EXPLORATION,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: ANTIQUITY, totalTurns: 10 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("age_transition");
  });
});

// ---------------------------------------------------------------------------
// Rule 2b: load_resume
// ---------------------------------------------------------------------------

describe("stitchSessions — load_resume", () => {
  it("chains a save-load resume within the parent's recorded turn range", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: 5 }),
      lastRecordedGameTurn: 20,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 300,
        age: 5, // same age — no reload boundary, this is a resume
        startGameTurn: 15,
        observed: observed({ sessionId: "sA", lastAge: 5, totalTurns: 20 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("load_resume");
  });

  it("falls back to observed.totalTurns + 1 when the parent's last recorded turn is unknown", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: 5 }),
      lastRecordedGameTurn: null, // e.g. no snapshots parsed
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 300,
        age: 5,
        startGameTurn: 18,
        observed: observed({ sessionId: "sA", lastAge: 5, totalTurns: 20 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(edgeFor(result, "sB")).toBe("load_resume");
  });
});

// ---------------------------------------------------------------------------
// False-chain guard: a fresh second game must not be miscategorized
// ---------------------------------------------------------------------------

describe("stitchSessions — false-chain guard", () => {
  it("treats a fresh second game (no observed reference) as a new root, not chained", () => {
    const sA = facts({ sessionId: "sA", meta: meta({ id: "sA", createdTs: 100, age: 5 }) });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 5000, age: 5, startGameTurn: 1, observed: null }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "sA")).toBe("root");
    expect(edgeFor(result, "sB")).toBe("root");
  });
});

// ---------------------------------------------------------------------------
// Known limitation: turn <= 2 save/load is indistinguishable from a new game
// ---------------------------------------------------------------------------

describe("stitchSessions — known limitation (turn <= 2 resume)", () => {
  it("classifies as a new root and documents the ambiguity in a warning", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: 5 }),
      lastRecordedGameTurn: 2,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 200,
        age: 5, // same age as the observed predecessor
        startGameTurn: 2, // <= 2 — fails load_resume's ">2" guard
        observed: observed({ sessionId: "sA", lastAge: 5, totalTurns: 2 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "sB")).toBe("root");
    const game = findGame(result, "sB");
    expect(game?.warnings.some((w) => w.includes("known limitation"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Observed names a session that doesn't exist
// ---------------------------------------------------------------------------

describe("stitchSessions — observed names a nonexistent session", () => {
  it("treats the session as a new root and warns", () => {
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 200,
        age: 5,
        startGameTurn: 1,
        observed: observed({ sessionId: "ghost", lastAge: 5, totalTurns: 10 }),
      }),
    });

    const result = stitchSessions({ sessions: [sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("root");
    expect(result.warnings.some((w) => w.includes("ghost") && w.includes("does not exist"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tie-break: two candidates naming the same parent
// ---------------------------------------------------------------------------

describe("stitchSessions — two candidates for one parent", () => {
  it("attaches the earliest-createdTs candidate and orphans the other with a warning", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 100, age: ANTIQUITY }),
      lastRecordedGameTurn: 10,
    });
    const sB1 = facts({
      sessionId: "sB1",
      meta: meta({
        id: "sB1",
        createdTs: 200,
        age: EXPLORATION,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: ANTIQUITY, totalTurns: 10 }),
      }),
    });
    const sB2 = facts({
      sessionId: "sB2",
      meta: meta({
        id: "sB2",
        createdTs: 300, // later — loses the tie
        age: EXPLORATION,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: ANTIQUITY, totalTurns: 10 }),
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB1, sB2] });

    expect(edgeFor(result, "sB1")).toBe("age_transition");
    expect(result.orphans).toEqual(["sB2"]);
    expect(result.warnings.some((w) => w.includes("sB2") && w.includes("tie"))).toBe(true);
    // The winner's game has exactly sA + sB1 — the loser is not in any game.
    expect(findGame(result, "sB2")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Legacy recording: no meta at all
// ---------------------------------------------------------------------------

describe("stitchSessions — no meta (legacy recording)", () => {
  it("treats a session with no meta as a standalone root and warns", () => {
    const s = facts({ sessionId: "slegacy", meta: null, turnCount: 9 });

    const result = stitchSessions({ sessions: [s] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([{ sessionId: "slegacy", edge: "root" }]);
    expect(result.games[0]?.warnings.some((w) => w.includes("legacy"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Temporal fallback rules — observed is key-blind in practice (probe
// 2026-07-11), so real chaining happens via T1/T2. See stitch.ts header.
// ---------------------------------------------------------------------------

describe("stitchSessions — T1 (age_transition, temporal)", () => {
  it("chains a human 2-age game via lastSnapshotTs when observed is unusable", () => {
    const sA = facts({
      sessionId: "sA",
      // observed: null — key-blind reads mean it never names a real session
      meta: meta({ id: "sA", createdTs: 1_000_000, age: ANTIQUITY }),
      lastRecordedGameTurn: 40,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_030_000, // 30s after sA's last snapshot — well inside 5 min
        age: EXPLORATION, // age changed, one forward AGE_ORDER step
        startGameTurn: 1,
        observed: null,
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([
      { sessionId: "sA", edge: "root" },
      { sessionId: "sB", edge: "age_transition_temporal" },
    ]);
    expect(result.orphans).toEqual([]);
  });

  it("does not chain when the gap exceeds the 5-minute window", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 1_000_000, age: ANTIQUITY }),
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_000_000 + 300_001, // 1ms past the window
        age: EXPLORATION,
        startGameTurn: 1,
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "sB")).toBe("root");
  });

  it("picks the latest-lastSnapshotTs parent deterministically and warns when candidates are within 10s", () => {
    const sA1 = facts({
      sessionId: "sA1",
      meta: meta({ id: "sA1", createdTs: 1_000_000, age: ANTIQUITY }),
      lastSnapshotTs: 2_000_000,
    });
    const sA2 = facts({
      sessionId: "sA2",
      meta: meta({ id: "sA2", createdTs: 1_100_000, age: ANTIQUITY }),
      lastSnapshotTs: 2_004_000, // 4s later — the latest, but ambiguous
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 2_030_000, age: EXPLORATION, startGameTurn: 1 }),
    });

    const result = stitchSessions({ sessions: [sA1, sA2, sB] });

    expect(edgeFor(result, "sB")).toBe("age_transition_temporal");
    expect(findGame(result, "sB")).toBe(findGame(result, "sA2")); // latest wins
    expect(result.warnings.some((w) => w.includes("within 10s"))).toBe(true);
  });
});

describe("stitchSessions — T2 (load_resume, temporal)", () => {
  it("chains a save loaded hours later (no recency bound)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 1_000_000, age: 5 }),
      lastRecordedGameTurn: 20,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_000_000 + 6 * 3_600_000, // 6 hours later
        age: 5, // same age
        startGameTurn: 15, // within sA's recorded range + 1
        observed: null,
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("load_resume_temporal");
  });

  it("orphans on an exact lastSnapshotTs tie between two candidates, with a warning", () => {
    const sA1 = facts({
      sessionId: "sA1",
      meta: meta({ id: "sA1", createdTs: 1_000_000, age: 5 }),
      lastRecordedGameTurn: 20,
      lastSnapshotTs: 2_000_000,
    });
    const sA2 = facts({
      sessionId: "sA2",
      meta: meta({ id: "sA2", createdTs: 1_100_000, age: 5 }),
      lastRecordedGameTurn: 20,
      lastSnapshotTs: 2_000_000, // EXACT tie with sA1
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 3_000_000, age: 5, startGameTurn: 15 }),
    });

    const result = stitchSessions({ sessions: [sA1, sA2, sB] });

    expect(result.orphans).toEqual(["sB"]);
    expect(findGame(result, "sB")).toBeUndefined();
    expect(result.warnings.some((w) => w.includes("tie exactly"))).toBe(true);
  });

  it("still treats a fresh same-age game at startGameTurn 1 as a new root (T2 requires >2)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 1_000_000, age: 5 }),
      lastRecordedGameTurn: 20,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 2_030_000, age: 5, startGameTurn: 1 }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "sB")).toBe("root");
  });
});

// ---------------------------------------------------------------------------
// Ownership guards (G1 runId, G2 age-order, G3 lastAge presence) — regression
// fixtures for the three live false-chains observed in the 2026-07-11
// acceptance corpus. See stitch.ts's header OWNERSHIP GUARDS note.
// ---------------------------------------------------------------------------

describe("stitchSessions — ownership guards (live false-chain regressions)", () => {
  it("does not glue game2 onto game1 (own non-null runIds, differ) despite a backward age reading (T1)", () => {
    // Real corpus shape: game1 ends in Modern; game2 starts a fresh Antiquity
    // run under its own runId shortly after — T1's old age-inequality check
    // treated Modern!==Antiquity as "a transition happened" with no regard
    // for direction or for the fact these are two unrelated runs.
    const game1 = facts({
      sessionId: "game1-s1",
      meta: meta({ id: "game1-s1", runId: "runA-game1", createdTs: 1_000_000, age: MODERN }),
      lastRecordedGameTurn: 80,
      lastSnapshotTs: 2_000_000,
    });
    const game2 = facts({
      sessionId: "game2-s1",
      meta: meta({
        id: "game2-s1",
        runId: "runB-game2",
        createdTs: 2_030_000, // 30s after game1's last snapshot — inside the 5 min window
        age: ANTIQUITY, // BACKWARD relative to game1's Modern — not a valid forward step either
        startGameTurn: 1,
      }),
    });

    const result = stitchSessions({ sessions: [game1, game2] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "game1-s1")).toBe("root");
    expect(edgeFor(result, "game2-s1")).toBe("root");
  });

  it("does not glue game4 onto game3 the same way (own non-null runIds, differ, backward age)", () => {
    const game3 = facts({
      sessionId: "game3-s1",
      meta: meta({ id: "game3-s1", runId: "runC-game3", createdTs: 5_000_000, age: MODERN }),
      lastRecordedGameTurn: 60,
      lastSnapshotTs: 6_000_000,
    });
    const game4 = facts({
      sessionId: "game4-s1",
      meta: meta({
        id: "game4-s1",
        runId: "runD-game4",
        createdTs: 6_010_000,
        age: ANTIQUITY,
        startGameTurn: 1,
      }),
    });

    const result = stitchSessions({ sessions: [game3, game4] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "game3-s1")).toBe("root");
    expect(edgeFor(result, "game4-s1")).toBe("root");
  });

  it("G1 alone blocks an otherwise-valid forward age transition when runIds differ (T1)", () => {
    // Isolates the runId guard from the age-order guard: the age step here
    // IS a legitimate forward AGE_ORDER step, so only G1 stands between this
    // and a false attachment.
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", runId: "runX", createdTs: 1_000_000, age: ANTIQUITY }),
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", runId: "runY", createdTs: 2_030_000, age: EXPLORATION, startGameTurn: 1 }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "sB")).toBe("root");
  });

  it("does not glue a human game onto driver game5 via observed when lastAge is absent (heartbeat-shaped observed), even though the actual ages match", () => {
    // Real corpus shape: meta.observed was a heartbeat-shaped object
    // {sessionId, globalTurn, ts} — sessionId happened to name a real prior
    // session (game5), but lastAge was simply absent. The old code read
    // `S.age !== observed.lastAge` as `S.age !== null`, which is spuriously
    // true, so a same-age human game got misclassified as an age transition.
    const game5 = facts({
      sessionId: "game5-driver",
      meta: meta({ id: "game5-driver", runId: "run-game5", createdTs: 1_000_000, age: MODERN }),
      lastRecordedGameTurn: 30,
    });
    const humanGame = facts({
      sessionId: "human-s1",
      meta: meta({
        id: "human-s1",
        createdTs: 2_000_000,
        age: MODERN, // SAME actual age as game5 — no real transition occurred
        startGameTurn: 1,
        // heartbeat-shaped observed: sessionId present, lastAge absent (null
        // — see toObservedIndex in validate.ts, which preserves the absence).
        observed: observed({ sessionId: "game5-driver", lastAge: null, totalTurns: null }),
      }),
    });

    const result = stitchSessions({ sessions: [game5, humanGame] });

    expect(result.games).toHaveLength(2);
    expect(edgeFor(result, "game5-driver")).toBe("root");
    expect(edgeFor(result, "human-s1")).toBe("root");
  });
});

// ---------------------------------------------------------------------------
// Correct chains that must keep working after the ownership guards above
// (regression coverage using real AGE_ORDER hashes where a transition is
// claimed, per the acceptance corpus's "must still work" list).
// ---------------------------------------------------------------------------

describe("stitchSessions — correct chains still fire after ownership guards", () => {
  it("same_run: a driver multi-age game with a shared runId still chains (unaffected by G1-G3)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", runId: "run-shared", createdTs: 100, age: ANTIQUITY }),
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", runId: "run-shared", createdTs: 200, age: EXPLORATION }),
    });
    const sC = facts({
      sessionId: "sC",
      meta: meta({ id: "sC", runId: "run-shared", createdTs: 300, age: MODERN }),
    });

    const result = stitchSessions({ sessions: [sA, sB, sC] });

    expect(result.games).toHaveLength(1);
    expect(result.games[0]?.sessions).toEqual([
      { sessionId: "sA", edge: "root" },
      { sessionId: "sB", edge: "same_run" },
      { sessionId: "sC", edge: "same_run" },
    ]);
  });

  it("age_transition_temporal: a real forward age transition with null runIds on both sides still chains (T1)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 1_000_000, age: EXPLORATION }), // runId: null (default)
      lastRecordedGameTurn: 50,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 2_030_000, age: MODERN, startGameTurn: 1 }), // runId: null (default)
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("age_transition_temporal");
  });

  it("load_resume_temporal: a human save/load pair still chains (startGameTurn 14 -> 13-turn parent)", () => {
    const sA = facts({
      sessionId: "sA",
      meta: meta({ id: "sA", createdTs: 1_000_000, age: MODERN }),
      lastRecordedGameTurn: 13,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_000_000 + 3_600_000, // an hour later — load, not a live reload
        age: MODERN, // same age — a resume, not a transition
        startGameTurn: 14,
      }),
    });

    const result = stitchSessions({ sessions: [sA, sB] });

    expect(result.games).toHaveLength(1);
    expect(edgeFor(result, "sB")).toBe("load_resume_temporal");
  });
});
