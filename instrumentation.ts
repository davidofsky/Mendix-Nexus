// Runs once when the Next.js server starts: starts the automatic sync of all tracked apps (every 5 minutes).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { startScheduler } = await import("./lib/mendix-graph/apps");
  const { getDriver } = await import("./lib/mendix-graph/db");
  const { log } = await import("./lib/mendix-graph/log");
  startScheduler(getDriver(), log);
}
