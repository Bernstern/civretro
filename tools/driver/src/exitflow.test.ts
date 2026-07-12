import { describe, expect, it, vi } from "vitest";
import { type CdpLike, exitToShell } from "./exitflow.js";

// ---------------------------------------------------------------------------
// Fake CDP — scripted by js-string content, not a real WebSocket.
// ---------------------------------------------------------------------------

type Reply<T> = { value: T } | { error: Error };

const ok = <T>(value: T): Reply<T> => ({ value });
const err = (message = "boom"): Reply<never> => ({ error: new Error(message) });

// Each queue is consumed front-to-back; once exhausted, the last entry
// repeats forever (so a test only needs to script the interesting prefix).
class ScriptedCdp implements CdpLike {
  calls: string[] = [];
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
}

// Instant, non-real-timer sleep so the whole suite stays fast regardless of
// how many polls/attempts a case scripts.
const instantSleep = async (_ms: number): Promise<void> => {};

describe("exitToShell", () => {
  it("succeeds on the first round when the first poll already reports the shell", async () => {
    const sleep = vi.fn(instantSleep);
    const cdp = new ScriptedCdp({ shell: [ok(true)] });

    const result = await exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("still verifies via polling and succeeds when the exit eval itself throws", async () => {
    const cdp = new ScriptedCdp({ exit: [err("context torn down")], shell: [ok(true)] });

    const result = await exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("retries into round 2 when every poll in round 1 reports false", async () => {
    // pollMs=10, settleMs=30 → 3 polls per round.
    const cdp = new ScriptedCdp({
      shell: [ok(false), ok(false), ok(false), ok(true)],
    });

    const result = await exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 2 });
    // Round 1's exit call + round 2's exit call.
    expect(cdp.calls.filter((c) => c.includes("exitToMainMenu")).length).toBe(2);
  });

  it("returns ok:false after exhausting all attempts if the shell is never reached", async () => {
    const cdp = new ScriptedCdp({ shell: [ok(false)] });

    const result = await exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: false, attempts: 3 });
  });

  it("does not abort the flow when the autoplay-stop eval throws", async () => {
    const cdp = new ScriptedCdp({ autoplay: [err("Autoplay undefined")], shell: [ok(true)] });

    const result = await exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep: instantSleep });

    expect(result).toEqual({ ok: true, attempts: 1 });
  });

  it("terminates promptly on default options (bounded by iteration count, not wall-clock time)", async () => {
    // Default attempts=3, pollMs=2000, settleMs=20000 (10 polls/round) would
    // take minutes of real waiting if sleep were real — but with an instant
    // injected sleep and no real timers, the whole exhausted-attempts path
    // must still resolve quickly, proving the loop bounds are iteration
    // counts and not wall-clock deadlines.
    const cdp = new ScriptedCdp({ shell: [ok(false)] });
    const start = Date.now();

    const result = await exitToShell(cdp, { sleep: instantSleep });

    expect(result).toEqual({ ok: false, attempts: 3 });
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("never throws even if every eval call rejects", async () => {
    const cdp = new ScriptedCdp({
      autoplay: [err()],
      exit: [err()],
      shell: [err()],
    });

    await expect(exitToShell(cdp, { pollMs: 10, settleMs: 30, sleep: instantSleep })).resolves.toEqual({
      ok: false,
      attempts: 3,
    });
  });
});
