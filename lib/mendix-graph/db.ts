import neo4j, { type Driver } from "neo4j-driver";

// One driver for the whole process. Kept on globalThis so dev hot reloads don't open a new connection pool each time.
const g = globalThis as unknown as { neo4jDriver?: Driver };

export function getDriver(): Driver {
  g.neo4jDriver ??= neo4j.driver(
    process.env.NEO4J_URI ?? "bolt://localhost:7687",
    neo4j.auth.basic(process.env.NEO4J_USER ?? "neo4j", process.env.NEO4J_PASSWORD ?? ""),
    { disableLosslessIntegers: true },
  );
  return g.neo4jDriver;
}
