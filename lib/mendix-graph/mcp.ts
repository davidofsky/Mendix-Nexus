import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Log } from "./log";
import type { Driver } from "neo4j-driver";
import { z } from "zod";
import { addApp, checkApp } from "./apps";
import { marketplaceUsage } from "./marketplace";
import { BRANCH_PATTERN, startSync } from "./jobs";

// Given to the model when it connects (MCP `instructions`).
const instructions = `
This server holds dependency graphs of Mendix apps, per app and branch, built from the model with mxcli.
Use it to understand how an app works: what its entry points are, where which logic lives and which data is touched where.

## Graph model
- Every node has label :Mx and properties: app (app UUID), appName (name of the app), branch, type, qn (qualified name Module.Name), name, module, description, excluded.
- In addition, a label per type: :Microflow, :Nanoflow, :Rule, :Page, :Snippet, :Layout, :Entity, :Attribute, :Association, :Enumeration, :Constant, :JavaAction, :JavascriptAction, :ScheduledEvent, :Navigation, :ProjectSettings, :PublishedRestService, :PublishedRestOperation, :PublishedOdataService, :ConsumedOdataService, :ContractEntity, :RestOperation, :TaskQueue, :Widget, :EnumerationValue, :JsonStructure, :MessageDefinitionCollection, :ImportMapping, :ExportMapping, :XPath, :ModuleRole, :UserRole, :App, ...
- :Attribute (qn Module.Entity.Attribute) also has dataType, enumeration, length, required, unique, calculated, defaultValue.
- :App (one per app+branch, qn is the app UUID, name the appName) has revision (git commit of the synced state), commitDate, commitMessage, syncedAt and mendixVersion. Check here which state you are looking at. flowDetails is false when details (Decision, Condition, Variable, ListOperation, XPath in loops, SETS) could not be read for some documents; skippedDocuments lists their qn. Flows of Marketplace modules never have these details.
- :Microflow, :Nanoflow, :Rule, :Page and :Snippet have mdl: the document as MDL (mxcli DESCRIBE without layout lines). It can be large: read it with the describe tool, or search in it with Cypher (n.mdl CONTAINS '…'), but don't RETURN whole nodes. Layouts, flows of Marketplace modules and skippedDocuments have no mdl.
- :Microflow, :Nanoflow and :Rule also have returnType, parameters (list of 'Name: Type' in order, e.g. 'Order: Object:Sales.Order' or 'Force: Boolean'), activityCount, complexity and applyEntityAccess.
- :Entity also has entityType (PERSISTENT, NON_PERSISTENT or VIEW), hasEventHandlers, isExternal and externalService; an external (OData) entity additionally has entitySet, remoteName, countable, creatable, deletable and updatable.
- :Association also has associationType (Reference = one-to-many/one-to-one, ReferenceSet = many-to-many), owner (Default or Both), storageFormat, fromEntity, toEntity, fromDeleteBehavior and toDeleteBehavior. toDeleteBehavior is what happens when you delete an object of toEntity (fromDeleteBehavior likewise for fromEntity): DeleteMeAndReferences = the associated objects are deleted too, DeleteMeButKeepReferences = only the object itself, DeleteMeIfNoReferences = deleting is refused as long as there are associated objects.
- :ScheduledEvent also has enabled, repeat, intervalSeconds, onOverlap and timeZone; :TaskQueue has parallelism and clusterWide.
- :ConsumedOdataService (OData client) has version, odataVersion and metadataUrl; :PublishedOdataService has path, version, odataVersion and authenticationTypes.
- :PublishedRestService has path, version, serviceName and authenticationTypes; :PublishedRestOperation has httpMethod, resource, path and fullPath (e.g. rest/webservice/v1/ordermanagement/reservation); :RestOperation (consumed) has httpMethod and path, :ConsumedRestService baseUrl and baseUrlConstant.
- :Constant has dataType, exposedToClient, hasDefaultValue and configurations (configurations with their own value). The values themselves are deliberately left out.
- :XPath is one XPath expression, with expression (the text), usage (RETRIEVE, DATASOURCE or SECURITY), component (e.g. RETRIEVE_ACTION, WIDGET, ACCESS_RULE), widget, parameterized and document (qn of the document it is in). qn is a technical id; excluded follows the document.
- :Decision is one decision in a microflow, nanoflow or rule, with kind (EXPRESSION, RULE or INHERITANCE = split on object type), expression (the condition), rule (for kind RULE), caption, document and cases: per outcome what happens in that branch of the flow, e.g. ["true: (nothing)", "false: CREATE Warehouse.OccupiedLocation; COMMIT"]. A branch runs until the merge where the branches come together again; nested decisions appear as "decision '<caption>'", further "loop", "end" (return) and "error". Actions without a target (e.g. COMMIT, or CHANGE of a variable) appear without a name. qn is a technical id; excluded follows the document.
- :Variable is one declare or set of a variable in a microflow, nanoflow or rule, with action (DECLARE or SET), variable (e.g. '$IsValid'), dataType (type of the declare), expression (the value) and document.
- :ListOperation is one list action in a flow, with operation (CREATE_LIST, ADD, REMOVE, CLEAR, FILTER, FIND, SORT, HEAD, TAIL, UNION, INTERSECT, SUBTRACT, CONTAINS, EQUALS, RANGE, COUNT, SUM, AVERAGE, MINIMUM, MAXIMUM), variable (the result), list (the list it works on), expression (the rest, e.g. '$Lines by IsDeleted = false', '$Lines where $currentObject/Amount > 0' or the object added) and document.
  For :XPath, :Variable and :ListOperation inside flows, qn is the id of the activity (or 'flow#n' if it could not be matched); excluded follows the document.
- :Condition is a visibility or editability condition of a widget on a page, snippet or layout, with kind (VISIBILITY or EDITABILITY), expression (e.g. "$currentObject/Warehouse.OccupiedLocation_StockPosition != empty", "IsDeleted in (false)" for an attribute of the context object, or "roles (Module.Role)"), roles (list, for a condition on module roles), widget (name; a row of a layout grid is called e.g. row#1), widgetType and document. qn is document#widget#kind.
- Always filter on app (or appName) and branch as soon as there is more than one in the graph.
- excluded = true: the document is 'excluded from project' in Studio Pro and does not run. search and neighbors hide those by default; in cypher, filter yourself with WHERE NOT n.excluded.
- Nodes that only occur as the target of a relation (e.g. System.User) have no name/module/description.

## Relations (direction: source -> target)
- Logic: (Microflow|Nanoflow|Rule)-[:CALL]->(Microflow|Nanoflow|Rule|JavaAction|RestOperation); (Microflow|Nanoflow)-[:SHOW_PAGE]->(Page); (Microflow)-[:MAPPING_CALL]->(ImportMapping|ExportMapping); (Microflow)-[:ENQUEUE]->(TaskQueue) and (TaskQueue)-[:QUEUE]->(Microflow) (asynchronous via a task queue); (Microflow|Nanoflow|Rule)-[:SPLIT]->(Entity) (decision on object type, with inheritance)
- Data: (Microflow|Nanoflow|Rule)-[:RETRIEVE|CREATE|CHANGE|COMMIT|DELETE]->(Entity); RETRIEVE can also point to an Association (retrieve over an association)
- Members: (Microflow|Nanoflow|Page|Snippet)-[:MEMBER]->(Attribute|Association|Entity): the document uses this attribute or association (read or write: the difference is not recorded). On a page it is usually a widget that shows or edits the attribute.
- Values and types: (…)-[:VALUE]->(EnumerationValue) (uses an enumeration value, qn Module.Enum.Value); (Microflow|Nanoflow|Rule|Entity)-[:TYPE]->(Entity|Enumeration) (type of a variable or attribute)
- XPath in documents: (Microflow|Nanoflow|Page|Snippet|Entity)-[:XPATH]->(Attribute|Association|Entity|EnumerationValue): what occurs in the XPath expressions of that document, including attributes
- Signature: (Microflow|Nanoflow|Rule|Page|Snippet)-[:PARAMETER]->(Entity); (Microflow|Nanoflow)-[:RETURN]->(Entity)
- UI: (Page|Snippet|Layout)-[:ACTION]->(Microflow|Nanoflow) (buttons/events); (Page|Snippet)-[:DATASOURCE]->(Entity); (Page|Snippet|Layout)-[:SHOW_PAGE]->(Page); (Page|Snippet|Layout)-[:SNIPPET_CALL]->(Snippet); (Page)-[:LAYOUT]->(Layout); (Page|Snippet|Layout)-[:WIDGET]->(Widget) (uses a widget type, e.g. DATAGRID or COMBOBOX; qn is the type, not a model document); (Page|Snippet|Layout)-[:BINDS {widget, widgetType, caption}]->(Attribute) (input widget bound to this attribute, e.g. TextBox or DatePicker)
- Domain model: (Association)-[:ASSOCIATE {side}]->(Entity) (both sides; side is FROM, TO, or BOTH for an association to the same entity); (Entity)-[:GENERALIZE]->(Entity) (specialization -> generalization); (Entity)-[:CALCULATE]->(Microflow) (calculated attribute); (Entity)-[:EVENT]->(Microflow) (event handler: before/after create, commit, delete or rollback; which event is not recorded, the name often hints at it, like BCO_/ACO_); (Entity)-[:VALIDATE]->(RegularExpression)
- Integration: (ImportMapping|ExportMapping|MessageDefinitionCollection)-[:MAPPING]->(Entity); (ImportMapping|ExportMapping)-[:STRUCTURE]->(JsonStructure); (Entity)-[:FROM_SERVICE]->(ConsumedOdataService) (external entity from an OData client); (ContractEntity)-[:IN]->(ConsumedOdataService) and (ContractEntity)-[:USED_BY]->(Entity) (entity in the contract of the service, and the external entity that uses it); (PublishedRestService)-[:HAS_OPERATION]->(PublishedRestOperation); (ConsumedRestService)-[:HAS_OPERATION]->(RestOperation)
- Entry points: (ScheduledEvent)-[:SCHEDULE]->(Microflow); (Navigation)-[:HOME_PAGE|MENU_ITEM]->(Page|Microflow); (Navigation)-[:LOGIN_PAGE]->(Page); (PublishedRestOperation|PublishedOdataService)-[:PUBLISH]->(Microflow) (the microflow that handles a REST operation or OData action; qn of a REST operation is 'Module.Service METHOD path'); (ProjectSettings)-[:SETTINGS]->(Microflow) (qn of the source is e.g. AfterStartupMicroflow or BeforeShutdownMicroflow); (Constant)-[:BY_NAME]->(Microflow) (constant holding the name of a microflow that is called dynamically); (Navigation)-[:SYNC]->(Entity) (offline synchronization)
- Attributes: (Entity)-[:HAS_ATTRIBUTE]->(Attribute); (Attribute)-[:ENUMERATION]->(Enumeration)
- XPath expressions: (Microflow|Nanoflow|Page|Snippet|Entity)-[:HAS_XPATH]->(XPath); (XPath)-[:ON]->(Entity) (the entity being filtered); (XPath)-[:USES]->(Association|Entity) (used in the path). For an Entity it is the XPath of an access rule. Which attributes an expression uses, you see via [:XPATH] of the document or in expression.
- Decisions (control flow): (Microflow|Nanoflow|Rule)-[:HAS_DECISION]->(Decision); (Decision)-[:GUARDS {case, action}]->(Entity|Microflow|Nanoflow|Rule|JavaAction|Page|RestOperation|ImportMapping|ExportMapping): the action (CREATE, CHANGE, DELETE, RETRIEVE, CALL, SHOW_PAGE, …) only happens when the decision has outcome case (e.g. 'true', 'false', an enumeration value, or an entity for INHERITANCE). An action under nested decisions has a GUARDS from every decision above it. An action without GUARDS always runs (within that flow). (Decision)-[:USES]->(Association|Attribute|Entity|EnumerationValue|Rule): what occurs in the condition.
- Values set: (Microflow|Nanoflow|Rule)-[:SETS {action, variable, operator, value}]->(Attribute|Association): a CREATE or CHANGE action sets this member, action is CREATE or CHANGE, variable the object (e.g. '$Order'), operator '=' (or '+='/'-=' for adding to/removing from a reference set) and value the expression (e.g. '$Iterator/PlannedDate', 'empty', 'true'). Unlike MEMBER, SETS is a write.
- Variables and lists: (Microflow|Nanoflow|Rule)-[:HAS_VARIABLE]->(Variable); (Microflow|Nanoflow|Rule)-[:HAS_LIST_OPERATION]->(ListOperation); (ListOperation)-[:ON]->(Entity) (entity of the list, when known); (Variable|ListOperation)-[:USES]->(Association|Attribute|Entity|EnumerationValue|…): what occurs in the expression; for a ListOperation also the attribute of 'by Attribute'.
- Visibility: (Page|Snippet|Layout)-[:HAS_CONDITION]->(Condition); (Condition)-[:USES]->(Association|Attribute|Entity|EnumerationValue|ModuleRole): what occurs in the condition.
- Between apps (the only relations that go from one app to another):
  (ConsumedOdataService)-[:CONSUMES {matchedOn, consumedVersion, publishedVersion}]->(PublishedOdataService) in the providing app, matched on the path in the metadata URL. If consumedVersion and publishedVersion differ, the consumer uses a different version of the contract.
  (ContractEntity)-[:REMOTE {matchedOn: 'name'}]->(Entity) in the providing app: the entity behind the contract, matched on name (only when that name is unique there). That is an assumption: a service can publish an entity under a different name.
  (RestOperation)-[:CALLS_REMOTE]->(PublishedRestOperation) in the providing app, on method and path.
  A consumer points to the same branch at the provider if that is in the graph, otherwise to main.
- Security: (UserRole)-[:HAS_ROLE]->(ModuleRole); (ModuleRole)-[:ACCESS]->(Entity|Attribute|Association|Microflow|Nanoflow|Page|PublishedOdataService|…). ACCESS has property access (CREATE, READ, WRITE, DELETE, MEMBER_READ, MEMBER_WRITE, EXECUTE, VIEW, ACCESS) and for entities sometimes xpath (the XPath constraint of the access rule). A role can have several ACCESS relations to the same entity (one per right and constraint).
Which relations an app has exactly, you see with:
MATCH (a:Mx {app: $app, branch: $branch})-[r]->(b) RETURN type(r), a.type, b.type, count(*) ORDER BY count(*) DESC

## How to understand an app
1. Orientation: which apps and branches are there, and which state?
   MATCH (a:App) RETURN a.name AS appName, a.app, a.branch, a.revision, a.commitDate, a.syncedAt ORDER BY appName, a.branch
2. Overview per module: how many of each type, without excluded.
   MATCH (n:Mx {app: $app, branch: $branch}) WHERE NOT n.excluded AND n.module <> '' RETURN n.module, n.type, count(*) ORDER BY n.module, n.type
   Modules have no relations to their contents; group on the module property. Marketplace modules (e.g. Atlas_Core, CommunityCommons, Administration) are usually less interesting than the app's own modules.
3. Find entry points: everything that starts from outside the logic.
   MATCH (s:Mx {app: $app, branch: $branch})-[r:HOME_PAGE|MENU_ITEM|LOGIN_PAGE|SCHEDULE|PUBLISH|SETTINGS|QUEUE|BY_NAME]->(m) WHERE NOT m.excluded RETURN type(r), s.type, s.qn, m.qn
   Also: pages/snippets with [:ACTION] to microflows (buttons) and entities with [:EVENT] (runs on every create/commit/delete of that entity).
4. Follow a feature: start at an entry point and walk with neighbors (direction out) through CALL, SHOW_PAGE, ACTION and ENQUEUE/QUEUE. For a whole chain at once:
   MATCH p = (s:Mx {qn: $qn, app: $app, branch: $branch})-[:CALL*1..4]->(m) WHERE none(x IN nodes(p) WHERE x.excluded) RETURN [x IN nodes(p) | x.qn]
5. Data impact: what touches entity X? neighbors with direction in on the entity, or
   MATCH (f)-[r:RETRIEVE|CREATE|CHANGE|COMMIT|DELETE]->(:Entity {qn: $qn, app: $app, branch: $branch}) WHERE NOT f.excluded RETURN type(r), f.type, f.qn
   Also look at (Entity)-[:EVENT]->(Microflow) of X and its generalizations: those handlers run along with every change.
   Per attribute: who uses attribute X (flows and pages)?
   MATCH (d)-[:MEMBER]->(:Attribute {qn: $qn, app: $app, branch: $branch}) WHERE NOT d.excluded RETURN d.type, d.qn
   MEMBER does not say whether it is a read or a write. Combine with CHANGE/CREATE of the same flow on the entity, or read the flow. On which pages is there an input widget for the attribute?
   MATCH (p)-[b:BINDS]->(:Attribute {qn: $qn, app: $app, branch: $branch}) WHERE NOT p.excluded RETURN p.type, p.qn, b.widgetType, b.widget
   If a flow deletes X, look at the associations of X and their fromDeleteBehavior/toDeleteBehavior: DeleteMeAndReferences deletes associated objects too.
6. Filters: which XPaths touch entity or association X?
   MATCH (d)-[:HAS_XPATH]->(x:XPath)-[:ON|USES]->(:Mx {qn: $qn, app: $app, branch: $branch}) WHERE NOT x.excluded RETURN d.type, d.qn, x.usage, x.expression
7. Security: who may do what with entity X?
   MATCH (u:UserRole)-[:HAS_ROLE]->(r:ModuleRole)-[a:ACCESS]->(:Entity {qn: $qn, app: $app, branch: $branch}) RETURN u.qn, r.qn, a.access, a.xpath
8. Between apps: which other apps use (data of) entity X, and which apps does this app provide data to?
   MATCH (e:Entity {qn: $qn, app: $app, branch: $branch})<-[:REMOTE]-(ce:ContractEntity)-[:USED_BY]->(ext:Entity) RETURN ce.appName AS consumer, ext.qn AS externalEntity
   MATCH (c:ConsumedOdataService)-[r:CONSUMES]->(p:PublishedOdataService) RETURN c.appName AS consumer, c.qn, p.appName AS provider, p.qn, r.consumedVersion, r.publishedVersion
   For who changes the external entity: follow CHANGE/CREATE/DELETE to ext in the consuming app, and check whether the entity is updatable/creatable/deletable there.
9. Under which condition does something happen? Read the cases of the decisions in a flow, or find the decisions above an action:
   MATCH (m:Mx {qn: $flow, app: $app, branch: $branch})-[:HAS_DECISION]->(d:Decision) RETURN d.caption, d.expression, d.cases
   MATCH (f:Mx {app: $app, branch: $branch})-[:HAS_DECISION]->(d:Decision)-[g:GUARDS]->(:Entity {qn: $qn}) WHERE NOT d.excluded RETURN f.qn, d.expression, g.case, g.action
   For suspicious behaviour, check whether the action is in the right branch of the flow (e.g. creating something when isNew = false instead of true).
   Which value does a flow put in attribute X, and where does a variable get its value?
   MATCH (f:Mx {app: $app, branch: $branch})-[s:SETS]->(:Attribute {qn: $qn}) WHERE NOT f.excluded RETURN f.qn, s.action, s.variable, s.value
   MATCH (:Mx {qn: $flow, app: $app, branch: $branch})-[:HAS_VARIABLE|HAS_LIST_OPERATION]->(v) RETURN labels(v), v.name, v.action, v.operation, v.expression
10. Why does a user not see something? Find the visibility conditions on the page or snippet, or which conditions use an association/attribute:
   MATCH (p:Mx {qn: $qn, app: $app, branch: $branch})-[:HAS_CONDITION]->(c:Condition) RETURN c.kind, c.widget, c.widgetType, c.expression
   MATCH (p)-[:HAS_CONDITION]->(c:Condition)-[:USES]->(:Mx {qn: $qn, app: $app, branch: $branch}) RETURN p.qn, c.widget, c.kind, c.expression
   Also look at snippets the page calls ([:SNIPPET_CALL]) and at the XPath of the data source (HAS_XPATH).
11. Use the description of elements; it often contains the developer's intent.

## Limitations: don't draw conclusions from a missing relation
- CHANGE can be missing when the type of the changed object could not be determined, e.g. an object returned by a Java action (rare; mxcli itself misses objects from loops, associations and calls, Nexus fills those in by following variable types through the flow). If you do see MEMBER to attributes of an entity but no CHANGE, don't assume the flow does not change the entity.
- MEMBER does not distinguish reading from writing; SETS is a write by CREATE/CHANGE. SETS is missing when the type of the changed object could not be determined (e.g. an object returned by a Java action) and the member is a bare attribute name.
- Modules, menu documents (MENU), constants (except BY_NAME) and Java and JavaScript actions without a caller have no relations. Which microflows use a constant is not recorded.
- BINDS only comes from classic input widgets (TextBox, DatePicker, CheckBox, …); pluggable widgets such as combobox or data grid columns are not included. Visibility and editability conditions are included (Condition), but a fixed setting (Editable: Never or always) is not. A published OData service has no relation to the entities it exposes, and which attributes are published under which name is not recorded; REMOTE is a match on name.
- Relations between apps only exist for OData and for REST operations that exist as a document (consumed REST service). REST calls via a 'Call REST' action with a URL from a constant or expression are not linked; for those you only see the calling microflow.
- EVENT does not record which event (before/after, create/commit/delete/rollback) it is.
- Dynamic calls (e.g. via Java or reflection) are not visible.
- Decisions: the order of actions within a branch is only in cases (in the order they were created in the model, not always the order of execution). Actions only reached via an error handler have no condition, and a loop appears as "loop" without the list it iterates over. GUARDS only points to a target if the action has one (entity, microflow, page, …). For the real order of activities, loops, arguments of calls and error handling, read the flow with the describe tool.
- Condition expressions on an attribute of the context object (e.g. "IsDeleted in (false)") have no USES to that attribute, because the entity is not part of it; search in expression instead.
- Member rights (MEMBER_READ/MEMBER_WRITE) have no xpath; the constraint of the access rule is on the ACCESS relation to the entity.
- The graph is as current as the last sync. With the refresh tool you bring an app+branch up to date with the latest state on the Team Server.
- With the add_app tool you start tracking a new app; its branches are then synced in the background.

## Marketplace modules
- A :Module that comes from the Marketplace has marketplaceContentId and marketplaceVersion (the installed version), and a relation (:Module)-[:FROM_MARKETPLACE {version}]->(:MarketplaceModule).
- :MarketplaceModule (not :Mx; one per Marketplace content item, shared by all apps) has contentId, name, publisher, latestVersion, versions (JSON list of {version, minMendix, maxMendix, publishedAt}), fetchedAt and error (if the versions couldn't be fetched). It is removed when no app uses it anymore.
- Whether a module is outdated depends on the Mendix version of the branch (:App.mendixVersion): use the marketplace_modules tool, which compares the versions for you. A module is outdated when a newer version exists that supports that Mendix version; newerMajor marks updates with possibly breaking changes.
`.trim();

const appParam = z.string().optional().describe("Mendix app UUID or app name (appName)");
const branchParam = z.string().optional().describe("Branch name, e.g. main");
const includeExcludedParam = z
  .boolean()
  .default(false)
  .describe("Also show documents that are 'excluded from project' in Studio Pro (hidden by default)");

export function createMcpServer(driver: Driver, log: Log) {
  const server = new McpServer({ name: "mendix-graph", version: "0.1.0" }, { instructions });

  // All queries run in a read transaction: Neo4j refuses writes in it.
  async function read(cypher: string, params: Record<string, unknown> = {}) {
    const session = driver.session();
    try {
      const res = await session.executeRead((tx) => tx.run(cypher, params));
      const rows = res.records.map((r) => r.toObject());
      return { content: [{ type: "text" as const, text: JSON.stringify(rows, null, 2) }] };
    } finally {
      await session.close();
    }
  }

  server.registerTool(
    "search",
    {
      description:
        "Search elements in the Mendix model by (part of their) name. type is e.g. MODULE, ENTITY, ATTRIBUTE, MICROFLOW, NANOFLOW, PAGE, SNIPPET, ENUMERATION, MODULE_ROLE, USER_ROLE, PUBLISHED_REST_OPERATION, TASK_QUEUE, ENUMERATION_VALUE.",
      inputSchema: {
        name: z.string().describe("Part of the (qualified) name, case-insensitive"),
        type: z.string().optional(),
        app: appParam,
        branch: branchParam,
        includeExcluded: includeExcludedParam,
        limit: z.number().int().max(500).default(50),
      },
    },
    ({ name, type, app, branch, includeExcluded, limit }) =>
      read(
        `MATCH (n:Mx)
         WHERE toLower(n.qn) CONTAINS toLower($name)
           AND ($type IS NULL OR n.type = toUpper($type))
           AND ($app IS NULL OR n.app = $app OR n.appName = $app)
           AND ($branch IS NULL OR n.branch = $branch)
           AND ($includeExcluded OR NOT n.excluded)
         RETURN n.appName AS appName, n.app AS app, n.branch AS branch, n.type AS type, n.qn AS qn, n.excluded AS excluded, n.description AS description
         ORDER BY n.qn LIMIT toInteger($limit)`,
        { name, type: type ?? null, app: app ?? null, branch: branch ?? null, includeExcluded, limit },
      ),
  );

  server.registerTool(
    "neighbors",
    {
      description:
        "Show what an element uses (out), what uses it (in), or both. Excluded neighbors are hidden by default. Relations include CALL, RETRIEVE, CREATE, CHANGE, DELETE, PARAMETER, RETURN, SHOW_PAGE, ACTION, DATASOURCE, ASSOCIATE, GENERALIZE, COMMIT, MEMBER, VALUE, TYPE, XPATH, SNIPPET_CALL, MAPPING_CALL, ENQUEUE, QUEUE, SPLIT, SCHEDULE, HOME_PAGE, MENU_ITEM, LOGIN_PAGE, PUBLISH, SETTINGS, BY_NAME, EVENT, WIDGET, HAS_ATTRIBUTE, HAS_XPATH, ON, USES, ACCESS, HAS_ROLE, HAS_DECISION, GUARDS, HAS_CONDITION (see the server instructions for their direction). expression is the text of an XPath, Decision or Condition neighbor, cases (for a Decision neighbor) what happens per outcome; props holds the properties of the relation (for ACCESS: access and xpath).",
      inputSchema: {
        qn: z.string().describe("Qualified name, e.g. MyModule.Customer"),
        direction: z.enum(["in", "out", "both"]).default("both"),
        app: appParam,
        branch: branchParam,
        includeExcluded: includeExcludedParam,
      },
    },
    ({ qn, direction, app, branch, includeExcluded }) => {
      const pattern = { in: "(n)<-[r]-(m)", out: "(n)-[r]->(m)", both: "(n)-[r]-(m)" }[direction];
      return read(
        `MATCH (n:Mx {qn: $qn})
         WHERE ($app IS NULL OR n.app = $app OR n.appName = $app) AND ($branch IS NULL OR n.branch = $branch)
         MATCH ${pattern}
         WHERE $includeExcluded OR NOT m.excluded
         RETURN n.appName AS appName, n.app AS app, n.branch AS branch,
                CASE WHEN startNode(r) = n THEN 'out' ELSE 'in' END AS direction,
                type(r) AS relation, m.type AS type, m.qn AS qn, m.excluded AS excluded,
                m.expression AS expression, m.cases AS cases, properties(r) AS props
         ORDER BY direction, relation, qn`,
        { qn, app: app ?? null, branch: branch ?? null, includeExcluded },
      );
    },
  );

  server.registerTool(
    "cypher",
    {
      description:
        "Run a read-only Cypher query on the graph. All nodes have label :Mx with properties app (Mendix app UUID), appName (name of the app), branch, type, qn, name, module, description, excluded (true if the document is 'excluded from project' in Studio Pro; filter on it yourself), plus a label per type (:Entity, :Microflow, :Page, :Attribute, :XPath, :Decision, :Condition, :ModuleRole, ...). See the server instructions for the extra properties of :Attribute, :XPath, :Decision and :Condition and for ACCESS.",
      inputSchema: { query: z.string(), params: z.record(z.unknown()).optional() },
    },
    ({ query, params }) => read(query, params ?? {}),
  );

  server.registerTool(
    "describe",
    {
      description:
        "Read a microflow, nanoflow, rule, page or snippet as MDL (mxcli DESCRIBE without layout lines), as of the synced revision of each branch: every activity in order, with loops, arguments of calls, retrieve limits and sorting, list operations, error handling, captions, widgets and data grid columns. Without app or branch you get every app and branch that has the document (at most 5).",
      inputSchema: {
        qn: z.string().describe("Qualified name, e.g. OrderManagement.ACT_PurchaseOrder_Send"),
        app: appParam,
        branch: branchParam,
      },
    },
    async ({ qn, app, branch }) => {
      const session = driver.session();
      try {
        const res = await session.executeRead((tx) =>
          tx.run(
            `MATCH (n:Mx {qn: $qn})
             WHERE n.type IN ['MICROFLOW', 'NANOFLOW', 'RULE', 'PAGE', 'SNIPPET']
               AND ($app IS NULL OR n.app = $app OR n.appName = $app) AND ($branch IS NULL OR n.branch = $branch)
             OPTIONAL MATCH (a:App {qn: n.app, branch: n.branch})
             RETURN n.appName AS appName, n.branch AS branch, n.type AS type, n.excluded AS excluded, n.mdl AS mdl,
                    a.revision AS revision
             ORDER BY appName, branch`,
            { qn, app: app ?? null, branch: branch ?? null },
          ),
        );
        const rows = res.records.map((r) => r.toObject());
        if (!rows.length) {
          return { isError: true, content: [{ type: "text" as const, text: `No flow, page or snippet ${qn} found.` }] };
        }
        const shown = rows.slice(0, 5).map((r) => {
          const header = `-- ${r.appName} @ ${r.branch} (${r.type}${r.excluded ? ", excluded" : ""}, revision ${String(r.revision ?? "?").slice(0, 8)})`;
          const body = r.mdl ?? "-- No MDL: a flow of a Marketplace module, a document that is only referenced but not in the model (no name; e.g. called from an excluded flow), a document mxcli could not describe (skippedDocuments on :App), or a branch synced before MDL was stored (refresh it).";
          return `${header}\n${body}`;
        });
        if (rows.length > 5) shown.push(`-- ${rows.length - 5} more: ${rows.slice(5).map((r) => `${r.appName} @ ${r.branch}`).join(", ")}. Pass app or branch.`);
        return { content: [{ type: "text" as const, text: shown.join("\n\n") }] };
      } finally {
        await session.close();
      }
    },
  );

  server.registerTool(
    "refresh",
    {
      description:
        "Bring the graph of an app+branch up to date with the latest state on the Team Server. Only for app+branch combinations that are already in the graph. Waits until the sync is done (can take a few minutes).",
      inputSchema: {
        appId: z.string().uuid().describe("Mendix app-UUID"),
        branch: z.string().regex(new RegExp(BRANCH_PATTERN)).describe("Branch name, e.g. main"),
      },
    },
    async ({ appId, branch }) => {
      const session = driver.session();
      let known: boolean;
      try {
        const res = await session.executeRead((tx) =>
          tx.run("MATCH (n:Mx {app: $appId, branch: $branch}) RETURN n LIMIT 1", { appId, branch }),
        );
        known = res.records.length > 0;
      } finally {
        await session.close();
      }
      if (!known) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `${appId}@${branch} is not in the graph. Add the app in Mendix Nexus first.` }],
        };
      }
      const job = await startSync(driver, log, appId, branch).done;
      return { isError: job.status === "failed", content: [{ type: "text" as const, text: JSON.stringify(job, null, 2) }] };
    },
  );

  server.registerTool(
    "marketplace_modules",
    {
      description:
        "Marketplace modules per app+branch: installed version, newest version compatible with the branch's Mendix version (latestCompatible), newest overall (latest) and status (outdated, current or unknown when the versions couldn't be fetched). Use it to find which apps are behind.",
      inputSchema: {
        app: appParam,
        branch: branchParam,
        outdatedOnly: z.boolean().default(true).describe("Only modules with a newer compatible version"),
      },
    },
    async ({ app, branch, outdatedOnly }) => {
      const rows = await marketplaceUsage(driver, { app, branch });
      const result = outdatedOnly ? rows.filter((r) => r.status === "outdated") : rows;
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    "add_app",
    {
      description:
        "Start tracking a Mendix app, like adding it on the home page. Its branches are then synced in the background (this can take several minutes per branch); afterwards the automatic sync keeps them up to date.",
      inputSchema: {
        appId: z.string().uuid().describe("Mendix app-UUID (project ID)"),
        name: z.string().trim().min(1).describe("Name to show for the app"),
      },
    },
    async ({ appId, name }) => {
      const projectId = appId.toLowerCase();
      try {
        await addApp(driver, projectId, name);
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
      }
      log.info({ appId: projectId }, `app "${name}" added via MCP`);
      void checkApp(driver, projectId, log);
      return { content: [{ type: "text" as const, text: `App "${name}" (${projectId}) added; its branches are syncing in the background.` }] };
    },
  );

  return server;
}
