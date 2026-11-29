import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getDriver } from "@/lib/mendix-graph/db";
import { log } from "@/lib/mendix-graph/log";
import { createMcpServer } from "@/lib/mendix-graph/mcp";
import { checkMcpToken, hasMcpToken } from "@/lib/settings";

// MCP over Streamable HTTP, stateless: a new server + transport per request.
// Not behind the login (see proxy.ts); MCP clients authenticate with `Authorization: Bearer <token>`,
// where the token is set on the home page (stored by lib/settings.ts).
export async function POST(req: Request) {
  if (!(await hasMcpToken())) return Response.json({ error: "No MCP token set; set one in Mendix Nexus" }, { status: 503 });
  const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!(await checkMcpToken(token))) return Response.json({ error: "Invalid or missing MCP token" }, { status: 401 });

  const server = createMcpServer(getDriver(), log);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  return transport.handleRequest(req);
}

export async function GET() {
  return Response.json({ error: "Only POST (stateless MCP)" }, { status: 405 });
}

export const DELETE = GET;
