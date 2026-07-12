import { connectWithRetry } from "./cdp.js";
import { exitToShell } from "./exitflow.js";

const CDP_RETRY_MS = 10_000;

async function main() {
  const cdp = await connectWithRetry(CDP_RETRY_MS, {
    pollMs: 1000,
    failureMessage: "Could not connect to Civ 7 CDP endpoint",
  });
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
