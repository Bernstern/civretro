// invariants.ts — pure data-integrity core for `validate`. No I/O: every
// input here is plain data already extracted by validate.ts (from sqlite and
// the manifest dir) and handed in as-is. Kept side-effect-free so every case
// can be covered by in-memory fixtures in invariants.test.ts, the same way
// doctor.ts's checkNodeVersion/summarize are pure and separately testable.
//
// Recorder data model (authority: mod/civretro/ui/recorder.js header, and the
// schema-v2 contract in the driver's task history for the recorder rewrite):
//   civretro:session              — legacy single-key session metadata (id, runId,
//                                    startTurn, age, ts, localPlayerId, isMP) —
//                                    still written; describes only the most
//                                    recently-active session.
//   civretro:{sessionId}:meta     — schema-v2 per-session metadata, written once
//                                    at session creation: { v, recorder, id, runId,
//                                    createdTs, age, startGameTurn, localPlayerId,
//                                    isMP, observed }. `observed` is the raw
//                                    civretro:index seen at this session's boot
//                                    (or null) — the primary stitching signal.
//   civretro:index                — { sessionId, turns[], totalTurns, latest,
//                                    lastTs, lastAge, runId, ages[] } (+ v: 2)
//   civretro:errors                — { v: 2, entries: [{ts, sid, where, msg}] }
//                                    ring buffer (max 25) of in-game recorder
//                                    failures.
//   civretro:{sessionId}:t:{N}    — full JSON snapshot for global turn N (N starts at 1)
//   civretro:{sessionId}:map:{age} — namespaced per-age terrain snapshot (v2).
//   civretro:map:{age}            — legacy, non-namespaced terrain snapshot; may
//                                    still exist from old recordings.
// Driver manifests: {MANIFEST_DIR}/{runId}.json = { runId, totalTurns, sessions: [{sessionId, globalStart, globalEnd}] }
//
// civretro:index and civretro:session are single, non-namespaced keys: they
// describe only the most-recently-active session in the DB. Older sessions
// (from earlier games, or age transitions in some recorder versions) are
// still discoverable via their own :t:N keys, but have no index/session
// record of their own — that's a normal, not a corrupt, state.
//
// The v2 fields on ValidationInput (sessionMetasV2, namespacedMapKeys, errors)
// are optional so every pre-existing fixture in invariants.test.ts (built
// before schema v2 existed) keeps compiling and passing unchanged; missing
// v2 data is treated as "not present" rather than a type error.

import type { Check } from "./doctor.js";
import type { StitchResult } from "./stitch.js";

// ---------------------------------------------------------------------------
// Input model
// ---------------------------------------------------------------------------

// Outcome of trying to read + JSON.parse a single value (a localStorage key
// or a manifest file). A discriminated union rather than `T | null` so a
// missing key and an unparseable one are never conflated.
export type ParseResult = { kind: "missing" } | { kind: "invalid" } | { kind: "ok"; value: unknown };

export interface TurnKey {
  n: number; // global turn number parsed from the civretro:{sessionId}:t:{n} key
  ok: boolean; // whether the stored value parses as JSON
}

export interface DiscoveredSession {
  sessionId: string;
  turns: TurnKey[]; // every civretro:{sessionId}:t:N key found for this session, any order
}

export interface ManifestFile {
  fileName: string; // e.g. "abc123.json" — for reporting only
  result: ParseResult;
}

// One civretro:{sessionId}:meta key found in the DB.
export interface SessionMetaV2Entry {
  sessionId: string;
  result: ParseResult;
}

// One civretro:{sessionId}:map:{age} key found in the DB.
export interface NamespacedMapKey {
  sessionId: string;
  age: string; // raw age token from the key, for reporting
  key: string; // full key name, for reporting
}

export interface ValidationInput {
  index: ParseResult; // civretro:index
  sessionMeta: ParseResult; // civretro:session (legacy, single-key)
  sessions: DiscoveredSession[]; // every sessionId with at least one :t:N key in the DB
  mapKeys: string[]; // LEGACY civretro:map:{age} keys found, raw key names
  manifests: ManifestFile[]; // {MANIFEST_DIR}/*.json
  hasAnyCivretroKeys: boolean; // false ⇒ nothing recorded — a valid, wiped state

  // Schema v2 additions — optional so pre-v2 fixtures keep compiling.
  sessionMetasV2?: SessionMetaV2Entry[]; // civretro:{sessionId}:meta keys found
  namespacedMapKeys?: NamespacedMapKey[]; // civretro:{sessionId}:map:{age} keys found
  errors?: ParseResult; // civretro:errors
}

export interface CheckInvariantsOptions {
  onlySessionId?: string; // --session filter: only report on this session's turn data
}

// ---------------------------------------------------------------------------
// Guards (no `as` casts, no `!` — narrow everything explicitly)
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asStringField(v: Record<string, unknown>, key: string): string | null {
  const val = v[key];
  return typeof val === "string" ? val : null;
}

function asNumberField(v: Record<string, unknown>, key: string): number | null {
  const val = v[key];
  return typeof val === "number" ? val : null;
}

function last<T>(arr: T[]): T | undefined {
  return arr.length > 0 ? arr[arr.length - 1] : undefined;
}

// ---------------------------------------------------------------------------
// civretro:index
// ---------------------------------------------------------------------------

interface IndexInfo {
  check: Check;
  wellFormed: boolean;
  sessionId: string | null;
  latest: number | null;
  totalTurns: number | null;
}

function parseIndexFields(index: ParseResult): IndexInfo {
  const fail = (detail: string): IndexInfo => ({
    check: { name: "civretro:index", status: "fail", detail },
    wellFormed: false,
    sessionId: null,
    latest: null,
    totalTurns: null,
  });

  if (index.kind === "missing") return fail("missing — no index key in the DB");
  if (index.kind === "invalid") return fail("present but not valid JSON");
  if (!isRecord(index.value)) return fail("not a JSON object");

  const value = index.value;
  const problems: string[] = [];

  const sessionId = asStringField(value, "sessionId");
  if (sessionId === null) problems.push("sessionId missing/not a string");

  const latestRaw = value["latest"];
  const latestIsNull = latestRaw === null;
  const latest = typeof latestRaw === "number" ? latestRaw : null;
  if (latest === null && !latestIsNull) problems.push("latest not a number or null");

  const totalTurns = asNumberField(value, "totalTurns");
  if (totalTurns === null) problems.push("totalTurns missing/not a number");

  if (problems.length > 0) {
    return {
      check: { name: "civretro:index", status: "fail", detail: problems.join("; ") },
      wellFormed: false,
      sessionId,
      latest,
      totalTurns,
    };
  }

  return {
    check: {
      name: "civretro:index",
      status: "ok",
      detail: `session=${sessionId ?? "?"} latest=${latest ?? "null"} totalTurns=${totalTurns ?? "?"}`,
    },
    wellFormed: true,
    sessionId,
    latest,
    totalTurns,
  };
}

// ---------------------------------------------------------------------------
// civretro:session
// ---------------------------------------------------------------------------

interface SessionMetaInfo {
  check: Check;
  id: string | null; // sessionId this meta describes, when parseable
}

function parseSessionMetaFields(sessionMeta: ParseResult): SessionMetaInfo {
  if (sessionMeta.kind === "missing") {
    return {
      check: {
        name: "civretro:session",
        status: "warn",
        detail: "missing — no session metadata recorded (older recorder version, or not yet flushed)",
      },
      id: null,
    };
  }
  if (sessionMeta.kind === "invalid") {
    return {
      check: { name: "civretro:session", status: "fail", detail: "present but not valid JSON" },
      id: null,
    };
  }
  if (!isRecord(sessionMeta.value)) {
    return { check: { name: "civretro:session", status: "fail", detail: "not a JSON object" }, id: null };
  }

  const value = sessionMeta.value;
  const problems: string[] = [];

  const id = asStringField(value, "id");
  if (id === null) problems.push("id missing/not a string");

  const runIdRaw = value["runId"];
  if (typeof runIdRaw !== "string" && runIdRaw !== null && runIdRaw !== undefined) {
    problems.push("runId not a string or null");
  }
  if (asNumberField(value, "startTurn") === null) problems.push("startTurn missing/not a number");
  if (asNumberField(value, "age") === null) problems.push("age missing/not a number");
  if (asNumberField(value, "ts") === null) problems.push("ts missing/not a number");
  if (asNumberField(value, "localPlayerId") === null) problems.push("localPlayerId missing/not a number");
  if (typeof value["isMP"] !== "boolean") problems.push("isMP missing/not a boolean");

  if (problems.length > 0) {
    return { check: { name: "civretro:session", status: "fail", detail: problems.join("; ") }, id };
  }
  return {
    check: { name: "civretro:session", status: "ok", detail: `session=${id ?? "?"}, fields well-typed` },
    id,
  };
}

// ---------------------------------------------------------------------------
// Per-session turn continuity + parseability
// ---------------------------------------------------------------------------

function summarizeNs(ns: number[], max = 5): string {
  const shown = ns.slice(0, max).join(", ");
  return ns.length > max ? `${shown}, … (+${ns.length - max} more)` : shown;
}

function checkSessionTurns(session: DiscoveredSession, indexInfo: IndexInfo): Check[] {
  const out: Check[] = [];
  const ns = session.turns.map((t) => t.n).sort((a, b) => a - b);
  const nsSet = new Set(ns);
  const maxN = (() => {
    const l = last(ns);
    return l === undefined ? 0 : l;
  })();

  const isIndexSession = indexInfo.wellFormed && indexInfo.sessionId === session.sessionId;
  const expectedLatest = isIndexSession && indexInfo.latest !== null ? indexInfo.latest : maxN;
  const inferredNote = isIndexSession ? "" : " (no index for this session — latest inferred from keys present)";

  const gaps: number[] = [];
  for (let k = 1; k <= expectedLatest; k++) {
    if (!nsSet.has(k)) gaps.push(k);
  }
  const extras = ns.filter((n) => n > expectedLatest);

  if (expectedLatest === 0 && ns.length === 0) {
    out.push({
      name: `turn continuity — ${session.sessionId}`,
      status: "ok",
      detail: `no turns recorded yet${inferredNote}`,
    });
  } else if (gaps.length > 0 || extras.length > 0) {
    const parts: string[] = [];
    if (gaps.length > 0) parts.push(`missing: ${summarizeNs(gaps)}`);
    if (extras.length > 0) parts.push(`unexpected beyond latest: ${summarizeNs(extras)}`);
    out.push({
      name: `turn continuity — ${session.sessionId}`,
      status: "fail",
      detail: `expected 1..${expectedLatest}${inferredNote} — ${parts.join("; ")}`,
    });
  } else {
    out.push({
      name: `turn continuity — ${session.sessionId}`,
      status: "ok",
      detail: `1..${expectedLatest} contiguous, no gaps${inferredNote}`,
    });
  }

  const badNs = session.turns
    .filter((t) => !t.ok)
    .map((t) => t.n)
    .sort((a, b) => a - b);
  if (badNs.length > 0) {
    out.push({
      name: `snapshot parse — ${session.sessionId}`,
      status: "fail",
      detail: `${badNs.length} unparseable snapshot(s): ${summarizeNs(badNs)}`,
    });
  } else {
    out.push({
      name: `snapshot parse — ${session.sessionId}`,
      status: "ok",
      detail: `${ns.length} snapshot(s), all parse as JSON`,
    });
  }

  if (isIndexSession) {
    const totalTurns = indexInfo.totalTurns;
    const latest = indexInfo.latest;
    const emptyOk = totalTurns === 0 && latest === null && maxN === 0;
    const totalsOk = emptyOk || (totalTurns !== null && latest !== null && totalTurns === latest && latest === maxN);
    out.push({
      name: `index totals — ${session.sessionId}`,
      status: totalsOk ? "ok" : "fail",
      detail: totalsOk
        ? `totalTurns=${totalTurns ?? 0} == latest=${latest ?? "null"} == highest key t:${maxN}`
        : `totalTurns=${totalTurns ?? "?"}, latest=${latest ?? "null"}, highest key t:${maxN} — should all agree`,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Map snapshots (cross-cutting — not namespaced by session)
// ---------------------------------------------------------------------------

function checkMapKeys(mapKeys: string[], namespacedCount: number, anyTurnsExist: boolean): Check {
  if (!anyTurnsExist) return { name: "map snapshot", status: "skip", detail: "no turns recorded" };
  if (mapKeys.length > 0) {
    return {
      name: "map snapshot",
      status: "warn",
      detail: `${mapKeys.length} legacy civretro:map:* key(s) found: ${mapKeys.join(", ")}`,
      hint: "Legacy (non-namespaced) map keys are recognized but come from an old recorder version — confirm this is expected.",
    };
  }
  if (namespacedCount > 0) {
    return { name: "map snapshot", status: "ok", detail: `${namespacedCount} namespaced age snapshot(s)` };
  }
  return {
    name: "map snapshot",
    status: "warn",
    detail: "no civretro:map:* or civretro:{sessionId}:map:* key found",
    hint: "Recorder versions vary in whether/when they write a map snapshot — confirm this is expected.",
  };
}

// Namespaced (v2) map keys should always name a session that has turn keys of
// its own — a namespaced map key for an unknown/turn-less session is leaked
// or orphaned data.
function checkMapNamespaceLeakage(namespacedMapKeys: NamespacedMapKey[], sessions: DiscoveredSession[]): Check {
  if (namespacedMapKeys.length === 0) {
    return { name: "map namespace leakage", status: "skip", detail: "no namespaced map keys found" };
  }
  const sessionsWithTurns = new Set(sessions.filter((s) => s.turns.length > 0).map((s) => s.sessionId));
  const orphaned = namespacedMapKeys.filter((m) => !sessionsWithTurns.has(m.sessionId));
  if (orphaned.length > 0) {
    return {
      name: "map namespace leakage",
      status: "fail",
      detail: `${orphaned.length} map key(s) reference a session with no turn keys: ${orphaned.map((m) => m.key).join(", ")}`,
    };
  }
  return {
    name: "map namespace leakage",
    status: "ok",
    detail: `${namespacedMapKeys.length} namespaced map key(s), all belong to a recorded session`,
  };
}

// ---------------------------------------------------------------------------
// Per-session schema-v2 meta (civretro:{sessionId}:meta)
// ---------------------------------------------------------------------------

function checkSessionMetaV2(sessionId: string, entries: SessionMetaV2Entry[], v2World: boolean): Check {
  const name = `session meta v2 — ${sessionId}`;
  const entry = entries.find((e) => e.sessionId === sessionId);

  if (entry === undefined) {
    return v2World
      ? { name, status: "fail", detail: "no civretro:{sessionId}:meta key found for a v2 recording" }
      : { name, status: "warn", detail: "no v2 meta — legacy recording (older recorder version)" };
  }

  const result = entry.result;
  if (result.kind === "missing") return { name, status: "fail", detail: "meta key listed but value missing" };
  if (result.kind === "invalid") return { name, status: "fail", detail: "meta present but not valid JSON" };
  if (!isRecord(result.value)) return { name, status: "fail", detail: "meta not a JSON object" };

  const value = result.value;
  const problems: string[] = [];

  const v = value["v"];
  if (v !== 2) problems.push(`v missing/not 2 (got ${JSON.stringify(v)})`);

  const recorder = asStringField(value, "recorder");
  if (recorder === null || recorder.length === 0) problems.push("recorder missing/not a non-empty string");

  const id = asStringField(value, "id");
  if (id === null) problems.push("id missing/not a string");

  const runIdRaw = value["runId"];
  if (typeof runIdRaw !== "string" && runIdRaw !== null) problems.push("runId not a string or null");

  if (asNumberField(value, "createdTs") === null) problems.push("createdTs missing/not a number");
  if (asNumberField(value, "age") === null) problems.push("age missing/not a number");
  if (asNumberField(value, "startGameTurn") === null) problems.push("startGameTurn missing/not a number");
  if (asNumberField(value, "localPlayerId") === null) problems.push("localPlayerId missing/not a number");
  if (typeof value["isMP"] !== "boolean") problems.push("isMP missing/not a boolean");

  const observedRaw = value["observed"];
  if (observedRaw !== null && !isRecord(observedRaw)) problems.push("observed not an object or null");

  if (problems.length > 0) {
    return { name, status: "fail", detail: problems.join("; ") };
  }
  return { name, status: "ok", detail: `v2, recorder=${recorder ?? "?"}, id=${id ?? "?"}` };
}

// ---------------------------------------------------------------------------
// Error channel (civretro:errors)
// ---------------------------------------------------------------------------

function checkErrorsChannel(errors: ParseResult): Check {
  const name = "civretro:errors";
  if (errors.kind === "missing") {
    return { name, status: "ok", detail: "no error channel (legacy recording, or none written yet)" };
  }
  if (errors.kind === "invalid") {
    return { name, status: "fail", detail: "present but not valid JSON" };
  }
  if (!isRecord(errors.value)) {
    return { name, status: "fail", detail: "not a JSON object" };
  }

  const entriesRaw = errors.value["entries"];
  if (!Array.isArray(entriesRaw)) {
    return { name, status: "fail", detail: "entries missing/not an array" };
  }
  if (entriesRaw.length === 0) {
    return { name, status: "ok", detail: "no errors recorded" };
  }

  const shown = entriesRaw
    .slice(0, 5)
    .map((e) => JSON.stringify(e))
    .join("; ");
  const more = entriesRaw.length > 5 ? `, … (+${entriesRaw.length - 5} more)` : "";
  return { name, status: "fail", detail: `${entriesRaw.length} recorder error(s): ${shown}${more}` };
}

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

interface ManifestSessionEntry {
  sessionId: string;
  globalStart: number;
  globalEnd: number;
}

function checkManifest(m: ManifestFile, discovered: DiscoveredSession[]): Check[] {
  const name = `manifest ${m.fileName}`;

  if (m.result.kind === "missing") return [{ name, status: "fail", detail: "unexpectedly unreadable" }];
  if (m.result.kind === "invalid") return [{ name, status: "fail", detail: "not valid JSON" }];
  if (!isRecord(m.result.value)) return [{ name, status: "fail", detail: "not a JSON object" }];

  const value = m.result.value;
  const problems: string[] = [];

  const runId = asStringField(value, "runId");
  if (runId === null) problems.push("runId missing/not a string");

  const totalTurns = asNumberField(value, "totalTurns");
  if (totalTurns === null) problems.push("totalTurns missing/not a number");

  const sessionsRaw = value["sessions"];
  const sessionsArr = Array.isArray(sessionsRaw) ? sessionsRaw : null;
  if (sessionsArr === null) problems.push("sessions missing/not an array");

  if (problems.length > 0 || sessionsArr === null) {
    return [{ name, status: "fail", detail: problems.join("; ") }];
  }

  const entries: ManifestSessionEntry[] = [];
  const shapeProblems: string[] = [];
  for (let i = 0; i < sessionsArr.length; i++) {
    const raw = sessionsArr[i];
    if (!isRecord(raw)) {
      shapeProblems.push(`sessions[${i}] not an object`);
      continue;
    }
    const sessionId = asStringField(raw, "sessionId");
    const globalStart = asNumberField(raw, "globalStart");
    const globalEnd = asNumberField(raw, "globalEnd");
    if (sessionId === null || globalStart === null || globalEnd === null) {
      shapeProblems.push(`sessions[${i}] malformed (sessionId/globalStart/globalEnd)`);
      continue;
    }
    entries.push({ sessionId, globalStart, globalEnd });
  }

  if (shapeProblems.length > 0) {
    return [{ name, status: "fail", detail: shapeProblems.join("; ") }];
  }

  const rangeProblems: string[] = [];
  for (const e of entries) {
    if (e.globalStart > e.globalEnd) {
      rangeProblems.push(`${e.sessionId}: globalStart ${e.globalStart} > globalEnd ${e.globalEnd}`);
    }
  }
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    const cur = entries[i];
    if (prev === undefined || cur === undefined) continue; // noUncheckedIndexedAccess guard, unreachable
    if (cur.globalStart !== prev.globalEnd + 1) {
      rangeProblems.push(
        `non-contiguous: ${prev.sessionId} ends at ${prev.globalEnd}, ${cur.sessionId} starts at ${cur.globalStart}`,
      );
    }
  }
  const lastEntry = last(entries);
  const expectedTotal = lastEntry === undefined ? 0 : lastEntry.globalEnd;
  if (totalTurns !== expectedTotal) {
    rangeProblems.push(`totalTurns=${totalTurns} != last globalEnd=${expectedTotal}`);
  }

  const out: Check[] = [];
  if (rangeProblems.length > 0) {
    out.push({ name, status: "fail", detail: rangeProblems.join("; ") });
  } else {
    out.push({
      name,
      status: "ok",
      detail: `runId=${runId ?? "?"}, ${entries.length} session(s), turns 1..${totalTurns ?? 0}`,
    });
  }

  for (const e of entries) {
    const discoveredSession = discovered.find((d) => d.sessionId === e.sessionId);
    if (discoveredSession === undefined) {
      out.push({
        name: `${name}: session ${e.sessionId}`,
        status: "warn",
        detail: "referenced session has no turn keys in the DB (data may have been wiped)",
      });
      continue;
    }

    // Known driver-exit overshoot: the driver's manifest write can race the
    // recorder's own last flush, so the DB can legitimately hold turns past
    // what the manifest thinks the session ended at. Not a failure — a
    // heads-up that the manifest undercounts this session's real turns.
    //
    // Turn keys (civretro:{sessionId}:t:{N}) are LOCAL to each session — the
    // recorder resets its own counter to 1 for every new session (see
    // drive.ts's pollUntilDone: "each age creates a new recorder session and
    // resets idx.latest back to 1"). A manifest's globalStart/globalEnd for a
    // session entry is on a DIFFERENT, cumulative-across-the-run scale, so the
    // two are only directly comparable for a run's first session (globalStart
    // === 1). Compare against the session's CLAIMED WIDTH instead.
    const ns = discoveredSession.turns.map((t) => t.n);
    const maxN = ns.length > 0 ? Math.max(...ns) : 0;
    const claimedWidth = e.globalEnd - e.globalStart + 1;
    if (maxN > claimedWidth) {
      out.push({
        name: `${name}: session ${e.sessionId}`,
        status: "warn",
        detail: `recorded turn ${maxN} extends past the manifest's claimed width ${claimedWidth} (${e.globalStart}-${e.globalEnd}) (known driver-exit overshoot)`,
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// Whether this DB shows any sign of schema-v2 recording at all (a per-session
// meta key, an error channel, or civretro:index carrying v: 2). When true, a
// session missing its own v2 meta is a bug (fail); when false, the whole DB
// looks like a pre-v2 recording and missing meta is expected (warn).
function isV2World(input: ValidationInput): boolean {
  const metasV2 = input.sessionMetasV2 ?? [];
  if (metasV2.length > 0) return true;
  const errors = input.errors ?? { kind: "missing" };
  if (errors.kind !== "missing") return true;
  if (input.index.kind === "ok" && isRecord(input.index.value) && input.index.value["v"] === 2) return true;
  return false;
}

export function checkInvariants(input: ValidationInput, opts: CheckInvariantsOptions = {}): Check[] {
  const checks: Check[] = [];

  if (!input.hasAnyCivretroKeys) {
    checks.push({
      name: "recorded data",
      status: "ok",
      detail: "nothing recorded — no civretro:* keys in the DB (wiped, or no game has run yet)",
    });
  } else {
    const indexInfo = parseIndexFields(input.index);
    checks.push(indexInfo.check);

    const metaInfo = parseSessionMetaFields(input.sessionMeta);
    checks.push(metaInfo.check);

    const metasV2 = input.sessionMetasV2 ?? [];
    const v2World = isV2World(input);

    const targetSessions = opts.onlySessionId
      ? input.sessions.filter((s) => s.sessionId === opts.onlySessionId)
      : input.sessions;

    if (opts.onlySessionId && targetSessions.length === 0) {
      checks.push({
        name: `session ${opts.onlySessionId}`,
        status: "fail",
        detail: "no turn keys found for the requested session",
      });
    }

    for (const session of targetSessions) {
      checks.push(...checkSessionTurns(session, indexInfo));
      if (metaInfo.id !== null && metaInfo.id !== session.sessionId) {
        checks.push({
          name: `session meta — ${session.sessionId}`,
          status: "warn",
          detail: `civretro:session currently describes session ${metaInfo.id}, not this one (normal — it only tracks the most recent session)`,
        });
      }
      checks.push(checkSessionMetaV2(session.sessionId, metasV2, v2World));
    }

    const anyTurnsExist = input.sessions.some((s) => s.turns.length > 0);
    const namespacedMapKeys = input.namespacedMapKeys ?? [];
    checks.push(checkMapKeys(input.mapKeys, namespacedMapKeys.length, anyTurnsExist));
    checks.push(checkMapNamespaceLeakage(namespacedMapKeys, input.sessions));
    checks.push(checkErrorsChannel(input.errors ?? { kind: "missing" }));
  }

  // Manifests are file-based, independent of DB wipe state, so they're always
  // checked — an orphaned manifest after a wipe is useful signal on its own.
  for (const m of input.manifests) {
    checks.push(...checkManifest(m, input.sessions));
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Stitching summary — turns a stitch.ts StitchResult into doctor-style Checks.
// Kept separate from checkInvariants because its input (StitchResult) is a
// different shape from ValidationInput; validate.ts computes the stitch
// itself (it needs sqlite-derived per-session facts stitch.ts doesn't read)
// and passes the result in here for reporting.
// ---------------------------------------------------------------------------

export function checkStitching(result: StitchResult): Check[] {
  const out: Check[] = [];
  if (result.games.length === 0) {
    out.push({ name: "stitching", status: "skip", detail: "no sessions to stitch" });
    return out;
  }

  const gameWarningSet = new Set(result.games.flatMap((g) => g.warnings));

  result.games.forEach((g, i) => {
    const parts = g.sessions.map((s) => (s.edge === "root" ? s.sessionId : `${s.sessionId} (${s.edge})`));
    out.push({
      name: `game ${i + 1}`,
      status: g.warnings.length > 0 ? "warn" : "ok",
      detail: `${g.sessions.length} session(s): ${parts.join(" -> ")}`,
      hint: g.warnings.length > 0 ? g.warnings.join("; ") : undefined,
    });
  });

  if (result.orphans.length > 0) {
    out.push({
      name: "stitching orphans",
      status: "warn",
      detail: `${result.orphans.length} orphaned session(s): ${result.orphans.join(", ")}`,
    });
  }

  // Warnings not already surfaced as a specific game's hint (e.g. a tie-break
  // orphan warning, which by definition isn't owned by any game).
  const unattached = result.warnings.filter((w) => !gameWarningSet.has(w));
  for (const w of unattached) {
    out.push({ name: "stitching", status: "warn", detail: w });
  }

  return out;
}
