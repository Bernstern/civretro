// CivRetro Autoplay Harness — suppress Begin/Age screens, global turn counter.
//
// Two things block a fully-automated game:
//
//   1. Loading curtain "Begin Game" button (load-screen-model.js).
//      handleGameStart() calls UI.notifyUIReady() — no Autoplay check.
//      Fix: call UI.notifyUIReady() ourselves in engine.whenReady.
//
//   2. screen-advanced-start / screen-dedication-selection (notification-handlers.js).
//      CreateAdvancedStart.activate()  guards on `if (!Autoplay.isActive)`.
//      CreateAgeTransition.activate()  guards on `if (Autoplay.isActive)`.
//      Fix: set Autoplay active at eval-time, before any notification fires.
//
// Global turn counter:
//   Autoplay.setTurns() is per-age. The recorder also resets its index each age.
//   Instead, the harness maintains civretro:harness_state.turnsPlayed via the
//   TurnEnd event, which persists in LocalStorage across age context reloads.
//   The driver writes harness_state with turnsPlayed=0 before each game launch.
//   runId in config+harness_state guards against stale state from a prior game.
//
// Completion signal:
//   Writes civretro:game_over to localStorage once the target is reached or
//   Autoplay deactivates, so the external driver can detect it and exit.
//
// Failsafe turn cap:
//   The driver's own turn limit (poll sqlite, stop Autoplay at target) is
//   authoritative in normal operation. But if the driver process dies after
//   launch, nothing stops Autoplay — historically a game ran 1051 turns past
//   its target, bloating LocalStorage.sqlite to 109 MB and corrupting it.
//   contextTurnCount is a plain in-memory counter (deliberately NOT
//   localStorage-backed — Gameface's per-context localStorage cache can serve
//   stale reads, see tools/driver/CLAUDE.md) incremented on the same TurnEnd
//   event as the global counter above. If it exceeds target + margin, the
//   harness force-stops Autoplay itself, independent of whether the
//   localStorage-backed turnsPlayed path is working. Because the counter is
//   context-local, it resets at every age-boundary context reload — worst
//   case is (target + margin) turns *per age context*, bounded rather than
//   the unbounded runaway seen historically.
//
// Testability:
//   All logic lives in createHarness(deps) — a factory that receives its
//   dependencies explicitly. In Civ 7 the real game globals are passed in.
//   In tests, mocks are injected. The guard at the bottom auto-initialises
//   in game context (typeof module === 'undefined') and exports for Node.js.
//
// Human-game guard (F13):
//   localStorage.getItem is KEY-BLIND in Gameface — ANY key read returns the
//   value of the alphabetically-first key present in the context's cache
//   (see .claude/rules/mods.md). The harness's cfg() read of civretro:config
//   only resolves correctly in driver games because the driver writes that
//   key first, so it sorts first. In a human game civretro:config was never
//   written, so getItem handed back whatever else happened to be
//   alphabetically first (observed: a heartbeat-shaped blob), and the old
//   code armed Autoplay anyway — an earlier guard here that checked
//   Players.getAliveMajorIds() for a human seat (commit a1627cc) was lost in
//   a later rewrite (commit 6493ce9) and never replaced.
//
//   The fix: isDriverConfig() below is evaluated exactly once at eval time
//   and gates EVERYTHING — arm(), all engine.on() hooks, and the whenReady
//   begin-screen bypass. Only a well-shaped driver config (typed turns,
//   observeAs, returnAs, runId) arms the harness; anything else (absent,
//   partial, or a same-shaped-but-wrong blob like harness_state or a
//   heartbeat) leaves the whole context fully passive. See README.md for the
//   documented residual risk (a stale well-shaped config reaching a human
//   game's context) this does not solve.
//
// Enable in Mods browser for automated runs; disable to return to normal play.

function createHarness(deps) {
    var engine       = deps.engine;
    var Autoplay     = deps.Autoplay;
    var UI           = deps.UI;
    var Game         = deps.Game;
    var Automation   = deps.Automation;
    var ls           = deps.localStorage;

    var gameOverWritten   = false;
    var autoplayArmed     = false;  // set synchronously in arm(); read in whenReady
    var contextTurnCount  = 0;      // plain in-memory failsafe counter — see
                                     // "Failsafe turn cap" note above. Not
                                     // localStorage-backed; resets per age context.

    // -------------------------------------------------------------------------
    // Persistence helpers
    // -------------------------------------------------------------------------

    // Unlike recorder.js's readJson, parse failures here are swallowed silently
    // rather than reported to civretro:errors — the harness has no error channel
    // of its own, and the failsafe turn cap bounds the consequences of falling
    // back to defaults.
    function cfg() {
        try { return JSON.parse(ls.getItem('civretro:config') || '{}'); } catch (e) { return {}; }
    }

    function getHarnessState() {
        try { return JSON.parse(ls.getItem('civretro:harness_state') || '{}'); } catch (e) { return {}; }
    }

    function setHarnessState(s) {
        try { ls.setItem('civretro:harness_state', JSON.stringify(s)); } catch (e) {}
    }

    // -------------------------------------------------------------------------
    // Arming gate — see "Human-game guard (F13)" note above. A well-shaped
    // driver config is the ONLY thing that arms the harness. This is
    // evaluated once, here, at eval time; nothing below re-derives it from a
    // fresh cfg() read, so a config that changes shape mid-context (it never
    // should) cannot flip the harness from passive to armed or back.
    // -------------------------------------------------------------------------

    function isDriverConfig(c) {
        return !!c && typeof c === 'object'
            && typeof c.turns === 'number'
            && typeof c.observeAs === 'number'
            && typeof c.returnAs === 'number'
            && typeof c.runId === 'string';
    }

    var armed = isDriverConfig(cfg());
    Automation.log(armed ? 'CIVRETRO:harness:armed' : 'CIVRETRO:harness:passive (no driver config)');

    if (!armed) {
        // Fully passive: no Autoplay activation, no notifyUIReady begin-screen
        // suppression, no turn counting, no game_over writes, no failsafe.
        // Registering none of the below is what makes this a no-op for the
        // rest of the context's lifetime — see F13 note above.
        return;
    }

    // -------------------------------------------------------------------------
    // Game-over signal — written at most once per age context.
    // -------------------------------------------------------------------------

    function writeGameOver(reason) {
        if (gameOverWritten) return;
        gameOverWritten = true;
        try {
            var c   = cfg();
            var idx = JSON.parse(ls.getItem('civretro:index') || 'null');
            var hs  = getHarnessState();
            ls.setItem('civretro:game_over', JSON.stringify({
                runId:      c.runId || null,
                sessionId:  idx ? idx.sessionId : null,
                reason:     reason,
                ageTurn:    Game ? Game.turn : null,
                globalTurn: hs.turnsPlayed || (idx ? (idx.totalTurns || idx.latest) : null),
                ts:         Date.now()
            }));
            Automation.log('civretro-harness: game_over reason=' + reason + ' globalTurn=' + (hs.turnsPlayed || 0));
        } catch (e) {
            Automation.log('civretro-harness: game_over write failed: ' + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // Failsafe game-over signal — distinct shape from writeGameOver() above:
    // globalTurn is deliberately null (the localStorage-backed counter this
    // failsafe exists to route around cannot be trusted here), and runId is
    // omitted rather than nulled when absent. Shares the gameOverWritten
    // guard so it is still write-once per context.
    // -------------------------------------------------------------------------

    function writeFailsafeGameOver() {
        if (gameOverWritten) return;
        gameOverWritten = true;
        try {
            var c = cfg();
            ls.setItem('civretro:game_over', JSON.stringify({
                sessionId:  null,
                reason:     'failsafe_cap',
                ageTurn:    Game ? Game.turn : null,
                globalTurn: null,
                ts:         Date.now(),
                runId:      c.runId || undefined
            }));
        } catch (e) {
            Automation.log('civretro-harness: failsafe game_over write failed: ' + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // Arm Autoplay — called at eval-time and on age transitions.
    // Does NOT call setTurns(); global turn math lives in onTurnEnd.
    // -------------------------------------------------------------------------

    function arm() {
        try {
            var c  = cfg();
            var hs = getHarnessState();

            // Detect stale harness_state: either a runId mismatch or a malformed
            // state object (e.g. it accidentally holds the config fields).
            var stateIsValid = typeof hs.turnsPlayed === 'number' && !('turns' in hs);
            if (!stateIsValid || (c.runId && hs.runId && c.runId !== hs.runId)) {
                hs = { runId: c.runId, turnsPlayed: 0 };
                setHarnessState(hs);
            }

            var target = c.turns > 0 ? c.turns : 0;
            var played = hs.turnsPlayed || 0;

            if (target > 0 && played >= target) {
                Automation.log('civretro-harness: global target reached at arm (played=' + played + '), writing game_over');
                writeGameOver('turn_limit');
                return;
            }

            Autoplay.setReturnAsPlayer(c.returnAs  !== undefined ? c.returnAs  : 0);
            Autoplay.setObserveAsPlayer(c.observeAs !== undefined ? c.observeAs : -1);
            Autoplay.setActive(true);
            autoplayArmed = true;
            Automation.log('civretro-harness: armed target=' + (target || 'unlimited')
                + ' played=' + played + ' remaining=' + (target > 0 ? target - played : 'unlimited')
                + ' isActive=' + Autoplay.isActive);
        } catch (e) {
            // Autoplay not yet available — PostGameInitialization will retry
        }
    }

    // -------------------------------------------------------------------------
    // Turn counter — increment turnsPlayed each global turn, stop at target.
    // TurnEnd fires once per round in Civ 7 (not per player).
    //
    // contextTurnCount (the failsafe counter) increments unconditionally so it
    // keeps counting even if the localStorage-backed path below is broken. The
    // failsafe check runs before the normal turnsPlayed bookkeeping so it can
    // still fire even if getHarnessState()/setHarnessState() are misbehaving.
    // -------------------------------------------------------------------------

    engine.on('TurnEnd', function () {
        contextTurnCount++;

        var c = cfg();
        var target = c.turns > 0 ? c.turns : 0;
        if (target === 0) return;  // disarmed: human/unlimited games

        // FAILSAFE: config.turns + margin is a hard ceiling for this age
        // context. margin gives the driver's own poll loop (and the
        // turnsPlayed check below, in normal operation) room to win the race
        // — this only fires once the driver-authoritative paths have failed
        // to stop the game. Never act if Autoplay is already inactive.
        var margin = Math.max(10, Math.ceil(target * 0.25));
        if (contextTurnCount > target + margin) {
            if (Autoplay.isActive) {
                try { Autoplay.setActive(false); } catch (e) {}
                Automation.log('CIVRETRO:failsafe:cap contextTurnCount=' + contextTurnCount
                    + ' target=' + target + ' margin=' + margin);
                writeFailsafeGameOver();
            }
            return;
        }

        var hs = getHarnessState();
        hs.turnsPlayed = (hs.turnsPlayed || 0) + 1;
        setHarnessState(hs);

        if (hs.turnsPlayed >= target) {
            try { Autoplay.setActive(false); } catch (e) {}
            writeGameOver('turn_limit');
        }
    });

    // -------------------------------------------------------------------------
    // Autoplay deactivation backup — fires frequently (once per AI action).
    // Guard: only act when Autoplay is truly inactive.
    // -------------------------------------------------------------------------

    engine.on('AutoplayEnded', function () {
        if (Autoplay.isActive) return;
        writeGameOver('autoplay_ended');
    });

    // -------------------------------------------------------------------------
    // Event hooks
    // -------------------------------------------------------------------------

    // PRIMARY: set Autoplay active before CreateAdvancedStart.activate() fires.
    arm();

    // FALLBACK: if Autoplay wasn't available at eval time.
    engine.on('PostGameInitialization', arm);

    // RE-ARM: each age reloads the JS context; eval-time arm() above handles it,
    // but also hook GameAgeEnded as belt-and-suspenders.
    engine.on('GameAgeEnded', arm);

    // LOAD SCREEN: bypass the "Begin Game" button when Autoplay is active.
    // Use the JS flag rather than Autoplay.isActive — the C++ state may not
    // reflect setActive(true) synchronously, causing a missed notifyUIReady.
    engine.whenReady.then(function () {
        try {
            if (autoplayArmed) {
                UI.notifyUIReady();
                Automation.log('civretro-harness: notifyUIReady called');
            }
        } catch (e) {
            Automation.log('civretro-harness: notifyUIReady failed: ' + e.message);
        }
    });
}

// ---------------------------------------------------------------------------
// Context dispatch
// ---------------------------------------------------------------------------
// In Civ 7 (no CommonJS): auto-initialize with real game globals.
// In Node.js (required via createRequire): export createHarness for tests.

if (typeof module === 'undefined') {
    createHarness({
        engine:       engine,
        Autoplay:     Autoplay,
        UI:           UI,
        Game:         Game,
        Automation:   Automation,
        localStorage: localStorage
    });
} else {
    module.exports = { createHarness: createHarness };
}
