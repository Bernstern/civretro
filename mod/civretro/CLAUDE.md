# civretro Recorder (nested context)

The shipping mod. Each turn it exports the current game state via Civ 7's built-in API and persists it
for the replay viewer. `ui/recorder.js` is the whole implementation; `civretro.modinfo` is the
descriptor (`ShowInBrowser 1` — this is the one mod real users install).

- Runtime rules in `.claude/rules/mods.md` apply (Coherent Gameface, age-boundary context reload,
  `base-standard` APIs are module exports not globals).
- Output goes to the game's `LocalStorage.sqlite`; read it read-only via the driver's `sqlite.ts`
  helpers. Never write to that DB from tooling.
- The recorder must stay safe for human single/multiplayer games — it does not depend on the harness or
  driver. Keep capture side-effect-free with respect to gameplay.

## localStorage schema (v2, recorder 2.1.0)

Canonical schema — `ui/recorder.js`'s header must match this table; update both together.

| Key | Contents |
| --- | --- |
| `civretro:{sessionId}:meta` | `{ v: 2, recorder, id, runId, createdTs, age, startGameTurn, localPlayerId, isMP, observed }` — written once at session creation, never rewritten (not on resume, not by later sessions). `observed` is whatever `getItem("civretro:index")` returned at boot — a diagnostic record only, not a reliable predecessor link (`getItem` is key-blind, see `.claude/rules/mods.md`); the post-hoc stitcher chains sessions via runId + temporal/turn-continuity rules instead. |
| `civretro:index` | `{ v: 2, sessionId, turns[], totalTurns, latest, lastTs, lastAge, ages[], runId? }` — latest-session pointer, rewritten every turn (v1 shape plus `v`). |
| `civretro:{sessionId}:t:{N}` | Full omniscient snapshot for turn N. **N and the snapshot's embedded `globalTurn` are session-local** (reset to 1 each new age/session) — they are not a cross-age global turn counter despite the field name. True cross-age numbering exists only in driver manifests and the stitcher's output (`tools/driver/`). Recorder 2.1.0 (additive, schema still v2): `cities[].displayName` (Locale-composed city name, raw `name` kept), `players[].civName`/`civAdjective` (Locale-composed, raw `civType` hash kept), `cities[].productionName`/`queue` (resolved production name + compact `{type, orderType, name}` queue projection from `BuildQueue.getQueue()`, raw `currentProduction` hash kept), `units[].id` (stable per-unit identity from `u.localId`). |
| `civretro:{sessionId}:map:{age}` | Terrain/resource/feature tile snapshot per age, namespaced by session (v1's `civretro:map:{age}` leaked across games). |
| `civretro:errors` | `{ v: 2, entries: [{ts, sid, where, msg}] }` — bounded ring buffer (max 25, oldest dropped). Every swallowed exception appends here and logs `CIVRETRO:error {where}: {msg}`. |
| `civretro:session` | Legacy v1 session record (latest session only), kept byte-compatible for validate's advisory cross-check (the driver itself never reads it). |

Heads-up: the recorder version running in a live install can lag the repo's `recorder.js`, so field
shapes in captured data may differ from the current source. Confirm against the actual DB when parsing.

## Known capture caveats
- Sessions recorded before the accessor fixes carry `legacyScore=0` / `civics=null` / missing
  `cities[].currentProduction` — silent accessor failures against the live engine, since fixed. Parsers
  must tolerate these rather than assume they indicate a real zero/null/absent value.
- Save/load boundaries may be missing exactly one turn (the save-turn gap), observed live.
- `players[].civName`/`civAdjective` (recorder 2.1.0): confirmed resolving correctly live for several
  civs (Abbasid, Mongolia, Inca — e.g. `civilizationFullName` "LOC_CIVILIZATION_MONGOLIA_FULLNAME" ->
  "Mongolian Empire"). In one 15-turn live drive (default Modern-age start, civs Prussia/Meiji) both
  fields came back `null` for the whole game at every sampled turn, while `civType`, `leaderName`,
  `displayName`, `productionName` on the same player objects captured fine — i.e. `p.civilizationFullName`
  /`civilizationName`/`civilizationAdjective` were themselves falsy or threw on read for those specific
  player objects (a follow-up `Locale.compose` check against the correct loc keys for those same civs,
  called directly, resolved fine, so the loc data exists — the anomaly is in reading the property off
  those particular live player objects, not in Locale). Not yet root-caused within a time-boxed probe;
  the guarded accessor correctly returns `null` rather than fabricating or dropping the key via
  `undefined`. Treat `civName`/`civAdjective` as best-effort until this is investigated further.
