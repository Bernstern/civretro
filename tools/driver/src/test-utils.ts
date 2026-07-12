/**
 * Shared test fixtures/utilities for the driver's vitest suite.
 *
 * Named test-utils.ts (not *.test.ts) on purpose — vitest would otherwise try
 * to collect this as a test file with zero tests and complain.
 */

import { createRequire } from "node:module";
import { vi } from "vitest";
import type { ObservedIndex, SessionMetaV2 } from "./stitch.js";

// ---------------------------------------------------------------------------
// localStorage mock — byte-identical copies previously lived in both
// harness.test.ts and recorder.test.ts.
// ---------------------------------------------------------------------------

export interface MockLocalStorage {
  getItem: ReturnType<typeof vi.fn>;
  setItem: ReturnType<typeof vi.fn>;
  removeItem: ReturnType<typeof vi.fn>;
  store: Record<string, string>;
}

export function makeLocalStorage(initial: Record<string, string> = {}): MockLocalStorage {
  const store: Record<string, string> = { ...initial };
  return {
    getItem: vi.fn((k: string) => store[k] ?? null),
    setItem: vi.fn((k: string, v: string) => {
      store[k] = v;
    }),
    removeItem: vi.fn((k: string) => {
      delete store[k];
    }),
    store,
  };
}

// ---------------------------------------------------------------------------
// Engine event-bus mock core. recorder.test.ts uses this directly; harness
// tests need the same on()/trigger() core plus a whenReady/resolveReady pair
// (Coherent Gameface's engine.whenReady promise), so harness.test.ts keeps a
// small local makeEngine() that composes this with that extra plumbing.
// ---------------------------------------------------------------------------

export interface MockEngineBase {
  on: ReturnType<typeof vi.fn>;
  trigger: (event: string, ...args: unknown[]) => void;
}

export function makeEngineBase(): MockEngineBase {
  const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(fn);
    }),
    trigger: (event: string, ...args: unknown[]) => {
      for (const fn of handlers[event] ?? []) fn(...args);
    },
  };
}

// ---------------------------------------------------------------------------
// Mod loader — the createRequire boilerplate for pulling a CJS-exported mod
// script into an ESM test file (same trick harness.test.ts and
// recorder.test.ts each hand-rolled before). createRequire resolves relative
// to *this* file's import.meta.url, which lives in src/ alongside the
// callers — so the "../../../mod/..." relative paths callers already pass
// resolve exactly the same as when each test file called createRequire
// itself.
// ---------------------------------------------------------------------------

const modRequire = createRequire(import.meta.url);

export function loadMod<T>(relPath: string): T {
  return modRequire(relPath) as T;
}

// ---------------------------------------------------------------------------
// civretro:config builder — the canonical shape the driver writes before a
// run. Each test file keeps its own thin positional wrapper around this so
// call sites don't need to change.
// ---------------------------------------------------------------------------

export interface DriverConfig {
  turns: number;
  runId: string;
  observeAs: number;
  returnAs: number;
}

export function makeConfig(overrides: Partial<DriverConfig> = {}): string {
  return JSON.stringify({ turns: 10, runId: "run1", observeAs: -1, returnAs: 0, ...overrides });
}

// ---------------------------------------------------------------------------
// stitch.ts fixture builders — moved from stitch.test.ts so invariants.test.ts
// can build the same SessionMetaV2 shape via a fixture builder instead of a
// hand-written literal.
// ---------------------------------------------------------------------------

export function meta(overrides: Partial<SessionMetaV2> & { id: string }): SessionMetaV2 {
  return {
    v: 2,
    recorder: "2.0.0",
    runId: null,
    createdTs: 0,
    age: 1,
    startGameTurn: 1,
    localPlayerId: 0,
    isMP: false,
    observed: null,
    ...overrides,
  };
}

export function observed(overrides: Partial<ObservedIndex> = {}): ObservedIndex {
  return { sessionId: null, lastAge: null, totalTurns: null, ...overrides };
}
