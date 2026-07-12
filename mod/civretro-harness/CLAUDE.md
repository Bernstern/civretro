# civretro-harness (nested context)

Full design doc: @README.md

Working here, also mind `.claude/rules/mods.md` (Coherent Gameface / LoadOrder / age-boundary reload
rules). The harness's whole approach — activate `Autoplay` at eval time so the game's own
`if (Autoplay.isActive) return;` guards short-circuit the blocking screens — depends on those runtime
facts. It is deployed only via `bash deploy-mod.sh --harness` (see `/deploy-mod`) and consumed by
`/drive-game`. Also implements a failsafe turn cap — see README.
