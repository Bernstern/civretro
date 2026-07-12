import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { CDP, connectWithRetry, sleep, tryEval } from "./cdp.js";
import { exitToShell } from "./exitflow.js";
import { MANIFEST_DIR } from "./paths.js";
import { readLSJson } from "./sqlite.js";

// Bounded budget for reconnecting after an age transition (pollUntilDone) and
// for exitToShell's fresh-socket verification polls. Age transitions are
// real page navigations that kill the JS execution context a held socket was
// bound to (F2/F12) — only a freshly-connected socket is guaranteed to bind
// the live, post-navigation context.
const FRESH_CONNECT_MAX_MS = 30_000;
const freshConnect = () => connectWithRetry(FRESH_CONNECT_MAX_MS, { pollMs: 1000 });

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function log(msg: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (flag: string, def: string) => {
    const i = argv.indexOf(flag);
    const next = i >= 0 ? argv[i + 1] : undefined;
    return next ?? def;
  };
  const turns = parseInt(get("--turns", "10"), 10);
  // Default timeout: 8s/turn + 90s buffer. Online speed at 2 players runs ~4s/turn;
  // 2× headroom keeps the bound tight enough to catch hangs quickly.
  const defaultTimeoutS = turns * 8 + 90;
  const timeoutS = parseInt(get("--timeout", String(defaultTimeoutS)), 10);
  return {
    turns,
    players: parseInt(get("--players", "2"), 10),
    speed: get("--speed", "online"),
    mapSize: get("--map-size", "tiny"),
    seed: argv.includes("--seed") ? parseInt(get("--seed", "0"), 10) : null,
    timeoutMs: timeoutS * 1000,
  };
}

// ---------------------------------------------------------------------------
// Harness config & state — written to localStorage before each game launch.
// The harness mod reads these to configure Autoplay and track global turns.
// ---------------------------------------------------------------------------

interface HarnessConfig {
  turns: number; // global turn target (0 = unlimited)
  observeAs: number; // player index to observe as (-1 = omniscient)
  returnAs: number; // player index to return control to when done
  runId: string; // unique per-launch; harness uses it to detect a fresh game
}

interface HarnessState {
  runId: string; // matches HarnessConfig.runId; harness resets turnsPlayed if mismatch
  turnsPlayed: number;
}

interface GameOverSignal {
  sessionId: string | null;
  reason: string;
  ageTurn: number | null;
  globalTurn: number | null;
  ts: number;
  runId?: string; // present in harness v2+; used to reject stale signals
}

function generateRunId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Minimal structural type so localStorage helpers (and scrubControlKeys
// below) can be exercised in unit tests against a fake CDP without a real
// WebSocket connection. The real CDP class (cdp.ts) satisfies this without
// change.
interface EvalLike {
  eval<T = unknown>(js: string, timeoutMs?: number): Promise<T>;
}

// EvalLike plus close() — what a fresh-connect factory hands back. Kept
// structural (rather than the concrete CDP class) so scrubControlKeys stays
// unit-testable against a fake socket.
interface CloseableEvalLike extends EvalLike {
  close(): Promise<void>;
}

// Set a localStorage key inside the Civ 7 JS context.
// Double-stringify so the value arrives as a JS string literal regardless of content.
async function setLS(cdp: EvalLike, key: string, value: unknown): Promise<void> {
  await cdp.eval(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(value))})`);
}

async function removeLS(cdp: EvalLike, key: string): Promise<void> {
  await cdp.eval(`localStorage.removeItem(${JSON.stringify(key)})`);
}

// ---------------------------------------------------------------------------
// Control-key scrub — run at the end of every drive, success or failure, so
// a stale civretro:config / civretro:harness_state row can never poison a
// later human game's session identity.
//
// Overwrite, never removeItem: localStorage.removeItem only clears the
// Coherent Gameface in-context cache — the row SURVIVES in
// LocalStorage.sqlite (see .claude/rules/mods.md's key-blind-getItem note:
// writes persist to sqlite under their true key regardless of in-context
// read/clear behavior). A later human game resolves civretro:config through
// that same sqlite-backed, key-blind slot-0 read, so a leftover
// driver-shaped config would still be visible to it even after removeItem.
// Writing sqlite directly while the game runs is forbidden (corruption
// risk), so overwriting via setItem from inside the live context is the only
// safe cleanup. `{}` is deliberate, not arbitrary: it fails the harness's
// isDriverConfig() shape gate (no numeric turns/observeAs/returnAs, no
// string runId) so a resumed human game stays passive, and the recorder's
// `(cfg && cfg.runId) || null` read yields a null configRunId — exactly the
// human-game shape.
//
// Best-effort on two sockets: the one we're already holding (cheap, usually
// fine) and, if a fresh-connect factory is available, a freshly-connected
// one too — the held socket may be dead post-transition (see
// reconnectAfterAgeTransition above and exitflow.ts's module header for the
// full F2/F12 story), so only a fresh connect is guaranteed to bind the
// live, current execution context. Never throws.
export async function scrubControlKeys(held: EvalLike, connect?: () => Promise<CloseableEvalLike>): Promise<void> {
  const scrub = (target: EvalLike) =>
    Promise.all([setLS(target, "civretro:config", {}), setLS(target, "civretro:harness_state", {})]);

  try {
    await scrub(held);
  } catch {
    // ignore — held socket may be evaluating into a dead post-transition
    // context; the fresh-socket attempt below is what actually matters.
  }

  if (!connect) return;
  let fresh: CloseableEvalLike | null = null;
  try {
    fresh = await connect();
    await scrub(fresh);
  } catch {
    // ignore — no fresh socket available right now, or the eval failed;
    // this whole function is best-effort cleanup, never fatal.
  } finally {
    if (fresh) {
      try {
        await fresh.close();
      } catch {
        // ignore — best-effort cleanup
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Game setup
// ---------------------------------------------------------------------------

interface LaunchContext {
  config: HarnessConfig;
  state: HarnessState;
}

async function configureAndLaunch(cdp: CDP, args: ReturnType<typeof parseArgs>): Promise<LaunchContext> {
  const runId = generateRunId();

  const config: HarnessConfig = {
    turns: args.turns,
    observeAs: -1,
    returnAs: 0,
    runId,
  };

  const state: HarnessState = {
    runId,
    turnsPlayed: 0,
  };

  await setLS(cdp, "civretro:config", config);
  await setLS(cdp, "civretro:harness_state", state);
  await removeLS(cdp, "civretro:game_over");
  await setLS(cdp, "civretro:debug", "1");
  log(`localStorage written (runId=${runId})`);

  const speedMap: Record<string, string> = {
    online: "GAMESPEED_ONLINE",
    quick: "GAMESPEED_QUICK",
    standard: "GAMESPEED_STANDARD",
    epic: "GAMESPEED_EPIC",
  };
  const sizeMap: Record<string, string> = {
    tiny: "MAPSIZE_TINY",
    small: "MAPSIZE_SMALL",
    standard: "MAPSIZE_STANDARD",
    large: "MAPSIZE_LARGE",
  };

  const speed = speedMap[args.speed];
  if (!speed) throw new Error(`Unknown --speed "${args.speed}". Valid: ${Object.keys(speedMap).join(", ")}`);
  const mapSize = sizeMap[args.mapSize];
  if (!mapSize) throw new Error(`Unknown --map-size "${args.mapSize}". Valid: ${Object.keys(sizeMap).join(", ")}`);

  await cdp.eval("Configuration.editGame().reset()");
  await sleep(500);

  if (args.seed != null) {
    await cdp.eval(
      `Configuration.editMap().setMapSeed(${args.seed}); Configuration.editGame().setGameSeed(${args.seed});`,
    );
  }
  await cdp.eval(`Configuration.editGame().setGameSpeedType("${speed}")`);
  await cdp.eval(`Configuration.editMap().setMapSize("${mapSize}")`);

  const playerSetup = `(function() {
    var ids = Configuration.getGame().inUsePlayerIDs;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (i < ${args.players}) {
        Configuration.editPlayer(id).setSlotStatus(SlotStatus.SS_COMPUTER);
      } else {
        Configuration.editPlayer(id).setSlotStatus(SlotStatus.SS_CLOSED);
      }
    }
    return 'configured ' + ${args.players} + ' AI players';
  })()`;
  log(await cdp.eval<string>(playerSetup));

  log("launching game...");
  await cdp.eval("Network.hostGame(ServerType.SERVER_TYPE_NONE)");
  return { config, state };
}

// ---------------------------------------------------------------------------
// Post-launch reconnect
// ---------------------------------------------------------------------------

async function waitForGameReady(maxMs: number): Promise<CDP> {
  log("waiting for game to load...");
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    try {
      const cdp = new CDP();
      await cdp.connect();
      const ready = await tryEval<boolean>(
        cdp,
        `typeof Game !== 'undefined' && typeof Game.turn !== 'undefined'`,
        false,
      );
      if (ready) {
        log("game ready");
        return cdp;
      }
      await cdp.close();
    } catch {
      // still loading
    }
  }
  throw new Error("game never became ready");
}

// ---------------------------------------------------------------------------
// Autoplay
// ---------------------------------------------------------------------------

async function activateAutoplay(cdp: CDP): Promise<string> {
  return tryEval<string>(
    cdp,
    `
    (function() {
      try {
        if (typeof Autoplay === 'undefined') return 'unavailable';
        Autoplay.setReturnAsPlayer(0);
        Autoplay.setObserveAsPlayer(-1);
        try { Configuration.getUser().setLockedValue("QuickMovement", true); } catch(_) {}
        try { Configuration.getUser().setLockedValue("QuickCombat",   true); } catch(_) {}
        var was = Autoplay.isActive;
        if (!was) Autoplay.setActive(true);
        return (was ? 'already-active' : 'activated') + ':' + Autoplay.isActive;
      } catch(e) { return 'err:' + e.message; }
    })()
  `,
    "unavailable",
  );
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

async function dismissNotifications(cdp: CDP): Promise<number> {
  const raw = await tryEval<string>(
    cdp,
    `
    (function() {
      try {
        var out = [];
        var ids = new Set();
        for (var pid = 0; pid < 8; pid++) {
          try {
            var nids = Notifications.getIdsForPlayer(pid);
            if (nids) for (var i = 0; i < nids.length; i++) ids.add(nids[i]);
          } catch(_) {}
        }
        ids.forEach(function(nid) {
          try {
            var canDismiss = !!Notifications.canUserDismissNotification(nid);
            var type = '';
            var summary = '';
            try { type = String(Notifications.getType(nid)); } catch(_) {}
            try { summary = String(Notifications.getSummary(nid)); } catch(_) {}
            if (canDismiss) Notifications.dismiss(nid);
            out.push({ nid: nid, type: type, summary: summary, dismissed: canDismiss });
          } catch(_) {}
        });
        return JSON.stringify(out);
      } catch(e) { return JSON.stringify([]); }
    })()
  `,
    "[]",
  );

  const notifications: Array<{ nid: number; type: string; summary: string; dismissed: boolean }> = JSON.parse(raw);

  let dismissed = 0;
  for (const n of notifications) {
    log(`  notification id=${n.nid} type=${n.type} summary="${n.summary}" dismissed=${n.dismissed}`);
    if (n.dismissed) dismissed++;
  }
  return dismissed;
}

// ---------------------------------------------------------------------------
// Recorder index + game-over — read from sqlite, not CDP eval.
//
// The recorder and harness mods write to localStorage from within the game's
// mod execution context. CDP Runtime.evaluate runs in the main page context.
// These share the same sqlite backing store but have separate in-memory caches,
// so CDP eval sees stale data. Reading sqlite directly gives live values.
// ---------------------------------------------------------------------------

interface RecorderIndex {
  sessionId: string;
  turns: number[];
  latest: number; // globalTurn of last recorded turn (continuous across ages)
  totalTurns: number; // same as latest; kept for compat
}

function readRecorderIndex(): RecorderIndex | null {
  const v = readLSJson<RecorderIndex>("civretro:index");
  if (!v || typeof v.sessionId !== "string" || typeof v.latest !== "number" || typeof v.totalTurns !== "number")
    return null;
  return v;
}

function readGameOver(runId: string, debug = false): GameOverSignal | null {
  const signal = readLSJson<GameOverSignal>("civretro:game_over");
  if (debug) log(`  game_over sqlite: ${JSON.stringify(signal)}`);
  if (!signal) return null;
  if (!signal.reason || typeof signal.reason !== "string") {
    if (debug) log(`  game_over rejected: no valid reason field`);
    return null;
  }
  if (signal.runId && signal.runId !== runId) {
    if (debug) log(`  game_over rejected: runId mismatch (got ${signal.runId}, want ${runId})`);
    return null;
  }
  return signal;
}

// ---------------------------------------------------------------------------
// Main poll loop
// ---------------------------------------------------------------------------

function finalizeHistory(
  history: SessionEntry[],
  activeSession: string | null,
  sessionStartGlobal: number,
  finalTurns: number,
): SessionEntry[] {
  if (activeSession === null) return history;
  return [...history, { sessionId: activeSession, globalStart: sessionStartGlobal, globalEnd: finalTurns }];
}

interface SessionEntry {
  sessionId: string;
  globalStart: number;
  globalEnd: number;
}

interface PollResult {
  turns: number;
  reason: string;
  elapsed: number;
  sessions: SessionEntry[];
}

// Mutable box so pollUntilDone can swap in a fresh connection mid-loop while
// the caller (main) still sees the current socket once polling returns.
export interface CdpHolder {
  cdp: CDP;
}

// Age transition detected (recorder started a new session): the old socket's
// execution context is dead (F2/F12). Try to bind a fresh one; if that fails
// (game mid-transition), log loudly and keep the old socket rather than
// aborting — sqlite-based turn tracking (readRecorderIndex/readGameOver)
// doesn't depend on CDP at all, so the drive can keep making progress with a
// degraded (autoplay-keepalive-only) connection.
async function reconnectAfterAgeTransition(holder: CdpHolder): Promise<void> {
  log("age transition detected — reconnecting CDP on a fresh socket...");
  try {
    const fresh = await freshConnect();
    const stale = holder.cdp;
    holder.cdp = fresh;
    await stale.close();
    log("CDP reconnected");
  } catch (e) {
    log(
      `WARNING: failed to reconnect CDP after age transition (${e instanceof Error ? e.message : String(e)}) — ` +
        "continuing with the existing socket; sqlite-based turn tracking is unaffected",
    );
  }
}

async function pollUntilDone(
  cdpHolder: CdpHolder,
  runId: string,
  targetTurns: number,
  timeoutMs: number,
): Promise<PollResult> {
  const start = Date.now();
  const deadline = start + timeoutMs;
  // No recorder progress for half the total budget (min 60s) → abort as hung.
  const hangMs = Math.max(60_000, timeoutMs / 2);

  // Snapshot the session that was in the index when the game loaded.
  // The recorder will switch to a new sessionId once it fires GameStarted for
  // this game; we ignore turn counts until that happens so stale sqlite data
  // from the previous game doesn't trigger a false turn-limit hit.
  const priorSession = readRecorderIndex()?.sessionId ?? null;

  let lastProgressAt = Date.now();
  let lastRecordedTurn = -1; // global turns (accumulated across ages)
  let lastAutoplayState = "";

  // Age-transition accumulator: each age creates a new recorder session and
  // resets idx.latest back to 1. We sum up completed-age turn counts so that
  // lastRecordedTurn always reflects true global turns across all ages.
  let accumulatedTurns = 0; // sum of turns from all completed ages
  let activeSession: string | null = null;
  let activeSessionMax = 0; // highest idx.latest seen in the current age
  let sessionStartGlobal = 1; // globalTurn when current session began
  const sessionHistory: SessionEntry[] = [];

  while (Date.now() < deadline) {
    await sleep(2000);

    // 1. Keep Autoplay active.
    const apState = await activateAutoplay(cdpHolder.cdp);
    if (apState !== lastAutoplayState) {
      log(`autoplay: ${apState}`);
      lastAutoplayState = apState;
    }

    // 2. Dismiss pending notifications
    await dismissNotifications(cdpHolder.cdp);

    // 3. Read recorder index — source of truth for global turns played.
    const idx = readRecorderIndex();
    if (idx !== null && idx.sessionId !== priorSession) {
      // Detect age transition: session changed → finalize previous age.
      if (activeSession !== null && idx.sessionId !== activeSession) {
        const prevEnd = accumulatedTurns + activeSessionMax;
        sessionHistory.push({ sessionId: activeSession, globalStart: sessionStartGlobal, globalEnd: prevEnd });
        sessionStartGlobal = prevEnd + 1;
        accumulatedTurns += activeSessionMax;
        activeSessionMax = 0;
        // The age transition that just changed the recorder session is a
        // real page navigation — the held socket's execution context is
        // dead (F2/F12). Reconnect before the next iteration evaluates
        // anything on it.
        await reconnectAfterAgeTransition(cdpHolder);
      }
      activeSession = idx.sessionId;

      const ageTurn = idx.latest;
      if (ageTurn > activeSessionMax) activeSessionMax = ageTurn;
      const globalTurn = accumulatedTurns + ageTurn;

      if (globalTurn !== lastRecordedTurn) {
        log(`recorder: session=${idx.sessionId} turn=${globalTurn}/${targetTurns}`);
        lastRecordedTurn = globalTurn;
        lastProgressAt = Date.now();
      }

      // Driver-enforced turn limit — authoritative, since the harness's
      // in-harness localStorage counter loses state across age reloads.
      if (targetTurns > 0 && lastRecordedTurn >= targetTurns) {
        log(`turn target reached (${lastRecordedTurn}/${targetTurns}) — stopping autoplay`);
        await tryEval(cdpHolder.cdp, `try { Autoplay.setActive(false); } catch(e) {}`, undefined);
        await sleep(1500); // let AutoplayEnded fire and harness write game_over
        const go = readGameOver(runId);
        const finalTurns = go?.globalTurn ?? lastRecordedTurn;
        const finalSessions = finalizeHistory(sessionHistory, activeSession, sessionStartGlobal, finalTurns);
        if (go) {
          if (go.globalTurn == null)
            log(`WARNING: game_over has no globalTurn — using recorder count ${lastRecordedTurn}`);
          log(`game over: reason=${go.reason} globalTurn=${finalTurns}`);
          return { turns: finalTurns, reason: go.reason, elapsed: Date.now() - start, sessions: finalSessions };
        }
        return { turns: finalTurns, reason: "turn_limit", elapsed: Date.now() - start, sessions: finalSessions };
      }
    }

    // 4. Check game_over signal written by the harness.
    const gameOver = readGameOver(runId, lastRecordedTurn < 0);
    if (gameOver) {
      const finalTurns = gameOver.globalTurn ?? lastRecordedTurn;
      const finalSessions = finalizeHistory(sessionHistory, activeSession, sessionStartGlobal, finalTurns);
      if (gameOver.globalTurn == null)
        log(`WARNING: game_over has no globalTurn — using recorder count ${lastRecordedTurn}`);
      log(`game over: reason=${gameOver.reason} globalTurn=${finalTurns}`);
      return { turns: finalTurns, reason: gameOver.reason, elapsed: Date.now() - start, sessions: finalSessions };
    }

    // 5. Hang detection — no recorder progress for half the total timeout.
    if (Date.now() - lastProgressAt > hangMs) {
      log(`WARNING: no recorder progress for ${Math.round(hangMs / 1000)}s — aborting`);
      const finalTurns = lastRecordedTurn >= 0 ? lastRecordedTurn : 0;
      return {
        turns: finalTurns,
        reason: "hang_detected",
        elapsed: Date.now() - start,
        sessions: finalizeHistory(sessionHistory, activeSession, sessionStartGlobal, finalTurns),
      };
    }
  }

  const finalTurns = lastRecordedTurn >= 0 ? lastRecordedTurn : 0;
  return {
    turns: finalTurns,
    reason: "timeout",
    elapsed: Date.now() - start,
    sessions: finalizeHistory(sessionHistory, activeSession, sessionStartGlobal, finalTurns),
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs();
  log(
    `civretro driver — turns=${args.turns} players=${args.players} speed=${args.speed} map=${args.mapSize} timeout=${Math.round(args.timeoutMs / 1000)}s${args.seed != null ? ` seed=${args.seed}` : ""}`,
  );

  log("connecting to Civ 7...");
  let cdp = await connectWithRetry(60_000, { onWaiting: log });
  log("connected");

  const inShell = await cdp.eval<boolean>("UI.isInShell()");
  if (!inShell) {
    await cdp.close();
    throw new Error("A game is already running. Return to the main menu before launching the driver.");
  }

  const ctx = await configureAndLaunch(cdp, args);
  const config = ctx.config;
  const state = ctx.state;
  const runId = config.runId;
  await cdp.close();
  cdp = await waitForGameReady(120_000);

  // Re-write config & harness_state from inside the game context.
  // The shell-context writes go to sqlite, but Coherent Gameface's game-context
  // in-memory cache can start stale. Re-writing here ensures the harness sees
  // the correct values regardless of cache behavior.
  log(`applying harness config in game context (runId=${runId})...`);
  await setLS(cdp, "civretro:config", config);
  await setLS(cdp, "civretro:harness_state", state);
  await removeLS(cdp, "civretro:game_over");
  const verifyGO = await tryEval<string | null>(cdp, `localStorage.getItem('civretro:game_over')`, null);
  if (verifyGO) log(`  WARNING: game_over still present: ${verifyGO.slice(0, 80)}`);

  log("activating Autoplay...");
  for (let attempt = 0; attempt < 10; attempt++) {
    const result = await activateAutoplay(cdp);
    log(`  autoplay: ${result}`);
    if (result.startsWith("activated") || result.startsWith("already-active")) break;
    await sleep(1000);
  }

  // Belt-and-suspenders: call notifyUIReady from the driver side so the Begin
  // Game screen is dismissed even if the harness's whenReady callback already
  // ran before the driver had a chance to activate Autoplay.
  await tryEval(cdp, `try { UI.notifyUIReady(); } catch(e) {}`, undefined);

  log("running game...");
  const cdpHolder: CdpHolder = { cdp };
  const result = await pollUntilDone(cdpHolder, runId, args.turns, args.timeoutMs);

  // Write game manifest to disk (synchronous, no SQLite flush timing issues).
  // Viewers use this to stitch age sessions into a complete replay.
  if (result.sessions.length > 0) {
    const manifest = { runId, totalTurns: result.turns, sessions: result.sessions };
    try {
      mkdirSync(MANIFEST_DIR, { recursive: true });
      writeFileSync(join(MANIFEST_DIR, `${runId}.json`), JSON.stringify(manifest, null, 2));
      log(
        `manifest: ${result.sessions.length} session(s) → ${result.sessions.map((s) => `${s.sessionId}[${s.globalStart}-${s.globalEnd}]`).join(", ")}`,
      );
    } catch (e) {
      log(`WARNING: failed to write manifest: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  log("exiting to main menu...");
  // exitToMainMenu can fail (or lie) silently after an age transition — the
  // new context is still initializing and the eval throws or times out. Don't
  // trust a single fire-and-forget call: retry and verify on a fresh socket
  // before declaring success (see exitflow.ts).
  let exitResult: Awaited<ReturnType<typeof exitToShell>>;
  try {
    exitResult = await exitToShell(cdpHolder.cdp, freshConnect);
  } finally {
    // Runs on every exit path — success or failure — so a stale driver
    // config can never survive this drive (see scrubControlKeys above).
    await scrubControlKeys(cdpHolder.cdp, freshConnect);
    log("config scrubbed (best-effort)");
  }
  await cdpHolder.cdp.close();

  if (exitResult.ok) {
    log(`exited to main menu (verified, ${exitResult.attempts} attempt(s))`);
  } else {
    log(
      "ERROR: game did NOT return to main menu — autoplay may still be running; " +
        "run `pnpm run exit` or check the game",
    );
  }

  log(
    `done — turns=${result.turns} reason=${result.reason} elapsed=${Math.round(result.elapsed / 1000)}s exit=${exitResult.ok ? "ok" : "FAILED"}`,
  );

  if (!exitResult.ok) {
    process.exitCode = 2;
  }
}

// Only run when invoked directly, so scrubControlKeys/etc. stay importable
// in tests without kicking off a real drive (see doctor.ts/validate.ts).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? (e.stack ?? e.message) : e);
    process.exit(1);
  });
}
