# civretro Recorder (nested context)

The shipping mod. Each turn it exports the current game state via Civ 7's built-in API and persists it
for the replay viewer. `ui/recorder.js` is the whole implementation; `civretro.modinfo` is the
descriptor (`ShowInBrowser 1` — this is the one mod real users install).

- Runtime rules in `.claude/rules/mods.md` apply (Coherent Gameface, age-boundary context reload,
  `base-standard` APIs are module exports not globals).
- Output goes to the game's `LocalStorage.sqlite`; read it read-only via the driver's `sqlite.ts`
  helpers or `tools/read_localstorage.py`. Never write to that DB from tooling.
- The recorder must stay safe for human single/multiplayer games — it does not depend on the harness or
  driver. Keep capture side-effect-free with respect to gameplay.

Heads-up: the recorder version running in a live install can lag the repo's `recorder.js`, so field
shapes in captured data may differ from the current source. Confirm against the actual DB when parsing.
