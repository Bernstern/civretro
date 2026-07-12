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
//    or that matches neither (a) nor (b), falls through to the temporal
//    rules below.
//
//    IN-PRACTICE NOTE (probe-verified live, 2026-07-11, twice): Coherent
//    Gameface's localStorage.getItem is KEY-BLIND — it returns the value of
//    the alphabetically-first key present in the context's cache, for ANY
//    requested key (a probe key civretro:aaa-probe was returned for every
//    read; after its removal every read returned civretro:config again).
//    Consequence: meta.observed can NEVER contain a real predecessor index —
//    in driver games it deterministically contains the civretro:config
//    object (config sorts first); in human games it is likely null or a
//    stale config read. The observed rules above are kept for schema honesty
//    (the observed.sessionId shape-check means they simply never fire on
//    real data); the temporal rules below do the chaining they cannot.
//
// T. Temporal fallback rules — applied after same_run and the observed
//    rules, before root, for each still-unattached session S (processed
//    first-by-createdTs, same as rule 2). Both require a candidate parent P
//    to carry v2 meta (for its age) and a known lastSnapshotTs (the `ts`
//    field of P's highest-N snapshot), and a parent may acquire at most one
//    child across ALL attachment rules (2 and T alike).
//
//    T1 (age_transition, temporal): candidate P = the session with the
//       greatest lastSnapshotTs such that P.lastSnapshotTs < S.createdTs
//       AND (S.createdTs - P.lastSnapshotTs) <= 300000 (5 min) AND
//       P.age !== S.age AND S.startGameTurn <= 3 AND P has no attached
//       child yet → attach S to P's game, edge "age_transition_temporal".
//       Ambiguity: if another candidate's lastSnapshotTs is within 10s of
//       the winner's, a warning is emitted (attachment still goes to the
//       latest — deterministic).
//
//    T2 (load_resume, temporal): candidate set = sessions P with
//       P.age === S.age AND S.startGameTurn > 2 AND
//       S.startGameTurn <= P.lastRecordedGameTurn + 1 AND
//       P.lastSnapshotTs < S.createdTs AND P has no attached child. No
//       recency bound (a save can be loaded much later). Pick the P with
//       the greatest lastSnapshotTs; if the top two candidates tie EXACTLY,
//       attach to neither (S becomes an orphan, with a warning). Edge
//       "load_resume_temporal".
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
  // The `ts` field of this session's highest-N snapshot — the wall-clock time
  // of its last recorded turn. Drives the temporal fallback rules (T1/T2).
  lastSnapshotTs: number | null;
}

export interface StitchInput {
  sessions: SessionFacts[];
}

// ---------------------------------------------------------------------------
// Output model
// ---------------------------------------------------------------------------

export type StitchEdge =
  | "root"
  | "age_transition"
  | "load_resume"
  | "same_run"
  | "age_transition_temporal"
  | "load_resume_temporal";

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
      newGame(
        s.sessionId,
        "root",
        `session ${s.sessionId}: no meta found — legacy recording, treated as standalone root`,
      );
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

  // ---- Temporal fallback rules (T1/T2) — see header spec. ------------------

  const TEMPORAL_AGE_WINDOW_MS = 300_000; // T1: 5 min max gap across an age reload
  const TEMPORAL_AMBIGUITY_MS = 10_000; // T1: warn when candidates are this close

  interface TemporalCandidate {
    p: SessionFacts;
    ts: number; // p.lastSnapshotTs, non-null by construction
  }

  // Shared candidate scan: unclaimed sessions with v2 meta and a known
  // lastSnapshotTs strictly before S's creation, sorted latest-first (with a
  // sessionId tiebreak so exact-tie ordering is still deterministic).
  function temporalCandidates(
    s: SessionFacts,
    meta: SessionMetaV2,
    accept: (p: SessionFacts, pMeta: SessionMetaV2) => boolean,
  ): TemporalCandidate[] {
    const out: TemporalCandidate[] = [];
    for (const p of input.sessions) {
      if (p.sessionId === s.sessionId) continue;
      if (claimedParents.has(p.sessionId)) continue;
      const pMeta = p.meta;
      if (pMeta === null) continue;
      if (p.lastSnapshotTs === null) continue;
      if (p.lastSnapshotTs >= meta.createdTs) continue;
      if (!accept(p, pMeta)) continue;
      out.push({ p, ts: p.lastSnapshotTs });
    }
    out.sort((a, b) => b.ts - a.ts || a.p.sessionId.localeCompare(b.p.sessionId));
    return out;
  }

  // T1: temporal age transition — see header spec.
  function tryTemporalAgeTransition(s: SessionFacts, meta: SessionMetaV2): boolean {
    if (meta.startGameTurn > 3) return false;
    const cands = temporalCandidates(s, meta, (_p, pMeta) => pMeta.age !== meta.age).filter(
      (c) => meta.createdTs - c.ts <= TEMPORAL_AGE_WINDOW_MS,
    );
    const best = cands[0];
    if (best === undefined) return false;
    const runnerUp = cands[1];
    if (runnerUp !== undefined && best.ts - runnerUp.ts <= TEMPORAL_AMBIGUITY_MS) {
      warnings.push(
        `session ${s.sessionId}: multiple temporal age-transition candidates within 10s ` +
          `(${best.p.sessionId} @ ${best.ts}, ${runnerUp.p.sessionId} @ ${runnerUp.ts}) — attached to the latest (${best.p.sessionId})`,
      );
    }
    attach(s, best.p.sessionId, "age_transition_temporal");
    return true;
  }

  // T2: temporal load resume — see header spec. Returns true when S was
  // handled (attached OR deliberately orphaned on an exact tie).
  function tryTemporalLoadResume(s: SessionFacts, meta: SessionMetaV2): boolean {
    if (meta.startGameTurn <= 2) return false;
    const cands = temporalCandidates(s, meta, (p, pMeta) => {
      if (pMeta.age !== meta.age) return false;
      if (p.lastRecordedGameTurn === null) return false;
      return meta.startGameTurn <= p.lastRecordedGameTurn + 1;
    });
    const best = cands[0];
    if (best === undefined) return false;
    const runnerUp = cands[1];
    if (runnerUp !== undefined && runnerUp.ts === best.ts) {
      orphans.push(s.sessionId);
      warnings.push(
        `session ${s.sessionId}: two temporal load-resume candidates tie exactly at lastSnapshotTs=${best.ts} ` +
          `(${best.p.sessionId}, ${runnerUp.p.sessionId}) — cannot attach deterministically, orphaned`,
      );
      return true;
    }
    attach(s, best.p.sessionId, "load_resume_temporal");
    return true;
  }

  for (const s of ordered) {
    const meta = s.meta;
    if (meta === null) continue; // unreachable — candidates only holds meta!=null

    // ---- Rule 2: observed-based chaining (dead in practice — key-blind
    // localStorage reads mean observed never names a real session; see
    // header). If it can't attach, remember the would-be root warning and
    // fall through to the temporal rules.
    let rootWarning: string | null = null;
    const observed = meta.observed;
    if (observed !== null && observed.sessionId !== null) {
      const parentId = observed.sessionId;
      const parent = bySessionId.get(parentId);
      if (parent === undefined) {
        rootWarning = `session ${s.sessionId}: observed names session ${parentId}, which does not exist in this dataset — treated as new root`;
      } else {
        const ageChanged = meta.age !== observed.lastAge;
        const isAgeTransition = ageChanged && meta.startGameTurn <= 3;

        const upperBound =
          parent.lastRecordedGameTurn !== null
            ? parent.lastRecordedGameTurn + 1
            : observed.totalTurns !== null
              ? observed.totalTurns + 1
              : null;
        const isLoadResume =
          !ageChanged && meta.startGameTurn > 2 && upperBound !== null && meta.startGameTurn <= upperBound;

        if (isAgeTransition) {
          attach(s, parentId, "age_transition");
          continue;
        }
        if (isLoadResume) {
          attach(s, parentId, "load_resume");
          continue;
        }
        if (!ageChanged && meta.startGameTurn <= 2) {
          // Known limitation — see header comment.
          rootWarning = `session ${s.sessionId}: same age as observed session ${parentId} and startGameTurn <= 2 — indistinguishable from a fresh game (known limitation), treated as new root`;
        } else if (!ageChanged && meta.startGameTurn > 2 && upperBound === null) {
          rootWarning = `session ${s.sessionId}: observed session ${parentId} has no known last turn — cannot evaluate load_resume bound, treated as new root`;
        }
      }
    }

    // ---- Temporal fallbacks: T1, then T2.
    if (tryTemporalAgeTransition(s, meta)) continue;
    if (tryTemporalLoadResume(s, meta)) continue;

    // ---- Rule 3: root of a new game.
    newGame(s.sessionId, "root", rootWarning);
  }

  return { games, orphans, warnings };
}
