# CivRetro

CivRetro records and replays Civ 7 games for post-hoc analysis. See `README.md` for the
end-user overview. This file is the always-loaded index; deeper context lives beside the
code and loads on demand (see "Where docs live" below).

## Components
- **Recorder** (`mod/civretro/`) — Civ 7 mod; exports per-turn game state each turn. Shipping mod.
- **Harness** (`mod/civretro-harness/`) — dev mod; suppresses blocking screens + enables autoplay.
- **Probe** (`mod/civretro-probe/`) — dev mod; one-shot dump of the game's JS/C++ API surface.
- **Driver** (`tools/driver/`) — TypeScript CLI that drives Civ 7 over CDP so agents can run games headless.
- **Viewer** (`viewer/`) — planned replay UI for captured games; currently an empty placeholder.

## Tracking
- **Tasks**: https://app.notion.com/p/thenardog/3855fbc8ebdf800d8bf0e2fd69f4bd89?v=3855fbc8ebdf806db564000ca32fb546
- **Technical notes & findings**: https://app.notion.com/p/3855fbc8ebdf80bab931eb3d3c9943ab
- **Project**: https://app.notion.com/p/3855fbc8ebdf80da8391f1abed8457c0

Create tasks in Notion (not locally). Data source ID: `410c8774-11d0-44b7-bda6-c0cc4d6bf782`, Project relation: `https://app.notion.com/p/3855fbc8ebdf80da8391f1abed8457c0`.

## Common procedures (skills — invoke with `/name`)
- `/deploy-mod` — sync mods to the Windows Civ 7 install (recorder-only vs. `--harness`).
- `/drive-game` — run an autonomous game via the driver, from pre-flight to replay data.
- `/probe-api` — dump the Civ 7 API surface for offline analysis.

## Working norms
- **Act autonomously.** Deploy and run yourself — never stop to ask the user to run
  `deploy-mod.sh` or to kick off a drive/test. Pause only for what genuinely needs the human
  (launching Civ 7 itself, or clicking through when the harness isn't deployed).
- **Iterate in committed scripts, not inline one-liners.** For any nontrivial or repeated
  analysis, write/edit a file and run it (so the user can review and hill-climb on it) rather than
  long `bash -c` / `python3 -c` one-liners.

## Where docs live (progressive disclosure)
Context is layered so each subsystem carries its own depth without bloating every session:

| Doc kind | Location | Loads |
| --- | --- | --- |
| Universal facts (this file) | `CLAUDE.md` | Every session, in full |
| Language/dir conventions | `.claude/rules/*.md` | When a matching file is touched |
| Multi-step procedures | `.claude/skills/*/SKILL.md` | When invoked or judged relevant |
| Subsystem deep-dives | `tools/driver/CLAUDE.md`, `mod/*/CLAUDE.md` | When a file in that dir is read |

Rule of thumb when adding docs: a **fact** everyone needs → this file; a **convention** tied to
a file type → a rule; a **procedure** → a skill; **depth** about one subsystem → that subsystem's
nested `CLAUDE.md`. Keep this file short — push detail down to where it's used.
