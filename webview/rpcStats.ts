// rpcStats.ts — per-command/query timing registry.
//
// Every RPC through OmApi (query → "q.<id>", command → "c.<id>", host
// request → "host.<method>") is timed and aggregated here; UI spans
// (e.g. cell-selection click → paint) record into the same registry as
// "ui.<name>". Performance Watch renders snapshot(); the console reaches it
// via window.__omPerf.snapshot()/recent()/reset(). Slow calls log to
// console.debug so a laggy path names itself without opening the panel.

interface Agg { count: number; totalMs: number; maxMs: number; lastMs: number }
export interface RpcTiming { name: string; ms: number; at: number }

const RECENT_CAP = 200;
const SLOW_MS = 100;

const aggs = new Map<string, Agg>();
const recent: RpcTiming[] = [];
const marks = new Map<string, number>();

export function recordRpc(name: string, ms: number): void {
  const a = aggs.get(name) ?? { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 };
  a.count++; a.totalMs += ms; a.lastMs = ms;
  if (ms > a.maxMs) a.maxMs = ms;
  aggs.set(name, a);
  recent.push({ name, ms, at: Date.now() });
  if (recent.length > RECENT_CAP) recent.shift();
  if (ms >= SLOW_MS) console.debug(`[om-perf] ${name} ${ms.toFixed(1)}ms`);
}

/** Wrap a promise: record elapsed under `name` regardless of outcome. */
export async function timed<T>(name: string, p: Promise<T>): Promise<T> {
  const t0 = performance.now();
  try { return await p; } finally { recordRpc(name, performance.now() - t0); }
}

/** UI-span instrumentation: mark(start)/measure(start→end) pair. measure()
 *  is a no-op when the mark never fired (cheap to leave on every path). */
export function mark(name: string): void { marks.set(name, performance.now()); }
export function measure(spanName: string, fromMark: string): number | null {
  const t0 = marks.get(fromMark);
  if (t0 === undefined) return null;
  marks.delete(fromMark);
  const ms = performance.now() - t0;
  recordRpc(spanName, ms);
  return ms;
}

/** Per-name aggregates, slowest-total first. */
export function snapshot(): Record<string, Agg> {
  return Object.fromEntries([...aggs.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs));
}
export function recentCalls(): RpcTiming[] { return [...recent]; }
export function reset(): void { aggs.clear(); recent.length = 0; marks.clear(); }

/** Serializable dump for saved debug reports. */
export function exportJson(): string {
  return JSON.stringify({ capturedAt: new Date().toISOString(), aggregates: snapshot(), recent }, null, 2);
}
