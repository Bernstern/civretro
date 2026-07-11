// Shared filesystem + CDP locations for the Civ 7 install.
// Centralized here so the driver commands don't each re-hardcode them.

const CIV_ROOT =
  "/mnt/c/Users/Bernie Conrad/AppData/Local/Firaxis Games/Sid Meier's Civilization VII";

export const DB_PATH = `${CIV_ROOT}/LocalStorage.sqlite`;
export const MANIFEST_DIR = `${CIV_ROOT}/ModUserData/civretro`;
export const MODS_DIR = `${CIV_ROOT}/Mods`;

// localStorage rows in LocalStorage.sqlite are namespaced by this origin.
export const ORIGIN = "fs://game";

// Civ 7's always-open CDP endpoint (retail builds, port 9444).
export const CDP_URI = "ws://172.17.0.1:9444/devtools/page/0";

// The mods the harness depends on, in load order of relevance.
export const CIVRETRO_MODS = ["civretro", "civretro-harness", "civretro-probe"] as const;
