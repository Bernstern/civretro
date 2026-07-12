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

The harness calls `Autoplay.setActive(true)` as the **first statement of the IIFE**, synchronously at module eval time - before any Coherent Gameface notification handler has a chance to run. This is the primary mechanism.

### Belt-and-suspenders event hooks

Coherent Gameface reloads the entire JS context at each age boundary, re-running this script from scratch. The eval-time call handles this automatically. In addition, hooks on `PostGameInitialization`, `GameStarted`, `AutoplayEnded`, and `GameAgeEnded` re-arm Autoplay to cover any edge cases where the context has reset before the IIFE runs.

### The loading curtain needs a separate bypass

Suppressing the `NOTIFICATION_ADVANCED_START` handler is not sufficient on its own. The `#loading-curtain`
(from `load-screen-model.js`) hosts its own **Begin Game** button whose `handleGameStart()` calls
`UI.notifyUIReady()` with no Autoplay check. So the harness also calls `UI.notifyUIReady()` itself in
`engine.whenReady` when armed. It gates on the harness's own `autoplayArmed` JS flag rather than
`Autoplay.isActive`, because the C++ Autoplay state may not reflect `setActive(true)` synchronously —
reading it too early can miss the `notifyUIReady` call and leave the game stuck on the curtain.

### Why ContextManager monkey-patching does not work

`ContextManager` is an ES module export in `base-standard`, not a global. It is not accessible from this scope and cannot be patched from here.

## Always-on

The mod activates Autoplay unconditionally whenever it is present on disk. There is no runtime opt-in
guard.

**This corrupts human and multiplayer games** — force-activating Autoplay hijacks turn control and can
break UI initialization (tooltips / SolidJS). Because the mod is hidden from the Mods browser
(`ShowInBrowser 0`), you cannot simply toggle it off in-game. To return to normal play, **remove it from
disk**: redeploy recorder-only with `bash deploy-mod.sh` (without `--harness`), which is why harness
deployment is opt-in. Never leave the harness deployed for a game a human will play.

## Configuration (optional)

Config is read from `localStorage` key `civretro:config` (written by the launcher before game launch) or from `window.__civretro` as a CDP-injected fallback. All fields are optional - the mod activates Autoplay regardless.

```js
// civretro:config / window.__civretro schema:
{
  turns:     20,    // 0 or absent = unlimited
  observeAs: -1,    // -1 = no camera follow; 1000 = full-vision observer
  returnAs:  0,     // player to return control to when autoplay ends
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
