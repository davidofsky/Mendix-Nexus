import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Log } from "./log";
import neo4j, { type Driver, type ManagedTransaction } from "neo4j-driver";
import { flowDocuments, readCatalog, uiDocuments, type Edge, type Node } from "./catalog";
import { describeDocuments } from "./describe";
import { getMendixPat } from "../settings";
import { queueWrite } from "./db";
import { readMarketplaceModules, refreshMarketplace, resolveContentIds, type MarketplaceModuleRef } from "./marketplace";

// Raise when the sync writes something new to the graph: branches synced with an older format are synced again.
export const SYNC_FORMAT = 9; // 2: marketplace modules, 3: also those of Mendix 11 apps, 4: also those without content ID, 5: flow details (XPath in loops, SETS, Variable, ListOperation), 6: DESCRIBE in parallel batches, without Marketplace flows, flowDetails/skippedDocuments on :App, 7: mdl per document, flow details after comments with an apostrophe, 8: no mxcli 0.33 separators (mdl 1;) in mdl, 9: no @start in mdl

const gitBaseUrl = process.env.MENDIX_GIT_URL ?? "https://git.api.mendix.com";

/**
 * Git options for the Team Server. The PAT (set in the GUI, see lib/settings.ts) is sent as a header,
 * so it never ends up in .git/config.
 */
export async function gitAuthArgs() {
  const pat = await getMendixPat();
  if (!pat) throw new Error("No Mendix PAT set; set one in Mendix Nexus");
  return ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`pat:${pat}`).toString("base64")}`];
}
export function gitUrl(app: string) {
  return `${gitBaseUrl}/${app}.git`;
}
const workDir = (app: string, branch?: string) =>
  branch === undefined ? resolve("work", app) : resolve("work", app, encodeURIComponent(branch));

/** Fetches app+branch from the Team Server, builds the catalog and replaces the graph of that app+branch. */
export async function syncBranch(driver: Driver, app: string, branch: string, log: Log) {
  const dir = workDir(app, branch);

  // 1. Fetch the model.
  const auth = await gitAuthArgs();
  if (existsSync(dir)) {
    log.info("git pull");
    // Some apps have .mxcli/catalog.db in git; mxcli overwrites it on every sync. This is our own clone,
    // so local changes may go; otherwise pull refuses as soon as that app has a new commit.
    await run(log, "git", ["-C", dir, "reset", "--hard", "--quiet"]);
    await run(log, "git", [...auth, "-C", dir, "pull", "--ff-only"]);
  } else {
    log.info("git clone");
    await run(log, "git", [...auth, "clone", "--depth", "1", "--branch", branch, gitUrl(app), dir]);
  }

  // 2. Build the catalog with mxcli (read-only; writes .mxcli/catalog.db next to the project).
  const mprs = readdirSync(dir).filter((f) => f.endsWith(".mpr"));
  if (mprs.length !== 1) throw new Error(`Expected exactly one .mpr in ${dir}, found: ${mprs.join(", ") || "none"}`);
  log.info("mxcli REFRESH CATALOG");
  const mpr = join(dir, mprs[0]);
  const catalogFile = join(dir, ".mxcli", "catalog.db");
  await run(log, process.env.MXCLI || "mxcli", ["-p", mpr, "-c", "REFRESH CATALOG FULL FORCE"]);
  // Visibility conditions and flow details are not (fully) in the catalog; we get them from DESCRIBE.
  // Flows of Marketplace modules are left out: nobody needs their details, and mxcli can get stuck on them
  // (e.g. CountriesV11). Documents that fail are skipped; if DESCRIBE fails altogether, continue without.
  const marketplaceRefs = readMarketplaceModules(dir, catalogFile);
  const marketplaceModules = new Set(marketplaceRefs.map((m) => m.module));
  const documents = [
    ...uiDocuments(catalogFile),
    ...flowDocuments(catalogFile).filter((d) => !marketplaceModules.has(d.qn.split(".")[0])),
  ];
  log.info(`mxcli DESCRIBE ${documents.length} pages, snippets, layouts and flows`);
  const describe = await describeDocuments(mpr, documents, join(dir, ".mxcli", "describe"), log).catch((err) => {
    log.warn({ err }, "could not read visibility conditions and flow details; continuing without them");
    return { output: "", skipped: documents.map((d) => ({ ...d, error: String(err) })) };
  });
  const { nodes, edges, meta } = readCatalog(catalogFile, describe.output);
  const marketplace = await resolveContentIds(driver, marketplaceRefs);
  for (const m of marketplace) {
    const node = nodes.find((n) => n.type === "MODULE" && n.qn === m.module);
    if (node) Object.assign(node.props, { marketplaceContentId: m.contentId, marketplaceVersion: m.version });
  }
  const appName = mprs[0].replace(/\.mpr$/, ""); // name of the .mpr file, e.g. "PV - WMS"
  log.info({ appName, nodes: nodes.length, edges: edges.length }, `catalog read: ${nodes.length} nodes, ${edges.length} edges`);

  // Which state of the model: one APP node per app+branch with the git revision.
  const [revision, commitDate, commitMessage] = (
    await promisify(execFile)("git", ["-C", dir, "log", "-1", "--format=%H%x1f%cI%x1f%s"])
  ).stdout.trim().split("\x1f");
  nodes.push({
    type: "APP", qn: app, name: appName, module: "", description: "", excluded: false,
    props: {
      revision, commitDate, commitMessage, syncedAt: new Date().toISOString(), mendixVersion: meta.mendix_version ?? "", syncFormat: SYNC_FORMAT,
      // Whether DESCRIBE worked for every document; if not, skippedDocuments says which ones lack details.
      flowDetails: describe.skipped.length === 0,
      skippedDocuments: describe.skipped.map((d) => d.qn),
    },
  });

  // 3. To Neo4j: replace the graph of this app+branch in one transaction,
  //    so readers (MCP) never see a half-updated graph.
  const counts = await queueWrite(() => writeGraph(driver, app, appName, branch, nodes, edges, marketplace, log));
  // Versions of modules that are new in the graph (others are refreshed daily, see checkAllApps).
  await refreshMarketplace(driver, log, marketplace.map((m) => m.contentId)).catch((err) =>
    log.warn({ err }, "could not fetch marketplace versions"),
  );
  return { ...counts, revision, commitDate };
}

/** Deletes the graph and clone of one branch (gone on the Team Server), or without a branch, of the whole app. */
export async function deleteGraph(driver: Driver, app: string, branch: string | undefined, log: Log) {
  const remove = async () => {
    const session = driver.session();
    try {
      await session.executeWrite((tx) =>
        tx.run("MATCH (n:Mx {app: $app}) WHERE $branch IS NULL OR n.branch = $branch DETACH DELETE n", {
          app,
          branch: branch ?? null,
        }),
      );
      await session.executeWrite((tx) => tx.run(DELETE_UNUSED_MARKETPLACE_MODULES));
    } finally {
      await session.close();
    }
  };
  await queueWrite(remove);
  rmSync(workDir(app, branch), { recursive: true, force: true });
  log.info({ appId: app, branch }, branch === undefined ? "graph deleted" : "branch deleted on the Team Server, graph removed");
}

async function writeGraph(
  driver: Driver,
  app: string,
  appName: string,
  branch: string,
  nodes: Node[],
  edges: Edge[],
  marketplace: MarketplaceModuleRef[],
  log: Log,
) {
  const session = driver.session();
  try {
    await session.run("DROP CONSTRAINT mx_key IF EXISTS"); // old key without branch
    await session.run(
      "CREATE CONSTRAINT mx_key_branch IF NOT EXISTS FOR (n:Mx) REQUIRE (n.app, n.branch, n.type, n.qn) IS UNIQUE",
    );
    await session.run(
      "CREATE CONSTRAINT marketplace_content_id IF NOT EXISTS FOR (m:MarketplaceModule) REQUIRE m.contentId IS UNIQUE",
    );
    const key = { app, branch };
    await session.executeWrite(async (tx) => {
      await tx.run("MATCH (n:Mx {app: $app, branch: $branch}) DETACH DELETE n", key);

      for (const rows of chunks(nodes.map((n) => ({ ...n, props: ints(n.props) })))) {
        await tx.run(
          `UNWIND $rows AS r
           MERGE (n:Mx {app: $app, branch: $branch, type: r.type, qn: r.qn})
           SET n.name = r.name, n.module = r.module, n.description = r.description, n.excluded = r.excluded, n += r.props`,
          { ...key, rows },
        );
      }

      // The relationship type has to be literal in the query, so one query per RefKind.
      // Remove duplicate edges (same endpoints, kind and properties) first; after that CREATE is enough.
      const unique = [...new Map(edges.map((e) => [JSON.stringify(e), e])).values()];
      for (const [kind, group] of groupBy(unique, (e) => e.kind)) {
        for (const rows of chunks(group)) {
          await tx.run(
            `UNWIND $rows AS r
             MERGE (a:Mx {app: $app, branch: $branch, type: r.sourceType, qn: r.source}) ON CREATE SET a.excluded = false
             MERGE (b:Mx {app: $app, branch: $branch, type: r.targetType, qn: r.target}) ON CREATE SET b.excluded = false
             CREATE (a)-[e:${relType(kind)}]->(b) SET e = r.props`,
            { ...key, rows },
          );
        }
      }

      // Extra label per type (ENTITY -> :Entity) for nicer Cypher.
      const types = new Set<string>([...nodes.map((n: Node) => n.type), ...edges.flatMap((e: Edge) => [e.sourceType, e.targetType])]);
      for (const type of types) {
        await tx.run(`MATCH (n:Mx {app: $app, branch: $branch, type: $type}) SET n:${label(type)}`, { ...key, type });
      }
      await tx.run("MATCH (n:Mx {app: $app, branch: $branch}) SET n.appName = $appName", { ...key, appName });

      // Marketplace modules: shared (:MarketplaceModule) nodes, one per Marketplace content item, used by the
      // modules of all apps. The old FROM_MARKETPLACE relations of this branch are gone through DETACH DELETE.
      await tx.run(
        `UNWIND $rows AS r
         MATCH (m:Mx {app: $app, branch: $branch, type: 'MODULE', qn: r.module})
         MERGE (mm:MarketplaceModule {contentId: r.contentId}) ON CREATE SET mm.name = r.module
         CREATE (m)-[:FROM_MARKETPLACE {version: r.version}]->(mm)`,
        { ...key, rows: marketplace.map((m) => ints(m)) },
      );
      await tx.run(DELETE_UNUSED_MARKETPLACE_MODULES);
      await linkApps(tx, key);
    });
    log.info("Neo4j updated");
    return { nodes: nodes.length, edges: edges.length };
  } finally {
    await session.close();
  }
}

// Marketplace modules that no app (branch) uses anymore.
const DELETE_UNUSED_MARKETPLACE_MODULES =
  "MATCH (mm:MarketplaceModule) WHERE NOT EXISTS { MATCH ()-[:FROM_MARKETPLACE]->(mm) } DELETE mm";

/**
 * Relations between apps, in both directions for this app+branch (as consumer and as provider). The old ones are
 * already gone through DETACH DELETE. A consumer points to the same branch at the provider if it exists, otherwise to main.
 */
async function linkApps(tx: ManagedTransaction, key: { app: string; branch: string }) {
  const branchRule = `(p.branch = c.branch OR (p.branch = 'main' AND NOT EXISTS { MATCH (:App {app: p.app, branch: c.branch}) }))`;
  const touches = `((c.app = $app AND c.branch = $branch) OR (p.app = $app AND p.branch = $branch))`;

  // OData client -> published OData service, on the path in the metadata URL.
  await tx.run(
    `MATCH (c:ConsumedOdataService), (p:PublishedOdataService)
     WHERE ${touches} AND c.metadataUrl <> '' AND p.path <> ''
       AND toLower(c.metadataUrl) CONTAINS '/' + toLower(p.path) AND ${branchRule}
     MERGE (c)-[r:CONSUMES]->(p)
     SET r.matchedOn = 'path', r.consumedVersion = c.version, r.publishedVersion = p.version`,
    key,
  );
  // Contract entity -> entity in the providing app, on name (only when that name is unique there).
  await tx.run(
    `MATCH (ce:ContractEntity)-[:IN]->(c:ConsumedOdataService)-[:CONSUMES]->(p:PublishedOdataService)
     WHERE ${touches}
     MATCH (e:Entity {app: p.app, branch: p.branch, name: last(split(ce.qn, '.'))})
     WITH ce, collect(e) AS es WHERE size(es) = 1
     WITH ce, es[0] AS e
     MERGE (ce)-[r:REMOTE]->(e) SET r.matchedOn = 'name'`,
    key,
  );
  // Consumed REST operation -> published REST operation, on method and path.
  await tx.run(
    `MATCH (c:RestOperation), (p:PublishedRestOperation)
     WHERE ${touches} AND c.matchKey <> '' AND p.matchKey <> ''
       AND c.httpMethod = p.httpMethod AND c.matchKey ENDS WITH p.matchKey AND ${branchRule}
     MERGE (c)-[r:CALLS_REMOTE]->(p) SET r.matchedOn = 'path'`,
    key,
  );
}

/**
 * Runs a command without blocking the event loop (the server keeps serving MCP requests).
 * Output goes line by line to the logger (debug); on failure the last lines go into the error message.
 */
function run(log: Log, cmd: string, args: string[]) {
  return new Promise<void>((ok, fail) => {
    // GIT_TERMINAL_PROMPT=0: without a valid PAT git fails right away, instead of waiting for a password.
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const tail: string[] = [];
    const onData = (buf: Buffer) => {
      for (const line of buf.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        log.debug({ cmd }, line);
        tail.push(line);
        if (tail.length > 10) tail.shift();
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error", fail);
    p.on("close", (code) =>
      code === 0 ? ok() : fail(new Error(`${cmd} exited with code ${code}:\n${tail.join("\n")}`)),
    );
  });
}
// The driver sends JS numbers as floats; store whole numbers (e.g. attribute length) as integers.
function ints(props: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, Number.isInteger(v) ? neo4j.int(v as number) : v]));
}
function chunks<T>(items: T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const t of items) {
    const k = key(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(t);
  }
  return m;
}
// show_page -> SHOW_PAGE, BUILDING_BLOCK -> BuildingBlock, XPATH -> XPath
function relType(kind: string) {
  return kind.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}
function label(type: string) {
  if (type === "XPATH") return "XPath";
  return type.toLowerCase().replace(/[^a-z0-9]+(.)?/g, (_, c) => (c ?? "").toUpperCase()).replace(/^./, (c) => c.toUpperCase());
}
