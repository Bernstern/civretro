// doctor.ts — pre-flight health checks for the CivRetro harness.
// Run before a drive session to catch a broken environment early:
//   npm run doctor
// Exit code is non-zero if any check fails, so it doubles as a CI/gate.

import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, accessSync, constants as fsc } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { CDP } from "./cdp.js";
import { dbFileInfo, integrityCheck, civretroKeyStats } from "./sqlite.js";
import { MANIFEST_DIR, MODS_DIR, CIVRETRO_MODS } from "./paths.js";

// ---------------------------------------------------------------------------
// Check model
// ---------------------------------------------------------------------------

export type Status = "ok" | "warn" | "fail" | "skip";

export interface Check {
  name: string;
  status: Status;
  detail: string;
  hint?: string; // shown for warn/fail to tell the user how to fix it
}

export interface Summary {
  ok: number;
  warned: number;
  failed: number;
  skipped: number;
  exitCode: number;
}

// Pure: fold a list of checks into counts + an exit code. A failure is fatal
// (exit 1); warnings and skips are not. Kept side-effect-free for unit tests.
export function summarize(checks: Check[]): Summary {
  const s: Summary = { ok: 0, warned: 0, failed: 0, skipped: 0, exitCode: 0 };
  for (const c of checks) {
    if (c.status === "ok") s.ok++;
    else if (c.status === "warn") s.warned++;
    else if (c.status === "fail") s.failed++;
    else s.skipped++;
  }
  s.exitCode = s.failed > 0 ? 1 : 0;
  return s;
}

const MB = 1024 * 1024;
const fmtMB = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

// Repo root, derived from this file's location (tools/driver/src/doctor.ts).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ---------------------------------------------------------------------------
// Environment checks (no game required)
// ---------------------------------------------------------------------------

// Testable in isolation: given a version string, is Node new enough?
export function checkNodeVersion(version: string, min = 18): Check {
  const major = parseInt(version.replace(/^v/, "").split(".")[0] ?? "0", 10);
  if (!Number.isFinite(major) || major === 0) {
    return { name: "node version", status: "warn", detail: `unrecognized (${version})` };
  }
  if (major < min) {
    return {
      name: "node version",
      status: "fail",
      detail: `${version} — need >= ${min}`,
      hint: `nvm install ${min} && nvm use ${min}`,
    };
  }
  return { name: "node version", status: "ok", detail: version };
}

function checkDatabase(): Check[] {
  const out: Check[] = [];
  const info = dbFileInfo();
  if (!info.exists) {
    out.push({
      name: "LocalStorage.sqlite",
      status: "fail",
      detail: "not found",
      hint: "Start Civ 7 once so the game creates it.",
    });
    return out;
  }

  const integrity = integrityCheck();
  if (!integrity.ok) {
    out.push({
      name: "sqlite integrity",
      status: "fail",
      detail: integrity.detail,
      hint: "Close Civ 7, then `npm run wipe -- --force`, or delete LocalStorage.sqlite and let the game recreate it.",
    });
  } else {
    const sizeWarn = info.sizeBytes > 50 * MB;
    out.push({
      name: "sqlite integrity",
      status: sizeWarn ? "warn" : "ok",
      detail: sizeWarn ? `ok, but large (${fmtMB(info.sizeBytes)})` : `ok (${fmtMB(info.sizeBytes)})`,
      hint: sizeWarn ? "Consider `npm run wipe -- --force` to shed stale turn data." : undefined,
    });
  }

  const stats = civretroKeyStats();
  if (stats) {
    const bloat = stats.totalBytes > 20 * MB;
    out.push({
      name: "civretro data",
      status: bloat ? "warn" : "ok",
      detail: `${stats.count} keys, ${stats.sessions} session(s), ${fmtMB(stats.totalBytes)}`,
      hint: bloat ? "`npm run wipe -- --force` clears recorded turn data." : undefined,
    });
  }
  return out;
}

function checkManifestDir(): Check {
  if (!existsSync(MANIFEST_DIR)) {
    // Not fatal — drive.ts creates it on first run.
    return { name: "manifest dir", status: "ok", detail: "absent (created on first run)" };
  }
  try {
    accessSync(MANIFEST_DIR, fsc.W_OK);
  } catch {
    return {
      name: "manifest dir",
      status: "fail",
      detail: "exists but not writable",
      hint: `Check permissions on ${MANIFEST_DIR}`,
    };
  }
  const count = readdirSync(MANIFEST_DIR).filter((f) => f.endsWith(".json")).length;
  return { name: "manifest dir", status: "ok", detail: `writable, ${count} manifest(s)` };
}

function hashFile(p: string): string {
  return createHash("sha1").update(readFileSync(p)).digest("hex");
}

function checkModsDeployed(): Check[] {
  const out: Check[] = [];
  if (!existsSync(MODS_DIR)) {
    out.push({
      name: "mods deployed",
      status: "fail",
      detail: `Mods dir not found: ${MODS_DIR}`,
      hint: "Is this the right Civ 7 install path?",
    });
    return out;
  }

  for (const mod of CIVRETRO_MODS) {
    const deployedDir = join(MODS_DIR, mod);
    if (!existsSync(deployedDir)) {
      out.push({
        name: `mod: ${mod}`,
        status: "fail",
        detail: "not deployed",
        hint: "Deploy the mods (copy mod/ into the Civ 7 Mods dir).",
      });
      continue;
    }

    // Stale-deploy check: compare deployed ui/*.js against the repo copy.
    const repoUi = join(REPO_ROOT, "mod", mod, "ui");
    const deployedUi = join(deployedDir, "ui");
    let stale: string[] = [];
    if (existsSync(repoUi) && existsSync(deployedUi)) {
      for (const f of readdirSync(repoUi).filter((f) => f.endsWith(".js"))) {
        const a = join(repoUi, f);
        const b = join(deployedUi, f);
        if (!existsSync(b) || hashFile(a) !== hashFile(b)) stale.push(f);
      }
    }
    if (stale.length > 0) {
      out.push({
        name: `mod: ${mod}`,
        status: "warn",
        detail: `deployed, but ${stale.join(", ")} differ(s) from repo`,
        hint: "Redeploy the mod so the game runs current code.",
      });
    } else {
      out.push({ name: `mod: ${mod}`, status: "ok", detail: "deployed, matches repo" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live game checks (need CDP)
// ---------------------------------------------------------------------------

// Globals required to *launch* a game (present in the shell) vs. those that
// only exist once a game is running. Checking in-game globals at the main menu
// is a false failure — Autoplay/Notifications/Game load with the match.
const SHELL_GLOBALS = ["Configuration", "Network", "UI"];
const INGAME_GLOBALS = ["Game", "GameContext", "Autoplay", "Notifications"];

async function checkLiveGame(): Promise<Check[]> {
  const out: Check[] = [];
  const cdp = new CDP();
  try {
    await cdp.connect();
  } catch {
    out.push({
      name: "CDP endpoint",
      status: "fail",
      detail: "unreachable — Civ 7 not running, or missing -dev flag",
      hint: "Launch Civ 7 with -dev (Steam → Properties → Launch Options → -dev).",
    });
    out.push({ name: "at main menu", status: "skip", detail: "no CDP connection" });
    out.push({ name: "game globals", status: "skip", detail: "no CDP connection" });
    return out;
  }

  out.push({ name: "CDP endpoint", status: "ok", detail: "reachable" });

  let inShell: boolean | null = null;
  try {
    inShell = await cdp.eval<boolean>("UI.isInShell()");
    if (inShell) {
      out.push({ name: "at main menu", status: "ok", detail: "in shell — ready to launch" });
    } else {
      out.push({
        name: "at main menu",
        status: "warn",
        detail: "a game is in progress",
        hint: "Exit to the main menu (`npm run exit`) before a fresh drive.",
      });
    }
  } catch (e) {
    out.push({ name: "at main menu", status: "warn", detail: `UI.isInShell() failed: ${(e as Error).message}` });
  }

  // Only require the globals appropriate to the current context. In the shell
  // that's the launch prerequisites; in-game we additionally expect the
  // driving globals (Autoplay etc.).
  const need = inShell === false ? [...SHELL_GLOBALS, ...INGAME_GLOBALS] : SHELL_GLOBALS;
  const label = inShell === false ? "in-game globals" : "launch globals";
  try {
    const missing = await cdp.eval<string[]>(`
      (function() {
        var need = ${JSON.stringify(need)};
        return need.filter(function(n) { return typeof window[n] === "undefined"; });
      })()
    `);
    if (missing.length === 0) {
      out.push({ name: label, status: "ok", detail: `${need.join(", ")} present` });
    } else {
      out.push({
        name: label,
        status: "fail",
        detail: `missing: ${missing.join(", ")}`,
        hint: "Game context not fully loaded, or a mod failed to initialize.",
      });
    }
  } catch (e) {
    out.push({ name: label, status: "warn", detail: `probe failed: ${(e as Error).message}` });
  }

  await cdp.close();
  return out;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const ICON: Record<Status, string> = { ok: "✓", warn: "!", fail: "✗", skip: "–" };

function printCheck(c: Check) {
  console.log(`  ${ICON[c.status]} ${c.name.padEnd(20)} ${c.detail}`);
  if (c.hint && (c.status === "fail" || c.status === "warn")) {
    console.log(`      → ${c.hint}`);
  }
}

async function main() {
  console.log("civretro driver — doctor\n");

  const checks: Check[] = [
    checkNodeVersion(process.version),
    ...checkDatabase(),
    checkManifestDir(),
    ...checkModsDeployed(),
    ...(await checkLiveGame()),
  ];

  for (const c of checks) printCheck(c);

  const s = summarize(checks);
  console.log(
    `\n${s.ok} ok, ${s.warned} warning(s), ${s.failed} failure(s)` +
      (s.skipped ? `, ${s.skipped} skipped` : "")
  );
  if (s.exitCode === 0 && s.warned === 0) console.log("All clear — ready to drive.");
  else if (s.exitCode === 0) console.log("Ready to drive (with warnings above).");
  else console.log("Not ready — resolve the failures above before driving.");

  process.exit(s.exitCode);
}

// Only run when invoked directly, so the pure helpers can be imported in tests.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
