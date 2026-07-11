// invariants.ts — pure data-integrity core for `validate`. No I/O: every
// input here is plain data already extracted by validate.ts (from sqlite and
// the manifest dir) and handed in as-is. Kept side-effect-free so every case
// can be covered by in-memory fixtures in invariants.test.ts, the same way
// doctor.ts's checkNodeVersion/summarize are pure and separately testable.
//
// Recorder data model (authority: mod/civretro/ui/recorder.js header):
//   civretro:session           — session metadata (id, runId, startTurn, age, ts, localPlayerId, isMP)
//   civretro:index             — { sessionId, turns[], totalTurns, latest, lastTs, lastAge, runId, ages[] }
//   civretro:{sessionId}:t:{N} — full JSON snapshot for global turn N (N starts at 1)
//   civretro:map:{age}         — per-age terrain snapshot
// Driver manifests: {MANIFEST_DIR}/{runId}.json = { runId, totalTurns, sessions: [{sessionId, globalStart, globalEnd}] }
//
// civretro:index and civretro:session are single, non-namespaced keys: they
// describe only the most-recently-active session in the DB. Older sessions
// (from earlier games, or age transitions in some recorder versions) are
// still discoverable via their own :t:N keys, but have no index/session
// record of their own — that's a normal, not a corrupt, state.

import type { Check } from "./doctor.js";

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

export interface ValidationInput {
  index: ParseResult; // civretro:index
  sessionMeta: ParseResult; // civretro:session
  sessions: DiscoveredSession[]; // every sessionId with at least one :t:N key in the DB
  mapKeys: string[]; // civretro:map:{age} keys found, raw key names
  manifests: ManifestFile[]; // {MANIFEST_DIR}/*.json
  hasAnyCivretroKeys: boolean; // false ⇒ nothing recorded — a valid, wiped state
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

  const badNs = session.turns.filter((t) => !t.ok).map((t) => t.n).sort((a, b) => a - b);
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

function checkMapKeys(mapKeys: string[], anyTurnsExist: boolean): Check {
  if (!anyTurnsExist) return { name: "map snapshot", status: "skip", detail: "no turns recorded" };
  if (mapKeys.length === 0) {
    return {
      name: "map snapshot",
      status: "warn",
      detail: "no civretro:map:* key found",
      hint: "Recorder versions vary in whether/when they write a map snapshot — confirm this is expected.",
    };
  }
  return { name: "map snapshot", status: "ok", detail: `${mapKeys.length} age snapshot(s): ${mapKeys.join(", ")}` };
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

  const discoveredIds = new Set(discovered.map((d) => d.sessionId));
  for (const e of entries) {
    if (!discoveredIds.has(e.sessionId)) {
      out.push({
        name: `${name}: session ${e.sessionId}`,
        status: "warn",
        detail: "referenced session has no turn keys in the DB (data may have been wiped)",
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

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
    }

    const anyTurnsExist = input.sessions.some((s) => s.turns.length > 0);
    checks.push(checkMapKeys(input.mapKeys, anyTurnsExist));
  }

  // Manifests are file-based, independent of DB wipe state, so they're always
  // checked — an orphaned manifest after a wipe is useful signal on its own.
  for (const m of input.manifests) {
    checks.push(...checkManifest(m, input.sessions));
  }

  // TODO(future): the recorder does not yet write an error channel. Once it
  // does (proposed key: civretro:errors — an array of {turn, message} entries
  // for in-game recorder failures, e.g. the "CIVRETRO:updateIndex:ERR:" class
  // of Automation.log lines), add a check here that surfaces any entries
  // found, similar to the unparseable-snapshot check above.

  return checks;
}
