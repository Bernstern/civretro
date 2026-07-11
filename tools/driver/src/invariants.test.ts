/**
 * invariants unit tests — pure logic only, no sqlite/fs mocking.
 *
 * Mirrors doctor.test.ts: construct in-memory ValidationInput fixtures and
 * assert on the resulting Check[] + the exit code summarize() folds them to.
 * Live I/O (sqlite reads, manifest-dir reads) is exercised by `npm run
 * validate`, not mocked here.
 */

import { describe, it, expect } from "vitest";
import { summarize } from "./doctor.js";
import { checkInvariants, type DiscoveredSession, type TurnKey, type ValidationInput } from "./invariants.js";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function turns(ns: number[]): TurnKey[] {
  return ns.map((n) => ({ n, ok: true }));
}

function session(sessionId: string, ns: number[]): DiscoveredSession {
  return { sessionId, turns: turns(ns) };
}

// A minimal, fully-consistent DB: one session, index describes it, session
// meta matches, a map key exists.
function happyPathInput(): ValidationInput {
  return {
    index: { kind: "ok", value: { sessionId: "sabc123", latest: 3, totalTurns: 3 } },
    sessionMeta: {
      kind: "ok",
      value: {
        id: "sabc123",
        runId: "r1",
        startTurn: 1,
        age: 12345,
        ts: 1000,
        localPlayerId: 0,
        isMP: false,
      },
    },
    sessions: [session("sabc123", [1, 2, 3])],
    mapKeys: ["civretro:map:12345"],
    manifests: [],
    hasAnyCivretroKeys: true,
  };
}

function findCheck(checks: ReturnType<typeof checkInvariants>, namePart: string) {
  return checks.find((c) => c.name.includes(namePart));
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("checkInvariants — happy path", () => {
  it("reports ok across the board and exits 0", () => {
    const checks = checkInvariants(happyPathInput());
    expect(checks.every((c) => c.status === "ok")).toBe(true);
    expect(summarize(checks).exitCode).toBe(0);
  });

  it("finds the index, session meta, turn continuity, totals and map checks", () => {
    const checks = checkInvariants(happyPathInput());
    expect(findCheck(checks, "civretro:index")?.status).toBe("ok");
    expect(findCheck(checks, "civretro:session")?.status).toBe("ok");
    expect(findCheck(checks, "turn continuity")?.status).toBe("ok");
    expect(findCheck(checks, "snapshot parse")?.status).toBe("ok");
    expect(findCheck(checks, "index totals")?.status).toBe("ok");
    expect(findCheck(checks, "map snapshot")?.status).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// Empty DB — a valid, wiped state
// ---------------------------------------------------------------------------

describe("checkInvariants — empty DB", () => {
  it("reports ok/'nothing recorded' and exits 0 when no civretro keys exist", () => {
    const input: ValidationInput = {
      index: { kind: "missing" },
      sessionMeta: { kind: "missing" },
      sessions: [],
      mapKeys: [],
      manifests: [],
      hasAnyCivretroKeys: false,
    };
    const checks = checkInvariants(input);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: "recorded data", status: "ok" });
    expect(summarize(checks).exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Turn continuity: gaps
// ---------------------------------------------------------------------------

describe("checkInvariants — gap in turns", () => {
  it("fails turn continuity when a turn is missing from the middle of the range", () => {
    const input = happyPathInput();
    input.index = { kind: "ok", value: { sessionId: "sabc123", latest: 4, totalTurns: 4 } };
    input.sessions = [session("sabc123", [1, 2, 4])]; // 3 is missing

    const checks = checkInvariants(input);
    const continuity = findCheck(checks, "turn continuity");
    expect(continuity?.status).toBe("fail");
    expect(continuity?.detail).toContain("missing: 3");
    expect(summarize(checks).exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Turn continuity: extras beyond latest
// ---------------------------------------------------------------------------

describe("checkInvariants — extra key beyond latest", () => {
  it("fails turn continuity when a key exists past index.latest", () => {
    const input = happyPathInput();
    input.index = { kind: "ok", value: { sessionId: "sabc123", latest: 3, totalTurns: 3 } };
    input.sessions = [session("sabc123", [1, 2, 3, 4])]; // 4 is unexpected

    const checks = checkInvariants(input);
    const continuity = findCheck(checks, "turn continuity");
    expect(continuity?.status).toBe("fail");
    expect(continuity?.detail).toContain("unexpected beyond latest: 4");
    expect(summarize(checks).exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Unparseable snapshot
// ---------------------------------------------------------------------------

describe("checkInvariants — unparseable snapshot", () => {
  it("fails the snapshot-parse check and lists the offending turn", () => {
    const input = happyPathInput();
    input.sessions = [
      {
        sessionId: "sabc123",
        turns: [{ n: 1, ok: true }, { n: 2, ok: false }, { n: 3, ok: true }],
      },
    ];

    const checks = checkInvariants(input);
    const parseCheck = findCheck(checks, "snapshot parse");
    expect(parseCheck?.status).toBe("fail");
    expect(parseCheck?.detail).toContain("1 unparseable");
    expect(parseCheck?.detail).toContain("2");
    expect(summarize(checks).exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// totalTurns / latest mismatch
// ---------------------------------------------------------------------------

describe("checkInvariants — totalTurns/latest mismatch", () => {
  it("fails index totals when totalTurns disagrees with latest", () => {
    const input = happyPathInput();
    input.index = { kind: "ok", value: { sessionId: "sabc123", latest: 3, totalTurns: 5 } };

    const checks = checkInvariants(input);
    const totals = findCheck(checks, "index totals");
    expect(totals?.status).toBe("fail");
    expect(summarize(checks).exitCode).toBe(1);
  });

  it("fails index totals when latest disagrees with the highest key present", () => {
    const input = happyPathInput();
    input.index = { kind: "ok", value: { sessionId: "sabc123", latest: 5, totalTurns: 5 } };
    // sessions still only have turns 1..3, so latest=5 doesn't match maxN=3.
    // (also produces a gap failure — both are legitimate findings.)

    const checks = checkInvariants(input);
    const totals = findCheck(checks, "index totals");
    expect(totals?.status).toBe("fail");
    expect(summarize(checks).exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Malformed index
// ---------------------------------------------------------------------------

describe("checkInvariants — malformed index", () => {
  it("fails when civretro:index is missing", () => {
    const input = happyPathInput();
    input.index = { kind: "missing" };
    const checks = checkInvariants(input);
    expect(findCheck(checks, "civretro:index")?.status).toBe("fail");
    expect(summarize(checks).exitCode).toBe(1);
  });

  it("fails when civretro:index is unparseable", () => {
    const input = happyPathInput();
    input.index = { kind: "invalid" };
    const checks = checkInvariants(input);
    expect(findCheck(checks, "civretro:index")?.status).toBe("fail");
  });

  it("fails when civretro:index is missing required fields", () => {
    const input = happyPathInput();
    input.index = { kind: "ok", value: { sessionId: "sabc123" } };
    const checks = checkInvariants(input);
    expect(findCheck(checks, "civretro:index")?.status).toBe("fail");
  });
});

// ---------------------------------------------------------------------------
// Session meta: older session, no hard fail
// ---------------------------------------------------------------------------

describe("checkInvariants — session meta describes only the newest session", () => {
  it("warns (not fails) about an older session civretro:session doesn't describe", () => {
    const input = happyPathInput();
    // Two sessions in the DB; civretro:session still describes only "snew".
    input.index = { kind: "ok", value: { sessionId: "snew", latest: 2, totalTurns: 2 } };
    input.sessionMeta = {
      kind: "ok",
      value: {
        id: "snew",
        runId: "r2",
        startTurn: 1,
        age: 1,
        ts: 1,
        localPlayerId: 0,
        isMP: false,
      },
    };
    input.sessions = [session("sold", [1, 2, 3]), session("snew", [1, 2])];

    const checks = checkInvariants(input);
    const oldNote = findCheck(checks, "session meta — sold");
    expect(oldNote?.status).toBe("warn");
    // The older session's own turn continuity is still fully checked and ok.
    const oldContinuity = checks.find((c) => c.name === "turn continuity — sold");
    expect(oldContinuity?.status).toBe("ok");
    expect(summarize(checks).exitCode).toBe(0);
  });

  it("warns rather than fails when civretro:session is entirely missing", () => {
    const input = happyPathInput();
    input.sessionMeta = { kind: "missing" };
    const checks = checkInvariants(input);
    expect(findCheck(checks, "civretro:session")?.status).toBe("warn");
    expect(summarize(checks).exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Manifest checks
// ---------------------------------------------------------------------------

describe("checkInvariants — manifest range mismatch", () => {
  it("fails when manifest totalTurns disagrees with the last session's globalEnd", () => {
    const input = happyPathInput();
    input.manifests = [
      {
        fileName: "run1.json",
        result: {
          kind: "ok",
          value: {
            runId: "run1",
            totalTurns: 10,
            sessions: [{ sessionId: "sabc123", globalStart: 1, globalEnd: 3 }],
          },
        },
      },
    ];

    const checks = checkInvariants(input);
    const manifestCheck = findCheck(checks, "manifest run1.json");
    expect(manifestCheck?.status).toBe("fail");
    expect(manifestCheck?.detail).toContain("totalTurns=10");
    expect(summarize(checks).exitCode).toBe(1);
  });

  it("fails when session ranges within a manifest are non-contiguous", () => {
    const input = happyPathInput();
    input.sessions = [session("s1", [1, 2, 3]), session("s2", [1, 2])];
    input.manifests = [
      {
        fileName: "run2.json",
        result: {
          kind: "ok",
          value: {
            runId: "run2",
            totalTurns: 5,
            sessions: [
              { sessionId: "s1", globalStart: 1, globalEnd: 3 },
              { sessionId: "s2", globalStart: 5, globalEnd: 5 }, // gap: should start at 4
            ],
          },
        },
      },
    ];

    const checks = checkInvariants(input);
    const manifestCheck = checks.find((c) => c.name === "manifest run2.json");
    expect(manifestCheck?.status).toBe("fail");
    expect(manifestCheck?.detail).toContain("non-contiguous");
  });
});

describe("checkInvariants — manifest referencing a missing session", () => {
  it("warns when a manifest session has no matching turn keys in the DB", () => {
    const input = happyPathInput();
    input.manifests = [
      {
        fileName: "run3.json",
        result: {
          kind: "ok",
          value: {
            runId: "run3",
            totalTurns: 3,
            sessions: [{ sessionId: "swiped", globalStart: 1, globalEnd: 3 }],
          },
        },
      },
    ];

    const checks = checkInvariants(input);
    const orphanCheck = checks.find((c) => c.name === "manifest run3.json: session swiped");
    expect(orphanCheck?.status).toBe("warn");
    expect(orphanCheck?.detail).toContain("wiped");
    // Orphaned-manifest reference is a warning, not a failure.
    expect(summarize(checks).exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// --session filter
// ---------------------------------------------------------------------------

describe("checkInvariants — onlySessionId filter", () => {
  it("only reports on the requested session", () => {
    const input = happyPathInput();
    input.sessions = [session("sabc123", [1, 2, 3]), session("sother", [1, 2, 3, 4])]; // sother would fail if checked, but latest is only for sabc123's index
    const checks = checkInvariants(input, { onlySessionId: "sabc123" });
    expect(checks.some((c) => c.name.includes("sother"))).toBe(false);
    expect(findCheck(checks, "turn continuity — sabc123")?.status).toBe("ok");
  });

  it("fails with a clear message when the requested session doesn't exist", () => {
    const input = happyPathInput();
    const checks = checkInvariants(input, { onlySessionId: "sdoesnotexist" });
    const notFound = findCheck(checks, "session sdoesnotexist");
    expect(notFound?.status).toBe("fail");
    expect(summarize(checks).exitCode).toBe(1);
  });
});
