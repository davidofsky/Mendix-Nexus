import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import neo4j, { type Driver } from "neo4j-driver";
import { queueWrite } from "./db";
import type { Log } from "./log";
import { getMendixPat } from "../settings";

// Marketplace modules: which modules of an app come from the Marketplace (and in which version), and which
// versions the Marketplace has. Detection and version logic follow PVUpgradeAssistant (UpgradeAssistant.Core).

const API = "https://marketplace-api.mendix.com/v1";
const PAGE_SIZE = 20; // the Content API returns at most 20 versions per page, newest first
const MAX_PAGES = 25;
const REFRESH_MS = 24 * 60 * 60 * 1000;

export type MarketplaceModuleRef = { module: string; contentId: number; version: string };

/**
 * The Marketplace modules of a project, from the module units in mprcontents/ (MPR v2): the catalog has the
 * version but not the Marketplace content ID that is needed to look up other versions. MPR v1 projects are skipped.
 * Some modules come from the Marketplace but have an empty content ID; those get contentId 0, see resolveContentIds.
 */
export function readMarketplaceModules(projectDir: string, catalogFile: string): MarketplaceModuleRef[] {
  const contents = join(projectDir, "mprcontents");
  if (!existsSync(contents)) return [];
  const db = new DatabaseSync(catalogFile, { readOnly: true });
  let modules: { Id: string; Name: string }[];
  try {
    modules = db.prepare("SELECT Id, Name FROM modules").all() as typeof modules;
  } finally {
    db.close();
  }
  const result: MarketplaceModuleRef[] = [];
  for (const { Id, Name } of modules) {
    const file = join(contents, Id.slice(0, 2), Id.slice(2, 4), `${Id}.mxunit`);
    if (!existsSync(file)) continue;
    const unit = topLevelFields(readFileSync(file));
    // Mendix 11 stores the content ID as a string (AppStorePackageIdString), Mendix 10 as a number.
    const contentId = Number(unit.AppStorePackageIdString ?? unit.AppStorePackageId);
    if (unit.FromAppStore === true)
      result.push({ module: Name, contentId: Number.isInteger(contentId) && contentId > 0 ? contentId : 0, version: String(unit.AppStoreVersion ?? "") });
  }
  return result;
}

/**
 * Fills in a missing content ID (0) with the one other apps have for a module of the same name; modules for which
 * no app has one are left out.
 */
export async function resolveContentIds(driver: Driver, modules: MarketplaceModuleRef[]): Promise<MarketplaceModuleRef[]> {
  const missing = modules.filter((m) => !m.contentId).map((m) => m.module);
  if (!missing.length) return modules;
  const { records } = await driver.executeQuery(
    `MATCH (m:Module)-[:FROM_MARKETPLACE]->(mm:MarketplaceModule) WHERE m.qn IN $names
     WITH m.qn AS module, mm.contentId AS contentId, count(*) AS uses ORDER BY uses DESC
     RETURN module, collect(contentId)[0] AS contentId`,
    { names: missing },
    { routing: "READ" },
  );
  const known = new Map(records.map((r) => [r.get("module") as string, r.get("contentId") as number]));
  return modules.flatMap((m) => (m.contentId ? [m] : known.has(m.module) ? [{ ...m, contentId: known.get(m.module)! }] : []));
}

/** The scalar top-level fields of a BSON document (nested documents and other types are skipped). */
function topLevelFields(buf: Buffer): Record<string, string | number | boolean> {
  const fields: Record<string, string | number | boolean> = {};
  const end = buf.readInt32LE(0) - 1;
  let i = 4;
  while (i < end) {
    const type = buf[i++];
    const nameEnd = buf.indexOf(0, i);
    const name = buf.toString("utf8", i, nameEnd);
    i = nameEnd + 1;
    switch (type) {
      case 0x02: { const len = buf.readInt32LE(i); fields[name] = buf.toString("utf8", i + 4, i + 4 + len - 1); i += 4 + len; break; }
      case 0x08: fields[name] = buf[i] === 1; i += 1; break;
      case 0x10: fields[name] = buf.readInt32LE(i); i += 4; break;
      case 0x12: fields[name] = Number(buf.readBigInt64LE(i)); i += 8; break;
      case 0x01: fields[name] = buf.readDoubleLE(i); i += 8; break;
      case 0x03: case 0x04: i += buf.readInt32LE(i); break;
      case 0x05: i += 4 + 1 + buf.readInt32LE(i); break;
      case 0x07: i += 12; break;
      case 0x09: case 0x11: i += 8; break;
      case 0x0a: break;
      case 0x13: i += 16; break;
      default: return fields; // unknown type: its length is unknown, stop
    }
  }
  return fields;
}

type Version = { version: string; minMendix?: string; maxMendix?: string; publishedAt?: string };

/**
 * Fetches name, publisher and all versions from the Marketplace for the (:MarketplaceModule) nodes whose data is
 * missing or older than a day; with `contentIds` only for those. A content item that can't be read (e.g. a
 * private one) gets an error and is tried again the next day; a PAT without access stops the whole refresh.
 */
export async function refreshMarketplace(driver: Driver, log: Log, contentIds?: number[]) {
  const stale = (
    await driver.executeQuery(
      `MATCH (mm:MarketplaceModule)
       WHERE ($ids IS NULL OR mm.contentId IN $ids) AND (mm.fetchedAt IS NULL OR mm.fetchedAt < $before)
       RETURN mm.contentId AS contentId`,
      { ids: contentIds?.map((id) => neo4j.int(id)) ?? null, before: new Date(Date.now() - REFRESH_MS).toISOString() },
      { routing: "READ" },
    )
  ).records.map((r) => r.get("contentId") as number);
  if (!stale.length) return;

  const pat = await getMendixPat();
  if (!pat) throw new Error("No Mendix PAT set; set one in Mendix Nexus");
  log.info(`fetching versions of ${stale.length} marketplace modules`);
  for (const contentId of stale) {
    let update: Record<string, unknown>;
    try {
      const content = await get(pat, `${API}/content/${contentId}`);
      const versions: Version[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const { items } = await get(pat, `${API}/content/${contentId}/versions?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Content API JSON
        for (const v of items as any[])
          versions.push({ version: v.versionNumber, minMendix: v.minSupportedMendixVersion, maxMendix: v.maxSupportedMendixVersion, publishedAt: v.publicationDate });
        if (items.length < PAGE_SIZE) break;
      }
      update = {
        name: content.latestVersion?.name ?? null,
        publisher: content.publisher ?? null,
        latestVersion: content.latestVersion?.versionNumber ?? null,
        versions: JSON.stringify(versions),
        error: null,
      };
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 403))
        throw new Error(`Marketplace refused the PAT (HTTP ${e.status}); it needs the scope mx:marketplace-content:read`);
      log.warn({ err: e, contentId }, "could not fetch marketplace module");
      update = { error: e instanceof Error ? e.message : String(e) };
    }
    await queueWrite(() =>
      driver.executeQuery(
        "MATCH (mm:MarketplaceModule {contentId: $contentId}) SET mm += $update, mm.fetchedAt = $now",
        { contentId: neo4j.int(contentId), update, now: new Date().toISOString() },
        { routing: "WRITE" },
      ),
    );
  }
}

class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`Marketplace HTTP ${status} for ${url}`);
  }
}

async function get(pat: string, url: string) {
  const res = await fetch(url, { headers: { Authorization: `MxToken ${pat}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.json();
}

export type ModuleUsage = {
  appId: string;
  appName: string;
  branch: string;
  mendixVersion: string;
  module: string;
  name: string;
  contentId: number;
  current: string;
  /** Newest version that supports the Mendix version of the branch. */
  latestCompatible?: string;
  /** Newest version overall; newer than latestCompatible when it needs a newer Mendix version. */
  latest?: string;
  /** outdated: a newer compatible version exists; unknown: the versions couldn't be fetched (yet). */
  status: "outdated" | "current" | "unknown";
  /** latestCompatible is a new major version, so the update may have breaking changes. */
  newerMajor: boolean;
  error?: string;
};

/** Marketplace modules per app+branch, with whether a newer compatible version exists. */
export async function marketplaceUsage(driver: Driver, filter: { app?: string; branch?: string } = {}): Promise<ModuleUsage[]> {
  const { records } = await driver.executeQuery(
    `MATCH (a:App)
     WHERE ($app IS NULL OR a.app = $app OR a.name = $app) AND ($branch IS NULL OR a.branch = $branch)
     MATCH (m:Module {app: a.app, branch: a.branch})-[u:FROM_MARKETPLACE]->(mm:MarketplaceModule)
     RETURN a.app AS appId, a.name AS appName, a.branch AS branch, a.mendixVersion AS mendixVersion,
            m.qn AS module, coalesce(mm.name, m.qn) AS name, mm.contentId AS contentId, u.version AS current,
            mm.versions AS versions, mm.error AS error
     ORDER BY toLower(appName), branch, toLower(module)`,
    { app: filter.app ?? null, branch: filter.branch ?? null },
    { routing: "READ" },
  );
  return records.map((r) => {
    const row = r.toObject();
    const versions: Version[] | null = row.versions ? JSON.parse(row.versions) : null;
    const usage: ModuleUsage = {
      appId: row.appId, appName: row.appName, branch: row.branch, mendixVersion: row.mendixVersion ?? "",
      module: row.module, name: row.name, contentId: row.contentId, current: row.current ?? "",
      status: "unknown", newerMajor: false, ...(row.error ? { error: row.error } : {}),
    };
    if (!versions?.length) return usage;
    const newest = (vs: Version[]) => vs.reduce<string | undefined>((max, v) => (max && compareVersions(max, v.version) >= 0 ? max : v.version), undefined);
    usage.latest = newest(versions);
    usage.latestCompatible = newest(versions.filter((v) => isCompatible(v, usage.mendixVersion)));
    if (usage.latestCompatible) {
      usage.status = compareVersions(usage.current, usage.latestCompatible) < 0 ? "outdated" : "current";
      usage.newerMajor = usage.status === "outdated" && major(usage.latestCompatible) > major(usage.current);
    } else usage.status = "current"; // no version supports this Mendix version, so there's nothing to update to
    return usage;
  });
}

/** Compatible: no minimum or minimum <= Mendix version, and no maximum or Mendix version <= maximum. */
function isCompatible(v: Version, mendixVersion: string) {
  if (!mendixVersion) return true;
  return (!v.minMendix || compareVersions(v.minMendix, mendixVersion) <= 0)
    && (!v.maxMendix || compareVersions(mendixVersion, v.maxMendix) <= 0);
}

/**
 * Compares versions like PVUpgradeAssistant's VersionCompare: segments split on . - _ +, numeric segments compare
 * numerically, others as text. An extra numeric segment raises the version (1.0 < 1.0.1), an extra non-numeric
 * one is a prerelease tag and lowers it (1.0.0-rc < 1.0.0).
 */
export function compareVersions(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const sa = a.split(/[.\-_+]/), sb = b.split(/[.\-_+]/);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i] ?? "", y = sb[i] ?? "";
    if (x === y) continue;
    const xNum = /^\d+$/.test(x), yNum = /^\d+$/.test(y);
    if (!x) return yNum ? -1 : 1;
    if (!y) return xNum ? 1 : -1;
    if (xNum && yNum) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const major = (v: string) => Number(/^\d+/.exec(v)?.[0] ?? 0);
