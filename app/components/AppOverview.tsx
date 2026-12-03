"use client";

import { useEffect, useState } from "react";
import { createApp, deleteApp, getApps, syncApp } from "../actions/apps";
import type { AppInfo, BranchInfo } from "@/lib/mendix-graph/apps";
import ConfirmDialog from "./ConfirmDialog";
import AddAppDialog from "./AddAppDialog";

const POLL_MS = 5000;

export default function AppOverview({ initialApps, initialError }: { initialApps: AppInfo[]; initialError?: string }) {
  const [apps, setApps] = useState(initialApps);
  const [loadError, setLoadError] = useState(initialError);
  const [expanded, setExpanded] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<AppInfo | null>(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [actionError, setActionError] = useState<Record<string, string>>({});

  async function reload() {
    const { apps, error } = await getApps();
    if (apps) setApps(apps);
    setLoadError(error);
  }

  // Keep statuses fresh: syncs run in the background, including the automatic one every 5 minutes.
  useEffect(() => {
    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, []);

  async function sync(app: AppInfo) {
    setActionError((prev) => ({ ...prev, [app.projectId]: "" }));
    await syncApp(app.projectId);
    await reload();
  }

  // Case-insensitive match on the app name or project ID.
  const q = query.trim().toLowerCase();
  const visibleApps = apps.filter((app) => app.name.toLowerCase().includes(q) || app.projectId.includes(q));

  async function addApp(app: { name: string; projectId: string }) {
    const { error } = await createApp(app.projectId, app.name);
    if (error) return error;
    setAdding(false);
    await reload();
  }

  async function confirmDelete(app: AppInfo) {
    setPendingDelete(null);
    const { error } = await deleteApp(app.projectId);
    setActionError((prev) => ({ ...prev, [app.projectId]: error ?? "" }));
    await reload();
  }

  const statusText = (b: BranchInfo) =>
    b.status === "syncing" ? "syncing"
    : b.status === "failed" ? "failed"
    : b.syncedAt ? `synced ${new Date(b.syncedAt).toLocaleString()}` : "";

  return (
    <div className="flex flex-col gap-[1em]">
      <div className="flex items-center justify-between">
        <h2>Apps</h2>
        <button title="Add app" onClick={() => setAdding(true)}>+</button>
      </div>
      <input
        className="w-full"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search apps"
        aria-label="Search apps"
      />
      {loadError && <p className="text-[0.75em] text-danger">{loadError}</p>}
      {!loadError && visibleApps.length === 0 && <p className="text-[0.75em] opacity-60">No apps found</p>}
      <ul className="flex flex-col gap-[0.5em] xl:max-h-[70vh] xl:overflow-y-auto">
        {visibleApps.map((app) => (
          <li key={app.projectId} className="dot-pattern p-[1em]">
            <div className="flex items-center justify-between">
              <div className="flex flex-col gap-[0.5em]">
                <h3 className="font-semibold">{app.name}</h3>
                <div className="font-mono text-[0.75em] break-all opacity-60">{app.projectId}</div>
                {(actionError[app.projectId] || app.error) && (
                  <div className="text-[0.75em] text-danger">{actionError[app.projectId] || app.error}</div>
                )}
                {app.branches.some((b) => b.status === "failed") && (
                  <div className="text-[0.75em] text-danger">Sync failed, see branches</div>
                )}
              </div>
              <div className="flex gap-[0.5em]">
                <button
                  title="Check the Team Server and sync changed branches"
                  onClick={() => sync(app)}
                  disabled={app.syncing}
                >
                  {app.syncing ? "Syncing" : "Sync"}
                </button>
                <button
                  title={expanded === app.projectId ? "Hide branches" : "Show branches"}
                  onClick={() => setExpanded(expanded === app.projectId ? null : app.projectId)}
                >
                  <span className={`inline-block transition-transform duration-150 ${expanded === app.projectId ? "rotate-180" : ""}`}>
                    ▼
                  </span>
                </button>
                <button
                  className="hover:bg-red-500 transition-colors duration-150"
                  title="Delete app"
                  onClick={() => setPendingDelete(app)}
                >
                  Delete
                </button>
              </div>
            </div>
            {/* Animating grid rows 0fr -> 1fr lets the panel grow to its content's height. */}
            <div
              className={`grid transition-[grid-template-rows,opacity] duration-150 ${
                expanded === app.projectId ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              }`}
            >
              <div className="overflow-hidden">
                <ul className="mt-[1em] flex flex-col gap-[0.5em] border-l-2 border-accent pl-[1em] font-mono text-[0.85em]">
                  {app.branches.length === 0 && <li>No branches</li>}
                  {app.branches.map((b) => (
                    <li key={b.branch} className="flex gap-[1em]">
                      {b.branch}
                      <span
                        className={b.status === "failed" ? "text-danger" : "opacity-60"}
                        title={b.error ?? (b.revision ? `commit ${b.revision.slice(0, 8)}` : undefined)}
                      >
                        {statusText(b)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {pendingDelete && (
        <ConfirmDialog
          message={`Delete "${pendingDelete.name}" and its graph?`}
          confirmLabel="Delete"
          onConfirm={() => confirmDelete(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      )}
      {adding && (
        <AddAppDialog
          onAdd={addApp}
          onCancel={() => setAdding(false)}
        />
      )}
    </div>
  );
}
