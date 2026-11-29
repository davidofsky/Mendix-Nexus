// Minimal stand-in for the pino logger the PoC got from Fastify: same call shapes
// (`log.info("msg")`, `log.info({ fields }, "msg")`, `log.child({ fields })`), written to the console.
// The last entries are also kept in memory for the log panel on the home page.

type Fields = Record<string, unknown>;
const levels = ["debug", "info", "warn", "error"] as const;
type Level = (typeof levels)[number];

export type Log = { [L in Level]: (fieldsOrMsg: Fields | string, msg?: string) => void } & { child: (fields: Fields) => Log };

const minLevel = levels.indexOf((process.env.LOG_LEVEL ?? "info") as Level);

export type LogEntry = { id: number; time: string; level: Level; message: string; appId?: string; branch?: string; error?: string };
const MAX_ENTRIES = 500;
// On globalThis: instrumentation, route handlers and server actions may each load their own copy of this module.
const g = globalThis as unknown as { mendixLog?: { entries: LogEntry[]; nextId: number } };
const buffer = (g.mendixLog ??= { entries: [], nextId: 1 });

/** Entries newer than `afterId`, oldest first, plus the newest id so far (lower than `afterId` after a restart). */
export function logEntriesAfter(afterId = 0): { entries: LogEntry[]; lastId: number } {
  return { entries: buffer.entries.filter((e) => e.id > afterId), lastId: buffer.nextId - 1 };
}

// Last line of defence: never let credentials (the PAT goes to git as a Basic auth header) reach a log.
const redact = (s: string) => s.replace(/(Authorization:\s*(?:Basic|Bearer)\s+)\S+/gi, "$1[redacted]");

function remember(level: Level, message: string, fields: Fields) {
  const err = fields.err;
  buffer.entries.push({
    id: buffer.nextId++,
    time: new Date().toISOString(),
    level,
    message: redact(message),
    appId: typeof fields.appId === "string" ? fields.appId : undefined,
    branch: typeof fields.branch === "string" ? fields.branch : undefined,
    error: err === undefined ? undefined : redact(err instanceof Error ? err.message : String(err)),
  });
  if (buffer.entries.length > MAX_ENTRIES) buffer.entries.splice(0, buffer.entries.length - MAX_ENTRIES);
}

export function createLog(bindings: Fields = {}): Log {
  const write = (level: Level) => (fieldsOrMsg: Fields | string, msg?: string) => {
    if (levels.indexOf(level) < minLevel) return;
    const [fields, text] = typeof fieldsOrMsg === "string" ? [{}, fieldsOrMsg] : [fieldsOrMsg, msg ?? ""];
    const err = fields.err;
    const safeFields = err === undefined ? fields : { ...fields, err: redact(err instanceof Error ? (err.stack ?? err.message) : String(err)) };
    console[level](`[mendix-graph] ${redact(text)}`, { ...bindings, ...safeFields });
    remember(level, text, { ...bindings, ...fields });
  };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    child: (fields) => createLog({ ...bindings, ...fields }),
  };
}

export const log = createLog();
