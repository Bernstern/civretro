---
paths:
  - "**/*.{ts,mts,tsx}"
---

# TypeScript conventions

The repo is an all-TypeScript **pnpm + Biome** workspace (migrating to `mods/ shared/ app/ fixtures/`,
internal deps wired as `workspace:*`). Packages are ESM, run directly with `tsx` (no build step), tested
with vitest.

## Toolchain
- **pnpm only.** Internal `@civretro/*` deps resolve via `workspace:*` under pnpm — `npm install` 404s on
  them. Never fall back to npm. `package.json` scripts are the source of truth for commands
  (`pnpm <script>`, e.g. `pnpm run drive | doctor | exit | wipe | validate | probe-ls`, `pnpm test`).
- **pnpm ships via nvm's corepack**, not a global install. If `pnpm` is missing: `corepack enable` then
  `hash -r`; the binary lives at `~/.local/share/nvm/<ver>/bin/pnpm`.
- **Node >= 18.** The system `/usr/bin/node` is v12 and crashes `tsx` with
  `ERR_UNKNOWN_BUILTIN_MODULE: node:fs/promises` — make sure your nvm shell is active. `pnpm run doctor`
  (driver) checks the Node version first.

## Biome (lint + format)
- Run Biome for lint/format — don't hand-format or reach for another linter.
- **`useNamingConvention` rejects consecutive uppercase**: write `MpState`/`CdpClient`, not
  `MPState`/`CDPClient`. Fix identifiers as you write them, not in a later lint sweep.

## Type strictness
- **No `as` casts** except `as const`, and **no `!`** non-null assertions. Narrow with a type guard or a
  Zod parse instead.
- **Index-signature and `process.env` access uses brackets**: `env['X']`, not `env.X` (TS4111).
- Any package using Node globals (`Buffer`, `process`) must declare `@types/node` as a devDependency and
  include `"node"` in its tsconfig `types`.

## Repo-specific
- **ESM import specifiers carry `.js`** even though source is `.ts` — `import { CDP } from "./cdp.js"`.
  Required by the ESM/`tsx` setup.
- **Don't hardcode Civ 7 paths**: all filesystem + CDP locations live in the driver's `paths.ts`
  (`DB_PATH`, `MANIFEST_DIR`, `MODS_DIR`, `ORIGIN`, `CDP_URI`). Import from there.
- **The game DB is read-only**: `sqlite.ts` opens `LocalStorage.sqlite` read-only so a run can't corrupt
  the live game. Writes to game state go through CDP `eval`, never sqlite.
- **`better-sqlite3` is a native module**: run scripts from inside the repo (which has `node_modules`),
  never from `/tmp`/the scratchpad — otherwise `ERR_MODULE_NOT_FOUND: better-sqlite3`.
- **Testing**: pure logic gets a vitest unit test (`*.test.ts`); live I/O (CDP, sqlite, fs) is exercised
  by `pnpm run doctor`, not mocked. Keep side-effect-free cores extractable (see `doctor.test.ts`,
  `harness.test.ts`).
