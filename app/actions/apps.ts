"use server";

import { requireLogin } from "@/lib/require-login";
import { addApp, checkApp, listApps, removeApp, type AppInfo } from "@/lib/mendix-graph/apps";
import { getDriver } from "@/lib/mendix-graph/db";
import { log } from "@/lib/mendix-graph/log";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function getApps(): Promise<{ apps?: AppInfo[]; error?: string }> {
  await requireLogin();
  try {
    return { apps: await listApps(getDriver()) };
  } catch (e) {
    return { error: `Can't load apps from Neo4j: ${message(e)}` };
  }
}

/** Adds the app and starts its first sync in the background. */
export async function createApp(projectId: string, name: string): Promise<{ error?: string }> {
  await requireLogin();
  projectId = projectId.trim().toLowerCase();
  name = name.trim();
  if (!name) return { error: "Fill in a name." };
  if (!UUID.test(projectId)) return { error: "The project ID must be a UUID." };
  try {
    await addApp(getDriver(), projectId, name);
  } catch (e) {
    return { error: message(e) };
  }
  log.info({ appId: projectId }, `app "${name}" added`);
  void checkApp(getDriver(), projectId, log);
  return {};
}

export async function deleteApp(projectId: string): Promise<{ error?: string }> {
  await requireLogin();
  try {
    await removeApp(getDriver(), projectId, log);
    log.info({ appId: projectId }, "app deleted");
    return {};
  } catch (e) {
    return { error: message(e) };
  }
}

/** Starts the same check as the automatic sync, for one app, in the background. */
export async function syncApp(projectId: string): Promise<void> {
  await requireLogin();
  if (!UUID.test(projectId)) throw new Error("Not a valid project ID");
  log.info({ appId: projectId }, "manual sync started");
  void checkApp(getDriver(), projectId, log);
}
