// exitflow.ts — verified exit back to the Civ 7 main menu.
//
// `engine.call("exitToMainMenu")` can fail (or lie) silently after an age
// transition: the new JS context is still initializing, the eval throws or
// times out, and a bare `catch {}` around it used to swallow that failure
// entirely — the driver would declare victory while Autoplay kept running
// and the game kept recording turns.
//
// exitToShell() instead treats the exit as unverified until UI.isInShell()
// actually reports true, and retries the whole exit call a bounded number of
// times if it doesn't. It never throws and never hangs: every eval is
// time-bounded and every poll loop is bounded by a fixed number of iterations
// rather than wall-clock time, so a fake/instant `sleep` (as used in tests)
// can't turn a bounded loop into a real-time stall.

// Minimal structural interface so tests can inject a fake CDP client; the
// real `CDP` class (cdp.ts) satisfies this without change.
export interface CdpLike {
  eval<T = unknown>(js: string, timeoutMs?: number): Promise<T>;
}

export interface ExitOptions {
  attempts?: number;               // exit-call rounds to try (default 3)
  evalTimeoutMs?: number;          // timeout for the exitToMainMenu call (default 10s)
  pollMs?: number;                 // delay between isInShell polls (default 2s)
  settleMs?: number;                // max time to poll per round (default 20s)
  sleep?: (ms: number) => Promise<void>; // injectable so tests run instantly
}

export interface ExitResult {
  ok: boolean;
  attempts: number; // rounds actually attempted (1..attempts)
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Best-effort: stop autoplay before exiting so it isn't left running if the
// exit itself fails. Never throws — a failure here just means we proceed to
// the exit attempt anyway.
async function stopAutoplay(cdp: CdpLike, evalTimeoutMs: number): Promise<void> {
  try {
    await cdp.eval("try { Autoplay.setActive(false); } catch(e) {}", evalTimeoutMs);
  } catch {
    // ignore — best-effort only
  }
}

async function isInShell(cdp: CdpLike, evalTimeoutMs: number): Promise<boolean> {
  try {
    return (await cdp.eval<boolean>("UI.isInShell()", evalTimeoutMs)) === true;
  } catch {
    return false;
  }
}

// Attempt the exitToMainMenu call once. Failures are caught here (not left to
// the caller) because a failed call still might have landed — we verify by
// polling isInShell regardless of whether this resolves or throws.
async function attemptExitCall(cdp: CdpLike, evalTimeoutMs: number): Promise<void> {
  try {
    await cdp.eval('engine.call("exitToMainMenu")', evalTimeoutMs);
  } catch {
    // ignore — verified by polling isInShell below, not by this call succeeding
  }
}

/**
 * Return the game to the main menu, verifying the transition actually
 * happened (rather than trusting a fire-and-forget `exitToMainMenu` call).
 *
 * Up to `attempts` rounds: fire the exit call, then poll `UI.isInShell()`
 * every `pollMs` for up to `settleMs`. Returns as soon as any poll reports
 * `true`. If every round is exhausted without ever seeing the shell, returns
 * `{ ok: false, attempts }` — this function never throws and never hangs.
 */
export async function exitToShell(cdp: CdpLike, opts: ExitOptions = {}): Promise<ExitResult> {
  const attempts = opts.attempts ?? 3;
  const evalTimeoutMs = opts.evalTimeoutMs ?? 10_000;
  const pollMs = opts.pollMs ?? 2000;
  const settleMs = opts.settleMs ?? 20_000;
  const sleep = opts.sleep ?? realSleep;

  await stopAutoplay(cdp, evalTimeoutMs);

  // Bounded by iteration count, not wall-clock time, so an instant/fake
  // `sleep` (as injected by tests) can't turn this into a real-time stall.
  const pollsPerRound = Math.max(1, Math.ceil(settleMs / pollMs));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await attemptExitCall(cdp, evalTimeoutMs);

    for (let poll = 0; poll < pollsPerRound; poll++) {
      if (await isInShell(cdp, evalTimeoutMs)) {
        return { ok: true, attempts: attempt };
      }
      if (poll < pollsPerRound - 1) {
        await sleep(pollMs);
      }
    }
  }

  return { ok: false, attempts };
}
