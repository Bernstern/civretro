import { CDP } from "./cdp.js";
import { exitToShell } from "./exitflow.js";

const CDP_RETRY_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function connectWithRetry(maxMs: number): Promise<CDP> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const cdp = new CDP();
      await cdp.connect();
      return cdp;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error("Could not connect to Civ 7 CDP endpoint");
}

async function main() {
  const cdp = await connectWithRetry(CDP_RETRY_MS);
  try {
    const result = await exitToShell(cdp);
    if (!result.ok) {
      console.error(
        `ERROR: game did NOT return to main menu after ${result.attempts} attempt(s) — ` +
          "autoplay may still be running; check the game",
      );
      process.exitCode = 1;
      return;
    }
    console.log("exited to main menu");
  } finally {
    await cdp.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
