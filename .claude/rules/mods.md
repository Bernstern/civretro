---
paths:
  - "mod/**"
---

# Civ 7 mod conventions

Each mod is a `<id>.modinfo` XML descriptor plus `ui/*.js` scripts, deployed into the Windows Civ 7
`Mods/` directory by `deploy-mod.sh`.

- **Runtime is Coherent Gameface**, not a browser or Node. Scripts run in the game's JS context.
  The context is **fully reloaded at each age boundary**, so any setup must be idempotent and re-run
  safely — do work at module eval time and re-arm on lifecycle events (`PostGameInitialization`,
  `GameStarted`, `GameAgeEnded`, …).
- **Gameface is not standard V8.** Don't assume standard semantics; verify against the live engine
  (`pnpm run probe-ls` in tools/driver, or a targeted drive).
- **`localStorage.getItem` is KEY-BLIND** (probe-verified — deterministic, reproduced repeatedly; see
  `pnpm run probe-ls` and the Notion technical notes): for ANY requested
  key it returns the value of the *alphabetically-first* key present in the context's cache — even for
  keys that were never written, and even for keys the same context wrote correctly. Writes DO persist
  to `LocalStorage.sqlite` under their true keys; only in-context reads are broken. Consequences:
  - Cross-context communication via localStorage reads is impossible. Game lineage is reconstructed
    post-hoc from sqlite (`stitch.ts`), never at record time.
  - The recorder's resume path and the harness's `civretro:config` read only work because
    `civretro:config` sorts alphabetically first among driver-written keys. **Never introduce a
    civretro key that sorts before `civretro:config`** into a live game context.
  - The historical "Array.prototype quirk that stopped `updateIndex` turn capture" and the
    "async sqlite flush race" were both misdiagnoses of this one behavior: `updateIndex`'s
    read-modify-write got the config value back on every read and rebuilt the index from scratch each
    turn (hence `turns: [N]` single-element arrays).
  - `JSON.stringify` silently DROPS keys whose values are `undefined` — a wrong accessor name
    therefore deletes the field from captured data with no error. Verify accessor names against the
    live engine (probe) before capture code ships.
- **Native-bound engine methods cannot be detached from their receivers.** `var f = Locale.compose;
  f(x)` throws "Illegal invocation" in Gameface (proven live — it silently nulled civName capture via
  a swallowing catch). Always call engine methods as member expressions: `Locale.compose(x)`.
- **Shell vs in-game globals differ.** `Configuration`/`Network`/`UI` exist at the main menu shell,
  but `Autoplay`/`Notifications` only appear once a game is running. Gate any global check on
  `UI.isInShell()` — checking for in-game globals at the menu is a false failure.
- **`ContextManager` and most engine APIs are ES module exports of `base-standard`, not globals** —
  they cannot be reached or monkey-patched from a mod script. Prefer exploiting the game's own guards
  (e.g. `if (Autoplay.isActive) return;`) over patching.
- **`LoadOrder` matters**: a higher `LoadOrder` in the `.modinfo` registers after `base-standard`, and
  handler registration is last-write-wins. The harness uses `1000`; the probe uses `500`.
- **`ShowInBrowser`**: `1` for the shipping recorder, `0` for dev-only mods (harness, probe).
- **Config passing**: the driver hands runtime config to mods via `localStorage`
  (`civretro:config`) or a CDP-injected `window.__civretro` fallback. All fields optional.
- Deploy with `/deploy-mod` (or `bash deploy-mod.sh`); `civretro-harness` only deploys with `--harness`.
