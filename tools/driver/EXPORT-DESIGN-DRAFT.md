# CivRetro exportable stitched-game representation — DESIGN DRAFT

Status: draft for coordination-layer review. Not implemented. Grounded in the live
corpus (`LocalStorage.sqlite`, 25.1 MB, read read-only via `tools/driver/src/sqlite.ts`)
as measured 2026-07-11, plus `mod/civretro/CLAUDE.md` (schema v2 of record),
`tools/driver/src/stitch.ts`, `src/validate.ts`, `src/invariants.ts`. All sizes/counts
below are **measured**, not estimated (script used to measure was throwaway, run
against the live DB, and deleted — not part of this deliverable).

Corpus snapshot at measurement time: 15 sessions, 845 turn snapshots across them,
15 map snapshots, stitched by `stitch.ts` into **10 games** (0 orphans, 0 warnings).
(Note: the live corpus is actively growing — another agent may be driving a game
concurrently — so these counts will have moved on by the time anyone re-runs the
measurement; the *shapes and ratios* below are the load-bearing facts, not the
exact counts.)

---

## 1. Consumer requirements

A timeline-scrubber UI (per the viewer's eventual purpose: replay a stitched game
turn-by-turn) needs:

- **Random access to turn T of game G** without loading the whole corpus. Real
  numbers: the biggest stitched game observed (game 1: 3 sessions, Antiquity →
  Exploration → Modern, 390 turns total) is 11.6 MB raw / **646 KB gzipped**. That's
  cheap enough that "load the whole game, index client-side" is viable *today*, but
  the recorder supports up to 250+ turns/session and N sessions/game — nothing
  bounds a future game to today's sizes. Design random access as load-bearing, not
  as a nice-to-have that today's small games happen to make moot.
- **Age boundaries** must be first-class, not inferred by the UI from turn deltas —
  `stitch.ts` already computes them as edges (`age_transition`, `load_resume`, …);
  the export must carry them so the scrubber can render a boundary marker without
  re-running stitching logic client-side.
- **Player roster stable across ages.** Observed corpus fact: in the one 3-age game
  sampled (game 1), player 0's `civType` (-2131925432) and `leaderType` (24461270)
  were **identical** across all three age snapshots — no civ swap was observed live.
  This may be a driver/autoplay artifact rather than proof civs never evolve (see
  Open Question 2). The schema must still support per-age civType divergence even
  though the only corpus evidence today shows stability. The stable identity key
  across ages is the player **slot id** (`players[].id`, 0..N, unchanged in every
  sample checked), not civType/leaderType.
- **Map layers, separately from turn data.** Map snapshots are per-(session, age),
  90–186 KB each (measured range across all 15 in the corpus), effectively static
  within an age (tile terrain/resource/feature don't change turn-to-turn; per-turn
  ownership changes are already carried in each turn's own `owners[]` array). A
  scrubber should fetch one map file per age and never re-fetch it per turn.
- **Deltas vs. full state.** The recorder already writes a **full omniscient
  snapshot** every turn — not a delta — and it already precomputes `yields{}` per
  player. Measured single-stream gzip ratio on real data: **17.5x** (11.6 MB →
  646 KB for game 1's 390 turns). That ratio is high specifically *because* each
  turn's JSON shares enormous boilerplate (tech-tree keys, diplomacy relationship
  stubs, victories arrays) with its neighbors — exactly what a general-purpose
  compressor exploits for free. Recommendation: **do not build custom delta
  encoding.** Ship full per-turn snapshots and let gzip absorb the redundancy; the
  measured numbers say the complexity of a diff format isn't paying for itself at
  this corpus scale, and full snapshots are dramatically simpler for the UI (no
  delta-replay state machine, no risk of drift from an unapplied patch) and more
  robust to recorder schema drift across versions.

## 2. Format decision

Three shapes measured on game 1 (390 turns, 3 sessions/ages):

| Shape | Raw bytes | Gzip bytes | Gzip ratio | Notes |
|---|---|---|---|---|
| Single JSON array (`[t1,t2,…]`) | 11,605,589 | 661,205 | 17.55x | One parse, one request; can't append without rewriting the closing bracket |
| NDJSON (one line per turn) | 11,605,587 | 661,796 | 17.54x | Same compressibility as the array (same bytes, negligible newline overhead); trivially appendable; diffs cleanly line-by-line |
| Per-turn files, individually gzipped | 11,605,198 | **1,229,215** | 9.44x | **86% larger** than single-stream gzip — each turn's JSON shares its biggest compressible structure (tech list keys, diplomacy stub objects, victories arrays) with its *neighbors*, and per-file compression throws that cross-turn redundancy away |

Key finding: **compressing per-turn (one static file per turn, each independently
gzipped by a static host/CDN) costs ~86% more bytes than compressing the whole
segment as one stream.** This rules out the naive "directory bundle = one file per
turn" shape on bandwidth grounds alone.

Segment sizes (real, per-session): from 180 KB (17-turn session, smallest) to
8.46 MB raw / ~480 KB gz (252-turn session, largest observed). Every segment
observed fits comfortably in a single fetch — sub-second even on a slow link —
so segment-granularity fetching, not turn-granularity or byte-range fetching, is
the right unit for lazy loading.

HTTP mechanics also push the same way: `Content-Encoding: gzip` and HTTP `Range`
requests don't compose (a range request against a gzip-compressed response can't
seek to an arbitrary decompressed offset without a seekable-compression format,
which nothing here implements). So per-turn byte-range-into-one-big-blob is not a
real option unless we forgo compression — and forgoing compression costs 17x
bandwidth for no compensating benefit, since segments are already small enough to
fetch whole.

**Recommendation: a directory bundle, chunked at session/segment granularity, using
NDJSON per segment.**

```
export/
  manifest.json                 # game identity, players, segments, gaps — always small
  segments/{sessionId}.ndjson   # one line per turn, this session only
  segments/{sessionId}.ndjson.gz  # precompressed, served statically; UI fetches this
  maps/{sessionId}.{age}.json   # one per segment's map snapshot
```

Why NDJSON over a single JSON array for the leaf files:
- **Incremental export** (append while a game is still live): NDJSON is
  append-only — write a new line per new turn. A single JSON array requires
  rewriting/tracking the closing `]`, which is fragile if export ever runs
  against a game that's still recording.
- **Diffability**: NDJSON diffs one line per changed turn in git/tooling; a
  reformatted JSON array rewrites the whole file on any change.
- **Compression parity**: measured identical gzip ratio to the array shape
  (661,796 B vs 661,205 B) — no bandwidth cost for the above wins.
- Random access within a fetched segment doesn't need byte offsets at all: local
  turn numbers are dense (1..N after gap-normalization, see §4), so once a segment
  is fetched and split on `\n`, turn N is just array index N-1.

Trade-off accepted: a directory bundle is *N small requests* (one per segment +
one per map + the manifest) rather than one giant request. Given segment counts
per game are small (1–3 in every stitched game observed; the recorder resets and
starts a new session at most once per age-transition or load-resume), this is a
handful of requests, not thousands — well within normal browser-fetch patterns for
a static-file bundle, and each segment is independently cacheable/revalidatable
(a re-export of a still-recording game only needs to re-fetch the last, still-
growing segment).

## 3. Schema sketch

### `manifest.json`

```jsonc
{
  "exportSchemaVersion": 1,
  "gameId": "mrh962q7lqzn",            // driver runId when present, else a derived id (root sessionId)
  "generatedAt": "2026-07-11T21:59:00Z",
  "recorderVersions": ["2.0.0"],        // deduplicated, one entry per distinct meta.recorder seen
  "sourceRunId": "mrh962q7lqzn",        // null for human games (no manifest file)
  "players": [
    {
      "slotId": 0,                      // stable identity key — players[].id, unchanged across ages in every sample checked
      "isHuman": false,
      "perAge": [
        { "ageIndex": 0, "age": 2077444219, "civType": -2131925432, "leaderType": 24461270, "displayName": "LOC_LEADER_LAKSHMIBAI_NAME" },
        { "ageIndex": 1, "age": -610349106, "civType": -2131925432, "leaderType": 24461270, "displayName": "LOC_LEADER_LAKSHMIBAI_NAME" },
        { "ageIndex": 2, "age": 1907737892, "civType": -2131925432, "leaderType": 24461270, "displayName": "LOC_LEADER_LAKSHMIBAI_NAME" }
      ]
    }
    // ...
  ],
  "segments": [
    {
      "sessionId": "smrh977q6",
      "ageIndex": 0, "age": 2077444219,
      "edge": "root",                   // stitch.ts StitchEdge, carried through verbatim
      "recorderVersion": "2.0.0",
      "globalTurnStart": 1, "globalTurnEnd": 69,
      "localTurnRange": [1, 69],
      "gaps": [],
      "overshoot": false,
      "file": "segments/smrh977q6.ndjson",
      "mapRef": "maps/smrh977q6.2077444219.json"
    },
    {
      "sessionId": "smrh9fyyt",
      "ageIndex": 2, "age": 1907737892,
      "edge": "same_run",
      "recorderVersion": "2.0.0",
      "globalTurnStart": 139, "globalTurnEnd": 325,   // 139 + 252 local turns - 1; NOT the manifest's claimed 203
      "localTurnRange": [1, 252],
      "gaps": [],
      "overshoot": true,                 // manifest claimed width 65 (139-203); 252 local turns recorded — see §4
      "file": "segments/smrh9fyyt.ndjson",
      "mapRef": "maps/smrh9fyyt.1907737892.json"
    }
  ],
  "totalGlobalTurns": 325,
  "warnings": []                         // carried over from validate/stitch, for a UI "data quality" badge
}
```

This example is **real**: it's the corpus's own game 1 (`mrh962q7lqzn`), including
its actual overshoot (manifest claims session `smrh9fyyt` spans global turns
139–203, a width of 65, but the session's own local turn keys go to 252 — 187
turns beyond what the manifest recorded). See §4.

### Per-turn record (leaf line in `{sessionId}.ndjson`)

**Recommendation: verbatim recorder snapshot, plus one injected field.** The
recorder already writes `{ globalTurn, ageTurn, age, ts, mapW, mapH,
localPlayerId, players[], owners[] }` per turn — including precomputed
`yields{}` per player (7 yield types, already summed by the recorder). Re-deriving
yields client-side from raw game rules would require re-implementing game logic
the UI has no business owning. Don't normalize/reshape this; **inject the
authoritative cross-game turn number** the recorder cannot compute itself
(it doesn't know about other sessions), and rename the recorder's own
confusingly-named `globalTurn` (which is actually age-local, resetting to 1 each
session — confirmed live: session `smrh99n7k`'s first turn has `globalTurn: 1`
despite being turn 70 of the stitched game) to avoid the UI reading it as
authoritative:

```jsonc
{
  "globalTurn": 139,          // INJECTED — authoritative, unique across the whole exported game
  "sessionLocalTurn": 1,      // renamed from the recorder's own (misleadingly-named) globalTurn
  "ageTurn": 1, "age": 1907737892, "ts": 1783828113367,
  "mapW": 60, "mapH": 38, "localPlayerId": -1,
  "players": [ /* verbatim — id, name, leaderName, civType, leaderType, isHuman, isAlive,
                  gold, numCities, yields{}, cities[], units[], legacyScore, techs[],
                  civics, diplomacy{}, victories{} */ ],
  "owners": [ /* verbatim flat mapW*mapH array of tile owner slotId, -1 = unowned */ ]
}
```

Fields observed `null` in live data (e.g. `civics: null` on a real player record)
are passed through as-is — the export schema does not backfill or paper over
recorder capture gaps; it versions itself (`exportSchemaVersion`) independently of
the recorder (`recorderVersions[]`) precisely so the UI can see *which* recorder
version produced a gap and decide how to render it, rather than the export
silently normalizing the gap away.

### Map attach

One `mapRef` per segment, pointing at that segment's own
`civretro:{sessionId}:map:{age}` snapshot (verbatim: `{ sessionId, age,
globalTurnAtCapture, ts, mapW, mapH, tiles: [{terrain,resource,feature}, …] }`,
flat array of length `mapW*mapH`). No dedup is attempted across segments in this
draft — every stitched-game sample in the current corpus transitions to a *new*
age at every segment boundary (no same-age load-resume was observed live in any
multi-segment game), so there's no real example yet of two segments that should
legitimately share one map file. See Open Question 1.

## 4. Global turn algorithm

Global turn numbering is a property of the **export**, computed once, never of
any single recorded snapshot (the recorder's own `globalTurn` field is per-session
local and must not be trusted as global — see §3).

**Driver games (a resolvable manifest file exists for this game's runId):**
1. Take the manifest's own `sessions[].globalStart` for each segment as the
   starting point — the driver already computed a cumulative offset per session
   at manifest-write time.
2. **Never trust the manifest's `globalEnd`/claimed width without checking it
   against the segment's actual recorded turn count.** This is the real,
   observed failure mode: manifest `mrh962q7lqzn.json` claims session
   `smrh9fyyt` spans turns 139–203 (width 65), but the DB holds 252 local turn
   keys (`civretro:smrh9fyyt:t:1`..`t:252`) for that session — a race between the
   driver's manifest write and the recorder's continued flushing (already
   documented as "known driver-exit overshoot" in `invariants.ts`). The export
   must reuse that same width comparison: `effectiveGlobalEnd = globalStart +
   maxLocalTurn - 1`, mark `segment.overshoot = true` whenever
   `maxLocalTurn > (manifest's claimed width)`, and **always include every
   recorded turn** — overshoot turns are never dropped or truncated, just flagged.

**Human games (no manifest, or its runId doesn't resolve to this game):**
1. Global turn numbering is purely a re-numbering of the *exported record
   sequence*, not derived from in-game `Game.turn`/`startGameTurn` (those are
   age-local, reset every session, and are exactly what caused the recorder's own
   `globalTurn` field to be misleading in the first place).
2. Root segment: `globalTurnStart = 1`.
3. Every subsequent segment in the stitch chain (`same_run`, `age_transition`,
   `age_transition_temporal`, `load_resume`, `load_resume_temporal`):
   `globalTurnStart = parent.effectiveGlobalEnd + 1`. This is always a plain
   `+1` continuation — the exported sequence itself never has a numbering gap.
4. **Gap handling (the save/load dropped turn):** a `load_resume*` edge means the
   resuming session's `meta.startGameTurn` (the in-age `Game.turn` it resumed at)
   may not equal `parent.lastRecordedGameTurn + 1` — a save made mid-turn can
   drop the game's own last simulated turn on load. This is a gap in the
   **underlying game timeline**, not in the **exported global-turn sequence**
   (which stays contiguous by construction, per step 3). Record it explicitly as
   metadata instead of silently absorbing it:
   ```jsonc
   "gaps": [{ "afterGlobalTurn": 138, "missingAgeTurns": 1, "reason": "save_load_drop" }]
   ```
   so the UI can render an explicit marker ("1 turn's state was not captured
   here due to a save/load") rather than implying a smooth, continuous replay
   across a boundary where the underlying simulation actually skipped a turn.
5. **Overshoot** (same rule as the driver case, generalized): any segment whose
   recorded local turn count exceeds what a naive expectation would predict is
   included in full and flagged, never truncated.

## 5. Validation contract

Round-trip invariants an `export-validate` step (extending the existing
`validate` command / `invariants.ts`) should check:

1. **Every recorded turn appears exactly once.** `Σ segments[].localTurnRange`
   width across the export must equal the count of valid
   `civretro:{sessionId}:t:{N}` keys for exactly the sessions included in this
   game — no turn dropped, no turn duplicated across segments.
2. **Global numbering is strictly increasing with no gaps and no duplicates** in
   the exported record sequence (1..`totalGlobalTurns`, contiguous) — independent
   of whatever `gaps[]` annotations exist, which describe the underlying
   game-turn timeline, not the export's own numbering (see §4.4).
3. **No orphan map refs**: every `segment.mapRef` resolves to a file present in
   the bundle, and every map file in the bundle is referenced by at least one
   segment — the export-level analogue of `invariants.ts`'s existing
   `checkMapNamespaceLeakage`.
4. **No orphan player refs**: every `slotId` appearing in any per-turn record's
   `players[].id` is present in `manifest.players[]`.
5. **Segment order is monotonic**: `segments[]` is sorted by `globalTurnStart`,
   and `ageIndex` never decreases across consecutive segments in one game — the
   export-level analogue of `stitch.ts`'s G2 age-order guard.
6. **`recorderVersions[]` is complete**: the deduplicated set of every
   `recorderVersion` actually present across `segments[]` — catches an export
   step silently skipping a segment.

## 6. Open questions for the coordination layer

1. **Same-age load-resume, undedup'd maps** — no stitched game in the current
   corpus has two segments at the *same* age (every multi-segment game observed
   transitions to a new age at every boundary). The design assumes one `mapRef`
   per segment with no dedup; is that right once a same-age resume is captured,
   or should same-age segments share one map file (and if so, how does the
   exporter know terrain didn't change mid-age via some in-game effect)?
2. **Civ evolution never observed live** — the one 3-age game sampled shows
   *identical* `civType`/`leaderType` across all three ages for player 0. Is that
   a driver/autoplay artifact (e.g. autoplay defaults to "keep civ" at an age
   transition) or genuine engine behavior in this build? The `players[].perAge[]`
   shape is designed to handle real evolution, but it's untested against a
   sample that actually shows one.
3. **Confidence flagging for temporal-fallback-stitched games** — `stitch.ts`'s
   own header calls its temporal rules (T1/T2) heuristic (5-minute window,
   ambiguity ties, no runId to lean on for human games). Should the export mark
   a whole game "unstitched-confidence: low" when assembled via T1/T2 rather than
   `same_run`, so the UI can visually hedge on games it's less sure are correctly
   grouped?
4. **Where does compression get decided** — this draft recommends serving
   precompressed `.ndjson.gz` per segment (measured 17.5x smaller than raw,
   86% smaller than per-turn-file compression), which means the *exporter*, not
   the web server, must own compression. That's a build-step/hosting decision
   (viewer's static host vs. a dedicated export CLI step) that needs an owner
   before the format in §2 is actually implementable.
5. **Schema-drift backfill policy** — older corpus data has capture gaps (e.g.
   `civics: null`, confirmed live in this measurement). Should the export
   normalize these to an explicit "unknown" sentinel so the UI has one shape to
   render regardless of recorder version, or pass the gap through as truly
   absent and push the "how do I render a missing field" decision onto the
   viewer? This determines what `exportSchemaVersion`'s contract with
   `recorderVersions[]` actually promises.
