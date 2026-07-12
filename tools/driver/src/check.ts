// check.ts — shared Check/summarize/printCheck vocabulary.
// Both doctor.ts (environment/live-game checks) and validate.ts (post-run
// data-integrity checks) report the same shape of result; this is the one
// place that shape and its pure fold/print helpers live.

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

export const ICON: Record<Status, string> = { ok: "✓", warn: "!", fail: "✗", skip: "–" };

export function printCheck(c: Check, nameWidth = 20) {
  console.log(`  ${ICON[c.status]} ${c.name.padEnd(nameWidth)} ${c.detail}`);
  if (c.hint && (c.status === "fail" || c.status === "warn")) {
    console.log(`      → ${c.hint}`);
  }
}
