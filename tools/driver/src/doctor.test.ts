/**
 * doctor unit tests — pure logic only.
 *
 * The I/O checks (sqlite, fs, CDP) are exercised live by `pnpm run doctor`;
 * here we pin the two side-effect-free cores: version parsing and the
 * check → exit-code fold.
 */

import { describe, expect, it } from "vitest";
import { type Check, summarize } from "./check.js";
import { checkNodeVersion } from "./doctor.js";

describe("checkNodeVersion", () => {
  it("passes for a new-enough major", () => {
    const c = checkNodeVersion("v21.7.3");
    expect(c.status).toBe("ok");
    expect(c.detail).toBe("v21.7.3");
  });

  it("passes exactly at the minimum", () => {
    expect(checkNodeVersion("v18.0.0").status).toBe("ok");
  });

  it("fails below the minimum and offers a hint", () => {
    const c = checkNodeVersion("v12.22.9");
    expect(c.status).toBe("fail");
    expect(c.hint).toBeTruthy();
  });

  it("respects a custom minimum", () => {
    expect(checkNodeVersion("v18.0.0", 20).status).toBe("fail");
    expect(checkNodeVersion("v20.1.0", 20).status).toBe("ok");
  });

  it("warns rather than crashes on an unparseable version", () => {
    expect(checkNodeVersion("garbage").status).toBe("warn");
  });
});

describe("summarize", () => {
  const mk = (status: Check["status"]): Check => ({ name: "x", status, detail: "" });

  it("counts each status bucket", () => {
    const s = summarize([mk("ok"), mk("ok"), mk("warn"), mk("fail"), mk("skip")]);
    expect(s).toMatchObject({ ok: 2, warned: 1, failed: 1, skipped: 1 });
  });

  it("exit code is 1 when any check fails", () => {
    expect(summarize([mk("ok"), mk("fail")]).exitCode).toBe(1);
  });

  it("exit code is 0 when only warnings/skips are present", () => {
    expect(summarize([mk("ok"), mk("warn"), mk("skip")]).exitCode).toBe(0);
  });

  it("exit code is 0 for an all-clear run", () => {
    expect(summarize([mk("ok"), mk("ok")]).exitCode).toBe(0);
  });

  it("handles an empty check list", () => {
    expect(summarize([])).toMatchObject({ ok: 0, warned: 0, failed: 0, skipped: 0, exitCode: 0 });
  });
});
