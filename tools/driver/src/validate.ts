// validate.ts — post-run data-integrity checker for the CivRetro recorder.
//   pnpm run validate [-- --session <id>] [-- --json]
// Reads the game's LocalStorage.sqlite READ-ONLY (via sqlite.ts) plus the
// driver's manifest files, assembles the pure ValidationInput/StitchInput
// shapes defined in invariants.ts/stitch.ts, and prints doctor-style output.
// Exit code is non-zero if any check fails, so it doubles as a post-drive
// gate — "is the data good, and does it group into the games we expect?"
//
// All the actual invariant + stitching logic lives in invariants.ts/stitch.ts
// (pure, no I/O) so it can be unit-tested with in-memory fixtures; this file
// is a thin CLI shell: read sqlite/fs, shape the data, print/exit.

import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { type Check, summarize } from "./doctor.js";
import {
  checkInvariants,
  checkStitching,
  type DiscoveredSession,
  type ManifestFile,
  type NamespacedMapKey,
  type ParseResult,
  type SessionMetaV2Entry,
  type TurnKey,
  type ValidationInput,
} from "./invariants.js";
import { MANIFEST_DIR } from "./paths.js";
import { listCivretroKeys } from "./sqlite.js";
import {
  type ObservedIndex,
  type SessionFacts,
  type SessionMetaV2,
  type StitchInput,
  stitchSessions,
} from "./stitch.js";

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--session");
  const sessionId = i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
  const json = argv.includes("--json");
  return { sessionId, json };
}

// ---------------------------------------------------------------------------
// JSON parsing → ParseResult
// ---------------------------------------------------------------------------

function parseJson(raw: string | undefined): ParseResult {
  if (raw === undefined) return { kind: "missing" };
  try {
    return { kind: "ok", value: JSON.parse(raw) };
  } catch {
    return { kind: "invalid" };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// civretro:{sessionId}:t:{N} / :meta / :map:{age} — sessionId pattern matches
// the one already used by civretroKeyStats() in sqlite.ts, kept identical for
// consistency.
const TURN_KEY = /^civretro:(s[a-z0-9]+):t:(\d+)$/;
const META_KEY = /^civretro:(s[a-z0-9]+):meta$/;
const NAMESPACED_MAP_KEY = /^civretro:(s[a-z0-9]+):map:(.+)$/;
const LEGACY_MAP_KEY = /^civretro:map:/;

// ---------------------------------------------------------------------------
// Schema-v2 meta / observed parsing — best-effort extraction for stitching.
// A session whose meta doesn't parse into this shape is handed to the
// stitcher as meta: null (invariants.ts's own checks separately flag the
// malformed/missing meta itself; this extraction just decides whether the
// stitcher has enough to work with).
// ---------------------------------------------------------------------------

function toObservedIndex(raw: unknown): ObservedIndex | null {
  if (raw === null) return null;
  if (!isRecord(raw)) return null;
  const sessionIdRaw = raw["sessionId"];
  const lastAgeRaw = raw["lastAge"];
  const totalTurnsRaw = raw["totalTurns"];
  return {
    sessionId: typeof sessionIdRaw === "string" ? sessionIdRaw : null,
    lastAge: typeof lastAgeRaw === "number" ? lastAgeRaw : null,
    totalTurns: typeof totalTurnsRaw === "number" ? totalTurnsRaw : null,
  };
}

function toSessionMetaV2(result: ParseResult): SessionMetaV2 | null {
  if (result.kind !== "ok" || !isRecord(result.value)) return null;
  const value = result.value;

  const v = value["v"];
  const recorder = value["recorder"];
  const id = value["id"];
  const runIdRaw = value["runId"];
  const createdTs = value["createdTs"];
  const age = value["age"];
  const startGameTurn = value["startGameTurn"];
  const localPlayerId = value["localPlayerId"];
  const isMP = value["isMP"];
  const observedRaw = value["observed"];

  if (v !== 2) return null;
  if (typeof recorder !== "string") return null;
  if (typeof id !== "string") return null;
  if (typeof runIdRaw !== "string" && runIdRaw !== null) return null;
  if (typeof createdTs !== "number") return null;
  if (typeof age !== "number") return null;
  if (typeof startGameTurn !== "number") return null;
  if (typeof localPlayerId !== "number") return null;
  if (typeof isMP !== "boolean") return null;

  const observed = toObservedIndex(observedRaw);
  if (observedRaw !== null && observed === null) return null; // present but malformed

  return { v, recorder, id, runId: runIdRaw, createdTs, age, startGameTurn, localPlayerId, isMP, observed };
}

// The recorder writes each turn snapshot's in-age turn number as `ageTurn`
// (Game.turn at capture time) and its wall-clock capture time as `ts` — see
// mod/civretro/ui/recorder.js's buildSnapshot. There is no top-level `turn`
// field; don't look for one. `ts` from the highest-N snapshot becomes
// SessionFacts.lastSnapshotTs, which drives the temporal stitch rules.
interface SnapshotFacts {
  ageTurn: number | null;
  ts: number | null;
}

function parseSnapshotFacts(raw: string): SnapshotFacts {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { ageTurn: null, ts: null };
    return {
      ageTurn: typeof parsed["ageTurn"] === "number" ? parsed["ageTurn"] : null,
      ts: typeof parsed["ts"] === "number" ? parsed["ts"] : null,
    };
  } catch {
    return { ageTurn: null, ts: null };
  }
}

// ---------------------------------------------------------------------------
// Assemble the pure inputs from sqlite + the manifest dir (single scan).
// ---------------------------------------------------------------------------

interface Assembled {
  input: ValidationInput;
  stitchInput: StitchInput;
}

function buildAssembled(): Assembled {
  const rows = listCivretroKeys();

  let indexRaw: string | undefined;
  let sessionRaw: string | undefined;
  let errorsRaw: string | undefined;
  const mapKeys: string[] = [];
  const namespacedMapKeys: NamespacedMapKey[] = [];
  const sessionMetasV2: SessionMetaV2Entry[] = [];
  const turnsBySession = new Map<string, TurnKey[]>();
  // Per-session turn detail (n + parsed ageTurn/ts), kept separately from
  // TurnKey so stitching facts don't reshape invariants.ts's own model.
  const turnDetailsBySession = new Map<string, ({ n: number } & SnapshotFacts)[]>();

  for (const row of rows) {
    if (row.key === "civretro:index") {
      indexRaw = row.value;
      continue;
    }
    if (row.key === "civretro:session") {
      sessionRaw = row.value;
      continue;
    }
    if (row.key === "civretro:errors") {
      errorsRaw = row.value;
      continue;
    }
    const metaMatch = row.key.match(META_KEY);
    if (metaMatch) {
      const sessionId = metaMatch[1];
      if (sessionId === undefined) continue;
      sessionMetasV2.push({ sessionId, result: parseJson(row.value) });
      continue;
    }
    const namespacedMapMatch = row.key.match(NAMESPACED_MAP_KEY);
    if (namespacedMapMatch) {
      const sessionId = namespacedMapMatch[1];
      const age = namespacedMapMatch[2];
      if (sessionId === undefined || age === undefined) continue;
      namespacedMapKeys.push({ sessionId, age, key: row.key });
      continue;
    }
    if (LEGACY_MAP_KEY.test(row.key)) {
      mapKeys.push(row.key);
      continue;
    }
    const turnMatch = row.key.match(TURN_KEY);
    if (turnMatch) {
      const sessionId = turnMatch[1];
      const nStr = turnMatch[2];
      if (sessionId === undefined || nStr === undefined) continue;
      const n = parseInt(nStr, 10);
      let ok = true;
      try {
        JSON.parse(row.value);
      } catch {
        ok = false;
      }
      const existing = turnsBySession.get(sessionId);
      if (existing) existing.push({ n, ok });
      else turnsBySession.set(sessionId, [{ n, ok }]);

      const snapFacts = ok ? parseSnapshotFacts(row.value) : { ageTurn: null, ts: null };
      const details = turnDetailsBySession.get(sessionId);
      if (details) details.push({ n, ...snapFacts });
      else turnDetailsBySession.set(sessionId, [{ n, ...snapFacts }]);
    }
  }

  const sessions: DiscoveredSession[] = Array.from(turnsBySession.entries()).map(([sessionId, turns]) => ({
    sessionId,
    turns,
  }));

  const manifests: ManifestFile[] = [];
  if (existsSync(MANIFEST_DIR)) {
    for (const fileName of readdirSync(MANIFEST_DIR).filter((f) => f.endsWith(".json"))) {
      let raw: string | undefined;
      try {
        raw = readFileSync(join(MANIFEST_DIR, fileName), "utf8");
      } catch {
        raw = undefined;
      }
      manifests.push({ fileName, result: parseJson(raw) });
    }
  }

  const input: ValidationInput = {
    index: parseJson(indexRaw),
    sessionMeta: parseJson(sessionRaw),
    sessions,
    mapKeys,
    manifests,
    hasAnyCivretroKeys: rows.length > 0,
    sessionMetasV2,
    namespacedMapKeys,
    errors: parseJson(errorsRaw),
  };

  const facts: SessionFacts[] = sessions.map((s) => {
    const metaEntry = sessionMetasV2.find((e) => e.sessionId === s.sessionId);
    const meta = metaEntry ? toSessionMetaV2(metaEntry.result) : null;
    const details = [...(turnDetailsBySession.get(s.sessionId) ?? [])].sort((a, b) => a.n - b.n);
    const first = details[0];
    const lastDetail = details[details.length - 1];
    return {
      sessionId: s.sessionId,
      meta,
      turnCount: s.turns.length,
      firstRecordedGameTurn: first ? first.ageTurn : null,
      lastRecordedGameTurn: lastDetail ? lastDetail.ageTurn : null,
      lastSnapshotTs: lastDetail ? lastDetail.ts : null,
    };
  });

  return { input, stitchInput: { sessions: facts } };
}

// ---------------------------------------------------------------------------
// Output (mirrors doctor.ts's printCheck format)
// ---------------------------------------------------------------------------

const ICON: Record<Check["status"], string> = { ok: "✓", warn: "!", fail: "✗", skip: "–" };

function printCheck(c: Check) {
  console.log(`  ${ICON[c.status]} ${c.name.padEnd(28)} ${c.detail}`);
  if (c.hint && (c.status === "fail" || c.status === "warn")) {
    console.log(`      → ${c.hint}`);
  }
}

function main() {
  const args = parseArgs();
  const { input, stitchInput } = buildAssembled();
  const invariantChecks = checkInvariants(input, { onlySessionId: args.sessionId });
  const stitchResult = stitchSessions(stitchInput);
  const stitchChecks = checkStitching(stitchResult);
  const checks = [...invariantChecks, ...stitchChecks];

  if (args.json) {
    console.log(JSON.stringify({ checks, stitch: stitchResult }, null, 2));
    process.exit(summarize(checks).exitCode);
    return;
  }

  console.log("civretro driver — validate\n");

  for (const c of invariantChecks) printCheck(c);

  console.log(`\nStitching: ${stitchInput.sessions.length} session(s) forming ${stitchResult.games.length} game(s)`);
  for (const c of stitchChecks) printCheck(c);

  const s = summarize(checks);
  console.log(
    `\n${s.ok} ok, ${s.warned} warning(s), ${s.failed} failure(s)` + (s.skipped ? `, ${s.skipped} skipped` : ""),
  );
  if (s.exitCode > 0) console.log("Data integrity issues found — see failures above.");
  else if (s.warned > 0) console.log("No integrity failures; review warnings above.");
  else console.log("All clear.");

  process.exit(s.exitCode);
}

// Only run when invoked directly, so buildAssembled/etc. stay importable.
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
