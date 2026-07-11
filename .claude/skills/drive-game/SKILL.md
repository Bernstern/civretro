---
name: drive-game
description: Run an autonomous all-AI Civ 7 game headless via the driver to produce recorder replay data. Use when the user wants to drive, run, or automate a game, generate a trace/replay, or reproduce a bug end-to-end.
---

# Drive an autonomous Civ 7 game

The driver (`tools/driver/`) attaches to a running Civ 7 over CDP, configures a game, launches it, and
lets the harness mod autoplay it while the recorder captures per-turn state. Deep architecture is in
`tools/driver/CLAUDE.md`.

## Prerequisites
1. Mods deployed **with the harness**: `/deploy-mod` → `bash deploy-mod.sh --harness`.
2. Civ 7 running with remote debugging (CDP on port 9444). It's launched with the `-dev` Steam launch
   option; the driver attaches, so start the game and leave it **at the main menu**.
3. Pre-flight: from `tools/driver/`, run `pnpm doctor`. It checks Node, the sqlite DB + integrity,
   the manifest dir, deployed-mod hashes, and (if the game is up) that CDP is reachable and the game is
   in the shell. Fix anything non-`ok` before driving.

## Run
From `tools/driver/`:
```sh
pnpm drive            # defaults: 10 turns, 2 players, online speed, tiny map
pnpm drive --turns 25 --players 4 --map-size tiny --speed online --seed 1234
```
Flags: `--turns`, `--players`, `--speed`, `--map-size`, `--seed`, `--timeout` (seconds; default scales
with turns). The driver writes harness config to `localStorage`, hosts the game, reconnects after load,
and writes a per-run session manifest under the install's `ModUserData/civretro/`.

## After
- Recorder output lands in the game's `LocalStorage.sqlite`; read it read-only via `sqlite.ts` helpers
  or `tools/read_localstorage.py`.
- `pnpm exit` returns the game to the main menu; `pnpm wipe --force` clears civretro data +
  manifests (aborts if the game is still running).
