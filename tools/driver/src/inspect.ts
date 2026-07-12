// inspect.ts — semantic trend checks on recorded session data.
// Where `validate` proves structure (continuity, parseability, stitching),
// inspect proves plausibility: game values should evolve over time and stay
// correlated (gold moves with yields, tech counts only grow, timestamps only
// advance). Static-forever series and impossible jumps are capture bugs.
// Usage: pnpm run inspect [-- --session <id>]

import { listCivretroKeys } from "./sqlite.js";

interface SnapshotCity {
  pop?: number;
}

interface SnapshotPlayer {
  id?: number;
  leaderName?: string;
  isAlive?: boolean;
  gold?: number | null;
  numCities?: number | null;
  yields?: Record<string, number | null>;
  cities?: SnapshotCity[];
  units?: unknown[];
  techs?: unknown[] | null;
  civics?: unknown[] | null;
  legacyScore?: number | null;
}

interface Snapshot {
  globalTurn?: number;
  ageTurn?: number;
  age?: number | string;
  ts?: number;
  players?: SnapshotPlayer[];
}

interface TurnRow {
  n: number;
  snap: Snapshot;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function parseSnapshot(raw: string): Snapshot | null {
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) ? (v as Snapshot) : null;
  } catch {
    return null;
  }
}

interface SeriesReport {
  label: string;
  values: Array<number | null>;
  ok: boolean;
  note: string;
}

// A tracked numeric series is suspicious if every observed value is identical
// across a long session — live game values are expected to move.
//
// `required` marks a series the recorder SHOULD always populate (techs,
// civics): an all-null read across >= 10 turns for one of these is a capture
// gap, not "field absent" — the recorder writes techs/civics every turn once
// a player exists, so silence there is as suspicious as a static-0 series and
// must not be hidden the same way an optional/absent field is.
function analyzeSeries(
  label: string,
  values: Array<number | null>,
  opts: { monotonic?: boolean; required?: boolean } = {},
): SeriesReport {
  const present = values.filter((v): v is number => typeof v === "number");
  if (present.length === 0) {
    if (opts.required && values.length >= 10) {
      return { label, values, ok: false, note: "no data captured — field null/absent" };
    }
    return { label, values, ok: true, note: "no data (field absent)" };
  }

  if (opts.monotonic) {
    for (let i = 1; i < present.length; i++) {
      const prev = present[i - 1];
      const cur = present[i];
      if (prev !== undefined && cur !== undefined && cur < prev) {
        return { label, values, ok: false, note: `NON-MONOTONIC: drops ${prev} -> ${cur}` };
      }
    }
  }

  const first = present[0];
  const allSame = first !== undefined && present.every((v) => v === first);
  if (allSame && values.length >= 10) {
    return { label, values, ok: false, note: `STATIC across ${values.length} turns (=${first}) — capture suspicious` };
  }
  const min = Math.min(...present);
  const max = Math.max(...present);
  return { label, values, ok: true, note: `moves ${min} -> ${max}` };
}

function fmtRow(cells: Array<string | number>): string {
  return cells.map((c) => String(c).padStart(8)).join(" ");
}

function main() {
  const argv = process.argv.slice(2);
  const sessionArgIdx = argv.indexOf("--session");
  const wantSession = sessionArgIdx >= 0 ? argv[sessionArgIdx + 1] : undefined;

  const rows = listCivretroKeys();
  if (rows.length === 0) {
    console.log("inspect: no civretro keys in the DB.");
    return;
  }

  // Group turn keys by session.
  const turnRe = /^civretro:(s[a-z0-9]+):t:(\d+)$/;
  const bySession = new Map<string, TurnRow[]>();
  for (const r of rows) {
    const m = r.key.match(turnRe);
    const sid = m?.[1];
    const nStr = m?.[2];
    if (!sid || !nStr) continue;
    const snap = parseSnapshot(r.value);
    if (!snap) continue;
    const list = bySession.get(sid) ?? [];
    list.push({ n: Number(nStr), snap });
    bySession.set(sid, list);
  }
  if (bySession.size === 0) {
    console.log("inspect: no turn snapshots found.");
    return;
  }

  // Pick session: explicit, else the one with the freshest last snapshot ts.
  let sid = wantSession;
  if (!sid) {
    let best: { sid: string; ts: number } | null = null;
    for (const [k, list] of bySession) {
      const maxTs = Math.max(...list.map((t) => t.snap.ts ?? 0));
      if (!best || maxTs > best.ts) best = { sid: k, ts: maxTs };
    }
    sid = best?.sid;
  }
  const turns = sid ? bySession.get(sid) : undefined;
  if (!sid || !turns) {
    console.log(`inspect: session ${wantSession ?? "?"} not found. Sessions: ${[...bySession.keys()].join(", ")}`);
    process.exitCode = 1;
    return;
  }
  turns.sort((a, b) => a.n - b.n);

  const last = turns[turns.length - 1];
  const lastTs = last?.snap.ts ?? 0;
  const ageSec = Math.round((Date.now() - lastTs) / 1000);
  console.log(
    `inspect — session ${sid}: ${turns.length} turn(s), age ${String(last?.snap.age)}, last write ${ageSec}s ago\n`,
  );

  const problems: string[] = [];

  // 1. Timestamps strictly increasing, turn keys match embedded globalTurn.
  let prevTs = -1;
  for (const t of turns) {
    const ts = t.snap.ts ?? 0;
    if (ts <= prevTs) problems.push(`t:${t.n} timestamp not increasing (${prevTs} -> ${ts})`);
    prevTs = ts;
    if (t.snap.globalTurn !== undefined && t.snap.globalTurn !== t.n) {
      problems.push(`t:${t.n} embeds globalTurn=${t.snap.globalTurn} (mismatch)`);
    }
  }

  // 2. Per-player series.
  const playerIds = new Set<number>();
  for (const t of turns) {
    for (const p of t.snap.players ?? []) if (typeof p.id === "number") playerIds.add(p.id);
  }

  const reports: SeriesReport[] = [];
  for (const pid of [...playerIds].sort((a, b) => a - b)) {
    const series = (label: string, pick: (p: SnapshotPlayer) => number | null, monotonic = false, required = false) => {
      const values = turns.map((t) => {
        const p = (t.snap.players ?? []).find((x) => x.id === pid);
        if (!p) return null;
        const v = pick(p);
        return typeof v === "number" ? v : null;
      });
      reports.push(analyzeSeries(`p${pid} ${label}`, values, { monotonic, required }));
    };
    series("gold", (p) => p.gold ?? null);
    series("science/turn", (p) => p.yields?.["YIELD_SCIENCE"] ?? null);
    series("culture/turn", (p) => p.yields?.["YIELD_CULTURE"] ?? null);
    series("cities", (p) => p.cities?.length ?? p.numCities ?? null);
    series("units", (p) => p.units?.length ?? null);
    series("pop(sum)", (p) => (p.cities ? p.cities.reduce((s, c) => s + (c.pop ?? 0), 0) : null));
    series("techs", (p) => (Array.isArray(p.techs) ? p.techs.length : null), true, true);
    series("civics", (p) => (Array.isArray(p.civics) ? p.civics.length : null), true, true);
    series("legacyScore", (p) => p.legacyScore ?? null, true);
  }

  for (const r of reports) {
    if (!r.ok) problems.push(`${r.label}: ${r.note}`);
  }

  // 3. Sampled trajectory table (up to 10 rows, first player set columns).
  const sampleCount = Math.min(10, turns.length);
  const step = Math.max(1, Math.floor(turns.length / sampleCount));
  const pids = [...playerIds].sort((a, b) => a - b).slice(0, 4);
  console.log(
    fmtRow(["turn", "ageTurn", ...pids.flatMap((id) => [`p${id}gold`, `p${id}sci`, `p${id}city`, `p${id}unit`])]),
  );
  for (let i = 0; i < turns.length; i += step) {
    const t = turns[i];
    if (!t) continue;
    const cells: Array<string | number> = [t.n, t.snap.ageTurn ?? "?"];
    for (const pid of pids) {
      const p = (t.snap.players ?? []).find((x) => x.id === pid);
      cells.push(
        p?.gold ?? "-",
        p?.yields?.["YIELD_SCIENCE"] ?? "-",
        p?.cities?.length ?? "-",
        p?.units?.length ?? "-",
      );
    }
    console.log(fmtRow(cells));
  }

  // 4. Series verdicts.
  console.log("\nSeries checks:");
  for (const r of reports) {
    // Skip an absent-and-ok field quietly, but never hide a failing
    // required series (all-null techs/civics) just because it's all null.
    if (r.ok && r.values.every((v) => v === null)) continue;
    console.log(`  ${r.ok ? "✓" : "✗"} ${r.label.padEnd(20)} ${r.note}`);
  }

  if (problems.length > 0) {
    console.log(`\n${problems.length} problem(s):`);
    for (const p of problems.slice(0, 20)) console.log(`  ✗ ${p}`);
    process.exitCode = 1;
  } else {
    console.log("\nAll trend checks pass.");
  }
}

main();
