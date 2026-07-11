// validate.ts — post-run data-integrity checker for the CivRetro recorder.
//   npm run validate [-- --session <id>]
// Reads the game's LocalStorage.sqlite READ-ONLY (via sqlite.ts) plus the
// driver's manifest files, assembles the pure ValidationInput shape defined
// in invariants.ts, and prints doctor-style output. Exit code is non-zero if
// any check fails, so it doubles as a post-drive gate — "is the data good?"
//
// All the actual invariant logic lives in invariants.ts (pure, no I/O) so it
// can be unit-tested with in-memory fixtures; this file is a thin CLI shell.

import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { listCivretroKeys } from "./sqlite.js";
import { MANIFEST_DIR } from "./paths.js";
import { type Check, summarize } from "./doctor.js";
import {
  checkInvariants,
  type DiscoveredSession,
  type ManifestFile,
  type ParseResult,
  type TurnKey,
  type ValidationInput,
} from "./invariants.js";

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--session");
  const sessionId = i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
  return { sessionId };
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

// civretro:{sessionId}:t:{N} — matches the pattern already used by
// civretroKeyStats() in sqlite.ts, kept identical for consistency.
const TURN_KEY = /^civretro:(s[a-z0-9]+):t:(\d+)$/;
const MAP_KEY = /^civretro:map:/;

// ---------------------------------------------------------------------------
// Assemble the pure input from sqlite + the manifest dir
// ---------------------------------------------------------------------------

function buildValidationInput(): ValidationInput {
  const rows = listCivretroKeys();

  let indexRaw: string | undefined;
  let sessionRaw: string | undefined;
  const mapKeys: string[] = [];
  const turnsBySession = new Map<string, TurnKey[]>();

  for (const row of rows) {
    if (row.key === "civretro:index") {
      indexRaw = row.value;
      continue;
    }
    if (row.key === "civretro:session") {
      sessionRaw = row.value;
      continue;
    }
    if (MAP_KEY.test(row.key)) {
      mapKeys.push(row.key);
      continue;
    }
    const m = row.key.match(TURN_KEY);
    if (m) {
      const sessionId = m[1];
      const nStr = m[2];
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

  return {
    index: parseJson(indexRaw),
    sessionMeta: parseJson(sessionRaw),
    sessions,
    mapKeys,
    manifests,
    hasAnyCivretroKeys: rows.length > 0,
  };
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
  console.log("civretro driver — validate\n");

  const args = parseArgs();
  const input = buildValidationInput();
  const checks = checkInvariants(input, { onlySessionId: args.sessionId });

  for (const c of checks) printCheck(c);

  const s = summarize(checks);
  console.log(
    `\n${s.ok} ok, ${s.warned} warning(s), ${s.failed} failure(s)` + (s.skipped ? `, ${s.skipped} skipped` : ""),
  );
  if (s.exitCode > 0) console.log("Data integrity issues found — see failures above.");
  else if (s.warned > 0) console.log("No integrity failures; review warnings above.");
  else console.log("All clear.");

  process.exit(s.exitCode);
}

// Only run when invoked directly, so buildValidationInput/etc. stay importable.
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
