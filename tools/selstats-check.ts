/* plan-39 E6 — headless Store check of the selection-stats + selIndices
 * contract under the key-window store (fillrunner-check precedent):
 *
 *   data indices:   selection_stats RPC params carry DATA indices —
 *                   cell_indices [[r,c]], row_indices, col_indices —
 *                   never key tuples (a key-window store can't enumerate
 *                   them for a 1e9-leaf selection).
 *   local-first:    a selection fully covered by loaded cells computes
 *                   stats without an RPC; an unfetched cell in the
 *                   selection falls through to the RPC.
 *   selIndices E6:  cell mode holds Set<string> "r,c" keys; row/col hold
 *                   Set<number> — the session round-trip preserves them
 *                   (captureSession keeps strings; applySessionViewState
 *                   restores them mode-aware).
 *   RPC fallback:   a throwing selectionStats degrades to local math.
 *
 * DOM shims land before `new Store` (fillrunner-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:selstats).
 */
import { Store } from "../webview/state";

(globalThis as any).document ??= {
  documentElement: { style: { setProperty() {}, removeProperty() {} } },
  body: { appendChild() {}, removeChild() {} },
  dispatchEvent() { return true; },
  createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
};
(globalThis as any).window ??= {};
(globalThis as any).CustomEvent ??= class CustomEvent { constructor(public type: string, public init?: any) {} };
(globalThis as any).requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 2000×4 — the horizon leaves a tail unfetched (RPC-fallback surface).
const R_TOTAL = 2000, C_TOTAL = 4;
const rev = 5;
const statsCalls: any[] = [];
let statsThrow = false;

const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  dimensionList: async () => ({ dimensions: [{ id: "d1", name: "Rows" }, { id: "d2", name: "Cols" }] }),
  cubeList: async () => ({ cubes: [{ id: "cu1", name: "C" }] }),
  viewList: async () => ({ views: [{ id: "v1", name: "V1" }] }),
  dimensionDetail: async (dimId: string) => ({
    id: dimId, name: dimId,
    items: (dimId === "d1" ? Array.from({ length: R_TOTAL }, (_, i) => `r${i}`) : ["c0", "c1", "c2", "c3"]).map((id) => ({ id, name: id })),
  }),
  viewDetail: async () => ({ name: "V1", cube_id: "cu1", row_dim_ids: ["d1"], col_dim_ids: ["d2"], page_dim_ids: [] }),
  pageSelection: async () => ({ item_id: null }),
  viewRowKeys: async () => ({ keys: Array.from({ length: R_TOTAL }, (_, i) => [`r${i}`]) }),
  viewColKeys: async () => ({ keys: Array.from({ length: C_TOTAL }, (_, i) => [`c${i}`]) }),
  viewRowHeaders: async (_v: string, lo = 0, hi = R_TOTAL) => ({ headers: new Array(hi - lo).fill("h") }),
  viewColHeaders: async (_v: string, lo = 0, hi = C_TOTAL) => ({ headers: new Array(hi - lo).fill("h") }),
  workspaceSummary: async () => ({ eval_workspace_revision: rev }),
  diagnosticsDependencyTrackingState: async () => null,
  calculationModeState: async () => null,
  workspaceRules: async () => ({ rules: [] }),
  undoState: async () => ({ can_undo: true, can_redo: true }),
  setSelection: async () => ({}),
  selectionStats: async (params: any) => {
    statsCalls.push(params);
    if (statsThrow) throw new Error("selection_stats unavailable");
    return { total_count: 777, count: 777 };    // sentinel — distinct from local math
  },
  gridViewportSnapshot: async () => ({ channels: {} }),
  viewPaneSnapshot: async () => null,
  cellRange: async (_v: string, rk: string[][], ck: string[][]) => ({
    view_id: "v1", cube_id: "cu1", row_start: 0, col_start: 0,
    row_end: rk.length, col_end: ck.length,
    cells: Array.from({ length: rk.length * ck.length }, (_, i) => ({
      view_id: "v1", cube_id: "cu1",
      row_key: rk[Math.floor(i / ck.length)], col_key: ck[i % ck.length],
      addr: [], value: 2, display_value: "2", kind: "number",
      explain: { source: "rule", rule_body: null, error: null, depends: [] },
    })),
    row_keys: rk, col_keys: ck, eval_workspace_revision: rev,
  }),
};

const store = new Store(api);
const v1 = () => store.state.viewStates.v1!;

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

const statsRun = async () => { store.updateSelectionStats(); await sleep(220); };

async function main() {
  store.state.viewGroups[0] = { id: "g0", tabs: [{ viewId: "v1", viewName: "V1" }], activeTab: "v1", rulesOpen: true, rulesCollapsed: false } as any;
  await store.loadView("v1");
  ok(await waitQuiescent(), "load: fill chain drained");

  // ── local-first: a covered selection never hits the wire ──────────────
  statsCalls.length = 0;
  store.setSelectionFull(0, 0, "cell", new Set<string>(["0,0", "0,1"]));
  await statsRun();
  ok(statsCalls.length === 0, "local: covered cell selection computes without an RPC");
  ok((store.state.selectionStats as any).total_count === 2 && (store.state.selectionStats as any).sum === 4,
    `local: stats math ran (got ${JSON.stringify(store.state.selectionStats)})`);
  ok(v1().selIndices instanceof Set && (v1().selIndices as Set<string>).has("0,1"),
    "selIndices: cell mode holds Set<string> r,c keys");

  // ── RPC path: cell mode carries cell_indices DATA pairs ───────────────
  statsCalls.length = 0;
  const tail = R_TOTAL - 5;                      // unfetched → local bails
  store.setSelectionFull(tail, 0, "cell", new Set<string>([`${tail},0`, `${tail},2`]));
  await statsRun();
  const cellP = statsCalls[statsCalls.length - 1];
  ok(!!cellP && cellP.mode === "cell"
    && Array.isArray(cellP.cell_indices) && cellP.cell_indices.length === 2
    && cellP.cell_indices[0][0] === tail && cellP.cell_indices[0][1] === 0
    && cellP.cell_indices[1][1] === 2,
    `rpc: cell mode sends cell_indices pairs (got ${JSON.stringify(cellP)})`);
  ok(!("cell_keys" in (cellP ?? {})) && !("row_keys" in (cellP ?? {})),
    "rpc: no key tuples anywhere in the params (key-window contract)");
  ok((store.state.selectionStats as any).total_count === 777,
    "rpc: the engine reply landed");

  // ── row mode: row_indices, visual→data translated ─────────────────────
  statsCalls.length = 0;
  store.setSelectionFull(tail, 0, "row", new Set<number>([tail, tail - 1]));
  await statsRun();
  const rowP = statsCalls[statsCalls.length - 1];
  ok(!!rowP && rowP.mode === "row" && Array.isArray(rowP.row_indices)
    && rowP.row_indices.length === 2 && rowP.row_indices.includes(tail) && rowP.row_indices.includes(tail - 1),
    `rpc: row mode sends row_indices (got ${JSON.stringify(rowP)})`);

  // ── col mode: col_indices ─────────────────────────────────────────────
  statsCalls.length = 0;
  store.setSelectionFull(0, 1, "col", new Set<number>([1, 3]));
  await statsRun();
  const colP = statsCalls[statsCalls.length - 1];
  ok(!!colP && colP.mode === "col" && Array.isArray(colP.col_indices)
    && colP.col_indices.includes(1) && colP.col_indices.includes(3),
    `rpc: col mode sends col_indices (got ${JSON.stringify(colP)})`);

  // ── all mode: no index lists at all ───────────────────────────────────
  statsCalls.length = 0;
  store.setSelectionFull(0, 0, "all", new Set<number>());
  await statsRun();
  const allP = statsCalls[statsCalls.length - 1];
  ok(!!allP && allP.mode === "all" && allP.cell_indices === undefined
    && allP.row_indices === undefined && allP.col_indices === undefined,
    `rpc: all mode carries no index lists (got ${JSON.stringify(allP)})`);

  // ── RPC failure → local math fallback ────────────────────────────────
  statsThrow = true;
  store.setSelectionFull(tail, 0, "cell", new Set<string>([`${tail},0`]));
  await statsRun();
  const s = store.state.selectionStats as any;
  ok(typeof s.total_count === "number" && s.total_count >= 0,
    `fallback: throwing RPC degrades to local stats (got ${JSON.stringify(s)})`);
  statsThrow = false;

  // ── session round-trip: cell-mode "r,c" keys persist verbatim ────────
  store.setSelectionFull(3, 1, "cell", new Set<string>(["3,1", "4,2"]));
  const desc = store.captureSession();
  const indices = desc.views?.["v1"]?.selection?.indices ?? [];
  ok(indices.includes("3,1") && indices.includes("4,2"),
    `session: cell-mode indices serialize as "r,c" strings (got ${JSON.stringify(indices)})`);
  (store as any).applySessionViewState([{ viewId: "v1" }], {
    v1: { selection: { mode: "cell", row: 3, col: 1, anchorRow: 3, anchorCol: 1, indices: ["7,7", "8,1", 42] } },
  });
  ok((v1().selIndices as Set<string>).has("7,7") && (v1().selIndices as Set<string>).has("8,1")
    && !(v1().selIndices as Set<unknown>).has(42),
    "session: cell-mode restore keeps string keys, drops strays");

  // ── session round-trip: row-mode numbers still restore ───────────────
  (store as any).applySessionViewState([{ viewId: "v1" }], {
    v1: { selection: { mode: "row", row: 2, col: 0, anchorRow: 2, anchorCol: 0, indices: [2, 5, "9,9"] } },
  });
  ok((v1().selIndices as Set<number>).has(2) && (v1().selIndices as Set<number>).has(5)
    && !(v1().selIndices as Set<unknown>).has("9,9"),
    "session: row-mode restore keeps numbers, drops strays");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
