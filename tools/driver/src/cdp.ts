import WebSocket from "ws";
import { CDP_URI } from "./paths.js";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export class CDP {
  private ws: WebSocket | null = null;
  private id = 0;
  private pending = new Map<number, Pending>();

  // A missing endpoint usually refuses fast (ECONNREFUSED), but when the game
  // is closed the WSL host gateway can silently drop the SYN — without a
  // timeout the connect would hang on the OS TCP timeout. Bound it so callers
  // (doctor, wipe, drive's retry loop) fail fast and treat it as "not running".
  async connect(timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(CDP_URI);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        reject(new Error(`CDP connect timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      ws.on("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          result?: { result?: CdpResult };
          error?: { message: string };
        };
        if (msg.id == null) return;
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          p.reject(new Error(msg.error.message));
          return;
        }
        p.resolve(extractValue(msg.result?.result));
      });
    });
  }

  async close(): Promise<void> {
    this.ws?.close();
    this.ws = null;
  }

  async eval<T = unknown>(js: string, timeoutMs = 10_000): Promise<T> {
    if (!this.ws) throw new Error("not connected");
    const ws = this.ws;
    const id = ++this.id;
    const result = await new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP eval timeout (${timeoutMs}ms)`));
        }
      }, timeoutMs);
      ws.send(
        JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: { expression: js, returnByValue: true },
        }),
      );
    });
    return result as T;
  }
}

interface CdpResult {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  className?: string;
}

function extractValue(r: CdpResult | undefined): unknown {
  if (!r) return null;
  if (r.type === "undefined") return undefined;
  if (r.type === "object" && r.subtype === "null") return null;
  if (r.type === "object" && r.subtype === "error") throw new Error(r.description ?? "JS exception");
  if (r.type === "string" || r.type === "number" || r.type === "boolean") return r.value;
  return r.value ?? null;
}

// ---------------------------------------------------------------------------
// Shared helpers — used by drive.ts, doctor.ts, exit.ts, wipe.ts.
// ---------------------------------------------------------------------------

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// fallback is required — callers must be explicit about what they want on
// failure. Use cdp.eval() directly when a failure should propagate as an error.
export async function tryEval<T>(
  cdp: { eval<U>(js: string, timeoutMs?: number): Promise<U> },
  js: string,
  fallback: T,
  timeoutMs = 10_000,
): Promise<T> {
  try {
    return await cdp.eval<T>(js, timeoutMs);
  } catch {
    return fallback;
  }
}

export interface ConnectWithRetryOptions {
  pollMs?: number; // delay between connect attempts (default 2000)
  onWaiting?: (msg: string) => void; // called at most once per 10s while waiting
  failureMessage?: string; // thrown message if maxMs elapses with no connection
}

const DEFAULT_CONNECT_FAILURE = (maxMs: number) =>
  `Could not connect to Civ 7 CDP after ${maxMs / 1000}s.\n` +
  `  Is Civ 7 running? Add -dev to Steam launch options:\n` +
  `  Steam → right-click Civ 7 → Properties → Launch Options → -dev`;

// Poll for a CDP connection until one succeeds or maxMs elapses. Used by
// drive.ts (60s budget, logs "waiting for CDP..." via onWaiting) and exit.ts
// (10s budget, silent, terser failure message) — defaults below match drive's
// behavior since it's the primary caller.
export async function connectWithRetry(maxMs: number, opts: ConnectWithRetryOptions = {}): Promise<CDP> {
  const pollMs = opts.pollMs ?? 2000;
  const deadline = Date.now() + maxMs;
  let lastWarnAt = 0;
  while (Date.now() < deadline) {
    try {
      const cdp = new CDP();
      await cdp.connect();
      return cdp;
    } catch {
      // not ready yet
    }
    if (opts.onWaiting) {
      const now = Date.now();
      if (now - lastWarnAt >= 10_000) {
        opts.onWaiting("waiting for CDP...");
        lastWarnAt = now;
      }
    }
    await sleep(pollMs);
  }
  throw new Error(opts.failureMessage ?? DEFAULT_CONNECT_FAILURE(maxMs));
}
