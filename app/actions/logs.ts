"use server";

import { logEntriesAfter, type LogEntry } from "@/lib/mendix-graph/log";
import { requireLogin } from "@/lib/require-login";

export async function getLogs(afterId: number): Promise<{ entries: LogEntry[]; lastId: number }> {
  await requireLogin();
  return logEntriesAfter(afterId);
}
