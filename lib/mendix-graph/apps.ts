import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Driver } from "neo4j-driver";
import { BRANCH_PATTERN, jobsOf, startSync } from "./jobs";
import type { Log } from "./log";
import { deleteGraph, gitAuthArgs, gitUrl, SYNC_FORMAT } from "./sync";
import { refreshMarketplace } from "./marketplace";

// The apps Mendix Nexus tracks are (:TrackedApp {projectId, name}) nodes. Their branches are not stored
// separately: they are the (:App {app, branch, revision, ...}) nodes the sync writes, one per synced branch.

export type BranchInfo = {
  branch: string;
  status: "synced" | "syncing" | "failed";
  revision?: string;
  commitDate?: string;
  syncedAt?: string;
  error?: string;
};
export type AppInfo = { projectId: string; name: string; syncing: boolean; error?: string; branches: BranchInfo[] };

export const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const BRANCH = new RegExp(BRANCH_PATTERN);

// Shared between server actions, route handlers and instrumentation, which may each load their own copy of this module.
const g = globalThis as unknown as {
  trackedAppsSchema?: Promise<void>;
  appChecks?: Set<string>; // apps whose check is running
  appCheckErrors?: Map<string, string>; // last check error per app, e.g. git ls-remote failing
  appScheduler?: { timer: NodeJS.Timeout; running: boolean };
};
const checks = (g.appChecks ??= new Set());
const checkErrors = (g.appCheckErrors ??= new Map());

async function run<T>(driver: Driver, cypher: string, params: Record<string, unknown>, write = false) {
  await (g.trackedAppsSchema ??= driver
    .executeQuery("CREATE CONSTRAINT tracked_app_id IF NOT EXISTS FOR (t:TrackedApp) REQUIRE t.projectId IS UNIQUE")
    .then(() => undefined)
    .catch((e) => {
      g.trackedAppsSchema = undefined; // try again next time
      throw e;
    }));
  const res = await driver.executeQuery(cypher, params, { routing: write ? "WRITE" : "READ" });
  return res.records.map((r) => r.toObject() as T);
}

/** All tracked apps with their branches: synced ones from the graph, plus running or failed syncs. */
export async function listApps(driver: Driver): Promise<AppInfo[]> {
  const rows = await run<{ projectId: string; name: string; branches: Omit<BranchInfo, "status">[] }>(
    driver,
    `MATCH (t:TrackedApp)
     OPTIONAL MATCH (a:App {app: t.projectId})
     WITH t, a ORDER BY a.branch
     RETURN t.projectId AS projectId, t.name AS name,
            collect(CASE WHEN a IS NULL THEN NULL ELSE a {.branch, .revision, .commitDate, .syncedAt} END) AS branches
     ORDER BY toLower(t.name)`,
    {},
  );
  return rows.map(({ projectId, name, branches }) => {
    const byBranch = new Map<string, BranchInfo>(branches.map((b) => [b.branch, { ...b, status: "synced" }]));
    for (const job of jobsOf(projectId)) {
      const b = byBranch.get(job.branch) ?? { branch: job.branch, status: "synced" as const };
      if (job.status === "running") b.status = "syncing";
      // A failed sync leaves the previous graph in place; show the failure until a later sync succeeds.
      else if (job.status === "failed" && (!b.syncedAt || job.finishedAt! > b.syncedAt)) {
        b.status = "failed";
        b.error = job.error;
      }
      byBranch.set(job.branch, b);
    }
    const list = [...byBranch.values()].sort((a, b) => a.branch.localeCompare(b.branch));
    return {
      projectId,
      name,
      syncing: checks.has(projectId) || list.some((b) => b.status === "syncing"),
      error: checkErrors.get(projectId),
      branches: list,
    };
  });
}

export async function addApp(driver: Driver, projectId: string, name: string) {
  const existing = await run(driver, "MATCH (t:TrackedApp {projectId: $projectId}) RETURN t.name AS name", { projectId });
  if (existing.length) throw new Error("An app with this project ID already exists.");
  await run(driver, "CREATE (:TrackedApp {projectId: $projectId, name: $name, createdAt: datetime()})", { projectId, name }, true);
}

/** Stops tracking the app and removes its graph (all branches) and local clones. */
export async function removeApp(driver: Driver, projectId: string, log: Log) {
  if (checks.has(projectId) || jobsOf(projectId).some((j) => j.status === "running"))
    throw new Error("This app is syncing; try again when it's done.");
  await run(driver, "MATCH (t:TrackedApp {projectId: $projectId}) DELETE t", { projectId }, true);
  checkErrors.delete(projectId);
  await deleteGraph(driver, projectId, undefined, log);
}

/** Branches on the Team Server with their latest commit. */
async function remoteBranches(projectId: string): Promise<Map<string, string>> {
  const args = [...(await gitAuthArgs()), "ls-remote", "--heads", gitUrl(projectId)];
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 }));
  } catch (e) {
    // execFile's message contains the full command line, including the PAT header: report only git's own output.
    const stderr = (e as { stderr?: string }).stderr?.trim();
    throw new Error(`git ls-remote failed${stderr ? `: ${stderr}` : ""}`);
  }
  const branches = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [sha, ref] = line.split("\t");
    const branch = ref?.replace(/^refs\/heads\//, "");
    if (sha && branch && BRANCH.test(branch)) branches.set(branch, sha);
  }
  return branches;
}

/**
 * Brings the graph of one app in line with the Team Server: syncs branches that are new or have a new commit
 * (one at a time, mxcli is heavy) and removes branches that no longer exist. Returns once the check is done;
 * a check that is already running for this app is not started twice.
 */
export async function checkApp(driver: Driver, projectId: string, log: Log) {
  if (checks.has(projectId)) return;
  checks.add(projectId); // before the first await, so a poll right after a button click already shows "syncing"
  const appLog = log.child({ appId: projectId });
  try {
    const remote = await remoteBranches(projectId);
    // A branch synced with an older format counts as changed, so it gets what the sync writes now.
    const synced = new Map(
      (await run<{ branch: string; revision: string; syncFormat: number | null }>(
        driver,
        "MATCH (a:App {app: $projectId}) RETURN a.branch AS branch, a.revision AS revision, a.syncFormat AS syncFormat",
        { projectId },
      )).map((r) => [r.branch, (r.syncFormat ?? 1) < SYNC_FORMAT ? "" : r.revision]),
    );
    checkErrors.delete(projectId);
    const changed = [...remote].filter(([branch, sha]) => synced.get(branch) !== sha).length;
    const gone = [...synced.keys()].filter((branch) => !remote.has(branch)).length;
    appLog.info(`checked ${remote.size} branches: ${changed} to sync, ${gone} deleted`);

    for (const branch of synced.keys()) {
      if (!remote.has(branch)) await deleteGraph(driver, projectId, branch, appLog);
    }
    for (const [branch, sha] of remote) {
      if (synced.get(branch) === sha) continue;
      appLog.info({ branch }, synced.has(branch) ? "branch changed, syncing" : "new branch, syncing");
      await startSync(driver, appLog, projectId, branch).done; // failures are kept on the job, see listApps
    }
  } catch (e) {
    appLog.error({ err: e }, "check failed");
    checkErrors.set(projectId, e instanceof Error ? e.message : String(e));
  } finally {
    checks.delete(projectId);
  }
}

/** Checks every tracked app, one after the other. */
export async function checkAllApps(driver: Driver, log: Log) {
  const apps = await run<{ projectId: string }>(driver, "MATCH (t:TrackedApp) RETURN t.projectId AS projectId", {});
  for (const { projectId } of apps) await checkApp(driver, projectId, log);
  await refreshMarketplace(driver, log).catch((err) => log.error({ err }, "could not fetch marketplace versions"));
}

/** Checks all apps now and then every 5 minutes; a round that is still busy makes the next one skip. */
export function startScheduler(driver: Driver, log: Log) {
  if (g.appScheduler) return;
  const scheduler = { running: false, timer: undefined as unknown as NodeJS.Timeout };
  const tick = async () => {
    if (scheduler.running) return;
    scheduler.running = true;
    try {
      await checkAllApps(driver, log);
    } catch (e) {
      log.error({ err: e }, "automatic sync failed");
    } finally {
      scheduler.running = false;
    }
  };
  scheduler.timer = setInterval(tick, CHECK_INTERVAL_MS);
  g.appScheduler = scheduler;
  void tick();
  log.info("automatic sync started, every 5 minutes");
}
