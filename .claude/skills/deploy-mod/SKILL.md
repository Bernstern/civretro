---
name: deploy-mod
description: Sync CivRetro mods into the Windows Civ 7 install so changes take effect in-game. Use when the user asks to deploy, install, push, or update a mod, or after editing anything under mod/.
---

# Deploy CivRetro mods

Mods run from the Windows Civ 7 `Mods/` directory, not from the repo. Edits under `mod/` have no
effect in-game until deployed. `deploy-mod.sh` rsyncs (with `--delete`) from `mod/<name>/` into the
install.

## Which command
- **Recorder only** (default; safe for human single/multiplayer games):
  ```sh
  bash deploy-mod.sh
  ```
- **Recorder + AI harness** (autoplay dev tool — needed for `/drive-game`):
  ```sh
  bash deploy-mod.sh --harness
  ```

Notes:
- The probe (`civretro-probe`) is not wired into `deploy-mod.sh`; deploy it by editing the script or
  rsyncing its folder if you specifically need the API dump.
- After deploying, Civ 7 must be (re)started, or the JS context reloaded, to pick up new mod scripts.
- `pnpm run doctor` (in `tools/driver/`) verifies deployed mods match the repo (hash check) and flags
  stale files.
