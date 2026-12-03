"use server";

import { requireLogin } from "@/lib/require-login";
import { getDriver } from "@/lib/mendix-graph/db";
import { marketplaceUsage, type ModuleUsage } from "@/lib/mendix-graph/marketplace";

export async function getMarketplaceUsage(): Promise<{ modules?: ModuleUsage[]; error?: string }> {
  await requireLogin();
  try {
    return { modules: await marketplaceUsage(getDriver()) };
  } catch (e) {
    return { error: `Can't load marketplace modules from Neo4j: ${e instanceof Error ? e.message : String(e)}` };
  }
}
