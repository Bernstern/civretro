// CivRetro Recorder — localStorage-based per-turn state export.
//
// Session model:
//   One sessionId per game. Age transitions reload the UI context (Coherent
//   Gameface), which re-runs this script. We detect age transitions vs new
//   games by comparing civretro:config.runId (written by the driver before
//   each launch) against the runId stored in civretro:session. Same runId →
//   age transition, resume. Different runId (or missing session) → new game.
//
//   Session-boundary detection uses runId comparison; removeItem-based resets
//   don't work (see .claude/rules/mods.md).
//
// Turn keys use a globalTurn counter (total TurnEnd events this game, starting
// at 1) instead of Game.turn, so turn numbers stay unique across age resets.
// Keys are namespaced by sessionId so N games can coexist in the same sqlite.
//
// Testability:
//   All logic lives in createRecorder(deps) — a factory that receives its
//   dependencies explicitly, mirroring civretro-harness's createHarness(deps)
//   pattern. In Civ 7 the real game globals are passed in; in tests, mocks
//   are injected. Per-turn snapshot construction is pulled out into the pure
//   function buildSnapshot(api): it touches only the game API objects handed
//   to it (plus a `now` timestamp function), never localStorage or session
//   state, so it can be called directly in tests with no persistence side
//   effects. `api.log`, if supplied, is invoked only for the same rare
//   schema-drift diagnostics the original capture logic logged (missing
//   Techs/Civics enum accessor on a player) — it defaults to a no-op, so
//   calling buildSnapshot with well-formed inputs never touches it. The
//   guard at the bottom auto-initializes in game context
//   (typeof module === 'undefined') and exports both functions for Node.js.
//
// Recorder 2.1.0 (schema stays v2, additive only — closes 4 UI-readiness capture
// gaps, all probe-verified against the live engine):
//   - cities[].displayName — city name resolved via Locale.compose (raw loc-key
//     `name` kept alongside).
//   - players[].civName / civAdjective — resolved civilization display strings
//     (civilizationFullName/civilizationName/civilizationAdjective are loc keys,
//     same pattern as leaderName; raw `civType` hash kept alongside).
//   - cities[].productionName / cities[].queue — productionName resolves
//     currentProduction's hash via BuildQueue.getProductionTypeName(hash); queue
//     is a compact per-entry {type, orderType, name} projection of
//     BuildQueue.getQueue() (raw `currentProduction` hash kept alongside;
//     per-entry turnsLeft omitted — getTurnsLeft() probed as unreliable, see
//     inline comment at the queue builder).
//   - units[].id — u.localId (stable per-unit identity, probe-verified as a
//     plain number own-property).
//
// localStorage keys (origin: fs://game, table: LocalStorage.sqlite) — SCHEMA v2:
//   civretro:{sessionId}:meta      — per-session metadata, written ONCE at session creation and
//                                    never rewritten (not on resume, not by later sessions):
//                                    { v: 2, recorder: "2.1.0", id, runId, createdTs, age,
//                                      startGameTurn, localPlayerId, isMP, observed }
//                                    `observed` is the raw parsed civretro:index this session saw
//                                    at boot (possibly a previous game's), or null — a diagnostic
//                                    record only, NOT a reliable predecessor link (key-blind
//                                    getItem, see .claude/rules/mods.md); the post-hoc stitcher
//                                    chains sessions via runId + temporal rules instead.
//   civretro:index                 — { v: 2, sessionId, turns[], totalTurns, latest, lastTs,
//                                      lastAge, ages[], runId? } — latest-session pointer,
//                                    rewritten every turn (v1 shape plus `v`).
//   civretro:{sessionId}:t:{N}     — full omniscient snapshot for global turn N (unchanged).
//   civretro:{sessionId}:map:{age} — terrain/resource/feature tile snapshot per age, namespaced
//                                    by session so a later game never overwrites an earlier one
//                                    (v1's civretro:map:{age} leaked across games).
//   civretro:errors                — { v: 2, entries: [{ts, sid, where, msg}] } bounded ring
//                                    buffer (max 25, oldest dropped); every swallowed exception
//                                    appends here and logs "CIVRETRO:error {where}: {msg}".
//   civretro:session               — legacy v1 session record (latest session only), kept
//                                    byte-compatible for validate's advisory cross-check.

var RECORDER_VERSION = "2.1.0";

// -------------------------------------------------------------------------
// Key builders — the one place localStorage key strings are constructed.
// -------------------------------------------------------------------------

function turnKey(sid, n)  { return "civretro:" + sid + ":t:" + n; }
function metaKey(sid)     { return "civretro:" + sid + ":meta"; }
function mapKey(sid, age) { return "civretro:" + sid + ":map:" + age; }

// -------------------------------------------------------------------------
// buildSnapshot — pure per-turn snapshot builder. See "Testability" above.
// -------------------------------------------------------------------------

function buildSnapshot(api) {
    var Game         = api.Game;
    var GameContext  = api.GameContext;
    var Players      = api.Players;
    var YieldTypes   = api.YieldTypes;
    var GameplayMap  = api.GameplayMap;
    var MapOwnership = api.MapOwnership;
    var Locale       = api.Locale;
    var globalTurn   = api.globalTurn;
    var ageTurn      = api.ageTurn;
    var now          = api.now;
    var log          = api.log || function () {};

    try {
        var ids = Players.getAliveMajorIds();
        var YIELDS = ["YIELD_FOOD", "YIELD_PRODUCTION", "YIELD_GOLD", "YIELD_SCIENCE",
                      "YIELD_CULTURE", "YIELD_HAPPINESS", "YIELD_DIPLOMACY"];
        var players = [];
        for (var i = 0; i < ids.length; i++) {
            var id = ids[i];
            var p = Players.get(id);
            var yields = {};
            for (var j = 0; j < YIELDS.length; j++) {
                var yn = YIELDS[j];
                try { yields[yn] = p.Stats ? p.Stats.getNetYield(YieldTypes[yn]) : null; } catch (e) { yields[yn] = null; }
            }
            var cities = [];
            try {
                var cs = p.Cities ? p.Cities.getCities() : [];
                for (var k = 0; k < cs.length; k++) {
                    var c = cs[k];
                    cities.push({
                        name: c.name,
                        displayName: (function() {
                            // City names are loc keys ("LOC_CITY_NAME_AMERICA1") — same
                            // pattern as leaderName below: Locale.compose resolves them
                            // (probe-verified live: "LOC_CITY_NAME_ABBASID1" -> "Baghdad").
                            try { return (typeof Locale !== "undefined" && Locale.compose) ? Locale.compose(c.name) : c.name; } catch (e) { return null; }
                        })(),
                        x: c.location ? c.location.x : null,
                        y: c.location ? c.location.y : null,
                        pop: c.population, isCapital: c.isCapital, isTown: c.isTown, owner: c.owner,
                        currentProduction: (function() {
                            // Property is lower-camel `currentProductionTypeHash`, not
                            // `CurrentProductionTypeHash` (probe-verified live — the
                            // capitalized form is always undefined, so JSON.stringify
                            // silently drops the key).
                            try { return c.BuildQueue ? c.BuildQueue.currentProductionTypeHash : null; } catch(e) { return null; }
                        })(),
                        productionName: (function() {
                            // BuildQueue.getProductionTypeName() called with NO args
                            // returns "UNKNOWN" (probe-verified live) — it needs the
                            // production type hash argument, e.g.
                            // getProductionTypeName(currentProductionTypeHash) -> "UNIT_WARRIOR".
                            try {
                                if (!c.BuildQueue || !c.BuildQueue.getProductionTypeName) return null;
                                var hash = c.BuildQueue.currentProductionTypeHash;
                                if (hash === undefined || hash === null) return null;
                                return c.BuildQueue.getProductionTypeName(hash);
                            } catch (e) { return null; }
                        })(),
                        queue: (function() {
                            // BuildQueue.getQueue() entries (probe-verified live shape):
                            // {orderType, kind, type, modifiers, location, instance:
                            // {owner,id,type}, constructibleType, projectType, unitType}.
                            // Projected down to a compact {type, orderType, name} per
                            // entry. getTurnsLeft() — both zero-arg and passed
                            // entry.instance.id — returned -1 in probing even for the
                            // front-of-queue item (vs. BuildQueue.currentTurnsLeft, a
                            // queue-level property, correctly returning 1 for that same
                            // item), so a per-entry turnsLeft is deliberately omitted
                            // rather than captured as an unverified/likely-wrong value.
                            try {
                                if (!c.BuildQueue || !c.BuildQueue.getQueue) return null;
                                var q = c.BuildQueue.getQueue();
                                if (!q) return null;
                                var out = [];
                                for (var qi = 0; qi < q.length; qi++) {
                                    var entry = q[qi];
                                    var qname = null;
                                    try { qname = c.BuildQueue.getProductionTypeName ? c.BuildQueue.getProductionTypeName(entry.type) : null; } catch (e2) {}
                                    out.push({ type: entry.type, orderType: entry.orderType, name: qname });
                                }
                                return out;
                            } catch (e) { return null; }
                        })()
                    });
                }
            } catch (e) {}
            var units = [];
            try {
                var us = p.Units ? p.Units.getUnits() : [];
                for (var k = 0; k < us.length; k++) {
                    var u = us[k];
                    units.push({
                        typeName: u.typeName, x: u.location ? u.location.x : null,
                        y: u.location ? u.location.y : null,
                        dmg: u.Health ? u.Health.damage : null, owner: u.owner,
                        id: (function() {
                            // u.localId is a plain number, own property at depth 0
                            // (probe-verified live) — the stable per-unit identity.
                            // u.id is a composite {owner,id,type} object carrying the
                            // same numeric id plus data already captured elsewhere
                            // (owner, typeName), so the scalar localId is preferred.
                            try { return (u.localId !== undefined) ? u.localId : null; } catch (e) { return null; }
                        })()
                    });
                }
            } catch (e) {}
            // LegacyPaths.getScore() takes a legacy-path-id argument — it is not a
            // zero-arg aggregate getter (probe-verified live: the zero-arg call
            // always returns 0, and passing small ints 0-5 also returns 0 without
            // throwing, i.e. it silently accepts and scores an invalid/absent path).
            // The correct call sums getScore(pathId) over the player's actual
            // enabled paths from getEnabledLegacyPaths(). Sibling namespaces
            // p.Legacies (individual legacy progress/trigger — a different concept)
            // and p.Scoring (only exposes canWinVictories(), no numeric total) do
            // not expose an aggregate score either.
            // NOTE: getEnabledLegacyPaths() returned [] throughout our probe session
            // (~130 turns across 2 ages, 2-AI autoplay) so a nonzero value was not
            // observed live within the time-boxed probe — this is the verified-correct
            // API shape, not a live-confirmed nonzero capture.
            var legacyScore = null;
            try {
                if (p.LegacyPaths) {
                    var enabledPaths = p.LegacyPaths.getEnabledLegacyPaths ? p.LegacyPaths.getEnabledLegacyPaths() : null;
                    if (enabledPaths && enabledPaths.length > 0) {
                        legacyScore = 0;
                        for (var lpi = 0; lpi < enabledPaths.length; lpi++) {
                            try { legacyScore += p.LegacyPaths.getScore(enabledPaths[lpi]); } catch (e) {}
                        }
                    } else {
                        legacyScore = p.LegacyPaths.getScore ? p.LegacyPaths.getScore() : null;
                    }
                }
            } catch (e) {}
            var leaderName = null;
            try { leaderName = (typeof Locale !== "undefined" && Locale.compose) ? Locale.compose(p.name) : p.name; } catch (e) { leaderName = p.name; }
            players.push({
                id: id,
                name: p.name,
                leaderName: leaderName,
                civType: p.civilizationType,
                civName: (function() {
                    // civilizationFullName/civilizationName are loc keys, same as
                    // p.name (leaderName above) — Locale.compose resolves them
                    // (probe-verified live: "LOC_CIVILIZATION_ABBASID_FULLNAME" ->
                    // "Abbasid Empire"). Prefer the full display name; fall back to
                    // the short name if the full one is absent.
                    //
                    // Locale.compose MUST be called as a member expression
                    // (`Locale.compose(x)`), never detached into a local variable
                    // first (`var f = Locale.compose; f(x)`). It is a native-bound
                    // method on the live engine (root-caused via an in-context
                    // Automation.log probe): calling it detached throws
                    // "Illegal invocation" every time, which the try/catch here
                    // swallows into `null` — this was silently nulling civName/
                    // civAdjective on every player, every turn, while leaderName/
                    // displayName (which already called Locale.compose as a member
                    // expression) resolved fine on the same objects.
                    try {
                        if (typeof Locale === "undefined" || !Locale.compose) {
                            return p.civilizationFullName || p.civilizationName || null;
                        }
                        if (p.civilizationFullName) return Locale.compose(p.civilizationFullName);
                        if (p.civilizationName) return Locale.compose(p.civilizationName);
                        return null;
                    } catch (e) { return null; }
                })(),
                civAdjective: (function() {
                    // Same loc-key/compose pattern (probe-verified live:
                    // "LOC_CIVILIZATION_ABBASID_ADJECTIVE" -> "Abbasid"). See the
                    // civName block above: Locale.compose must be called as a
                    // member expression, never detached into a local first.
                    try {
                        if (!p.civilizationAdjective) return null;
                        if (typeof Locale === "undefined" || !Locale.compose) return p.civilizationAdjective;
                        return Locale.compose(p.civilizationAdjective);
                    } catch (e) { return null; }
                })(),
                leaderType: p.leaderType,
                isHuman: p.isHuman,
                isAlive: p.isAlive,
                gold: p.Treasury ? p.Treasury.goldBalance : null,
                numCities: p.Stats ? p.Stats.numCities : null,
                yields: yields,
                cities: cities,
                units: units,
                legacyScore: legacyScore,
                techs: (function() {
                    try {
                        if (!p.Techs) return null;
                        var all = p.Techs.getResearched ? p.Techs.getResearched() :
                                  p.Techs.completed ? p.Techs.completed :
                                  p.Techs.known ? p.Techs.known : null;
                        if (!all) { log("CIVRETRO:probe:Techs no enum on p" + id); return null; }
                        var out = [];
                        for (var i = 0; i < all.length; i++) out.push(all[i]);
                        return out;
                    } catch(e) { return null; }
                })(),
                civics: (function() {
                    // p.Civics does not exist on the player object (probe-verified,
                    // see tools/driver/probe-results.json:"Civics" — exists:false).
                    // Civ 7 pairs the Tech tree with a Culture tree for civics-style
                    // progression; p.Culture.getResearched() returns the same
                    // {type, state, progress, depth, maxDepth} node shape as
                    // p.Techs.getResearched() (probe-verified live).
                    try {
                        if (!p.Culture) return null;
                        var all = p.Culture.getResearched ? p.Culture.getResearched() :
                                  p.Culture.completed ? p.Culture.completed :
                                  p.Culture.known ? p.Culture.known : null;
                        if (!all) { log("CIVRETRO:probe:Culture no enum on p" + id); return null; }
                        var out = [];
                        for (var i = 0; i < all.length; i++) out.push(all[i]);
                        return out;
                    } catch(e) { return null; }
                })(),
                diplomacy: (function() {
                    try {
                        if (!p.Diplomacy) return null;
                        var majorIds = Players.getAliveMajorIds();
                        var rels = {};
                        for (var di = 0; di < majorIds.length; di++) {
                            var otherId = majorIds[di];
                            if (otherId === id) continue;
                            try {
                                rels[otherId] = {
                                    isAtWar:           p.Diplomacy.isAtWarWith       ? p.Diplomacy.isAtWarWith(otherId)       : null,
                                    hasAllied:         p.Diplomacy.hasAllied          ? p.Diplomacy.hasAllied(otherId)          : null,
                                    hasMet:            p.Diplomacy.hasMet             ? p.Diplomacy.hasMet(otherId)             : null,
                                    relationshipLevel: p.Diplomacy.getRelationshipLevel ? p.Diplomacy.getRelationshipLevel(otherId) : null,
                                };
                            } catch(e) {}
                        }
                        try { rels._favors    = p.Diplomacy.getNumFavors    ? p.Diplomacy.getNumFavors()    : null; } catch(e) {}
                        try { rels._grievances = p.Diplomacy.getNumGrievances ? p.Diplomacy.getNumGrievances() : null; } catch(e) {}
                        return rels;
                    } catch(e) { return null; }
                })(),
                victories: (function() {
                    try {
                        // p.Victories methods require VictoryType hash args — use Game.VictoryManager instead
                        // for a hash-free aggregate view of this player's victory state.
                        var vm = (typeof Game !== "undefined") ? Game.VictoryManager : null;
                        if (!vm) return null;
                        var out = {};
                        try { out.progress = vm.getVictoryProgress ? vm.getVictoryProgress() : null; } catch(e) {}
                        try { out.victories = vm.getVictories ? vm.getVictories() : null; } catch(e) {}
                        return out;
                    } catch(e) { return null; }
                })()
            });
        }
        var w = GameplayMap.getGridWidth(), h = GameplayMap.getGridHeight();
        var owners = new Array(w * h);
        for (var y = 0; y < h; y++)
            for (var x = 0; x < w; x++)
                owners[y * w + x] = MapOwnership.getOwner(x, y);
        return {
            globalTurn: globalTurn,
            ageTurn: ageTurn !== undefined ? ageTurn : Game.turn,
            age: Game.age,
            ts: now(),
            mapW: w, mapH: h,
            localPlayerId: GameContext.localPlayerID,
            players: players,
            owners: owners
        };
    } catch (e) {
        return { globalTurn: globalTurn, ageTurn: ageTurn !== undefined ? ageTurn : -1, error: e.message, ts: now() };
    }
}

// -------------------------------------------------------------------------
// createRecorder — wires buildSnapshot + session/index bookkeeping to the
// injected persistence (localStorage) and event (engine) layers.
// -------------------------------------------------------------------------

function createRecorder(deps) {
    var localStorage   = deps.localStorage;
    var Automation      = deps.Automation;
    var engine          = deps.engine;
    var Game             = deps.Game;
    var GameContext      = deps.GameContext;
    var Players          = deps.Players;
    var YieldTypes       = deps.YieldTypes;
    var GameplayMap      = deps.GameplayMap;
    var MapOwnership     = deps.MapOwnership;
    var Locale           = deps.Locale;
    var UI               = deps.UI;
    var Network          = deps.Network;
    var now              = deps.now || function () { return Date.now(); };
    var setIntervalFn    = deps.setInterval || setInterval;

    var sessionId = null;
    var globalTurn = 0;
    var currentAge = null;  // tracks age transitions in updateIndex
    var configRunId = null; // runId from civretro:config; read once in initSession, reused everywhere

    // -------------------------------------------------------------------------
    // Error channel — civretro:errors ring buffer (max 25 entries) + a
    // CIVRETRO:error log line. Every exception the recorder swallows is
    // reported here instead of vanishing. The buffer write is itself fully
    // guarded and uses raw localStorage (not writeJson) so it can never
    // recurse or throw.
    // -------------------------------------------------------------------------

    var ERRORS_KEY = "civretro:errors";
    var ERRORS_MAX = 25;

    function reportError(where, msg) {
        try { Automation.log("CIVRETRO:error " + where + ": " + msg); } catch (e) {}
        try {
            var buf = null;
            try {
                var raw = localStorage.getItem(ERRORS_KEY);
                if (raw) buf = JSON.parse(raw);
            } catch (e2) { buf = null; }
            if (!buf || !buf.entries) buf = { v: 2, entries: [] };
            // Re-wrap into a fresh native array (Gameface JSON arrays can lack
            // Array.prototype — same quirk updateIndex guards against).
            var entries = [];
            for (var i = 0; i < buf.entries.length; i++) entries.push(buf.entries[i]);
            entries.push({ ts: now(), sid: sessionId, where: where, msg: msg });
            if (entries.length > ERRORS_MAX) entries = entries.slice(entries.length - ERRORS_MAX);
            localStorage.setItem(ERRORS_KEY, JSON.stringify({ v: 2, entries: entries }));
        } catch (e3) {}
    }

    // -------------------------------------------------------------------------
    // JSON persistence helpers — all localStorage JSON traffic goes through
    // these; failures (storage throw, malformed JSON) go to the error channel.
    // -------------------------------------------------------------------------

    function readJson(key) {
        try {
            var raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            reportError("readJson:" + key, e.message);
            return null;
        }
    }

    function writeJson(key, obj) {
        try {
            localStorage.setItem(key, JSON.stringify(obj));
            return true;
        } catch (e) {
            reportError("writeJson:" + key, e.message);
            return false;
        }
    }

    function detectMP() {
        try {
            return !!(!UI.isInShell() && typeof Network !== "undefined"
                      && Network.getServerType && Network.getServerType() !== 0);
        } catch (e) {
            reportError("detectMP", e.message);
            return false;
        }
    }

    // -------------------------------------------------------------------------
    // initSession — run once at createRecorder() time (same moment relative to
    // game lifecycle as the original IIFE, since the mod file calls
    // createRecorder() at eval).
    //
    // Detects age transition vs new game by comparing civretro:config.runId
    // against idx.runId embedded in civretro:index.
    //
    // civretro:index is flushed to SQLite reliably each turn, so idx.runId is
    // available to the next age's context. civretro:session is written only at
    // game-start and may not have flushed before the age transition fires.
    // -------------------------------------------------------------------------

    function initSession() {
        // Read the runId written by the driver before this game launch.
        var cfg = readJson("civretro:config");
        configRunId = (cfg && cfg.runId) || null;

        // The raw index as this context found it at boot — possibly stale,
        // possibly a previous game's. On a new session it is captured verbatim
        // into meta.observed before this session's writes overwrite it.
        var observedIdx = readJson("civretro:index");

        try {
            if (observedIdx) {
                var idx = observedIdx;
                // Key-blind getItem (see .claude/rules/mods.md): observedIdx is the
                // config object in driver games, so this resume path never fires in
                // practice — kept for the day reads work. Real stitching is post-hoc
                // (driver stitch.ts).
                var sameRun = configRunId && idx.runId && configRunId === idx.runId;
                if (sameRun && idx.sessionId && idx.totalTurns > 0) {
                    var ageChanged = (typeof Game !== "undefined") && idx.lastAge !== undefined && idx.lastAge !== Game.age;
                    var ageMs = now() - (idx.lastTs || 0);
                    if (ageChanged || ageMs < 1200000) {
                        sessionId = idx.sessionId;
                        globalTurn = idx.totalTurns;
                        if (idx.ages && idx.ages.length > 0) {
                            currentAge = idx.ages[idx.ages.length - 1].age;
                        }
                        // Resume: meta is per-session and already written at
                        // creation — do NOT rewrite it here.
                        Automation.log("CIVRETRO:session:resume id=" + sessionId + " globalTurn=" + globalTurn
                                       + " ageChanged=" + ageChanged + " ageMs=" + Math.round(ageMs / 1000) + "s");
                        return;
                    }
                }
            }
        } catch (e) {
            reportError("initSession", e.message);
        }

        sessionId = "s" + now().toString(36);
        globalTurn = 0;
        currentAge = null;
        writeJson(metaKey(sessionId), {
            v: 2,
            recorder: RECORDER_VERSION,
            id: sessionId,
            runId: configRunId,
            createdTs: now(),
            age: (typeof Game !== "undefined") ? Game.age : null,
            startGameTurn: (typeof Game !== "undefined") ? Game.turn : null,
            localPlayerId: (typeof GameContext !== "undefined") ? GameContext.localPlayerID : null,
            isMP: detectMP(),
            observed: observedIdx
        });
        Automation.log("CIVRETRO:session:new id=" + sessionId + " runId=" + configRunId);
    }

    // -------------------------------------------------------------------------
    // captureMapSnapshot — one-shot terrain/resource/feature capture per age
    // -------------------------------------------------------------------------

    function captureMapSnapshot() {
        try {
            var w = GameplayMap.getGridWidth(), h = GameplayMap.getGridHeight();
            // Map snapshots are stored in full per age (not diffed) — fine at current scale.
            var tiles = new Array(w * h);
            for (var y = 0; y < h; y++) {
                for (var x = 0; x < w; x++) {
                    var idx2 = y * w + x;
                    tiles[idx2] = {
                        terrain: (function() { try { return GameplayMap.getTerrainType(x, y); } catch(e) { return null; } })(),
                        resource: (function() { try { return GameplayMap.getResourceType(x, y); } catch(e) { return null; } })(),
                        feature: (function() { try { return GameplayMap.getFeatureType(x, y); } catch(e) { return null; } })()
                    };
                }
            }
            var snap = {
                sessionId: sessionId,
                age: Game.age,
                globalTurnAtCapture: globalTurn,
                ts: now(),
                mapW: w, mapH: h,
                tiles: tiles
            };
            writeJson(mapKey(sessionId, Game.age), snap);
            Automation.log("CIVRETRO:mapSnapshot age=" + Game.age + " tiles=" + tiles.length);
        } catch(e) {
            Automation.log("CIVRETRO:mapSnapshot:ERR:" + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // updateIndex — append globalTurn to index, update lastTs, detect age change
    // -------------------------------------------------------------------------

    function updateIndex(snap) {
        try {
            var idx = readJson("civretro:index");
            // Coherent Gameface's native JSON parser can return arrays that don't
            // inherit from the current realm's Array.prototype, causing .push to
            // throw "is not a function". Always re-wrap turns and ages into new
            // native arrays. Also reset the index if it belongs to a different session
            // (stale autoplay index left in localStorage).
            if (!idx || idx.sessionId !== sessionId) {
                idx = { v: 2, sessionId: sessionId, turns: [], totalTurns: 0, latest: null, lastTs: 0, ages: [] };
            } else {
                idx.turns = Array.isArray(idx.turns) ? idx.turns.slice() : [];
                idx.ages  = Array.isArray(idx.ages)  ? idx.ages.slice()  : [];
            }
            idx.v = 2;
            idx.turns.push(globalTurn);
            idx.totalTurns = globalTurn;
            idx.latest = globalTurn;
            idx.lastTs = now();
            idx.lastAge = (snap && snap.age !== undefined) ? snap.age : Game.age;
            if (configRunId) idx.runId = configRunId;

            // Detect age transitions; snap.age or Game.age indicates the current age
            var snapAge = (snap && snap.age !== undefined) ? snap.age : Game.age;
            if (currentAge === null) {
                // First turn: record starting age but don't push a transition marker
                currentAge = snapAge;
            } else if (snapAge !== currentAge) {
                // Age changed — push a transition marker at the current globalTurn
                idx.ages.push({ age: snapAge, atGlobalTurn: globalTurn, ts: now() });
                currentAge = snapAge;
            }

            writeJson("civretro:index", idx);
        } catch (e) {
            Automation.log("CIVRETRO:updateIndex:ERR:" + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // onGameStarted — write the legacy session record (new games only); capture
    // map snapshot. Called at game start AND at each age transition (Coherent
    // context reload). The v2 per-session meta key is written in initSession.
    // -------------------------------------------------------------------------

    function onGameStarted() {
        try {
            if (globalTurn === 0) {
                // New game: write the legacy (v1-shape) session record — kept
                // byte-compatible for validate's advisory cross-check — and initialize
                // a fresh index.
                writeJson("civretro:session", {
                    id: sessionId,
                    runId: configRunId,
                    startTurn: Game.turn,
                    age: Game.age,
                    ts: now(),
                    localPlayerId: GameContext.localPlayerID,
                    isMP: detectMP()
                });
                writeJson("civretro:index", {
                    v: 2, sessionId: sessionId, turns: [], totalTurns: 0, latest: null, lastTs: 0, ages: []
                });
            }
            // Age transitions: do NOT overwrite civretro:session or civretro:index here.
            // Age markers are written in updateIndex() on the first turn of the new age.

            Automation.log("CIVRETRO:GameStarted session=" + sessionId
                           + " globalTurn=" + globalTurn + " age=" + Game.age);

            captureMapSnapshot();
        } catch (e) {
            Automation.log("CIVRETRO:GameStarted:ERR:" + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // onTurnEnd — increment globalTurn, capture snapshot, write to localStorage
    // -------------------------------------------------------------------------

    function onTurnEnd(data) {
        try {
            globalTurn++;
            var ageTurn = (data && data.turn !== undefined) ? data.turn : Game.turn;
            var snap = buildSnapshot({
                Game: Game,
                GameContext: GameContext,
                Players: Players,
                YieldTypes: YieldTypes,
                GameplayMap: GameplayMap,
                MapOwnership: MapOwnership,
                Locale: Locale,
                globalTurn: globalTurn,
                ageTurn: ageTurn,
                now: now,
                log: function (msg) { Automation.log(msg); }
            });
            writeJson(turnKey(sessionId, globalTurn), snap);
            updateIndex(snap);
            Automation.log("CIVRETRO:turn:" + ageTurn + " global=" + globalTurn);
        } catch (e) {
            Automation.log("CIVRETRO:TurnEnd:ERR:" + e.message);
        }
    }

    // -------------------------------------------------------------------------
    // onLocalPlayerTurnBegin — MP heartbeat
    // -------------------------------------------------------------------------

    function onLocalPlayerTurnBegin() {
        try {
            Automation.log("CIVRETRO:localTurn:" + Game.turn);
        } catch (e) {
            reportError("localPlayerTurnBegin", e.message);
        }
    }

    // -------------------------------------------------------------------------
    // Run session detection now, at createRecorder() eval time.
    // -------------------------------------------------------------------------

    initSession();

    // -------------------------------------------------------------------------
    // Heartbeat — written every 30s regardless of game events.
    // If heartbeat.ts is recent but index.lastTs is stale, TurnEnd isn't firing.
    // -------------------------------------------------------------------------

    setIntervalFn(function() {
        writeJson("civretro:heartbeat", { sessionId: sessionId, globalTurn: globalTurn, ts: now() });
    }, 30000);

    // -------------------------------------------------------------------------
    // Register event listeners
    // -------------------------------------------------------------------------

    engine.on("GameStarted",          onGameStarted);
    engine.on("TurnEnd",              onTurnEnd);
    engine.on("LocalPlayerTurnBegin", onLocalPlayerTurnBegin);
}

// ---------------------------------------------------------------------------
// Context dispatch
// ---------------------------------------------------------------------------
// In Civ 7 (no CommonJS): auto-initialize with real game globals.
// In Node.js (required via createRequire): export createRecorder/buildSnapshot for tests.

if (typeof module === "undefined") {
    createRecorder({
        localStorage: localStorage,
        Automation:   Automation,
        engine:       engine,
        Game:         Game,
        GameContext:  GameContext,
        Players:      Players,
        YieldTypes:   YieldTypes,
        GameplayMap:  GameplayMap,
        MapOwnership: MapOwnership,
        Locale:       (typeof Locale !== "undefined") ? Locale : undefined,
        UI:           UI,
        Network:      (typeof Network !== "undefined") ? Network : undefined
    });
} else {
    module.exports = { createRecorder: createRecorder, buildSnapshot: buildSnapshot };
}
