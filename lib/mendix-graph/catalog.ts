import { DatabaseSync } from "node:sqlite";

type Props = Record<string, string | number | boolean | string[]>;
export type Node = { type: string; qn: string; name: string; module: string; description: string; excluded: boolean; props: Props };
export type Edge = { sourceType: string; source: string; targetType: string; target: string; kind: string; props: Props };

/**
 * Reads nodes and edges from an mxcli catalog.db:
 * - model elements (view `objects`) and their relations (table `refs`);
 * - attributes (view `attributes`) with (Entity)-[:HAS_ATTRIBUTE]->(Attribute);
 * - XPath expressions (view `xpath_expressions`) as nodes of their own with HAS_XPATH, ON and USES;
 * - security (tables `permissions` and `role_mappings`): ModuleRole/UserRole nodes, ACCESS and HAS_ROLE;
 * - decisions in flows (views `activities` and `flows`) as Decision nodes with HAS_DECISION, GUARDS and USES;
 * - visibility and editability conditions of widgets from `describeOutput` (MDL of DESCRIBE PAGE/SNIPPET/
 *   LAYOUT, the catalog doesn't have them) as Condition nodes with HAS_CONDITION and USES;
 * - from the MDL of DESCRIBE MICROFLOW/NANOFLOW/RULE in `describeOutput`: XPaths of retrieves the catalog misses,
 *   values set by CREATE/CHANGE (SETS), and variables and list operations as Variable and ListOperation nodes.
 * `excluded` comes from the views `microflows` (also nanoflows and rules) and `pages`; other types don't have it.
 */
export function readCatalog(file: string, describeOutput = ""): { nodes: Node[]; edges: Edge[]; meta: Record<string, string> } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- catalog rows are untyped SQLite rows
    const all = (sql: string) => db.prepare(sql).all() as any[];
    const rows = all(`
      SELECT o.ObjectType AS type, o.QualifiedName AS qn, o.Name AS name,
             IFNULL(o.ModuleName, '') AS module, IFNULL(o.Description, '') AS description,
             x.Id IS NOT NULL AS excluded
      FROM objects o
      LEFT JOIN (SELECT Id FROM microflows WHERE Excluded UNION SELECT Id FROM pages WHERE Excluded) x
        ON x.Id = o.Id`);
    // An excluded document may have the same name as an active document; in the graph that is one node.
    // It only counts as excluded when all documents with that name are excluded.
    const byKey = new Map<string, Node>();
    for (const r of rows) {
      const key = `${r.type}|${r.qn}`;
      const seen = byKey.get(key);
      if (seen) seen.excluded &&= r.excluded === 1;
      else byKey.set(key, { ...r, excluded: r.excluded === 1, props: {} });
    }
    const edges: Edge[] = all(`
      SELECT SourceType AS sourceType, SourceName AS source,
             TargetType AS targetType, TargetName AS target, RefKind AS kind
      FROM refs`).map((e) => ({ ...e, props: {} }));

    const add = (n: Omit<Node, "excluded" | "description"> & Partial<Node>) => {
      const key = `${n.type}|${n.qn}`;
      if (!byKey.has(key)) byKey.set(key, { excluded: false, description: "", ...n });
    };
    const edge = (sourceType: string, source: string, kind: string, targetType: string, target: string, props: Props = {}) =>
      edges.push({ sourceType, source, targetType, target, kind, props });

    // Which types a name has (an entity and a page can have the same name).
    const typesOf = new Map<string, Set<string>>();
    const known = (type: string, qn: string) => {
      if (!typesOf.has(qn)) typesOf.set(qn, new Set());
      typesOf.get(qn)!.add(type);
    };
    for (const n of byKey.values()) known(n.type, n.qn);
    for (const e of edges) known(e.sourceType, e.source), known(e.targetType, e.target);
    const resolve = (qn: string, prefer: string[]) => prefer.find((t) => typesOf.get(qn)?.has(t));

    // Attributes
    for (const a of all(`SELECT * FROM attributes`)) {
      const qn = `${a.EntityQualifiedName}.${a.Name}`;
      add({
        type: "ATTRIBUTE", qn, name: a.Name, module: a.ModuleName ?? "", description: a.Description ?? "",
        props: {
          dataType: a.DataType ?? "", enumeration: a.EnumerationQualifiedName ?? "", length: a.Length ?? 0,
          required: a.IsRequired === 1, unique: a.IsUnique === 1, calculated: a.IsCalculated === 1,
          defaultValue: a.DefaultValue ?? "",
        },
      });
      known("ATTRIBUTE", qn);
      edge("ENTITY", a.EntityQualifiedName, "HAS_ATTRIBUTE", "ATTRIBUTE", qn);
      if (a.EnumerationQualifiedName) edge("ATTRIBUTE", qn, "ENUMERATION", "ENUMERATION", a.EnumerationQualifiedName);
    }

    // XPath expressions. For access rules (DOMAIN_MODEL) the document is the entity.
    const xpaths = { components: new Set<string>(), expressions: new Set<string>() };
    for (const x of all(`SELECT * FROM xpath_expressions`)) {
      xpaths.components.add(x.ComponentId);
      xpaths.expressions.add(`${x.DocumentQualifiedName}|${(x.XPathExpression ?? "").replace(/\s+/g, "")}`);
      const docType = x.DocumentType === "DOMAIN_MODEL" ? "ENTITY" : x.DocumentType;
      const doc = byKey.get(`${docType}|${x.DocumentQualifiedName}`);
      add({
        type: "XPATH", qn: x.Id, name: "", module: x.ModuleName ?? "", excluded: doc?.excluded ?? false,
        props: {
          expression: x.XPathExpression ?? "", usage: x.UsageType ?? "", component: x.ComponentType ?? "",
          widget: x.ComponentName ?? "", parameterized: x.IsParameterized === 1, document: x.DocumentQualifiedName,
        },
      });
      edge(docType, x.DocumentQualifiedName, "HAS_XPATH", "XPATH", x.Id);
      if (x.TargetEntity) edge("XPATH", x.Id, "ON", "ENTITY", x.TargetEntity);
      // Names that don't occur in the model (e.g. System.owner or a deleted association) are skipped.
      for (const ref of new Set<string>((x.ReferencedEntities ?? "").split(",").filter(Boolean))) {
        const t = resolve(ref, ["ASSOCIATION", "ENTITY"]);
        if (t) edge("XPATH", x.Id, "USES", t, ref);
      }
    }

    // Security: module roles, user roles and access rights.
    const role = (qn: string, module: string) =>
      add({ type: "MODULE_ROLE", qn, name: qn.slice(qn.indexOf(".") + 1), module, props: {} });
    for (const m of all(`SELECT * FROM role_mappings`)) {
      role(m.ModuleRoleName, m.ModuleName ?? "");
      add({ type: "USER_ROLE", qn: m.UserRoleName, name: m.UserRoleName, module: "", props: {} });
      edge("USER_ROLE", m.UserRoleName, "HAS_ROLE", "MODULE_ROLE", m.ModuleRoleName);
    }
    for (const p of all(`SELECT * FROM permissions`)) {
      role(p.ModuleRoleName, p.ModuleName ?? "");
      const [targetType, target] = p.MemberName
        ? [resolve(p.MemberName, ["ATTRIBUTE", "ASSOCIATION"]) ?? "ATTRIBUTE", p.MemberName]
        : p.ElementType === "MICROFLOW"
          ? [resolve(p.ElementName, ["MICROFLOW", "NANOFLOW", "RULE"]) ?? "MICROFLOW", p.ElementName]
          : // permissions calls a published OData service ODATA_SERVICE, objects PUBLISHED_ODATA_SERVICE
            [resolve(p.ElementName, [p.ElementType, `PUBLISHED_${p.ElementType}`]) ?? p.ElementType, p.ElementName];
      const props: Props = { access: p.AccessType };
      if (p.XPathConstraint) props.xpath = p.XPathConstraint;
      edge("MODULE_ROLE", p.ModuleRoleName, "ACCESS", targetType, target, props);
    }

    // Extra properties on existing nodes; names that don't exist as a node are skipped.
    // If the name only exists as the endpoint of a relation (e.g. REST operations), `base` makes a node of it.
    const enrich = (types: string[], qn: string, props: Props, base?: { name: string; module: string }) => {
      const t = resolve(qn, types);
      if (t && base && !byKey.has(`${t}|${qn}`)) add({ type: t, qn, ...base, props: {} });
      const n = t && byKey.get(`${t}|${qn}`);
      if (n) Object.assign(n.props, props);
      return n ? t : undefined;
    };

    // Associations: type, owner and delete behavior; ASSOCIATE gets the side (FROM/TO).
    const sides = new Map<string, { from: string; to: string }>();
    for (const a of all(`SELECT * FROM associations`)) {
      sides.set(a.QualifiedName, { from: a.FromEntity, to: a.ToEntity });
      enrich(["ASSOCIATION"], a.QualifiedName, {
        associationType: a.AssociationType ?? "", owner: a.Owner ?? "", storageFormat: a.StorageFormat ?? "",
        fromEntity: a.FromEntity ?? "", toEntity: a.ToEntity ?? "",
        fromDeleteBehavior: a.FromDeleteBehavior ?? "", toDeleteBehavior: a.ToDeleteBehavior ?? "",
      });
    }
    for (const e of edges) {
      const s = e.kind === "associate" ? sides.get(e.source) : undefined;
      if (s) e.props.side = s.from === s.to ? "BOTH" : e.target === s.from ? "FROM" : e.target === s.to ? "TO" : "";
    }

    // Microflows, nanoflows and rules: signature and size.
    const params = new Map<string, string[]>();
    for (const p of all(`SELECT MicroflowId, Name, ParameterType FROM microflow_parameters ORDER BY MicroflowId, Ordinal`)) {
      if (!params.has(p.MicroflowId)) params.set(p.MicroflowId, []);
      params.get(p.MicroflowId)!.push(`${p.Name}: ${p.ParameterType}`);
    }
    const returnTypes = new Map<string, string>();
    for (const m of all(`SELECT * FROM microflows`)) {
      returnTypes.set(m.QualifiedName, m.ReturnType ?? "");
      enrich([m.MicroflowType], m.QualifiedName, {
        returnType: m.ReturnType ?? "", parameters: params.get(m.Id) ?? [], activityCount: m.ActivityCount ?? 0,
        complexity: m.Complexity ?? 0, applyEntityAccess: m.ApplyEntityAccess === 1,
      });
    }

    // Entities. An external entity is also in objects as a separate EXTERNAL_ENTITY; the relations point to
    // the ENTITY, so the OData details go there and the separate duplicate is dropped.
    const generalizations = new Map<string, string>();
    for (const e of all(`SELECT * FROM entities`)) {
      if (e.Generalization) generalizations.set(e.QualifiedName, e.Generalization);
      enrich(["ENTITY"], e.QualifiedName, {
        entityType: e.EntityType ?? "", hasEventHandlers: e.HasEventHandlers === 1, isExternal: e.IsExternal === 1,
        externalService: e.ExternalService ?? "",
      });
    }
    for (const x of all(`SELECT * FROM external_entities`)) {
      if (!enrich(["ENTITY"], x.QualifiedName, {
        entitySet: x.EntitySet ?? "", remoteName: x.RemoteName ?? "", countable: x.Countable === 1,
        creatable: x.Creatable === 1, deletable: x.Deletable === 1, updatable: x.Updatable === 1,
      })) continue;
      byKey.delete(`EXTERNAL_ENTITY|${x.QualifiedName}`);
      const svc = resolve(x.ServiceName, ["CONSUMED_ODATA_SERVICE", "ODATA_CLIENT"]);
      if (svc) edge("ENTITY", x.QualifiedName, "FROM_SERVICE", svc, x.ServiceName);
    }
    for (const c of all(`SELECT * FROM contract_entities`)) {
      const qn = `${c.ServiceQualifiedName}.${c.EntityName}`;
      if (!enrich(["CONTRACT_ENTITY"], qn, { entitySet: c.EntitySetName ?? "", keyProperties: c.KeyProperties ?? "" })) continue;
      const svc = resolve(c.ServiceQualifiedName, ["CONSUMED_ODATA_SERVICE", "ODATA_CLIENT"]);
      if (svc) edge("CONTRACT_ENTITY", qn, "IN", svc, c.ServiceQualifiedName);
      if (c.UsedByExternalEntity && resolve(c.UsedByExternalEntity, ["ENTITY"]))
        edge("CONTRACT_ENTITY", qn, "USED_BY", "ENTITY", c.UsedByExternalEntity);
    }
    for (const s of all(`SELECT * FROM consumed_odata_services`)) {
      enrich(["CONSUMED_ODATA_SERVICE", "ODATA_CLIENT"], s.QualifiedName, {
        version: s.Version ?? "", odataVersion: s.ODataVersion ?? "", metadataUrl: s.MetadataUrl ?? "",
      });
    }
    for (const s of all(`SELECT * FROM published_odata_services`)) {
      enrich(["PUBLISHED_ODATA_SERVICE", "ODATA_SERVICE"], s.QualifiedName, {
        path: s.Path ?? "", version: s.Version ?? "", odataVersion: s.ODataVersion ?? "",
        authenticationTypes: s.AuthenticationTypes ?? "",
      });
    }

    // REST. matchKey is the path without host and query, with {parameters} as {} and in lower case; sync.ts uses
    // it to link a consumed operation to a published operation in another app.
    const matchKey = (path: string) =>
      path.replace(/^[a-z]+:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\{[^}]*\}/g, "{}").replace(/\/+$/, "").toLowerCase();
    const restPaths = new Map<string, string>();
    for (const s of all(`SELECT * FROM published_rest_services`)) {
      restPaths.set(s.QualifiedName, s.Path ?? "");
      enrich(["PUBLISHED_REST_SERVICE"], s.QualifiedName, {
        path: s.Path ?? "", version: s.Version ?? "", serviceName: s.ServiceName ?? "",
        authenticationTypes: s.AuthenticationTypes ?? "",
      });
    }
    for (const o of all(`SELECT * FROM published_rest_operations`)) {
      const qn = [o.ServiceQualifiedName, o.ResourceName, o.HttpMethod, o.Path].filter(Boolean).join(" ");
      const fullPath = [restPaths.get(o.ServiceQualifiedName), o.ResourceName, o.Path].filter(Boolean).join("/");
      const props = {
        httpMethod: (o.HttpMethod ?? "").toUpperCase(), resource: o.ResourceName ?? "", path: o.Path ?? "", fullPath,
        matchKey: matchKey(`/${fullPath}`), deprecated: o.Deprecated === 1,
      };
      const base = { name: `${props.httpMethod} /${fullPath}`, module: o.ModuleName ?? "" };
      if (enrich(["PUBLISHED_REST_OPERATION"], qn, props, base) && resolve(o.ServiceQualifiedName, ["PUBLISHED_REST_SERVICE"]))
        edge("PUBLISHED_REST_SERVICE", o.ServiceQualifiedName, "HAS_OPERATION", "PUBLISHED_REST_OPERATION", qn);
    }
    for (const s of all(`SELECT * FROM consumed_rest_services`)) {
      enrich(["CONSUMED_REST_SERVICE", "REST_CLIENT"], s.QualifiedName, {
        baseUrl: s.BaseUrl ?? "", baseUrlConstant: s.BaseUrlConstant ?? "", authScheme: s.AuthScheme ?? "",
      });
    }
    for (const o of all(`SELECT * FROM consumed_rest_operations`)) {
      const qn = `${o.ServiceQualifiedName}.${o.Name}`;
      const props = { httpMethod: (o.HttpMethod ?? "").toUpperCase(), path: o.Path ?? "", matchKey: matchKey(o.Path ?? "") };
      const svc = resolve(o.ServiceQualifiedName, ["CONSUMED_REST_SERVICE", "REST_CLIENT"]);
      if (enrich(["REST_OPERATION"], qn, props, { name: o.Name ?? "", module: o.ModuleName ?? "" }) && svc) edge(svc, o.ServiceQualifiedName, "HAS_OPERATION", "REST_OPERATION", qn);
    }

    // Scheduled events and task queues.
    for (const s of all(`SELECT * FROM scheduled_events`)) {
      enrich(["SCHEDULED_EVENT"], s.QualifiedName, {
        enabled: s.Enabled === 1, repeat: s.Repeat ?? "", intervalSeconds: s.IntervalSeconds ?? 0,
        onOverlap: s.OnOverlap ?? "", timeZone: s.TimeZone ?? "",
      });
    }
    for (const q of all(`SELECT * FROM task_queues`)) {
      enrich(["TASK_QUEUE", "QUEUE"], q.QualifiedName, { parallelism: q.Parallelism ?? 0, clusterWide: q.ClusterWide === 1 });
    }

    // Constants: deliberately without values (those can contain passwords and API keys).
    const configs = new Map<string, string[]>();
    for (const v of all(`SELECT ConstantName, ConfigurationName FROM constant_values ORDER BY ConfigurationName`)) {
      if (!configs.has(v.ConstantName)) configs.set(v.ConstantName, []);
      configs.get(v.ConstantName)!.push(v.ConfigurationName);
    }
    for (const c of all(`SELECT * FROM constants`)) {
      enrich(["CONSTANT"], c.QualifiedName, {
        dataType: c.DataType ?? "", exposedToClient: c.ExposedToClient === 1,
        hasDefaultValue: (c.DefaultValue ?? "") !== "", configurations: configs.get(c.QualifiedName) ?? [],
      });
    }

    // Widgets bound to an attribute (only classic input widgets fill AttributeRef).
    for (const w of all(`SELECT * FROM widgets WHERE AttributeRef <> ''`)) {
      const container = resolve(w.ContainerQualifiedName, [w.ContainerType, "PAGE", "SNIPPET", "LAYOUT"]);
      if (!container || !resolve(w.AttributeRef, ["ATTRIBUTE"])) continue;
      edge(container, w.ContainerQualifiedName, "BINDS", "ATTRIBUTE", w.AttributeRef, {
        widget: w.Name ?? "", widgetType: (w.WidgetType ?? "").replace(/^Forms\$/, ""), caption: w.Caption ?? "",
      });
    }

    // Names in an expression (associations, attributes, entities, enumeration values, module roles) as USES.
    // Variables ($x, $x.Attr) and bare attribute names without a module can't be resolved and are dropped.
    const uses = (type: string, qn: string, expression: string,
      prefer = ["ASSOCIATION", "ATTRIBUTE", "ENTITY", "ENUMERATION_VALUE", "ENUMERATION", "MODULE_ROLE", "RULE"]) => {
      for (const [ref] of expression.matchAll(/(?<![$\w.])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+/g)) {
        const t = resolve(ref, prefer);
        if (t) edge(type, qn, "USES", t, ref);
      }
    };

    // Decisions in microflows, nanoflows and rules, with what happens per branch of the flow.
    readDecisions(all, byKey, add, edge, resolve, uses);

    // XPaths, values, variables and list operations in flows (from DESCRIBE).
    readFlowDetails(parseFlows(describeOutput), all, byKey, add, edge, resolve, uses, { xpaths, returnTypes, generalizations, sides });

    // The MDL of each described document as a property, for the describe tool and searching in it.
    for (const d of splitDocuments(describeOutput)) {
      const node = byKey.get(`${d.type}|${d.qn}`);
      if (node) node.props.mdl = d.mdl;
    }

    // Visibility and editability of widgets (from DESCRIBE, because the catalog doesn't have them).
    for (const c of parseConditions(describeOutput)) {
      const docType = resolve(c.document, [c.documentType, "PAGE", "SNIPPET", "LAYOUT"]);
      if (!docType) continue;
      const qn = `${c.document}#${c.widget}#${c.kind}`;
      const roles = c.expression.match(/^roles\s*\(([\s\S]*)\)$/)?.[1].split(",").map((r) => r.trim()).filter(Boolean);
      add({
        type: "CONDITION", qn, name: c.widget, module: c.document.split(".")[0],
        excluded: byKey.get(`${docType}|${c.document}`)?.excluded ?? false,
        props: { kind: c.kind, expression: c.expression, widget: c.widget, widgetType: c.widgetType, document: c.document, ...(roles ? { roles } : {}) },
      });
      edge(docType, c.document, "HAS_CONDITION", "CONDITION", qn);
      uses("CONDITION", qn, c.expression);
    }

    const meta = Object.fromEntries(all(`SELECT Key, Value FROM catalog_meta`).map((m) => [m.Key, m.Value]));
    return { nodes: [...byKey.values()], edges, meta };
  } finally {
    db.close();
  }
}

/** Pages, snippets and layouts from the catalog, to fetch their visibility conditions with DESCRIBE. */
export function uiDocuments(file: string): { type: "PAGE" | "SNIPPET" | "LAYOUT"; qn: string }[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const q = (table: string, type: "PAGE" | "SNIPPET" | "LAYOUT") =>
      (db.prepare(`SELECT QualifiedName AS qn FROM ${table}`).all() as { qn: string }[]).map((r) => ({ type, qn: r.qn }));
    return [...q("pages", "PAGE"), ...q("snippets", "SNIPPET"), ...q("layouts", "LAYOUT")];
  } finally {
    db.close();
  }
}

/** Microflows, nanoflows and rules from the catalog, to fetch their details with DESCRIBE. */
export function flowDocuments(file: string): { type: string; qn: string }[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT MicroflowType AS type, QualifiedName AS qn FROM microflows`).all() as { type: string; qn: string }[];
  } finally {
    db.close();
  }
}

type Activity = {
  Id: string; ActivityType: string; ActionType: string; Caption: string; ConditionExpression: string; ConditionRule: string;
  EntityRef: string; ActionRef: string; MicroflowQualifiedName: string; ModuleName: string; ParentLoopId: string;
};
const SPLITS = new Set(["ExclusiveSplit", "InheritanceSplit"]);
const VERBS: Record<string, string> = {
  CreateObjectAction: "CREATE", ChangeObjectAction: "CHANGE", CommitObjectsAction: "COMMIT", DeleteObjectAction: "DELETE",
  RetrieveAction: "RETRIEVE", RollbackObjectAction: "ROLLBACK", MicroflowCallAction: "CALL", JavaActionCallAction: "CALL",
  JavaScriptActionCallAction: "CALL", NanoflowCallAction: "CALL", ShowPageAction: "SHOW_PAGE", LogMessageAction: "LOG",
  ShowMessageAction: "SHOW_MESSAGE", CreateVariableAction: "CREATE_VARIABLE", ChangeVariableAction: "CHANGE_VARIABLE",
};

/**
 * Decisions (exclusive and inheritance splits) as :Decision nodes. Per activity we determine which branches
 * (decision + outcome) lie on all paths leading to it; so after a merge, branches drop out. An activity in a
 * loop without an incoming flow (the first in the loop) inherits the branches of the loop.
 */
function readDecisions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- catalog rows are untyped SQLite rows
  all: (sql: string) => any[],
  byKey: Map<string, Node>,
  add: (n: Omit<Node, "excluded" | "description"> & Partial<Node>) => void,
  edge: (sourceType: string, source: string, kind: string, targetType: string, target: string, props?: Props) => void,
  resolve: (qn: string, prefer: string[]) => string | undefined,
  uses: (type: string, qn: string, expression: string) => void,
) {
  const acts = all(`
    SELECT Id, ActivityType, ActionType, Caption, ConditionExpression, ConditionRule, EntityRef, ActionRef,
           MicroflowQualifiedName, ModuleName, ParentLoopId
    FROM activities WHERE ActivityType NOT IN ('Annotation') ORDER BY MicroflowQualifiedName, Sequence`) as Activity[];
  const flows = all(`
    SELECT MicroflowQualifiedName AS mf, OriginId AS origin, DestinationId AS dest, IFNULL(CaseValue, '') AS caseValue
    FROM flows WHERE FlowType = 'SequenceFlow'`) as { mf: string; origin: string; dest: string; caseValue: string }[];
  const flowsOf = new Map<string, typeof flows>();
  for (const f of flows) (flowsOf.get(f.mf) ?? flowsOf.set(f.mf, []).get(f.mf)!).push(f);
  const actsOf = new Map<string, Activity[]>();
  for (const a of acts) (actsOf.get(a.MicroflowQualifiedName) ?? actsOf.set(a.MicroflowQualifiedName, []).get(a.MicroflowQualifiedName)!).push(a);

  for (const [mf, list] of actsOf) {
    const splits = new Map(list.filter((a) => SPLITS.has(a.ActivityType)).map((a) => [a.Id, a]));
    if (!splits.size) continue;
    const docType = resolve(mf, ["MICROFLOW", "NANOFLOW", "RULE"]);
    if (!docType) continue;
    const excluded = byKey.get(`${docType}|${mf}`)?.excluded ?? false;

    const incoming = new Map<string, { origin: string; caseValue: string }[]>();
    const outcomes = new Map<string, string[]>(); // outcomes per decision, in order
    for (const f of flowsOf.get(mf) ?? []) {
      (incoming.get(f.dest) ?? incoming.set(f.dest, []).get(f.dest)!).push(f);
      if (splits.has(f.origin) && f.caseValue && !outcomes.get(f.origin)?.includes(f.caseValue))
        (outcomes.get(f.origin) ?? outcomes.set(f.origin, []).get(f.origin)!).push(f.caseValue);
    }

    // Branches per activity, as keys "decisionId\0outcome". Sets only get smaller, so this terminates.
    const branches = new Map<string, Set<string>>();
    for (let changed = true, round = 0; changed && round < 200; round++) {
      changed = false;
      for (const a of list) {
        const ins = incoming.get(a.Id) ?? [];
        let b: Set<string> | undefined;
        if (a.ActivityType === "StartEvent") b = new Set();
        else if (!ins.length) b = a.ParentLoopId ? branches.get(a.ParentLoopId) : new Set();
        else
          for (const f of ins) {
            const from = branches.get(f.origin);
            if (!from) continue;
            const via = new Set(from);
            if (splits.has(f.origin) && f.caseValue) via.add(`${f.origin}\0${f.caseValue}`);
            b = b ? new Set([...b].filter((k) => via.has(k))) : via;
          }
        if (!b) continue;
        const old = branches.get(a.Id);
        if (!old || old.size !== b.size || [...b].some((k) => !old.has(k))) {
          branches.set(a.Id, b);
          changed = true;
        }
      }
    }

    // What happens per branch, readable ("false: COMMIT; CREATE Warehouse.OccupiedLocation").
    const describe = (a: Activity) => {
      const target = a.EntityRef || a.ActionRef;
      if (a.ActivityType === "ActionActivity") return [VERBS[a.ActionType] ?? a.ActionType.replace(/Action$/, ""), target].filter(Boolean).join(" ");
      if (SPLITS.has(a.ActivityType)) return `decision '${a.Caption || a.ConditionExpression.trim()}'`;
      return { LoopedActivity: "loop", EndEvent: "end", ErrorEvent: "error", BreakEvent: "break", ContinueEvent: "continue" }[a.ActivityType];
    };
    const inBranch = new Map<string, string[]>();
    for (const a of list) {
      const text = describe(a);
      for (const k of branches.get(a.Id) ?? []) {
        if (text) (inBranch.get(k) ?? inBranch.set(k, []).get(k)!).push(text);
        const [split, caseValue] = k.split("\0");
        const target = a.ActivityType === "ActionActivity" ? a.EntityRef || a.ActionRef : "";
        const t = target && resolve(target, ["ENTITY", "MICROFLOW", "NANOFLOW", "RULE", "JAVA_ACTION", "JAVASCRIPT_ACTION", "PAGE", "REST_OPERATION", "IMPORT_MAPPING", "EXPORT_MAPPING"]);
        if (t) edge("DECISION", split, "GUARDS", t, target, { case: caseValue, action: VERBS[a.ActionType] ?? a.ActionType.replace(/Action$/, "") });
      }
    }

    for (const s of splits.values()) {
      const expression = s.ConditionExpression.trim();
      add({
        type: "DECISION", qn: s.Id, name: s.Caption || expression, module: s.ModuleName ?? "", excluded,
        props: {
          kind: s.ActivityType === "InheritanceSplit" ? "INHERITANCE" : s.ConditionRule ? "RULE" : "EXPRESSION",
          expression, rule: s.ConditionRule ?? "", caption: s.Caption ?? "", document: mf,
          cases: (outcomes.get(s.Id) ?? []).map((c) => `${c}: ${(inBranch.get(`${s.Id}\0${c}`) ?? []).join("; ") || "(nothing)"}`),
        },
      });
      edge(docType, mf, "HAS_DECISION", "DECISION", s.Id);
      uses("DECISION", s.Id, `${expression} ${s.ConditionRule ?? ""}`);
    }
  }
}

export type WidgetCondition = {
  document: string; documentType: string; widget: string; widgetType: string; kind: "VISIBILITY" | "EDITABILITY"; expression: string;
};

/**
 * Extracts Visible and Editable conditions from the MDL of `DESCRIBE PAGE/SNIPPET/LAYOUT`. A widget appears as
 * `type name (Property: value, …)`, over one or more lines; fixed values (Editable: Never/true, …) are skipped.
 */
export function parseConditions(mdl: string): WidgetCondition[] {
  const out: WidgetCondition[] = [];
  const seen = new Map<string, number>();
  let document = "", documentType = "";
  const lines = mdl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(/^create (?:or modify )?(\w+) ([\w.]+)/i);
    if (header) {
      // Other documents (microflows) are in the same output; skip their contents.
      [documentType, document] = /^(page|snippet|layout)$/i.test(header[1]) ? [header[1].toUpperCase(), header[2]] : ["", ""];
      continue;
    }
    // Widgets have a name; rows and columns of a layout grid don't (`row (Visible: …)`).
    const decl = document && (lines[i].match(/^\s*([a-z][a-z0-9_]*)\s+([A-Za-z_]\w*)\s*\(/) ?? lines[i].match(/^\s*(row|column)()\s*\(/));
    if (!decl) continue;
    const props = parenthesized(lines, i, lines[i].indexOf("(", decl[0].length - 1));
    for (const entry of splitTopLevel(props)) {
      const m = entry.match(/^\s*(Visible|Editable)\s*:\s*([\s\S]*?)\s*$/);
      if (!m || /^(Never|Always|Default|Inherited|true|false)$/i.test(m[2])) continue;
      const kind = m[1] === "Visible" ? "VISIBILITY" : "EDITABILITY";
      // A name can occur more than once in a document (and a row has none); then we number them.
      const key = `${document}#${decl[2] || decl[1]}#${kind}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      const widget = (decl[2] || decl[1]) + (n > 1 || !decl[2] ? `#${n}` : "");
      out.push({ document, documentType, widget, widgetType: decl[1], kind, expression: m[2] });
    }
  }
  return out;
}

// Layout of a flow in Studio Pro; says nothing about what the flow does.
const LAYOUT_LINE = /^\s*@(?:position|curve|anchor|merge|start)\(/;
// Separators between documents: `/` after a flow (older mxcli), `mdl 1;` before each document (mxcli 0.33).
const SEPARATOR_LINE = /^(?:\/|mdl \d+;)$/;
// Layouts have no MDL: mxcli only writes a comment for them.
const DOCUMENT_HEADER = /^create (?:or modify )?(microflow|nanoflow|rule|page|snippet) ([\w.]+)/i;
// What mxcli writes directly above a header and belongs to that document: its description and @excluded.
const DOCUMENT_PREAMBLE = /^(?:\/\*\*?|\s\*|\s?\*\/|@excluded\b)/;

/**
 * The MDL per document in the output of DESCRIBE, without layout lines: from the description above its
 * `create … ` header up to the next document. Separator lines between documents are left out.
 */
export function splitDocuments(mdl: string): { type: string; qn: string; mdl: string }[] {
  const lines = mdl.split(/\r?\n/);
  const starts: { line: number; type: string; qn: string }[] = [];
  lines.forEach((l, i) => {
    const h = l.match(DOCUMENT_HEADER);
    if (!h) return;
    let line = i;
    while (line > 0 && DOCUMENT_PREAMBLE.test(lines[line - 1])) line--;
    starts.push({ line, type: h[1].toUpperCase(), qn: h[2] });
  });
  return starts.map((s, i) => {
    const body = lines.slice(s.line, starts[i + 1]?.line ?? lines.length).filter((l) => !LAYOUT_LINE.test(l) && !SEPARATOR_LINE.test(l));
    // mxcli prints "Connected to: …" once per batch; it is no part of a document.
    while (body.length && (!body.at(-1)!.trim() || body.at(-1)!.startsWith("Connected to:"))) body.pop();
    return { type: s.type, qn: s.qn, mdl: body.join("\n") };
  });
}

/** Text between the parenthesis at lines[i][start] and its matching closing parenthesis, possibly over several lines. */
function parenthesized(lines: string[], i: number, start: number): string {
  let depth = 0, quote = false, out = "";
  for (let l = i; l < lines.length; l++) {
    const line = lines[l];
    for (let c = l === i ? start : 0; c < line.length; c++) {
      const ch = line[c];
      if (quote) quote = ch !== "'";
      else if (ch === "'") quote = true;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return out.slice(1);
      out += ch;
    }
    out += "\n";
  }
  return out.slice(1);
}

/** Splits on commas that are not inside parentheses, brackets or quotes. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = false, cur = "";
  for (const ch of s) {
    if (quote) quote = ch !== "'";
    else if (ch === "'") quote = true;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

export type ParsedFlow = {
  type: string; qn: string; params: { name: string; type: string }[]; statements: { position: string; text: string }[];
};

// Statements we read from a flow; others (if, call, commit, …) are only skipped.
const FLOW_STATEMENT = /^(?:declare|set|change|retrieve|add|remove|clear)\s|^\$\w+\s*=\s/;

/**
 * Statements of microflows, nanoflows and rules from the MDL of `DESCRIBE MICROFLOW/NANOFLOW/RULE`, with the
 * position of their activity (`@position(x, y)` above the statement). A statement runs until the `;` outside
 * quotes and parentheses, possibly over several lines; `loop $x in $list` has no `;` and is taken as one line.
 */
export function parseFlows(mdl: string): ParsedFlow[] {
  const out: ParsedFlow[] = [];
  let flow: ParsedFlow | undefined, inBody = false, position = "", pending = "";
  let buf: string[] | undefined, depth = 0, quote = false, comment = false;
  for (const line of mdl.split(/\r?\n/)) {
    // Comments (`/** description */` above a document, `-- WARNING …` from mxcli) are skipped: an apostrophe in
    // them (e.g. "pagina's") would otherwise open a string that never closes and lose every flow after it.
    if (comment) {
      comment = !line.includes("*/");
      continue;
    }
    const atStart = depth === 0 && !quote && !buf;
    if (atStart) {
      const text = line.trim();
      if (text.startsWith("--")) continue;
      if (text.startsWith("/*")) {
        comment = !text.includes("*/", 2);
        continue;
      }
    }
    // Scan the line; `end` is where a top-level `;` ends the statement being read.
    let end = -1;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (quote) quote = ch !== "'";
      else if (ch === "'") quote = true;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === ";" && depth === 0 && end < 0) end = c;
    }
    if (atStart) {
      const header = line.match(/^create (?:or modify )?(\w+) ([\w.]+)/i);
      if (header) {
        flow = /^(microflow|nanoflow|rule)$/i.test(header[1])
          ? { type: header[1].toUpperCase(), qn: header[2], params: [], statements: [] }
          : undefined;
        if (flow) out.push(flow);
        inBody = false;
        continue;
      }
    }
    if (!flow) continue;
    if (!inBody) {
      const param = line.match(/^\s*\$(\w+):\s*(.+?),?\s*$/);
      if (param) flow.params.push({ name: param[1], type: param[2] });
      else if (line.trim() === "begin") inBody = true;
      continue;
    }
    if (atStart) {
      const text = line.trim();
      if (/^end;$/.test(line)) {
        inBody = false;
        continue;
      }
      if (text.startsWith("@")) {
        const pos = text.match(/^@position\((-?\d+),\s*(-?\d+)\)/);
        if (pos) position = `${pos[1]},${pos[2]}`;
        continue;
      }
      pending = position;
      position = "";
      if (/^loop \$\w+ in \$\w+/.test(text)) flow.statements.push({ position: pending, text });
      else if (FLOW_STATEMENT.test(text)) buf = [];
      else continue;
    }
    if (!buf) continue;
    buf.push(end < 0 ? line : line.slice(0, end));
    if (end >= 0) {
      flow.statements.push({ position: pending, text: buf.join("\n").trim() });
      buf = undefined;
    }
  }
  return out;
}

const LIST_OPERATIONS = /^\$(\w+) = (count|sum|average|minimum|maximum|filter|find|sort|head|tail|union|intersect|subtract|contains|equals|range)\s+([\s\S]*)$/;
// List operations whose result is a list or object of the same entity as the input list.
const SAME_ENTITY = new Set(["filter", "find", "sort", "head", "tail", "union", "intersect", "subtract", "range"]);

/**
 * What the catalog doesn't record about flows, from their MDL (see parseFlows):
 * - XPaths of database retrieves that are not in the catalog (mxcli skips those inside loops), as XPath nodes;
 * - per CREATE/CHANGE the value per attribute or association: (Flow)-[:SETS {action, variable, operator, value}]->(Attribute|Association);
 *   for a bare attribute name the entity comes from the type of the variable, which we follow through the flow;
 * - declare/set of variables as Variable nodes and list actions as ListOperation nodes, with their expression.
 * A node gets the id of its activity in the catalog (matched on flow and position), otherwise flow#n.
 */
function readFlowDetails(
  flows: ParsedFlow[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- catalog rows are untyped SQLite rows
  all: (sql: string) => any[],
  byKey: Map<string, Node>,
  add: (n: Omit<Node, "excluded" | "description"> & Partial<Node>) => void,
  edge: (sourceType: string, source: string, kind: string, targetType: string, target: string, props?: Props) => void,
  resolve: (qn: string, prefer: string[]) => string | undefined,
  uses: (type: string, qn: string, expression: string, prefer?: string[]) => void,
  info: {
    xpaths: { components: Set<string>; expressions: Set<string> }; returnTypes: Map<string, string>;
    generalizations: Map<string, string>; sides: Map<string, { from: string; to: string }>;
  },
) {
  const ids = new Map<string, string>();
  for (const a of all(`SELECT Id, MicroflowQualifiedName AS mf, X, Y FROM activities WHERE ActivityType <> 'Annotation'`)) {
    const key = `${a.mf}|${a.X},${a.Y}`;
    if (!ids.has(key)) ids.set(key, a.Id);
  }
  const entity = (type: string | undefined) => {
    const e = type?.replace(/^(?:List of\s+|Object:|List:)/, "").trim();
    return e && resolve(e, ["ENTITY"]) ? e : undefined;
  };
  // The entity at the other end of an association, seen from (a specialization of) `from`.
  const across = (from: string | undefined, assoc: string) => {
    const s = info.sides.get(assoc);
    if (!s) return undefined;
    if (s.from === s.to) return s.from;
    for (let e = from; e; e = info.generalizations.get(e)) {
      if (e === s.from) return s.to;
      if (e === s.to) return s.from;
    }
  };
  // An attribute (bare name, also inherited) or association of an entity. MDL sometimes leaves out the module
  // of an association in the module of the entity; then we look there.
  const member = (ent: string | undefined, name: string): [string, string] | undefined => {
    if (name.includes(".")) {
      const t = resolve(name, ["ASSOCIATION", "ATTRIBUTE"]);
      return t ? [t, name] : undefined;
    }
    for (let e = ent; e; e = info.generalizations.get(e)) {
      if (resolve(`${e}.${name}`, ["ATTRIBUTE"])) return ["ATTRIBUTE", `${e}.${name}`];
      const assoc = `${e.split(".")[0]}.${name}`;
      if (resolve(assoc, ["ASSOCIATION"])) return ["ASSOCIATION", assoc];
    }
  };

  for (const f of flows) {
    const docType = resolve(f.qn, ["MICROFLOW", "NANOFLOW", "RULE"]);
    if (!docType) continue;
    const excluded = byKey.get(`${docType}|${f.qn}`)?.excluded ?? false;
    const flowModule = f.qn.split(".")[0];
    const types = new Map<string, string | undefined>(); // variable -> entity
    const declared = new Map<string, string>(); // variable -> data type of declare
    for (const p of f.params) types.set(p.name, entity(p.type));

    const variable = (id: string, action: string, name: string, expression: string) => {
      add({
        type: "VARIABLE", qn: id, name: `$${name}`, module: flowModule, excluded,
        props: { action, variable: `$${name}`, dataType: declared.get(name) ?? "", expression, document: f.qn },
      });
      edge(docType, f.qn, "HAS_VARIABLE", "VARIABLE", id);
      uses("VARIABLE", id, expression);
    };
    const listOperation = (id: string, operation: string, variable: string, list: string, expression: string, ent?: string) => {
      add({
        type: "LIST_OPERATION", qn: id, name: `${operation} ${list || variable}`.trim(), module: flowModule, excluded,
        props: { operation, variable, list, expression, document: f.qn },
      });
      edge(docType, f.qn, "HAS_LIST_OPERATION", "LIST_OPERATION", id);
      if (ent) edge("LIST_OPERATION", id, "ON", "ENTITY", ent);
      uses("LIST_OPERATION", id, expression);
      // `by Attribute` (filter, find, sort, sum, …) is an attribute of the list's entity.
      const by = expression.match(/\bby\s+"?(\w+)"?/)?.[1];
      const m = by && member(ent, by);
      if (m) edge("LIST_OPERATION", id, "USES", m[0], m[1]);
    };

    f.statements.forEach((s, i) => {
      const id = ids.get(`${f.qn}|${s.position}`) ?? `${f.qn}#${i + 1}`;
      const t = s.text;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^retrieve \$(\w+) from \$(\w+)\/([\w.]+)\s*$/))) {
        types.set(m[1], across(types.get(m[2]), m[3]));
      } else if ((m = t.match(/^retrieve \$(\w+) from ([\w.]+)([\s\S]*)$/))) {
        types.set(m[1], m[2]);
        // Clauses each start on their own line: where …, sort by …, limit …, offset …, first.
        const where = m[3].split(/\n\s*(?=(?:where|sort by|limit|offset|first)\b)/).find((c) => c.startsWith("where"))?.slice(5).trim();
        if (!where) return;
        const expression = where.startsWith("[") ? where : `[${where}]`;
        if (info.xpaths.components.has(id) || info.xpaths.expressions.has(`${f.qn}|${expression.replace(/\s+/g, "")}`)) return;
        add({
          type: "XPATH", qn: id, name: "", module: flowModule, excluded,
          props: { expression, usage: "RETRIEVE", component: "RETRIEVE_ACTION", widget: "", parameterized: expression.includes("$"), document: f.qn },
        });
        edge(docType, f.qn, "HAS_XPATH", "XPATH", id);
        if (resolve(m[2], ["ENTITY"])) edge("XPATH", id, "ON", "ENTITY", m[2]);
        uses("XPATH", id, expression, ["ASSOCIATION", "ENTITY"]);
      } else if ((m = t.match(/^\$(\w+) = create list of ([\w.]+)\s*$/))) {
        types.set(m[1], entity(m[2]));
        listOperation(id, "CREATE_LIST", `$${m[1]}`, "", "", entity(m[2]));
      } else if ((m = t.match(/^(?:\$(\w+) = create ([A-Za-z_]\w*\.\w+)|change \$(\w+))/))) {
        const [action, variable, ent] = m[1] ? ["CREATE", m[1], entity(m[2])] : ["CHANGE", m[3], types.get(m[3])];
        if (m[1]) types.set(variable, ent);
        // mxcli leaves out CHANGE when the object comes from a loop, an association or a call; duplicates of the
        // catalog's own relation are removed when writing the graph.
        else if (ent) edge(docType, f.qn, "change", "ENTITY", ent);
        const rest = t.slice(m[0].length).trim();
        if (!rest.startsWith("(")) return;
        for (const part of splitTopLevel(parenthesized([rest], 0, 0))) {
          const a = part.match(/^\s*([\w.]+)\s*(\+=|-=|=)\s*([\s\S]*?)\s*$/);
          const target = a && member(ent, a[1]);
          if (target) edge(docType, f.qn, "SETS", target[0], target[1], { action, variable: `$${variable}`, operator: a[2], value: a[3] });
        }
      } else if ((m = t.match(/^declare \$(\w+)\s+([^=]+?)(?:\s*=\s*([\s\S]*))?$/))) {
        types.set(m[1], entity(m[2]));
        declared.set(m[1], m[2].trim());
        variable(id, "DECLARE", m[1], m[3] ?? "");
      } else if ((m = t.match(/^set \$(\w+)\s*=\s*([\s\S]*)$/))) {
        variable(id, "SET", m[1], m[2]);
      } else if ((m = t.match(/^\$(\w+) = call (?:microflow|nanoflow) ([\w.]+)/))) {
        types.set(m[1], entity(info.returnTypes.get(m[2])));
      } else if ((m = t.match(/^loop \$(\w+) in \$(\w+)/))) {
        types.set(m[1], types.get(m[2]));
      } else if ((m = t.match(LIST_OPERATIONS))) {
        const [, out, op, rest] = m;
        const list = (op === "contains" ? rest.match(/\bin \$(\w+)/) : op === "subtract" ? rest.match(/\bfrom \$(\w+)/) : rest.match(/^\$(\w+)/))?.[1] ?? "";
        const ent = types.get(list);
        if (SAME_ENTITY.has(op)) types.set(out, ent);
        listOperation(id, op.toUpperCase(), `$${out}`, list && `$${list}`, rest, ent);
      } else if ((m = t.match(/^(add|remove) ([\s\S]+?) (?:to|from) (\$(\w+)[\w./]*)$/))) {
        listOperation(id, m[1].toUpperCase(), "", m[3], m[2], m[3] === `$${m[4]}` ? types.get(m[4]) : undefined);
      } else if ((m = t.match(/^clear \$(\w+)$/))) {
        listOperation(id, "CLEAR", "", `$${m[1]}`, "", types.get(m[1]));
      }
    });
  }
}
