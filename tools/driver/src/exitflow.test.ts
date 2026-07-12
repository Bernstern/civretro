import { describe, expect, it, vi } from "vitest";
import { type CdpConnection, type CdpLike, type ConnectFn, exitToShell } from "./exitflow.js";

// ---------------------------------------------------------------------------
// Fake CDP — scripted by js-string content, not a real WebSocket.
//
// The new contract splits responsibilities:
//   - `cdp` (a CdpLike) fires the exit call itself — it may be entirely dead
//     (the F2/F12 failure mode: a held socket evaluating into a torn-down
//     execution context) and exitToShell must still succeed via `connect`.
//   - `connect` produces a *fresh* CdpConnection for every verification poll
//     (and the best-effort autoplay-stop). This is what actually confirms
//     the exit happened.
// ---------------------------------------------------------------------------

type Reply<T> = { value: T } | { error: Error };

const ok = <T>(value: T): Reply<T> => ({ value });
const err = (message = "boom"): Reply<never> => ({ error: new Error(message) });

// Each queue is consumed front-to-back; once exhausted, the last entry
// repeats forever (so a test only needs to script the interesting prefix).
class ScriptedCdp implements CdpConnection {
  calls: string[] = [];
  closeCount = 0;
  private autoplay: Reply<unknown>[];
  private exit: Reply<unknown>[];
  private shell: Reply<boolean>[];

  constructor(
    opts: {
      autoplay?: Reply<unknown>[];
      exit?: Reply<unknown>[];
      shell?: Reply<boolean>[];
    } = {},
  ) {
    this.autoplay = opts.autoplay ?? [ok(undefined)];
    this.exit = opts.exit ?? [ok(undefined)];
    this.shell = opts.shell ?? [ok(true)];
  }

  async eval<T>(js: string): Promise<T> {
    this.calls.push(js);
    const queue = js.includes("Autoplay")
      ? this.autoplay
      : js.includes("exitToMainMenu")
        ? this.exit
        : js.includes("isInShell")
          ? this.shell
          : undefined;
    if (!queue) return undefined as T;
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    if (reply === undefined) return undefined as T;
    if ("error" in reply) throw reply.error;
    return reply.value as T;
  }

  async close(): Promise<void> {
    this.closeCount++;
  }
}

// A held socket that fails at everything — the F2/F12 "dead context" case:
// exit call throws, and (if it were ever queried, which it must not be under
// the new contract) isInShell would also fail.
function deadHeldCdp(): CdpLike {
  return {
    eval: async () => {
      throw new Error("context torn down");
    },
  };
}

// Connect factory: `connectReplies` scripts each successive connect() call —
// `null` means "succeeds, returning `fresh`"; an Error means connect() itself
// rejects (simulating "game mid-shutdown, no CDP endpoint yet"). Once the
// list is exhausted, the last entry repeats.
function makeConnect(fresh: ScriptedCdp, connectReplies: Array<Error | null> = [null]): ConnectFn {
  let i = 0;
  return async () => {
    const idx = Math.min(i, connectReplies.length - 1);
    i++;
    const reply = connectReplies[idx];
    if (reply) throw reply;
    return fresh;
  };
}

// Instant, non-real-timer sleep so the whole suite stays fast regardless of
// how many polls/attempts a case scripts.
const instantSleep = async (_ms: number): Promise<void> => {};

describe("exitToShell", () => {
  it("succeeds on the first round when the first fresh-socket poll already reports the shell", async () => {
    const sleep = vi.fn(instantSleep);
    const fresh = new ScriptedCdp({ shell: [ok(true)] });
    const connect = makeConnect(fresh);

    const result = await exitToShell(deadHeldCdp(), connect, { pollMs: 10, settleMs: 30, sleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("still verifies via a fresh socket and succeeds when the exit eval itself throws", async () => {
    const heldCdp: CdpLike = {
      eval: async () => {
        throw new Error("context torn down");
      },
    };
    const fresh = new ScriptedCdp({ shell: [ok(true)] });
    const connect = makeConnect(fresh);

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("game-5 scenario: held socket is entirely dead but a fresh socket confirms the exit", async () => {
    // The held socket fails on every eval (exit call included) — matching the
    // observed failure mode where even after a *successful* exit, held-socket
    // isInShell polls stayed false. Under the new contract we never poll the
    // held socket at all, so this must still verify true via `connect`.
    const fresh = new ScriptedCdp({ shell: [ok(true)] });
    const connect = makeConnect(fresh);

    const result = await exitToShell(deadHeldCdp(), connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("retries into round 2 when every fresh-socket poll in round 1 reports false", async () => {
    // pollMs=10, settleMs=30 → 3 polls per round.
    const fresh = new ScriptedCdp({
      shell: [ok(false), ok(false), ok(false), ok(true)],
    });
    const connect = makeConnect(fresh);
    const heldCdp: CdpLike = new ScriptedCdp();

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 2 });
    // Round 1's exit call + round 2's exit call, both on the held socket.
    expect(fresh.calls.filter((c) => c.includes("exitToMainMenu")).length).toBe(0);
  });

  it("fresh connect fails twice then succeeds — treated as not-yet-verified, not fatal", async () => {
    const fresh = new ScriptedCdp({ shell: [ok(true)] });
    const connect = makeConnect(fresh, [new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), null]);
    const heldCdp: CdpLike = new ScriptedCdp();

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    // stopAutoplay's connect is attempt #1 (fails), leaving 2 poll-time
    // connects: #2 fails, #3 succeeds and reports true.
    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("returns ok:false after exhausting all attempts if the shell is never reached", async () => {
    const fresh = new ScriptedCdp({ shell: [ok(false)] });
    const connect = makeConnect(fresh);
    const heldCdp: CdpLike = new ScriptedCdp();

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: false, attempts: 3 });
  });

  it("returns ok:false if every fresh connect fails for the entire run", async () => {
    const fresh = new ScriptedCdp({ shell: [ok(true)] });
    const connect = makeConnect(fresh, [new Error("no endpoint")]);
    const heldCdp: CdpLike = new ScriptedCdp();

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: false, attempts: 3 });
  });

  it("does not abort the flow when the fresh-socket autoplay-stop eval throws", async () => {
    const fresh = new ScriptedCdp({ autoplay: [err("Autoplay undefined")], shell: [ok(true)] });
    const connect = makeConnect(fresh);
    const heldCdp: CdpLike = new ScriptedCdp();

    const result = await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("closes every fresh connection it opens (autoplay-stop and each verification poll)", async () => {
    const fresh = new ScriptedCdp({ shell: [ok(false), ok(true)] });
    const connect = makeConnect(fresh);
    const heldCdp: CdpLike = new ScriptedCdp();

    await exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    // 1 autoplay-stop connection + 2 verification-poll connections = 3 closes.
    expect(fresh.closeCount).toBe(3);
  });

  it("terminates promptly on default options (bounded by iteration count, not wall-clock time)", async () => {
    // Default attempts=3, pollMs=2000, settleMs=20000 (10 polls/round) would
    // take minutes of real waiting if sleep were real — but with an instant
    // injected sleep and no real timers, the whole exhausted-attempts path
    // must still resolve quickly, proving the loop bounds are iteration
    // counts and not wall-clock deadlines.
    const fresh = new ScriptedCdp({ shell: [ok(false)] });
    const connect = makeConnect(fresh);
    const heldCdp: CdpLike = new ScriptedCdp();
    const start = Date.now();

    const result = await exitToShell(heldCdp, connect, { sleep: instantSleep });

    expect(result).toEqual({ ok: false, attempts: 3 });
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("never throws even if every eval call and every connect attempt rejects", async () => {
    const fresh = new ScriptedCdp({
      autoplay: [err()],
      exit: [err()],
      shell: [err()],
    });
    const connect = makeConnect(fresh, [new Error("down")]);
    const heldCdp: CdpLike = {
      eval: async () => {
        throw new Error("also down");
      },
    };

    await expect(exitToShell(heldCdp, connect, { pollMs: 10, settleMs: 30, sleep: instantSleep })).resolves.toEqual({
      ok: false,
      attempts: 3,
    });
  });
});
