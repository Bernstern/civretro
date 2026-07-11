---
name: probe-api
description: Dump the Civ 7 in-game JS/C++ API surface for offline analysis, to discover what globals and object methods a mod can call. Use when investigating available game APIs or debugging the recorder against the real engine.
---

# Probe the Civ 7 API surface

`civretro-probe` (`mod/civretro-probe/`) is a one-shot dev mod that walks accessible globals and C++
object APIs and writes them to the game's `Automation.log` for offline reading. Use it to find out what
the engine actually exposes before wiring the recorder or driver against it.

## Steps
1. Deploy the probe. It is **not** in `deploy-mod.sh` by default, so rsync it explicitly:
   ```sh
   rsync -av --delete "mod/civretro-probe/" \
     "/mnt/c/Users/Bernie Conrad/AppData/Local/Firaxis Games/Sid Meier's Civilization VII/Mods/civretro-probe/"
   ```
2. Enable `CivRetro API Probe` in the game's Mods browser (it has `ShowInBrowser 0`, so it may need to
   be enabled via config/logs rather than the UI — confirm it loads).
3. Start a game / load the JS context; the probe runs at eval time (`LoadOrder 500`) and dumps to
   `Automation.log` in the Civ 7 logs directory.
4. Read the dump offline and record findings in the Notion technical-notes page (see CLAUDE.md).

Keep the probe disabled for normal recorder/driver runs — it only exists to explore the API.
