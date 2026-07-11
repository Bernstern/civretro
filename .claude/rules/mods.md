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
- **Gameface is not standard V8.** Built-ins — notably `Array.prototype` methods — can behave
  unexpectedly. Don't assume standard array/object semantics; verify against the live engine. (A
  Gameface array quirk silently stopped turn capture in the recorder's `updateIndex`.)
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
