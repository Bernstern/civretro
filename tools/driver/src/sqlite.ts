import { existsSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { DB_PATH, ORIGIN } from "./paths.js";

// Open read-only so we never corrupt the game's database.
let db: Database.Database | null = null;

function getDb(): Database.Database {
  // busy_timeout: a live game writing civretro keys can hold a short write
  // lock; without this, a concurrent read fails with SQLITE_BUSY instead of
  // simply waiting the writer out.
  if (!db) db = new Database(DB_PATH, { readonly: true, fileMustExist: true, timeout: 3000 });
  return db;
}

// Synchronous sleep via Atomics.wait on a throwaway buffer — blocks this
// thread without a hot busy-wait spin. Used only for listCivretroKeys's
// bounded empty-result retry below.
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function readLS(key: string): string | null {
  try {
    const row = getDb().prepare('SELECT value FROM "Values" WHERE id = ? AND key = ?').get(ORIGIN, key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export function readLSJson<T>(key: string): T | null {
  const raw = readLS(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Health-check helpers (used by `doctor`). Each opens its own short-lived
// read-only handle so a corrupt DB can't poison the cached module handle.
// ---------------------------------------------------------------------------

export interface DbFileInfo {
  exists: boolean;
  sizeBytes: number;
}

export function dbFileInfo(): DbFileInfo {
  if (!existsSync(DB_PATH)) return { exists: false, sizeBytes: 0 };
  return { exists: true, sizeBytes: statSync(DB_PATH).size };
}

// Run SQLite's own integrity check. Returns ok=false with a reason if the file
// is missing, unreadable, or reports corruption.
export function integrityCheck(): { ok: boolean; detail: string } {
  if (!existsSync(DB_PATH)) return { ok: false, detail: "file not found" };
  let handle: Database.Database | null = null;
  try {
    handle = new Database(DB_PATH, { readonly: true, fileMustExist: true, timeout: 3000 });
    const rows = handle.pragma("integrity_check(100)") as { integrity_check: string }[];
    const messages = rows.map((r) => r.integrity_check);
    if (messages.length === 1 && messages[0] === "ok") return { ok: true, detail: "ok" };
    return { ok: false, detail: messages.slice(0, 3).join("; ") };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    handle?.close();
  }
}

export interface CivretroKeyStats {
  count: number;
  totalBytes: number;
  sessions: number; // distinct civretro:<sessionId>:t:N session prefixes
}

// Count civretro keys and their byte footprint. Returns null if the DB can't
// be opened (caller reports that separately via integrityCheck).
export function civretroKeyStats(): CivretroKeyStats | null {
  if (!existsSync(DB_PATH)) return null;
  let handle: Database.Database | null = null;
  try {
    handle = new Database(DB_PATH, { readonly: true, fileMustExist: true, timeout: 3000 });
    const rows = handle
      .prepare(`SELECT key, LENGTH(value) AS len FROM "Values" WHERE id = ? AND key LIKE 'civretro:%'`)
      .all(ORIGIN) as { key: string; len: number }[];
    const sessions = new Set<string>();
    let totalBytes = 0;
    for (const r of rows) {
      totalBytes += r.len ?? 0;
      const m = r.key.match(/^civretro:(s[a-z0-9]+):t:/);
      const sessionId = m?.[1];
      if (sessionId !== undefined) sessions.add(sessionId);
    }
    return { count: rows.length, totalBytes, sessions: sessions.size };
  } catch {
    return null;
  } finally {
    handle?.close();
  }
}

export interface CivretroKeyRow {
  key: string;
  value: string;
}

// Bulk-read every civretro:* key + value in one query. Used by `validate` to
// reconstruct session/turn/manifest state without an N+1 query per key.
// Returns [] if the DB can't be opened (caller's own DB checks report that).
//
// F10 (2026-07-11 acceptance corpus): while a game is actively recording,
// this query was observed to transiently return zero rows about 1/3 of the
// time — not a SQLITE_BUSY error (the busy_timeout above already covers
// that), but a logically-empty read racing a writer's transaction commit.
// Retry up to 2 more times with a short sleep before accepting an empty
// result as real.
export function listCivretroKeys(): CivretroKeyRow[] {
  if (!existsSync(DB_PATH)) return [];
  let handle: Database.Database | null = null;
  try {
    handle = new Database(DB_PATH, { readonly: true, fileMustExist: true, timeout: 3000 });
    const query = (): CivretroKeyRow[] =>
      (handle as Database.Database)
        .prepare(`SELECT key, value FROM "Values" WHERE id = ? AND key LIKE 'civretro:%'`)
        .all(ORIGIN) as CivretroKeyRow[];

    let rows = query();
    for (let attempt = 0; attempt < 2 && rows.length === 0; attempt++) {
      sleepSync(150);
      rows = query();
    }
    return rows;
  } catch {
    return [];
  } finally {
    handle?.close();
  }
}
