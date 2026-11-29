import { connection } from "next/server";
import { getApps } from "../actions/apps";
import AppOverview from "./AppOverview";

// Loads the tracked apps from Neo4j at request time, then hands them to the client overview (which keeps polling).
export default async function AppOverviewSection() {
  await connection();
  const { apps, error } = await getApps();
  return <AppOverview initialApps={apps ?? []} initialError={error} />;
}
