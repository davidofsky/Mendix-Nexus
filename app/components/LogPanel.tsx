"use client";

import { useEffect, useRef, useState } from "react";
import { getLogs } from "../actions/logs";
import type { LogEntry } from "@/lib/mendix-graph/log";

const POLL_MS = 3000;
const MAX_SHOWN = 500;

// Recent server log lines (syncs, checks, app changes), refreshed live. Kept in server memory only.
export default function LogPanel() {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const lastId = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false; // set on unmount, so a poll still in flight (e.g. React's dev double mount) adds nothing
    let busy = false; // one poll at a time
    async function poll() {
      if (busy) return;
      busy = true;
      try {
        const { entries: fresh, lastId: serverLastId } = await getLogs(lastId.current);
        if (cancelled) return;
        // The server restarted and numbers its lines from 1 again: start over.
        if (serverLastId < lastId.current) {
          lastId.current = 0;
          setEntries([]);
          return;
        }
        if (!fresh.length) return;
        lastId.current = fresh[fresh.length - 1].id;
        // Follow new lines only when already scrolled to the bottom, so reading older lines isn't interrupted.
        const el = box.current;
        const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 20;
        setEntries((prev) => {
          const newest = prev.length ? prev[prev.length - 1].id : 0;
          return [...prev, ...fresh.filter((e) => e.id > newest)].slice(-MAX_SHOWN);
        });
        if (atBottom) requestAnimationFrame(() => el && (el.scrollTop = el.scrollHeight));
      } catch {
        // Server briefly unreachable (e.g. restarting): try again on the next poll.
      } finally {
        busy = false;
      }
    }
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return (
    <div className="flex flex-col gap-[1em]">
      <h2>Logs</h2>
      <div ref={box} className="hidden-scrollbar dot-pattern max-h-[20em] overflow-y-auto p-[0.75em] font-mono text-[0.8rem] leading-normal">
        {entries.length === 0 && <div className="opacity-60">No log lines yet</div>}
        {entries.map((e) => (
          <div key={e.id} className={`wrap-break-word whitespace-pre-wrap ${levelClass[e.level]}`}>
            <span className="opacity-60">{new Date(e.time).toLocaleTimeString()}</span>{" "}
            {e.level.toUpperCase().padEnd(5)}{" "}
            {e.appId && <span className="opacity-70">[{e.appId.slice(0, 8)}{e.branch ? `@${e.branch}` : ""}] </span>}
            {e.message}
            {e.error && <div className="pl-[2em]">{e.error}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

const levelClass = {
  debug: "opacity-50",
  info: "",
  warn: "text-amber-600",
  error: "text-danger",
};
