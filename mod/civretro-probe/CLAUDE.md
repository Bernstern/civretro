# civretro-probe (nested context)

One-shot dev mod: `ui/api-dump.js` walks accessible globals and C++ object APIs and writes them to
`Automation.log` for offline analysis. `ShowInBrowser 0`, `LoadOrder 500`. Not for end users.

- Runtime rules in `.claude/rules/mods.md` apply.
- The full run procedure (deploy, enable, read the dump) is the `/probe-api` skill.
- Purpose is discovery only — keep it disabled during normal recorder/driver runs so it doesn't add
  noise or load cost to a real session.
