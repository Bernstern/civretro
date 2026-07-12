import { describe, expect, it, vi } from "vitest";
import { scrubControlKeys } from "./drive.js";

// ---------------------------------------------------------------------------
// scrubControlKeys — end-of-drive cleanup. See the comment above its
// definition in drive.ts for the full "overwrite, not removeItem" rationale
// (.claude/rules/mods.md's key-blind-getItem note: removeItem only clears
// the in-context cache, the sqlite row survives).
//
// These tests assert the observable contract only: both control keys get
// overwritten with "{}" via setItem (never removeItem) on the held socket,
// the same happens on a fresh socket when a connect factory is supplied, the
// fresh socket is always closed, and no failure — held eval throwing, fresh
// connect rejecting, fresh eval throwing, fresh close throwing — ever
// propagates.
// ---------------------------------------------------------------------------

type Reply = { value?: unknown } | { error: Error };

class FakeCdp {
  calls: string[] = [];
  closeCount = 0;
  private evalReply: Reply;

  constructor(evalReply: Reply = { value: undefined }) {
    this.evalReply = evalReply;
  }

  async eval<T = unknown>(js: string): Promise<T> {
    this.calls.push(js);
    if ("error" in this.evalReply) throw this.evalReply.error;
    return this.evalReply.value as T;
  }

  async close(): Promise<void> {
    this.closeCount++;
  }
}

function setItemCalls(cdp: FakeCdp): string[] {
  return cdp.calls.filter((c) => c.includes("setItem"));
}

describe("scrubControlKeys", () => {
  it("overwrites both control keys on the held socket via setItem, never removeItem", async () => {
    const held = new FakeCdp();

    await scrubControlKeys(held);

    const calls = setItemCalls(held);
    expect(calls.some((c) => c.includes('"civretro:config"') && c.includes('"{}"'))).toBe(true);
    expect(calls.some((c) => c.includes('"civretro:harness_state"') && c.includes('"{}"'))).toBe(true);
    expect(held.calls.some((c) => c.includes("removeItem"))).toBe(false);
  });

  it("also scrubs on a fresh socket when a connect factory is supplied, and closes it", async () => {
    const held = new FakeCdp();
    const fresh = new FakeCdp();
    const connect = vi.fn(async () => fresh);

    await scrubControlKeys(held, connect);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(setItemCalls(fresh).length).toBe(2);
    expect(fresh.closeCount).toBe(1);
  });

  it("does not attempt a fresh socket when no connect factory is supplied", async () => {
    const held = new FakeCdp();

    await expect(scrubControlKeys(held)).resolves.toBeUndefined();
  });

  it("swallows a held-socket eval failure and still tries the fresh socket", async () => {
    const held = new FakeCdp({ error: new Error("context torn down") });
    const fresh = new FakeCdp();
    const connect = vi.fn(async () => fresh);

    await expect(scrubControlKeys(held, connect)).resolves.toBeUndefined();

    expect(setItemCalls(fresh).length).toBe(2);
  });

  it("swallows a fresh-connect rejection", async () => {
    const held = new FakeCdp();
    const connect = vi.fn(async (): Promise<FakeCdp> => {
      throw new Error("no endpoint");
    });

    await expect(scrubControlKeys(held, connect)).resolves.toBeUndefined();
    expect(setItemCalls(held).length).toBe(2);
  });

  it("swallows a fresh-socket eval failure and still closes it", async () => {
    const held = new FakeCdp();
    const fresh = new FakeCdp({ error: new Error("boom") });
    const connect = vi.fn(async () => fresh);

    await expect(scrubControlKeys(held, connect)).resolves.toBeUndefined();
    expect(fresh.closeCount).toBe(1);
  });

  it("swallows a fresh-socket close failure", async () => {
    const held = new FakeCdp();
    const fresh = new FakeCdp();
    fresh.close = async () => {
      throw new Error("close failed");
    };
    const connect = vi.fn(async () => fresh);

    await expect(scrubControlKeys(held, connect)).resolves.toBeUndefined();
  });

  it("never throws even when everything fails", async () => {
    const held = new FakeCdp({ error: new Error("held dead") });
    const connect = vi.fn(async (): Promise<FakeCdp> => {
      throw new Error("connect dead");
    });

    await expect(scrubControlKeys(held, connect)).resolves.toBeUndefined();
  });
});
