// probe-ls.ts — diagnostic: inspect localStorage as the LIVE Coherent context
// sees it (vs. sqlite, which readLS reads). Coherent contexts have per-context
// in-memory caches with surprising miss semantics; this tool is how we pin them.
// Usage: pnpm run probe-ls [-- key1 key2 ...]   (defaults to a standard probe set)

import { CDP } from "./cdp.js";

const DEFAULT_KEYS = [
  "civretro:zzz-never-written", // miss behavior
  "civretro:index",
  "civretro:config",
  "civretro:session",
  "civretro:errors",
];

async function main() {
  const keys = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_KEYS;
  const cdp = new CDP();
  await cdp.connect(5000);
  try {
    const js = `(function(){
      var out = {};
      var keys = ${JSON.stringify(keys)};
      for (var i = 0; i < keys.length; i++) {
        var v = null;
        try { v = localStorage.getItem(keys[i]); } catch (e) { v = "THREW:" + e.message; }
        out[keys[i]] = v === null ? null : String(v).slice(0, 120);
      }
      out["__context"] = (typeof UI !== "undefined" && UI.isInShell && UI.isInShell()) ? "shell" : "game";
      return JSON.stringify(out);
    })()`;
    const raw = await cdp.eval<string>(js, 8000);
    const parsed: unknown = JSON.parse(raw);
    console.log(JSON.stringify(parsed, null, 2));
  } finally {
    await cdp.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
