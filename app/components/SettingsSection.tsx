import { connection } from "next/server";
import { saveMcpToken, saveMendixPat } from "../actions/settings";
import { hasMcpToken, hasMendixPat } from "@/lib/settings";
import SecretSetting from "./SecretSetting";

// Reads at request time (not at build time) which secrets are saved; the secrets themselves never reach the page.
export default async function SettingsSection() {
  await connection();
  const [mcpTokenSet, patSet] = await Promise.all([hasMcpToken(), hasMendixPat()]);
  return (
    <>
      <SecretSetting title="Mendix PAT" initiallySet={patSet} save={saveMendixPat} />
      <SecretSetting title="MCP token" initiallySet={mcpTokenSet} save={saveMcpToken} canGenerate />
    </>
  );
}
