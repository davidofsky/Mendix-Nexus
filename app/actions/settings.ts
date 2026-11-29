"use server";

import { requireLogin } from "@/lib/require-login";
import { setMcpToken, setMendixPat } from "@/lib/settings";

const MIN_TOKEN_LENGTH = 16;

export async function saveMcpToken(token: string): Promise<{ error?: string }> {
  await requireLogin();

  const trimmed = token.trim();
  if (trimmed.length < MIN_TOKEN_LENGTH) return { error: `Use at least ${MIN_TOKEN_LENGTH} characters.` };
  await setMcpToken(trimmed);
  return {};
}

export async function saveMendixPat(pat: string): Promise<{ error?: string }> {
  await requireLogin();
  const trimmed = pat.trim();
  if (!trimmed) return { error: "Fill in a PAT." };
  await setMendixPat(trimmed);
  return {};
}
