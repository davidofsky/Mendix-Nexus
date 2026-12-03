"use client";

import { Fragment, useState } from "react";
import { getMarketplaceUsage } from "../actions/marketplace";
import type { ModuleUsage } from "@/lib/mendix-graph/marketplace";

type BranchGroup = {
  key: string;
  appName: string;
  branch: string;
  mendixVersion: string;
  modules: ModuleUsage[];
  outdated: ModuleUsage[];
  majors: number;
};

type SortKey = "appName" | "branch" | "mendixVersion" | "outdated" | "majors";

const columns: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: "appName", label: "App" },
  { key: "branch", label: "Branch" },
  { key: "mendixVersion", label: "Mendix" },
  { key: "outdated", label: "Outdated", numeric: true },
  { key: "majors", label: "New major", numeric: true },
];

// Text sorts case-insensitively and with numbers by value, so Mendix 10.24 comes before 11.12.
const compareText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

// Branches with marketplace modules for which a newer version exists that supports the branch's Mendix version.
export default function MarketplaceOverview({ initialModules, initialError }: { initialModules: ModuleUsage[]; initialError?: string }) {
  const [modules, setModules] = useState(initialModules);
  const [error, setError] = useState(initialError);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "outdated", desc: true });
  const [detail, setDetail] = useState<"outdated" | "majors" | "unknown" | null>(null); // which unique-module list is shown

  // Clicking the sorted column flips the direction; another column starts with the most relevant first.
  function sortBy(key: SortKey) {
    setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: !!columns.find((c) => c.key === key)?.numeric }));
  }

  async function reload() {
    setLoading(true);
    const { modules, error } = await getMarketplaceUsage();
    if (modules) setModules(modules);
    setError(error);
    setLoading(false);
  }

  const groups = new Map<string, BranchGroup>();
  for (const m of modules) {
    const key = `${m.appId}@${m.branch}`;
    if (!groups.has(key))
      groups.set(key, { key, appName: m.appName, branch: m.branch, mendixVersion: m.mendixVersion, modules: [], outdated: [], majors: 0 });
    const g = groups.get(key)!;
    g.modules.push(m);
    if (m.status === "outdated") g.outdated.push(m);
    if (m.newerMajor) g.majors++;
  }
  const all = [...groups.values()];
  const behind = all.filter((g) => g.outdated.length);

  // Case-insensitive match on app name, branch or the name of an outdated module.
  const q = query.trim().toLowerCase();
  const matches = (g: BranchGroup) =>
    !q || [g.appName, g.branch, ...g.outdated.map((m) => m.module)].some((t) => t.toLowerCase().includes(q));
  const value = (g: BranchGroup, key: SortKey) =>
    key === "outdated" ? g.outdated.length : key === "majors" ? g.majors : g[key];
  const visible = behind.filter(matches).sort((a, b) => {
    const x = value(a, sort.key), y = value(b, sort.key);
    const order = typeof x === "number" && typeof y === "number" ? x - y : compareText(String(x), String(y));
    // Ties: app name, then branch, always A-Z.
    return (sort.desc ? -order : order) || compareText(a.appName, b.appName) || compareText(a.branch, b.branch);
  });

  // Unique modules (one per Marketplace content item) with the branches where they are outdated, most used first.
  const unique = (pick: (m: ModuleUsage) => boolean) => {
    const byContent = new Map<number, { name: string; uses: ModuleUsage[] }>();
    for (const m of modules.filter(pick)) {
      if (!byContent.has(m.contentId)) byContent.set(m.contentId, { name: m.module, uses: [] });
      byContent.get(m.contentId)!.uses.push(m);
    }
    return [...byContent.entries()]
      .map(([contentId, u]) => ({ contentId, ...u }))
      .sort((a, b) => b.uses.length - a.uses.length || compareText(a.name, b.name));
  };
  const uniqueOutdated = unique((m) => m.status === "outdated");
  const uniqueMajors = unique((m) => m.newerMajor);
  const uniqueUnknown = unique((m) => m.status === "unknown");
  const detailList = { outdated: uniqueOutdated, majors: uniqueMajors, unknown: uniqueUnknown }[detail ?? "outdated"];

  const stats = [
    { label: "Branches behind", value: `${behind.length} / ${all.length}` },
    { label: "Outdated modules", value: uniqueOutdated.length, detail: "outdated" as const },
    { label: "New majors", value: uniqueMajors.length, danger: true, detail: "majors" as const },
    { label: "Not checked", value: uniqueUnknown.length, detail: "unknown" as const },
  ];

  return (
    <div className="flex flex-col gap-[1em]">
      <div className="flex items-center justify-between">
        <h2>Outdated marketplace modules</h2>
        <button title="Reload" onClick={reload} disabled={loading}>{loading ? "Loading" : "Reload"}</button>
      </div>
      {error && <p className="text-[0.75em] text-danger">{error}</p>}
      <div className="grid grid-cols-2 gap-[0.5em] md:grid-cols-4">
        {stats.map((s) => {
          const content = (
            <>
              <span className={`text-[2em] font-medium tracking-[-0.02em] ${s.danger && s.value ? "text-danger" : ""}`}>{s.value}</span>
              <span className="font-mono text-[0.75em] opacity-60">{s.label}</span>
            </>
          );
          const tile = "dot-pattern flex flex-col gap-[0.25em] border-2 p-[1em] text-left";
          if (!s.detail) return <div key={s.label} className={`${tile} border-transparent`}>{content}</div>;
          const open = detail === s.detail;
          return (
            <button
              key={s.label}
              className={`${tile} text-foreground ${open ? "border-accent" : "border-transparent"}`}
              title={open ? "Hide modules" : "Show these modules and where they are used"}
              aria-expanded={open}
              onClick={() => setDetail(open ? null : s.detail)}
            >
              {content}
            </button>
          );
        })}
      </div>
      {detail && (
        <div className="dot-pattern border-2 border-accent p-[1em] xl:max-h-[40vh] xl:overflow-y-auto">
          {detailList.length === 0 && <p className="text-[0.75em] opacity-60">None</p>}
          <ul className="grid gap-[1em] md:grid-cols-2">
            {detailList.map((u) => (
              <li key={u.contentId} className="flex flex-col gap-[0.25em]">
                <div>
                  <span className="font-semibold">{u.name}</span>{" "}
                  <span className="font-mono text-[0.75em] opacity-60">
                    {u.uses.length} {u.uses.length === 1 ? "branch" : "branches"}
                  </span>
                </div>
                {/* Why it couldn't be checked: the same for every branch, so once per module. */}
                {detail === "unknown" && (
                  <div className="font-mono text-[0.75em] text-danger">{u.uses[0].error ?? "Versions not fetched yet"}</div>
                )}
                <ul className="border-l-2 border-accent pl-[1em] font-mono text-[0.8em]">
                  {u.uses.map((m) => (
                    <li key={`${m.appId}@${m.branch}`} className="flex flex-wrap gap-x-[1em]">
                      <span>{m.appName} · {m.branch}</span>
                      {detail === "unknown" ? (
                        <span className="opacity-60">{m.current || "?"}</span>
                      ) : (
                        <span className="opacity-60">{m.current || "?"} → {m.latestCompatible}</span>
                      )}
                      {m.newerMajor && detail === "outdated" && <span className="text-danger">new major</span>}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
      {behind.length > 0 && (
        <input
          className="w-full"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search app, branch or module"
          aria-label="Search outdated marketplace modules"
        />
      )}
      {!error && behind.length === 0 && <p className="text-[0.75em] opacity-60">No branch has outdated marketplace modules</p>}
      {behind.length > 0 && visible.length === 0 && <p className="text-[0.75em] opacity-60">No matches</p>}
      {visible.length > 0 && (
        <div className="dot-pattern overflow-x-auto xl:max-h-[60vh] xl:overflow-y-auto">
          <table className="w-full border-collapse text-left text-[0.85em]">
            <thead className="sticky top-0 bg-background">
              <tr className="border-b-2 border-accent font-mono text-[0.85em] opacity-60">
                {columns.map((c) => {
                  const active = sort.key === c.key;
                  return (
                    <th
                      key={c.key}
                      className={`p-[0.75em] font-normal ${c.numeric ? "text-right" : ""}`}
                      aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}
                    >
                      <button
                        className={`bg-transparent p-0 font-mono text-foreground ${active ? "font-semibold" : ""}`}
                        title={`Sort by ${c.label.toLowerCase()}`}
                        onClick={() => sortBy(c.key)}
                      >
                        {c.label}
                        <span className={active ? "" : "invisible"}> {sort.desc ? "↓" : "↑"}</span>
                      </button>
                    </th>
                  );
                })}
                <th className="p-[0.75em]"><span className="sr-only">Details</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((g) => {
                const open = expanded === g.key;
                return (
                  <Fragment key={g.key}>
                    <tr className="cursor-pointer border-b border-accent" onClick={() => setExpanded(open ? null : g.key)}>
                      <td className="p-[0.75em] font-semibold">{g.appName}</td>
                      <td className="p-[0.75em] font-mono">{g.branch}</td>
                      <td className="p-[0.75em] font-mono opacity-60">{g.mendixVersion || "?"}</td>
                      <td className="p-[0.75em] text-right font-mono">{g.outdated.length} / {g.modules.length}</td>
                      <td className={`p-[0.75em] text-right font-mono ${g.majors ? "text-danger" : "opacity-60"}`}>{g.majors}</td>
                      <td className="p-[0.75em] text-right">
                        <button title={open ? "Hide modules" : "Show modules"} aria-expanded={open}>
                          <span className={`inline-block transition-transform duration-150 ${open ? "rotate-180" : ""}`}>▼</span>
                        </button>
                      </td>
                    </tr>
                    {open && (
                      <tr className="border-b border-accent">
                        <td colSpan={6} className="px-[0.75em] pb-[1em]">
                          <ul className="grid gap-x-[2em] gap-y-[0.5em] border-l-2 border-accent pl-[1em] font-mono text-[0.9em] md:grid-cols-2">
                            {g.outdated.map((m) => (
                              <li key={m.module} className="flex flex-wrap gap-x-[1em]">
                                <span>{m.module}</span>
                                <span className="opacity-60">{m.current || "?"} → {m.latestCompatible}</span>
                                {m.newerMajor && <span className="text-danger">new major</span>}
                                {m.latest && m.latest !== m.latestCompatible && (
                                  <span className="opacity-60" title="Needs a newer Mendix version">({m.latest} with a Mendix upgrade)</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
