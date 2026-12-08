import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Log } from "./log";

export type DescribeDocument = { type: string; qn: string };
export type SkippedDocument = DescribeDocument & { error: string };

// mxcli is single-threaded and loads the project in under a second, so several processes on batches are much
// faster than one process on everything. One document mxcli gets stuck on then only costs its own batch a retry.
const BATCH_SIZE = 100;
const CONCURRENCY = 4;
// Time limit per DESCRIBE statement (mxcli's default is 5m). Normal documents take well under a second;
// a document mxcli gets stuck on is skipped after this.
const STATEMENT_TIMEOUT = "2m";

/**
 * MDL of the given documents, from `DESCRIBE` in batches over a few parallel mxcli processes. A batch that fails is
 * retried one document at a time; documents that fail on their own are skipped and returned in `skipped`.
 */
export async function describeDocuments(mpr: string, documents: DescribeDocument[], scriptDir: string, log: Log) {
  const queue: DescribeDocument[][] = [];
  for (let i = 0; i < documents.length; i += BATCH_SIZE) queue.push(documents.slice(i, i + BATCH_SIZE));
  const outputs: string[] = [];
  const skipped: SkippedDocument[] = [];
  mkdirSync(scriptDir, { recursive: true });
  let seq = 0, active = 0;

  const worker = async () => {
    for (;;) {
      const batch = queue.shift();
      if (!batch) {
        // Another worker may still add retries to the queue; stop only when nothing is running anymore.
        if (active === 0) return;
        await new Promise((ok) => setTimeout(ok, 200));
        continue;
      }
      active++;
      const script = join(scriptDir, `describe-${seq++}.mdl`);
      writeFileSync(script, batch.map((d) => `DESCRIBE ${d.type} ${d.qn};`).join("\n"));
      try {
        const { stdout } = await promisify(execFile)(process.env.MXCLI || "mxcli", ["exec", "-p", mpr, script], {
          maxBuffer: 1024 * 1024 * 1024,
          env: { ...process.env, MXCLI_EXEC_TIMEOUT: process.env.MXCLI_EXEC_TIMEOUT ?? STATEMENT_TIMEOUT },
        });
        outputs.push(stdout);
      } catch (err) {
        const error = lastLine(err);
        if (batch.length > 1) {
          log.warn({ first: batch[0].qn, error }, `DESCRIBE of ${batch.length} documents failed; retrying them one by one`);
          queue.push(...batch.map((d) => [d]));
        } else {
          log.warn({ document: batch[0].qn, error }, "DESCRIBE failed; skipping this document");
          skipped.push({ ...batch[0], error });
        }
      } finally {
        rmSync(script, { force: true });
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { output: outputs.join("\n"), skipped };
}

/** The last non-empty line of mxcli's output on failure (e.g. "Error: statement timed out after 2m0s"). */
function lastLine(err: unknown) {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  const text = [e.stderr, e.stdout, e.message].find((t) => t?.trim()) ?? String(err);
  return text.trim().split(/\r?\n/).filter((l) => l.trim()).at(-1) ?? "";
}
