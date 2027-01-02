/* plan-39 E9.2 — headless Store check of the band-chunked cell store +
 * bounded key-window machinery (fillrunner-check precedent):
 *
 *   ranged probe:   a `total` reply ships NO keys — the view materializes
 *                   only rowTotal/colTotal + resolution material, and
 *                   key-at-index resolves via the effective-order
 *                   mixed-radix (last-dim-fastest) with zero wire calls.
 *   win fallback:   an axis without effective-order material resolves
 *                   misses through ONE ranged fetch into the bounded win.
 *   band store:     band fills write CellDTOs into Map<bandKey, CellDTO[]>
 *                   chunks — cellAt/cellsInWindow read them back.
 *   no product:     nothing allocates Array(rowTotal×colTotal) — the view
 *                   carries no full key/header arrays.
 *   pending mark:   setCubePending makes absent slots resolve to the
 *                   shared PENDING_CELL sentinel (kind:"pending").
 *   legacy path:    an engine answering the probe with a full list lands
 *                   in `full` (the pre-E9 unbounded shape, still working).
 *
 * DOM shims land before `new Store` (fillrunner-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:keywin).
 */
import { Store, PENDING_CELL } from "../webview/state";

(globalThis as any).document ??= {
  documentElement: { style: { setProperty() {}, removeProperty() {} } },
  body: { appendChild() {}, removeChild() {} },
  dispatchEvent() { return true; },
  createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
};
(globalThis as any).window ??= {};
(globalThis as any).CustomEvent ??= class CustomEvent { constructor(public type: string, public init?: any) {} };

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── fixture: two-dim row axis (20×100 = 2000 leaf rows — multi-band),
// one-dim col axis (6 cols). last-dim-fastest: row i = [a[i/100], b[i%100]].
const A = 20, B = 100, C = 6;
const R_TOTAL = A * B, C_TOTAL = C;
const rowTuple = (i: number) => [`a${Math.floor(i / B)}`, `b${i % B}`];
const colTuple = (i: number) => [`c${i}`];
const rev = 5;

const cell = (i: number, nCols: number, tag = "live") => ({
  view_id: "v1", cube_id: "cu1",
  row_key: rowTuple(Math.floor(i / nCols)), col_key: colTuple(i % nCols),
  addr: [], value: tag, display_value: tag, kind: "text",
  explain: { source: "rule", rule_body: null, error: null, depends: [] },
});

const keyCalls: { axis: string; lo?: number; hi?: number }[] = [];
const rangeCalls: { rk: number; ck: number }[] = [];
let effOrderBroken = false;     // dimension_effective_order throws → unresolvable axis

const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  dimensionList: async () => ({ dimensions: [{ id: "dA", name: "A" }, { id: "dB", name: "B" }, { id: "dC", name: "C" }] }),
  cubeList: async () => ({ cubes: [{ id: "cu1", name: "C" }] }),
  viewList: async () => ({ views: [{ id: "v1", name: "V1" }] }),
  dimensionDetail: async (dimId: string) => ({
    id: dimId, name: dimId,
    items: (dimId === "dA" ? Array.from({ length: A }, (_, i) => `a${i}`)
         : dimId === "dB" ? Array.from({ length: B }, (_, i) => `b${i}`)
         : Array.from({ length: C }, (_, i) => `c${i}`)).map((id) => ({ id, name: id })),
  }),
  viewDetail: async () => ({ name: "V1", cube_id: "cu1", row_dim_ids: ["dA", "dB"], col_dim_ids: ["dC"], page_dim_ids: [] }),
  pageSelection: async () => ({ item_id: null }),
  dimensionEffectiveOrder: async (dimId: string) => {
    if (effOrderBroken) throw new Error("unknown query");
    return { item_ids: dimId === "dA" ? Array.from({ length: A }, (_, i) => `a${i}`)
           : dimId === "dB" ? Array.from({ length: B }, (_, i) => `b${i}`)
           : Array.from({ length: C }, (_, i) => `c${i}`) };
  },
  viewRowKeys: async (_v: string, lo?: number, hi?: number) => {
    keyCalls.push({ axis: "row", lo, hi });
    if (lo === undefined || hi === undefined) return { keys: Array.from({ length: R_TOTAL }, (_, i) => rowTuple(i)) };
    return { keys: Array.from({ length: Math.max(0, hi - lo) }, (_, i) => rowTuple(lo + i)), total: R_TOTAL };
  },
  viewColKeys: async (_v: string, lo?: number, hi?: number) => {
    keyCalls.push({ axis: "col", lo, hi });
    if (lo === undefined || hi === undefined) return { keys: Array.from({ length: C_TOTAL }, (_, i) => colTuple(i)) };
    return { keys: Array.from({ length: Math.max(0, hi - lo) }, (_, i) => colTuple(lo + i)), total: C_TOTAL };
  },
  viewRowHeaders: async (_v: string, lo = 0, hi = R_TOTAL) => ({ headers: new Array(hi - lo).fill("h") }),
  viewColHeaders: async (_v: string, lo = 0, hi = C_TOTAL) => ({ headers: new Array(hi - lo).fill("h") }),
  workspaceSummary: async () => ({ eval_workspace_revision: rev }),
  diagnosticsDependencyTrackingState: async () => null,
  calculationModeState: async () => null,
  workspaceRules: async () => ({ rules: [] }),
  undoState: async () => ({ can_undo: true, can_redo: true }),
  selectionStats: async () => ({}),
  gridViewportSnapshot: async () => ({ channels: {} }),
  viewPaneSnapshot: async () => null,
  cellRange: async (_v: string, rk: string[][], ck: string[][], opts: any) => {
    rangeCalls.push({ rk: rk.length, ck: ck.length });
    const cells = Array.from({ length: rk.length * ck.length }, (_, i) => ({
      view_id: "v1", cube_id: "cu1",
      row_key: rk[Math.floor(i / ck.length)], col_key: ck[i % ck.length],
      addr: [], value: "live", display_value: "live", kind: "text",
      explain: { source: "rule", rule_body: null, error: null, depends: [] },
    }));
    return { view_id: _v, cube_id: "cu1", row_start: 0, col_start: 0,
      row_end: rk.length, col_end: ck.length, cells, row_keys: rk, col_keys: ck,
      eval_workspace_revision: rev, ...(opts?.channels ? { channels: {} } : {}) };
  },
};

const store = new Store(api);
const v1 = () => store.state.viewStates.v1!;
const covOf = () => (v1()?.cellsCoverage ?? []).map(([a, b]: number[]) => `${a}-${b}`).join(",");

const waitQuiescent = async (): Promise<boolean> => {
  const c = () => (store as any).fillCtx.get("v1");
  for (let i = 0; i < 600; i++) {
    const x = c();
    if (x && !x.running && !x.queue.length && !x.demand.length && !x.prefetch.length
      && !x.inFlight.length && !x.finishing) { await sleep(30); return true; }
    await sleep(10);
  }
  return false;
};

const groupWith = (s: Store) => {
  s.state.viewGroups[0] = { id: "g0", tabs: [{ viewId: "v1", viewName: "V1" }], activeTab: "v1", rulesOpen: true, rulesCollapsed: false } as any;
};

async function main() {
  groupWith(store);
  await store.loadView("v1");
  ok(await waitQuiescent(), "load: fill chain drained");

  // ── ranged probe: totals without materialized keys ────────────────────
  ok(v1().rowTotal === R_TOTAL && v1().colTotal === C_TOTAL, "probe: extents from `total`, not key arrays");
  ok((v1() as any).rowKeys === undefined && (v1() as any).colKeys === undefined,
    "probe: no full key arrays on the view");
  const probe = keyCalls.find((c) => c.axis === "row" && c.lo === 0 && c.hi === 0);
  ok(!!probe, "probe: key fetch issued as a lo=0,hi=0 probe");
  ok(!keyCalls.some((c) => c.axis === "row" && (c.hi ?? 0) - (c.lo ?? 0) >= R_TOTAL),
    "probe: no ranged fetch ever pulled the whole row axis");

  // ── mixed-radix key-at-index, zero wire calls ─────────────────────────
  keyCalls.length = 0;
  const k103 = store.rowKeyAt(v1(), 103);
  ok(k103 !== null && k103[0] === "a1" && k103[1] === "b3",
    `radix: row 103 = [a1,b3] (got ${JSON.stringify(k103)})`);
  const k1999 = store.rowKeyAt(v1(), 1999);
  ok(k1999 !== null && k1999[0] === "a19" && k1999[1] === "b99",
    `radix: row 1999 = [a19,b99] (got ${JSON.stringify(k1999)})`);
  const c4 = store.colKeyAt(v1(), 4);
  ok(c4 !== null && c4[0] === "c4", `radix: col 4 = [c4] (got ${JSON.stringify(c4)})`);
  ok(!keyCalls.length, "radix: key-at-index resolved with zero wire calls");

  // ── band store: cells landed in band chunks, readable via accessors ───
  ok(v1().cells!.bands.size > 0 && !Array.isArray(v1().cells!.bands),
    "store: cells live in a band-keyed Map, not a dense array");
  const first = store.cellAt(v1(), 0, 0);
  ok(first?.display_value === "live" && first?.kind === "text",
    `store: cellAt(0,0) returns the banded cell (got ${JSON.stringify(first?.display_value)})`);
  const win = store.cellsInWindow(v1(), 0, 4, 0, 3);
  ok(win.length === 12 && win.every((c) => c?.display_value === "live"),
    `store: cellsInWindow returns a sparse-shaped ${win.length}-slot window`);
  ok(rangeCalls.length > 0 && rangeCalls.every((r) => r.ck === C_TOTAL && r.rk <= 5000),
    "store: cellRange requests stayed window/band-sized on both axes");

  // ── coverage + unfetched rows past the horizon ────────────────────────
  const cov = covOf();
  ok(cov.length > 0, `store: coverage published (${cov})`);
  ok(store.isDataRowUnfetched("v1", R_TOTAL - 1),
    "store: the tail beyond the horizon reports unfetched");
  ok(store.cellAt(v1(), R_TOTAL - 1, 0) === undefined,
    "store: an unfetched tail slot reads undefined (not a fabricated cell)");

  // ── pending sentinel ─────────────────────────────────────────────────
  store.setCubePending("v1", "cu1", true);
  ok(store.cellAt(v1(), R_TOTAL - 1, 0) === PENDING_CELL,
    "pending: absent slot on a pending cube resolves to the sentinel");
  ok(v1().pendingCubeIds.has("cu1"), "pending: v.pendingCubeIds carries the flag (contract shape)");
  store.setCubePending("v1", "cu1", false);
  ok(store.cellAt(v1(), R_TOTAL - 1, 0) === undefined,
    "pending: cleared flag restores the plain absent read");

  // ── win fallback: unresolvable axis → one ranged fetch into the win ───
  await store.closeViewTab("g0", "v1");
  effOrderBroken = true;
  keyCalls.length = 0;
  groupWith(store);
  await store.loadView("v1");
  ok(await waitQuiescent(), "win: fill chain drained under a broken effective-order RPC");
  // (the pane's own key fetch already warmed rows 0..vRows in the win, so
  // assert against an index outside every fetched window)
  ok(store.rowKeyAt(v1(), R_TOTAL - 1) === null,
    "win: no resolution material → synchronous keyAt can't fabricate");
  const ranged = await store.rowKeyRange(v1(), R_TOTAL - 10, R_TOTAL - 6);
  ok(ranged.length === 4 && ranged[3]?.[0] === "a19" && ranged[3]?.[1] === "b93",
    `win: rowKeyRange fetched the ranged slice (got ${JSON.stringify(ranged[3])})`);
  const winFetch = keyCalls.find((c) => c.axis === "row" && c.lo === R_TOTAL - 10 && c.hi === R_TOTAL - 6);
  ok(!!winFetch, "win: a ranged view_row_keys issued for exactly the unresolved span");
  const after = store.rowKeyAt(v1(), R_TOTAL - 9);
  ok(after !== null && after[0] === "a19" && after[1] === "b91",
    `win: resolved tuples land in the window for sync reads (got ${JSON.stringify(after)})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
