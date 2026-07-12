// exitflow.ts — verified exit back to the Civ 7 main menu.
//
// A fire-and-forget exit call cannot be trusted — verify via UI.isInShell
// polling.
//
// exitToShell() instead treats the exit as unverified until UI.isInShell()
// actually reports true, and retries the whole exit call a bounded number of
// times if it doesn't. It never throws and never hangs: every eval is
// time-bounded and every poll loop is bounded by a fixed number of iterations
// rather than wall-clock time, so a fake/instant `sleep` (as used in tests)
// can't turn a bounded loop into a real-time stall.
//
// Root cause (F2/F12): exitToMainMenu — like any age transition — is a real
// page navigation (url flips through fs://game/root-loading.html) that
// destroys the JS execution context. A *held* CDP socket keeps evaluating
// into that dead pre-navigation world (isInShell stays false/times out)
// while a *freshly-connected* socket binds the live context and answers
// immediately. So verification (and the best-effort autoplay stop) must run
// on freshly-connected sockets, never on the socket that fired the exit call
// — that socket is exactly the one the failure mode leaves for dead.

import { sleep as realSleep } from "./cdp.js";

// Minimal structural interface so tests can inject a fake CDP client; the
// real `CDP` class (cdp.ts) satisfies this without change.
export interface CdpLike {
  eval<T = unknown>(js: string, timeoutMs?: number): Promise<T>;
}

export interface CdpConnection extends CdpLike {
  close(): Promise<void>;
}

// Bounded connect factory — e.g. `() => connectWithRetry(30_000)`. A rejected
// promise means "couldn't get a fresh socket right now" (game mid-shutdown
// etc.); callers here treat that as "not yet verified" and retry, never as a
// fatal error.
export type ConnectFn = () => Promise<CdpConnection>;

export interface ExitOptions {
  attempts?: number; // exit-call rounds to try (default 3)
  evalTimeoutMs?: number; // timeout for the exitToMainMenu call (default 10s)
  verifyTimeoutMs?: number; // timeout for fresh-socket isInShell polls (default 2500ms)
  pollMs?: number; // delay between isInShell polls (default 2s)
  settleMs?: number; // max time to poll per round (default 20s)
  sleep?: (ms: number) => Promise<void>; // injectable so tests run instantly
}

export interface ExitResult {
  ok: boolean;
  attempts: number; // rounds actually attempted (1..attempts)
}

async function withFreshConnection<T>(connect: ConnectFn, fallback: T, use: (fresh: CdpConnection) => Promise<T>) {
  let fresh: CdpConnection | null = null;
  try {
    fresh = await connect();
  } catch {
    return fallback; // couldn't get a fresh socket — treat as not-yet-verified
  }
  try {
    return await use(fresh);
  } catch {
    return fallback;
  } finally {
    try {
      await fresh.close();
    } catch {
      // ignore — best-effort cleanup
    }
  }
}

// Best-effort: stop autoplay before exiting so it isn't left running if the
// exit itself fails. Runs on a *fresh* socket — the held one is exactly the
// one a dead-context failure leaves behind. Never throws.
async function stopAutoplay(connect: ConnectFn, evalTimeoutMs: number): Promise<void> {
  await withFreshConnection(connect, undefined, (fresh) =>
    fresh.eval("try { Autoplay.setActive(false); } catch(e) {}", evalTimeoutMs),
  );
}

// Verify via a freshly-connected socket, never the held one (see module
// header). A failed connect or eval both mean "not verified yet".
async function isInShellFresh(connect: ConnectFn, evalTimeoutMs: number): Promise<boolean> {
  return withFreshConnection(
    connect,
    false,
    async (fresh) => (await fresh.eval<boolean>("UI.isInShell()", evalTimeoutMs)) === true,
  );
}

// Attempt the exitToMainMenu call once, on the currently-held socket.
// Failures are caught here (not left to the caller) because a failed call
// still might have landed — we verify by polling a fresh socket regardless
// of whether this resolves or throws.
async function attemptExitCall(cdp: CdpLike, evalTimeoutMs: number): Promise<void> {
  try {
    await cdp.eval('engine.call("exitToMainMenu")', evalTimeoutMs);
  } catch {
    // ignore — verified by polling a fresh socket below, not by this call succeeding
  }
}

/**
 * Return the game to the main menu, verifying the transition actually
 * happened (rather than trusting a fire-and-forget `exitToMainMenu` call).
 *
 * `cdp` fires the exit call itself. `connect` produces a fresh, independent
 * CDP connection for every verification poll (and the best-effort autoplay
 * stop) — required because `exitToMainMenu` is a page navigation that can
 * leave `cdp` evaluating into a dead execution context even when the exit
 * genuinely succeeded (see module header).
 *
 * Up to `attempts` rounds: fire the exit call, then poll `UI.isInShell()` on
 * a fresh socket every `pollMs` for up to `settleMs`. Returns as soon as any
 * poll reports `true`. If every round is exhausted without ever seeing the
 * shell, returns `{ ok: false, attempts }` — this function never throws and
 * never hangs.
 */
export async function exitToShell(cdp: CdpLike, connect: ConnectFn, opts: ExitOptions = {}): Promise<ExitResult> {
  const attempts = opts.attempts ?? 3;
  const evalTimeoutMs = opts.evalTimeoutMs ?? 10_000;
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? 2500;
  const pollMs = opts.pollMs ?? 2000;
  const settleMs = opts.settleMs ?? 20_000;
  const sleep = opts.sleep ?? realSleep;

  await stopAutoplay(connect, evalTimeoutMs);

  // Bounded by iteration count, not wall-clock time, so an instant/fake
  // `sleep` (as injected by tests) can't turn this into a real-time stall.
  const pollsPerRound = Math.max(1, Math.ceil(settleMs / pollMs));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await attemptExitCall(cdp, evalTimeoutMs);

    for (let poll = 0; poll < pollsPerRound; poll++) {
      if (await isInShellFresh(connect, verifyTimeoutMs)) {
        return { ok: true, attempts: attempt };
      }
      if (poll < pollsPerRound - 1) {
        await sleep(pollMs);
      }
    }
  }

  return { ok: false, attempts };
}
