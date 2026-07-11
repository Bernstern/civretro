// stitch.ts — pure deterministic game stitcher. No I/O: every input here is
// plain data already extracted by validate.ts (from sqlite session metas and
// per-session turn snapshots) and handed in as-is. Kept side-effect-free so
// every case can be covered by in-memory fixtures in stitch.test.ts, the same
// way invariants.ts's checkInvariants is pure and separately testable.
//
// Problem: the recorder writes one session per (game, age-context). A single
// human/driver "game" can span several sessions — an age transition reloads
// the Gameface UI context and starts a fresh session; a save/load resume
// starts a fresh session too. This module groups the sessions recorded in the
// DB back into the games that produced them.
//
// -----------------------------------------------------------------------
// NORMATIVE SPEC — schema v2 stitching rules, applied in this exact order
// -----------------------------------------------------------------------
// A session's schema-v2 meta (civretro:{sessionId}:meta) carries:
//   runId       — set by the driver for an automated run; null for a human game.
//   createdTs   — wall-clock time the session was created.
//   age         — this session's Game.age hash.
//   startGameTurn — Game.turn (in-age turn counter) when this session started.
//   observed    — the raw civretro:index value as seen when this session
//                 booted, or null. May describe a PREVIOUS session — even one
//                 from a previous game — because of a Gameface flush race.
//                 This is the primary signal for stitching sessions that have
//                 no shared runId (human games, or a runId the driver failed
//                 to propagate).
//
// 1. same_run: sessions sharing a non-null runId form one game, ordered by
//    createdTs. The first (earliest createdTs) is that game's "root" session;
//    every other session in the group is tagged "same_run". A session whose
//    runId is non-null but shared by no other session ("unmatched") is NOT
//    finalized here — it remains a candidate for rule 2, since observed may
//    reveal it's actually a continuation of an earlier, separate game.
//
// 2. For a remaining session S (null runId, or an "unmatched" runId) whose
//    observed names an existing session P (observed.sessionId === P.id),
//    attach S to P's game — UNLESS P already has an attached child via this
//    rule, in which case the first-by-createdTs claimant wins and every other
//    S naming P becomes an orphan (with a warning). Candidates are resolved
//    in ascending createdTs order, which is exactly the tie-break order, so a
//    single left-to-right pass is suffient. Two sub-cases, checked in order:
//
//    a. age_transition: S.age !== observed.lastAge (the age changed across
//       the context reload) AND S.startGameTurn <= 3.
//    b. load_resume: S.age === observed.lastAge AND S.startGameTurn > 2 AND
//       S.startGameTurn <= (P's last recorded Game.turn + 1) — when P's last
//       game-turn is known from its own snapshots — falling back to
//       observed.totalTurns + 1 when it is not.
//
//    A session whose observed names a P that doesn't exist in this dataset,
//    or that matches neither (a) nor (b), falls through to rule 3.
//
// 3. Everything else: root of a brand-new game.
//
// A session with no v2 meta at all (a legacy, pre-v2 recording) can't
// participate in any of the above — it is reported as its own standalone
// root, with a warning.
//
// KNOWN LIMITATION (documented, not fixed): a save made at game turn <= 2,
// then loaded, looks identical to a fresh game start by these signals (same
// age as observed, startGameTurn <= 2 fails load_resume's ">2" guard) — it is
// classified as a new root. This is called out with a warning wherever
// detected, rather than silently misclassified.

// ---------------------------------------------------------------------------
// Input model — assembled by validate.ts from sqlite session metas + turns.
// ---------------------------------------------------------------------------

// The raw civretro:index value as observed at a session's boot, trimmed to
// just the fields the stitching rules need.
export interface ObservedIndex {
  sessionId: string | null;
  lastAge: number | null;
  totalTurns: number | null;
}

export interface SessionMetaV2 {
  v: number;
  recorder: string;
  id: string;
  runId: string | null;
  createdTs: number;
  age: number;
  startGameTurn: number;
  localPlayerId: number;
  isMP: boolean;
  observed: ObservedIndex | null;
}

export interface SessionFacts {
  sessionId: string;
  // null ⇒ no civretro:{sessionId}:meta found for this session (a legacy,
  // pre-v2 recording, or a v2 recorder that hasn't flushed it yet).
  meta: SessionMetaV2 | null;
  turnCount: number;
  // The in-age turn number (Game.turn proxy) of this session's first/last
  // recorded snapshot, when at least one snapshot parses. null when no
  // snapshot was recorded, or none carried a recognizable turn field.
  firstRecordedGameTurn: number | null;
  lastRecordedGameTurn: number | null;
}

export interface StitchInput {
  sessions: SessionFacts[];
}

// ---------------------------------------------------------------------------
// Output model
// ---------------------------------------------------------------------------

export type StitchEdge = "root" | "age_transition" | "load_resume" | "same_run";

export interface StitchedSession {
  sessionId: string;
  edge: StitchEdge;
}

export interface StitchedGame {
  sessions: StitchedSession[];
  warnings: string[];
}

export interface StitchResult {
  games: StitchedGame[];
  // Sessions that lost a rule-2 tie for a parent — recorded, but not placed
  // in any game. See rule 2's tie-break note above.
  orphans: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

function byCreatedTs(a: SessionFacts, b: SessionFacts): number {
  const aTs = a.meta === null ? 0 : a.meta.createdTs;
  const bTs = b.meta === null ? 0 : b.meta.createdTs;
  return aTs - bTs;
}

export function stitchSessions(input: StitchInput): StitchResult {
  const warnings: string[] = [];
  const orphans: string[] = [];
  const games: StitchedGame[] = [];
  const gameIndexOf = new Map<string, number>();
  const bySessionId = new Map(input.sessions.map((s) => [s.sessionId, s]));
  // Parents that already have a rule-2 child attached — enforces the
  // first-by-createdTs-wins tie-break.
  const claimedParents = new Set<string>();

  // A warning attached to a single new root game is also surfaced at the
  // top level, so callers that just want "everything worth a second look"
  // don't have to walk every game's own warnings array.
  function newGame(sessionId: string, edge: StitchEdge, warning: string | null): void {
    const gameWarnings = warning === null ? [] : [warning];
    if (warning !== null) warnings.push(warning);
    const gi = games.length;
    games.push({ sessions: [{ sessionId, edge }], warnings: gameWarnings });
    gameIndexOf.set(sessionId, gi);
  }

  // ---- Sessions with no meta at all: standalone root, own warning. --------
  const withMeta: SessionFacts[] = [];
  for (const s of input.sessions) {
    if (s.meta === null) {
      newGame(s.sessionId, "root", `session ${s.sessionId}: no meta found — legacy recording, treated as standalone root`);
    } else {
      withMeta.push(s);
    }
  }

  // ---- Rule 1: group by non-null runId. ------------------------------------
  const runGroups = new Map<string, SessionFacts[]>();
  const candidates: SessionFacts[] = []; // null-runId or unmatched-runId, eligible for rule 2
  for (const s of withMeta) {
    const meta = s.meta;
    if (meta === null) continue; // unreachable — withMeta only holds meta!=null
    const runId = meta.runId;
    if (runId === null) {
      candidates.push(s);
      continue;
    }
    const existing = runGroups.get(runId);
    if (existing) existing.push(s);
    else runGroups.set(runId, [s]);
  }
  for (const group of runGroups.values()) {
    if (group.length < 2) {
      // Unmatched non-null runId — still a rule-2 candidate.
      for (const s of group) candidates.push(s);
      continue;
    }
    const sorted = [...group].sort(byCreatedTs);
    const gi = games.length;
    const sessions: StitchedSession[] = sorted.map((s, i) => ({
      sessionId: s.sessionId,
      edge: i === 0 ? "root" : "same_run",
    }));
    games.push({ sessions, warnings: [] });
    for (const s of sorted) gameIndexOf.set(s.sessionId, gi);
  }

  // ---- Rule 2: observed-based chaining, processed oldest-first so a
  // parent's own placement is always resolved before its children look it up
  // (observed always names something created before the observing session). --
  const ordered = [...candidates].sort(byCreatedTs);

  function attach(s: SessionFacts, parentId: string, edge: StitchEdge): void {
    if (claimedParents.has(parentId)) {
      orphans.push(s.sessionId);
      warnings.push(
        `session ${s.sessionId}: observed session ${parentId} already has an attached child — lost the tie (first-by-createdTs wins), orphaned`,
      );
      return;
    }
    const gi = gameIndexOf.get(parentId);
    if (gi === undefined) {
      // Parent hasn't been placed (shouldn't happen given createdTs
      // ordering, but fall back to a safe root rather than dropping data).
      warnings.push(`session ${s.sessionId}: observed session ${parentId} could not be resolved — treated as new root`);
      newGame(s.sessionId, "root", null);
      return;
    }
    const game = games[gi];
    if (game === undefined) return; // unreachable — gi came from gameIndexOf
    game.sessions.push({ sessionId: s.sessionId, edge });
    gameIndexOf.set(s.sessionId, gi);
    claimedParents.add(parentId);
  }

  for (const s of ordered) {
    const meta = s.meta;
    if (meta === null) continue; // unreachable — candidates only holds meta!=null

    const observed = meta.observed;
    if (observed === null || observed.sessionId === null) {
      newGame(s.sessionId, "root", null);
      continue;
    }

    const parentId = observed.sessionId;
    const parent = bySessionId.get(parentId);
    if (parent === undefined) {
      newGame(
        s.sessionId,
        "root",
        `session ${s.sessionId}: observed names session ${parentId}, which does not exist in this dataset — treated as new root`,
      );
      continue;
    }

    const ageChanged = meta.age !== observed.lastAge;
    const isAgeTransition = ageChanged && meta.startGameTurn <= 3;

    const upperBound =
      parent.lastRecordedGameTurn !== null
        ? parent.lastRecordedGameTurn + 1
        : observed.totalTurns !== null
          ? observed.totalTurns + 1
          : null;
    const isLoadResume = !ageChanged && meta.startGameTurn > 2 && upperBound !== null && meta.startGameTurn <= upperBound;

    if (isAgeTransition) {
      attach(s, parentId, "age_transition");
    } else if (isLoadResume) {
      attach(s, parentId, "load_resume");
    } else if (!ageChanged && meta.startGameTurn <= 2) {
      // Known limitation — see header comment.
      newGame(
        s.sessionId,
        "root",
        `session ${s.sessionId}: same age as observed session ${parentId} and startGameTurn <= 2 — indistinguishable from a fresh game (known limitation), treated as new root`,
      );
    } else if (!ageChanged && meta.startGameTurn > 2 && upperBound === null) {
      newGame(
        s.sessionId,
        "root",
        `session ${s.sessionId}: observed session ${parentId} has no known last turn — cannot evaluate load_resume bound, treated as new root`,
      );
    } else {
      newGame(s.sessionId, "root", null);
    }
  }

  return { games, orphans, warnings };
}
