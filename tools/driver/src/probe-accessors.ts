// probe-accessors.ts — one-shot live-engine probe for three recorder capture
// gaps (F6/F7/F11): p.LegacyPaths.getScore() always 0, p.Civics.getResearched()
// always null (while p.Techs.getResearched() works), c.BuildQueue's current-
// production key silently dropped from JSON. Connects a FRESH CDP socket
// (must not disturb a driver-owned socket mid-run) and read-only-enumerates
// the live objects: member names, prototype chain, typeof, and — for the
// zero-arg getters that look relevant — actual returned values/shapes.
//
// This never mutates game state: every eval is enumeration (Object.keys /
// getOwnPropertyNames / getPrototypeOf) or a zero-arg getter call.
//
// Usage: pnpm run probe-accessors   (game must be in-progress, not at menu)
// Writes tools/driver/probe-results.json alongside stdout.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CDP } from "./cdp.js";

const OUT_PATH = fileURLToPath(new URL("../probe-results.json", import.meta.url));

// Enumerates one object's own + prototype-chain member names with typeof,
// then calls any zero-arg "getter-shaped" methods (get*/is*/has*) and records
// their returned value (JSON-safe only; functions/objects get a shape summary).
const PROBE_FN = `
function(targetExpr, candidateNames) {
  var out = { exists: false };
  try {
    var target = eval(targetExpr);
    if (target === null || target === undefined) { out.error = "target is " + target; return JSON.stringify(out); }
    out.exists = true;

    // Own + prototype chain member enumeration.
    var members = {};
    var obj = target;
    var depth = 0;
    var chain = [];
    while (obj && depth < 6) {
      var ctorName = (obj.constructor && obj.constructor.name) ? obj.constructor.name : (depth === 0 ? "(instance)" : "(unknown)");
      chain.push(ctorName);
      var names = Object.getOwnPropertyNames(obj);
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        if (n === "constructor") continue;
        if (members[n] !== undefined) continue; // already recorded from a closer level
        var t = "unknown";
        try { t = typeof target[n]; } catch (e) { t = "THREW:" + e.message; }
        members[n] = { typeofValue: t, foundAtDepth: depth, foundOn: ctorName };
      }
      obj = Object.getPrototypeOf(obj);
      depth++;
    }
    out.prototypeChain = chain;
    out.members = members;

    // Call zero-arg candidate getters/methods and record results.
    var calls = {};
    for (var ci = 0; ci < candidateNames.length; ci++) {
      var cn = candidateNames[ci];
      var entry = { present: false };
      try {
        if (typeof target[cn] === "function") {
          entry.present = true;
          entry.kind = "method";
          var v;
          try { v = target[cn](); entry.value = safeSerialize(v); }
          catch (e) { entry.callError = e.message; }
        } else if (cn in target) {
          entry.present = true;
          entry.kind = "property";
          entry.value = safeSerialize(target[cn]);
        }
      } catch (e) { entry.error = e.message; }
      calls[cn] = entry;
    }
    out.calls = calls;
  } catch (e) {
    out.error = e.message;
  }
  return JSON.stringify(out);

  function safeSerialize(v) {
    if (v === null || v === undefined) return v;
    var tv = typeof v;
    if (tv === "number" || tv === "string" || tv === "boolean") return v;
    if (tv === "function") return "[Function]";
    if (Array.isArray(v)) {
      var out2 = [];
      for (var i = 0; i < Math.min(v.length, 20); i++) out2.push(safeSerialize(v[i]));
      if (v.length > 20) out2.push("...(" + v.length + " total)");
      return out2;
    }
    if (tv === "object") {
      // Coherent JSON-native arrays / plain objects: shallow-copy enumerable keys.
      var keys = [];
      try { keys = Object.keys(v); } catch (e) { return "[unenumerable object]"; }
      var o = {};
      for (var i = 0; i < Math.min(keys.length, 30); i++) {
        try { o[keys[i]] = safeSerialize(v[keys[i]]); } catch (e) { o[keys[i]] = "THREW:" + e.message; }
      }
      return o;
    }
    return String(v);
  }
}
`;

async function probe(cdp: CDP, targetExpr: string, candidateNames: string[]): Promise<unknown> {
  const js = `(${PROBE_FN})(${JSON.stringify(targetExpr)}, ${JSON.stringify(candidateNames)})`;
  const raw = await cdp.eval<string>(js, 10_000);
  return JSON.parse(raw);
}

async function main() {
  const cdp = new CDP(); // FRESH socket — the driver's own socket is separate and untouched.
  await cdp.connect(8000);
  try {
    const inShell = await cdp.eval<boolean>(
      "(typeof UI !== 'undefined' && UI.isInShell) ? UI.isInShell() : true",
      5000,
    );
    if (inShell) {
      console.error("probe-accessors: game is at the main menu (UI.isInShell()===true) — nothing to probe.");
      process.exitCode = 1;
      return;
    }

    // Resolve a live alive-major player id and one of their cities, once, so
    // every subsequent probe targets the exact same object.
    const setupJs = `(function(){
      var ids = Players.getAliveMajorIds();
      var pid = ids.length > 0 ? ids[0] : null;
      var p = pid !== null ? Players.get(pid) : null;
      var cityCount = 0;
      try { cityCount = p && p.Cities ? p.Cities.getCities().length : 0; } catch (e) {}
      var localId = (typeof GameContext !== "undefined") ? GameContext.localPlayerID : null;
      return JSON.stringify({ pid: pid, cityCount: cityCount, localId: localId, aliveIds: ids });
    })()`;
    const setupRaw = await cdp.eval<string>(setupJs, 8000);
    const setup = JSON.parse(setupRaw) as {
      pid: number | null;
      cityCount: number;
      localId: number | null;
      aliveIds: number[];
    };
    console.log("setup:", setup);
    if (setup.pid === null) throw new Error("no alive major player found");

    const results: Record<string, unknown> = { setup, ts: new Date().toISOString() };

    // --- F6: p.LegacyPaths.getScore() always 0 ---
    results["LegacyPaths"] = await probe(cdp, `Players.get(${setup.pid}).LegacyPaths`, [
      "getScore",
      "getScores",
      "getLegacyPoints",
      "getProgress",
      "getPoints",
      "getPathScore",
      "getPathScores",
      "getTotalScore",
      "score",
      "points",
    ]);

    // --- F7: p.Civics.getResearched() always null; p.Techs.getResearched() works (template) ---
    results["Techs"] = await probe(cdp, `Players.get(${setup.pid}).Techs`, [
      "getResearched",
      "completed",
      "known",
      "getCompleted",
      "getResearchedCivics",
    ]);
    results["Civics"] = await probe(cdp, `Players.get(${setup.pid}).Civics`, [
      "getResearched",
      "completed",
      "known",
      "getCompleted",
      "getResearchedCivics",
      "getProgress",
    ]);
    // p.Civics doesn't exist on the player object at all (verified below via
    // playerTopLevel); Civ 7 pairs the Tech tree with a Culture tree for
    // civics-equivalent progression — p.Culture is the live candidate.
    results["Culture"] = await probe(cdp, `Players.get(${setup.pid}).Culture`, [
      "getResearched",
      "completed",
      "known",
      "getCompleted",
      "getResearchedCivics",
      "getNumCivicsUnlocked",
      "getTreeType",
    ]);

    // --- F11: c.BuildQueue.CurrentProductionTypeHash always undefined ---
    if (setup.cityCount > 0) {
      const cityExpr = `Players.get(${setup.pid}).Cities.getCities()[0].BuildQueue`;
      results["BuildQueue"] = await probe(cdp, cityExpr, [
        "currentProductionTypeHash",
        "CurrentProductionTypeHash",
        "getCurrentProductionTypeHash",
        "getQueue",
        "queue",
        "currentItem",
        "getCurrentItem",
        "getCurrentProduction",
        "isEmpty",
      ]);
      // Also grab getQueue()'s actual returned shape, un-truncated by the
      // generic candidate probe, in case it's an array of {type/hash} entries.
      results["BuildQueue_getQueue_raw"] = await cdp.eval(
        `(function(){
          try {
            var bq = ${cityExpr};
            if (typeof bq.getQueue !== "function") return JSON.stringify({ absent: true });
            var q = bq.getQueue();
            return JSON.stringify({ value: q });
          } catch (e) { return JSON.stringify({ error: e.message }); }
        })()`,
        8000,
      );
    } else {
      results["BuildQueue"] = { skipped: "player has 0 cities" };
    }

    // --- follow-up: top-level Player member names (find where civics-like data
    // actually lives, since p.Civics is undefined) + LegacyPaths.getScore with
    // the args its sibling methods imply (enabled-path ids / player id). ---
    const playerTopLevelJs = `(function(){
      var p = Players.get(${setup.pid});
      var names = [];
      var obj = p;
      var depth = 0;
      while (obj && depth < 4) {
        var own = Object.getOwnPropertyNames(obj);
        for (var i = 0; i < own.length; i++) if (names.indexOf(own[i]) === -1) names.push(own[i]);
        obj = Object.getPrototypeOf(obj);
        depth++;
      }
      // Only keep names that look like sub-library namespaces (capitalized,
      // object-typed) — the interesting candidates for "where do civics live".
      var libs = [];
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        if (!/^[A-Z]/.test(n)) continue;
        var v;
        try { v = p[n]; } catch (e) { continue; }
        if (v !== null && typeof v === "object") libs.push(n);
      }
      return JSON.stringify({ allTopLevelNames: names, subLibraries: libs.sort() });
    })()`;
    results["playerTopLevel"] = JSON.parse(await cdp.eval<string>(playerTopLevelJs, 8000));

    const legacyScoreArgsJs = `(function(){
      var p = Players.get(${setup.pid});
      var lp = p.LegacyPaths;
      var out = {};
      try { out.enabledPaths = lp.getEnabledLegacyPaths(); } catch (e) { out.enabledPathsError = e.message; }
      try { out.completedPaths = lp.getCompletedLegacyPaths(); } catch (e) { out.completedPathsError = e.message; }
      out.getScoreByPath = {};
      var paths = Array.isArray(out.enabledPaths) ? out.enabledPaths : [];
      for (var i = 0; i < paths.length; i++) {
        var pathId = paths[i];
        try { out.getScoreByPath[String(pathId)] = lp.getScore(pathId); } catch (e) { out.getScoreByPath[String(pathId)] = "THREW:" + e.message; }
      }
      try {
        var vp = lp.getVictoryPointsFromPlayer(${setup.pid});
        out.getVictoryPointsFromPlayer = (vp === undefined) ? "UNDEFINED" : vp;
        out.getVictoryPointsFromPlayerType = typeof vp;
      } catch (e) { out.getVictoryPointsFromPlayerError = e.message; }
      try { out.getScoreNoArgs = lp.getScore(); } catch (e) { out.getScoreNoArgsError = e.message; }
      // Try getScore with every small int (legacy path hashes are unknown at
      // probe time) in case 0 vs non-zero args differ — cheap upper bound.
      out.getScoreSmallInts = {};
      for (var si = 0; si < 6; si++) {
        try { out.getScoreSmallInts[si] = lp.getScore(si); } catch (e) { out.getScoreSmallInts[si] = "THREW"; }
      }
      return JSON.stringify(out);
    })()`;
    results["legacyScoreArgsProbe"] = JSON.parse(await cdp.eval<string>(legacyScoreArgsJs, 8000));

    // --- follow-up: p.Legacies / p.Scoring — sibling top-level namespaces to
    // LegacyPaths that might hold the real aggregate score. ---
    results["Legacies"] = await probe(cdp, `Players.get(${setup.pid}).Legacies`, [
      "getScore",
      "getScores",
      "getTotalScore",
      "getPoints",
      "getLegacyScore",
    ]);
    results["Scoring"] = await probe(cdp, `Players.get(${setup.pid}).Scoring`, [
      "getScore",
      "getScores",
      "getTotalScore",
      "getGameScore",
      "getFinalScore",
    ]);

    // --- optional: Stats members on the local player (doctor Game.turn anomaly context) ---
    if (setup.localId !== null) {
      results["Stats"] = await probe(cdp, `Players.get(${setup.localId}).Stats`, ["numCities", "getNetYield"]);
    }

    console.log(JSON.stringify(results, null, 2));
    writeFileSync(OUT_PATH, JSON.stringify(results, null, 2) + "\n");
    console.error(`probe-accessors: wrote ${OUT_PATH}`);
  } finally {
    await cdp.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
