import { connection } from "next/server";
import { getMarketplaceUsage } from "../actions/marketplace";
import MarketplaceOverview from "./MarketplaceOverview";

// Loads the marketplace modules of all synced branches at request time, then hands them to the client overview.
export default async function MarketplaceSection() {
  await connection();
  const { modules, error } = await getMarketplaceUsage();
  return <MarketplaceOverview initialModules={modules ?? []} initialError={error} />;
}
