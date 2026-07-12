# civretro-harness

**Developer tool. Not for end users.**

This is a Civ7 mod that enables autonomous all-AI games to run without any human interaction. It is used by the civretro CLI harness when generating replay data.

## The problem it solves

Civ7 has screens that block gameplay even when the `Autoplay` JS object is activated:

- **Begin screen** (`NOTIFICATION_ADVANCED_START`) - fires at game start; waits for a human click before turns advance.
- **Age Transition screen** (`NOTIFICATION_AGE_TRANSITION`) - fires at each age boundary; waits for a human dedication/legacy choice.

## The fix

### How the game's own guard works

The game's notification handlers in `notification-handlers.js` (`CreateAdvancedStart.activate()` and `CreateAgeTransition.activate()`) already contain a guard:

```javascript
if (Autoplay.isActive) return;   // skip ContextManager.push entirely
```

The harness exploits this: if `Autoplay` is already active when those handlers fire, they short-circuit before ever pushing a screen onto the context stack. No monkey-patching required.

### Eval-time activation

`createHarness(deps)` calls `Autoplay.setActive(true)` (inside `arm()`) synchronously at module eval
time — before any Coherent Gameface notification handler has a chance to run. This is the primary
mechanism. As of the human-game guard (below), this only happens if the driver-config shape gate passes;
otherwise `arm()` (and everything else) is never called at all.

### Belt-and-suspenders event hooks

Coherent Gameface reloads the entire JS context at each age boundary, re-running this script from scratch. The eval-time call handles this automatically. In addition, hooks on `PostGameInitialization` and `GameAgeEnded` re-arm Autoplay to cover any edge cases where the context has reset before eval-time `arm()` runs. These hooks are only registered when the driver-config shape gate passes (see below); in a passive context none of them exist.

### The loading curtain needs a separate bypass

Suppressing the `NOTIFICATION_ADVANCED_START` handler is not sufficient on its own. The `#loading-curtain`
(from `load-screen-model.js`) hosts its own **Begin Game** button whose `handleGameStart()` calls
`UI.notifyUIReady()` with no Autoplay check. So the harness also calls `UI.notifyUIReady()` itself in
`engine.whenReady` when armed. It gates on the harness's own `autoplayArmed` JS flag rather than
`Autoplay.isActive`, because the C++ Autoplay state may not reflect `setActive(true)` synchronously —
reading it too early can miss the `notifyUIReady` call and leave the game stuck on the curtain.

### Why ContextManager monkey-patching does not work

`ContextManager` is an ES module export in `base-standard`, not a global. It is not accessible from this scope and cannot be patched from here.

## Human-game guard (F13)

Earlier versions activated Autoplay unconditionally whenever the mod was present on disk, with no
runtime opt-in guard — deploying it (even accidentally, or leaving it deployed after a drive run) was
enough to hijack a human's game. A prior fix (commit `a1627cc`) added a guard that checked
`Players.getAliveMajorIds()` for a human seat, but that guard was silently dropped during a later
rewrite (commit `6493ce9`) and never reinstated. The gap was live long enough that it hit a real human
game: the harness read `localStorage.getItem('civretro:config')`, got back garbage (see below), and
armed Autoplay anyway — hijacking turn control and, as a downstream effect, causing the recorder to
capture the human seat's `isHuman` flag as `false` in that game's replay data.

**Root cause**: `localStorage.getItem` in Gameface is **key-blind** — for *any* requested key it returns
the value of whichever key happens to sort alphabetically first in the context's cache, even keys never
written and even the *correct* key read in a different context (see `.claude/rules/mods.md`). The
harness's `civretro:config` read only resolves correctly in driver games because the driver writes
`civretro:config` before anything else, so it sorts first. In a human game, `civretro:config` was never
written, so the read returned whatever else was alphabetically first — observed as a heartbeat-shaped
blob (`{sessionId, globalTurn, ts}`) — and the old code treated that as if it were a real (if empty)
config and armed anyway.

**The fix**: the harness now gates arming on `isDriverConfig(c)`, evaluated exactly **once** at eval
time — never re-derived mid-context — checking that the read yields a well-shaped driver config:
`typeof turns === "number" && typeof observeAs === "number" && typeof returnAs === "number" && typeof
runId === "string"`. Anything else (absent, `null`, a partial config, a `harness_state`-shaped blob, a
heartbeat) leaves the harness **fully passive for the whole context**: no `Autoplay.setActive`, no
`notifyUIReady` begin-screen suppression, no turn counting, no `civretro:game_over` writes, no failsafe.
One log line records which branch was taken: `CIVRETRO:harness:armed` or
`CIVRETRO:harness:passive (no driver config)`.

Because the mod is hidden from the Mods browser (`ShowInBrowser 0`), you cannot toggle it off in-game
even with this gate in place — deploying it still puts *some* code in every game's context. To fully
return to normal play, still **remove it from disk**: redeploy recorder-only with `bash deploy-mod.sh`
(without `--harness`), which is why harness deployment remains opt-in. Never leave the harness deployed
for a game a human will play; treat the shape gate as a backstop, not a reason to relax that discipline.

**Residual risk (documented, not solved)**: the shape gate is sound against the observed failure mode
(no `civretro:config` written → garbage shape → passive) because driver games always write
`civretro:config` first, so it wins the alphabetical-first race. But it does **not** protect against a
*stale, well-shaped* config surviving in a hydrated context cache and reaching a human game's context —
e.g. if a prior driver run's `civretro:config` were still present and still sorted first when a human
game starts in the same LocalStorage lineage. Today this is mitigated only by the coordination layer
(the driver/deploy flow scrubbing driver state between runs) and by the pending task to have the driver
delete `civretro:config` at run end. Until that lands, don't treat the shape gate as a substitute for
keeping the harness undeployed outside of driven runs.

## Configuration

Config is read from `localStorage` key `civretro:config` (written by the driver before game launch) or
from `window.__civretro` as a CDP-injected fallback. Unlike earlier versions, the schema below is no
longer "optional" in the sense of being ignored — **all four fields must be present and correctly typed**
for the harness to arm at all (see the human-game guard above). A config missing any field, or with a
field of the wrong type, is treated as "no config" and the harness stays passive.

```js
// civretro:config / window.__civretro schema — all fields required to arm:
{
  turns:     20,      // number. 0 = unlimited (still arms; no turn-limit tracking)
  observeAs: -1,      // number. -1 = no camera follow; 1000 = full-vision observer
  returnAs:  0,       // number. player to return control to when autoplay ends
  runId:     "abc123" // string. guards against stale harness_state from a prior run
}
```

## Failsafe turn cap

The driver's own turn limit (poll sqlite, stop Autoplay at target) is authoritative in normal
operation. But if the driver process dies after launch, nothing else stops Autoplay — historically an
orphaned game ran 1000+ turns past its target, corrupting `LocalStorage.sqlite`.

As a backstop, the harness keeps a plain in-memory, context-local turn counter (deliberately not
localStorage-backed, since Gameface's key-blind `getItem` can't be trusted for this — see
`.claude/rules/mods.md`) alongside the global turn counter. If it exceeds `config.turns + max(10, 25%
of config.turns)`, the harness force-stops Autoplay itself and writes `civretro:game_over` with
`reason: "failsafe_cap"` — independent of whether the localStorage-backed turn-counting path is
working. The counter resets at every age-boundary context reload, so the worst case is bounded per age
context, not an unbounded runaway.

## Relationship to the civretro Recorder mod

`civretro-harness` is **separate** from the main `civretro` (Recorder) mod. The Recorder captures and exports per-turn game state to `localStorage`. The Harness only provides the autonomous-game plumbing that makes unattended recording possible.

## Files

```
civretro-harness.modinfo   Mod descriptor (LoadOrder 1000, ShowInBrowser 0)
ui/autoplay-harness.js     Eval-time Autoplay activation + belt-and-suspenders event hooks
README.md                  This file
```
