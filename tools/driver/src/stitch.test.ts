/**
 * stitch unit tests — pure logic only, no sqlite/fs involved.
 *
 * Mirrors invariants.test.ts: construct in-memory SessionFacts fixtures and
 * assert on the resulting StitchResult. See stitch.ts's header comment for
 * the normative rule spec each of these cases exercises.
 */

import { describe, expect, it } from "vitest";
import { type ObservedIndex, type SessionFacts, type SessionMetaV2, stitchSessions } from "./stitch.js";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function meta(overrides: Partial<SessionMetaV2> & { id: string }): SessionMetaV2 {
  return {
    v: 2,
    recorder: "2.0.0",
    runId: null,
    createdTs: 0,
    age: 1,
    startGameTurn: 1,
    localPlayerId: 0,
    isMP: false,
    observed: null,
    ...overrides,
  };
}

function observed(overrides: Partial<ObservedIndex> = {}): ObservedIndex {
  return { sessionId: null, lastAge: null, totalTurns: null, ...overrides };
}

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
      meta: meta({ id: "sA", createdTs: 100, age: 1, observed: null }),
      lastRecordedGameTurn: 40,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 200,
        age: 2, // age changed across the reload
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: 1, totalTurns: 40 }),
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
      meta: meta({ id: "sA", createdTs: 100, age: 1 }),
      lastRecordedGameTurn: 10,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        runId: "stray-runid", // present, but shared by no one else
        createdTs: 200,
        age: 2,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: 1, totalTurns: 10 }),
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
      meta: meta({ id: "sA", createdTs: 100, age: 1 }),
      lastRecordedGameTurn: 10,
    });
    const sB1 = facts({
      sessionId: "sB1",
      meta: meta({
        id: "sB1",
        createdTs: 200,
        age: 2,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: 1, totalTurns: 10 }),
      }),
    });
    const sB2 = facts({
      sessionId: "sB2",
      meta: meta({
        id: "sB2",
        createdTs: 300, // later — loses the tie
        age: 2,
        startGameTurn: 1,
        observed: observed({ sessionId: "sA", lastAge: 1, totalTurns: 10 }),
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
      meta: meta({ id: "sA", createdTs: 1_000_000, age: 1 }),
      lastRecordedGameTurn: 40,
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_030_000, // 30s after sA's last snapshot — well inside 5 min
        age: 2, // age changed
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
      meta: meta({ id: "sA", createdTs: 1_000_000, age: 1 }),
      lastSnapshotTs: 2_000_000,
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({
        id: "sB",
        createdTs: 2_000_000 + 300_001, // 1ms past the window
        age: 2,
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
      meta: meta({ id: "sA1", createdTs: 1_000_000, age: 1 }),
      lastSnapshotTs: 2_000_000,
    });
    const sA2 = facts({
      sessionId: "sA2",
      meta: meta({ id: "sA2", createdTs: 1_100_000, age: 1 }),
      lastSnapshotTs: 2_004_000, // 4s later — the latest, but ambiguous
    });
    const sB = facts({
      sessionId: "sB",
      meta: meta({ id: "sB", createdTs: 2_030_000, age: 2, startGameTurn: 1 }),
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
