import type { Log } from "./log";
import type { Driver } from "neo4j-driver";
import { syncBranch } from "./sync";

export type Job = {
  appId: string;
  branch: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  nodes?: number;
  edges?: number;
  revision?: string;
  commitDate?: string;
  error?: string;
};

// No leading '-' (git would read it as an option) and no '..'.
export const BRANCH_PATTERN = "^(?!-)(?!.*\\.\\.)[\\w.\\-/]+$";

// Latest sync per app+branch, in memory only. Shared by the GUI and MCP (refresh).
// On globalThis: in Next.js, route handlers (MCP) and server actions (GUI) may each load their own copy of this module.
const g = globalThis as unknown as { mendixSyncJobs?: Map<string, { job: Job; done: Promise<Job> }> };
const jobs = (g.mendixSyncJobs ??= new Map());

/** All known syncs of an app, per branch. */
export function jobsOf(appId: string): Job[] {
  return [...jobs.values()].map((j) => j.job).filter((j) => j.appId === appId);
}

export function getJob(appId: string, branch: string): Job | undefined {
  return jobs.get(`${appId}@${branch}`)?.job;
}

/** Starts a sync, or returns the running sync for this app+branch. */
export function startSync(driver: Driver, log: Log, appId: string, branch: string) {
  const key = `${appId}@${branch}`;
  const current = jobs.get(key);
  if (current?.job.status === "running") return { ...current, alreadyRunning: true };

  const job: Job = { appId, branch, status: "running", startedAt: new Date().toISOString() };
  const jobLog = log.child({ appId, branch });
  const done = syncBranch(driver, appId, branch, jobLog).then(
    (counts) => Object.assign(job, { status: "done" as const, finishedAt: new Date().toISOString(), ...counts }),
    (e) => {
      jobLog.error({ err: e }, "sync failed");
      return Object.assign(job, { status: "failed" as const, finishedAt: new Date().toISOString(), error: String(e) });
    },
  );
  jobs.set(key, { job, done });
  return { job, done, alreadyRunning: false };
}
