# Driver (nested context)

TypeScript CLI that drives Civ 7 headless so agents can run games autonomously. ESM, run with `tsx`
(no build). Conventions are in `.claude/rules/typescript.md`; the end-to-end run procedure is the
`/drive-game` skill.

## Module map (`src/`)
- `paths.ts` — single source of truth for Civ 7 filesystem + CDP locations (`DB_PATH`, `MANIFEST_DIR`,
  `MODS_DIR`, `ORIGIN`, CDP endpoint). Everything else imports from here.
- `cdp.ts` — minimal Chrome DevTools Protocol client over a WebSocket to `ws://172.17.0.1:9444`;
  exposes `connect()` and `eval<T>()`.
- `drive.ts` — the main flow: write harness config to `localStorage`, configure the game
  (`Configuration.editGame()/editMap()`, player setup), `Network.hostGame(...)`, reconnect after load,
  and write a per-run session manifest. Entry: `pnpm drive`.
- `sqlite.ts` — **read-only** access to the game's `LocalStorage.sqlite` (integrity check, civretro key
  stats, JSON reads). Read-only by design so a run can't corrupt the live game.
- `doctor.ts` — pre-flight health checks (Node version, DB + integrity, manifest dir, deployed-mod
  hashes, live CDP/shell state). Non-zero exit on failure, so it doubles as a gate. Run before driving.
- `exit.ts` — return the game to the main menu. `wipe.ts` — clear civretro data + manifests (aborts if
  CDP is reachable / game running).
- `*.test.ts` — vitest, pure logic only. Live I/O is validated by `doctor`, not mocked.

## `doctor` is the source of truth for world state
`pnpm run doctor` is the primary tool for grounding yourself in reality before acting. It reports, and
must always be able to report: whether Civ 7 is running (CDP reachable), whether it's at the main menu
or mid-game (turn), whether the mods are deployed and current vs the repo, whether the current game is
recording (recorder index freshness), and the environment prerequisites (Node, sqlite integrity,
manifest dir).

**If your understanding of the world disagrees with what's actually true — a game you think is running
isn't, mods you think are loaded aren't, a game you think is recording isn't — treat that as a bug in
`doctor`, not a quirk to reason around.** Fix or extend a check in `doctor.ts` so it detects the true
state; don't script an ad-hoc probe or work around the discrepancy. Run `doctor` first and trust it.

`doctor` must never hang and never mislabel a normal state as a failure: all CDP connects/evals are
time-bounded (`connect(timeoutMs)`, `eval(js, timeoutMs)`), so "game not running" returns in seconds as
a reported state, not an error.

## Gotchas
- **CDP is on the Windows host, not the WSL loopback.** Always connect via `CDP_URI` from `paths.ts`
  (`ws://172.17.0.1:9444`); `localhost`/`127.0.0.1` will refuse. `172.17.0.1` is the WSL→Windows
  host-gateway and can differ per setup — resolve it rather than assuming, and never hardcode it in a
  new file (import from `paths.ts`).
- **Gameface `localStorage.getItem` is key-blind** (probe-verified 2026-07-11 — see
  `.claude/rules/mods.md` and `src/probe-ls.ts`): it returns the alphabetically-first cached key's
  value for ANY requested key. In-game reads can never be trusted for cross-context signals; the
  driver reads recorder state from **sqlite** (`sqlite.ts`), never via CDP-evaled `getItem`. Signals
  like `civretro:game_over` must still carry the current `runId` + `reason` (see `readGameOver`), and
  the sqlite copy is the only authoritative one.

## How a drive works
Driver ↔ game contract runs through CDP `eval` and `localStorage`: the driver writes `civretro:config`
(turns, observeAs, returnAs, `runId`); the harness mod reads it, autoplays, and writes back a state
blob keyed by the same `runId` so a fresh launch is distinguishable from a resumed one. The game must
already be running with `-dev` (CDP) and sitting at the main menu — the driver attaches, it does not
launch the game process. **The driver never adopts a game already in progress:** if `UI.isInShell()`
is false it stops with a clear error (`drive.ts`), and returning to the menu is a separate command
(`pnpm exit`). Don't add recovery/adoption of a running game.
