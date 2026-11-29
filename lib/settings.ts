import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// App settings that are edited in the GUI, stored server-side in data/settings.json (gitignored).
// The MCP token is kept only as a SHA-256 hash: it can be checked, but never shown again after saving.
// The Mendix PAT has to be sent to the Team Server, so it is stored as is (the file is only readable by its owner);
// it is never sent to the browser.
type Settings = { mcpTokenHash?: string; mcpToken?: string /* plain text, from before hashing */; mendixPat?: string };

const file = resolve("data", "settings.json");

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function read(): Promise<Settings> {
  let settings: Settings;
  try {
    settings = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  // A token saved before hashing: replace it with its hash.
  if (settings.mcpToken !== undefined) {
    const { mcpToken, ...rest } = settings;
    settings = { ...rest, mcpTokenHash: sha256(mcpToken) };
    await write(settings);
  }
  return settings;
}

async function write(settings: Settings) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

export async function hasMcpToken(): Promise<boolean> {
  return (await read()).mcpTokenHash !== undefined;
}

export async function checkMcpToken(given: string | undefined): Promise<boolean> {
  const { mcpTokenHash } = await read();
  if (given === undefined || mcpTokenHash === undefined) return false;
  // Both are 64-char hex digests, so the lengths always match.
  return timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(mcpTokenHash));
}

export async function setMcpToken(token: string) {
  await write({ ...(await read()), mcpTokenHash: sha256(token) });
}

export async function getMendixPat(): Promise<string | undefined> {
  return (await read()).mendixPat;
}

export async function hasMendixPat(): Promise<boolean> {
  return (await getMendixPat()) !== undefined;
}

export async function setMendixPat(pat: string) {
  await write({ ...(await read()), mendixPat: pat });
}
