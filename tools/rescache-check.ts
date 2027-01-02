/* plan-25 D4 pieces 2+3 — headless Store check of the channels_rle +
 * revision-keyed resolution-map cache lifecycle (the DoD seeded tests):
 *
 *   fill 1 (miss):    cell_range carries channels + channels_rle; the reply
 *                     records resolved xfIds under the fill's revision tag.
 *   fill 2 (hit):     same eval_workspace_revision → every cell_range goes
 *                     values-only (channels: null) and formats replay from
 *                     the cached map — cells still paint formatted.
 *   fill 3 (rev bump — the DoD "value edit" negative): the probe misses and
 *                     drops the stale entry → channels refetch.
 *   fill 4 (load):    resetWorkspaceUi drops the cache with its table →
 *                     miss → channels refetch (revision resets to 0 there).
 *
 * DOM shims land before `new Store` (state.ts touches DOM only in dialogs +
 * applyMarkColors — dimcache-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:rescache).
 */
import { Store } from "../webview/state";
import { GRID_PAINT_CHANNELS } from "../webview/formatPipeline";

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

const RK = [["r0"], ["r1"], ["r2"], ["r3"], ["r4"], ["r5"]];
const CK = [["c0"], ["c1"], ["c2"]];
const SEL_KEY = "[]"; // page_dim_ids [] → the piece-3 pageSelection key

let rev = 5;
let summaryCalls = 0;
const rangeCalls: { channels: any; rle: any }[] = [];

// Value index inside the global key space — stable across band/window splits
// so replay-parity assertions compare like with like.
const cell = (rk: string[][], ck: string[][], i: number) => {
  const r0 = RK.findIndex((k) => k[0] === rk[0][0]);
  const gi = (r0 + Math.floor(i / ck.length)) * CK.length + (i % ck.length);
  return {
    view_id: "v1", cube_id: "cu1",
    row_key: rk[Math.floor(i / ck.length)], col_key: ck[i % ck.length],
    addr: [], value: gi, display_value: String(gi), kind: "number",
    explain: { source: "rule", rule_body: null, error: null, depends: [] },
  };
};

const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  // refreshModel stubs (resetWorkspaceUi path)
  dimensionList: async () => ({ dimensions: [{ id: "d1", name: "Rows" }, { id: "d2", name: "Cols" }] }),
  cubeList: async () => ({ cubes: [{ id: "cu1", name: "C" }] }),
  viewList: async () => ({ views: [{ id: "v1", name: "V1" }] }),
  dimensionDetail: async (dimId: string) => ({
    id: dimId, name: dimId,
    items: (dimId === "d1" ? ["i0", "i1", "i2", "i3", "i4", "i5"] : ["j0", "j1", "j2"]).map((id) => ({ id, name: id })),
  }),
  // loadView stubs
  viewDetail: async () => ({ name: "V1", cube_id: "cu1", row_dim_ids: ["d1"], col_dim_ids: ["d2"], page_dim_ids: [] }),
  pageSelection: async () => ({ item_id: null }),
  viewRowKeys: async () => ({ keys: RK }),
  viewColKeys: async () => ({ keys: CK }),
  viewRowHeaders: async () => ({ headers: ["h"] }),
  viewColHeaders: async () => ({ headers: ["h"] }),
  workspaceSummary: async () => { summaryCalls++; return { eval_workspace_revision: rev }; },
  diagnosticsDependencyTrackingState: async () => null,
  calculationModeState: async () => null,
  workspaceRules: async () => ({ rules: [] }),
  undoState: async () => ({ can_undo: false, can_redo: false }),
  selectionStats: async () => ({}),
  gridViewportSnapshot: async () => ({ channels: {} }),
  cellRange: async (_v: string, rk: string[][], ck: string[][], opts: any) => {
    rangeCalls.push({ channels: opts?.channels, rle: opts?.channels_rle });
    const n = rk.length * ck.length;
    const cells = Array.from({ length: n }, (_, i) => cell(rk, ck, i));
    const out: any = {
      view_id: _v, cube_id: "cu1", row_start: 0, col_start: 0,
      row_end: rk.length, col_end: ck.length,
      cells, row_keys: rk, col_keys: ck,
      eval_workspace_revision: rev,
    };
    if (opts?.channels) {
      // Session-layer contract: channels_rle INSTEAD of channels when the
      // caller opted in — uniform fill + format_number (single-run blocks).
      out[opts.channels_rle ? "channels_rle" : "channels"] = opts.channels_rle
        ? {
            fill: { palette: ["#ffe8cc"], runs: [[0, n]] },
            format_number: { palette: ["preset:number(decimals=2)"], runs: [[0, n]] },
          }
        : { fill: {}, format_number: {} };
    }
    return out;
  },
};

const store = new Store(api);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// plan-39: cells live in the band store — materialize the full window.
const viewCells = () => {
  const v: any = store.state.viewStates.v1;
  return v ? (store as any).cellsInWindow(v, 0, v.rowTotal, 0, v.colTotal) : undefined;
};
// Wait until the detached banded fill completes AND the piece-3 entry landed.
const waitCached = async (): Promise<boolean> => {
  for (let i = 0; i < 400; i++) {
    const cs = viewCells();
    if (cs?.every((c: any) => c != null) && (store as any).fmtResCache.peek("v1", SEL_KEY)) {
      await sleep(30);
      return true;
    }
    await sleep(10);
  }
  return false;
};
const waitFilled = async () => {
  for (let i = 0; i < 400; i++) {
    const cs = viewCells();
    if (cs?.every((c: any) => c != null)) { await sleep(30); return true; }
    await sleep(10);
  }
  return false;
};

async function main() {
  // ── fill 1: cold miss — channels_rle negotiated, xfIds recorded ────────
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "fill 1: banded fill completed + resolution map cached");
  ok(rangeCalls.length > 0 && rangeCalls.every((c) => Array.isArray(c.channels) && c.channels.length === GRID_PAINT_CHANNELS.length),
    "fill 1: every cell_range requested channels");
  ok(rangeCalls.every((c) => c.rle === true), "fill 1: channels_rle negotiated (FMT_PIPELINE on)");
  const dv1 = viewCells()!.map((c: any) => c.display_value);
  ok(dv1.every((d: string) => d.includes(".")), "fill 1: format_number painted display_values");
  const entry1 = (store as any).fmtResCache.peek("v1", SEL_KEY);
  ok(entry1?.revision === 5, "fill 1: cache entry tagged at revision 5");

  // ── fill 2: re-activation at the same revision — values-only + replay ──
  // plan-27: defeat the matrix cache so this fill exercises the
  // fmtResCache-only path (a bandCache hit now skips the fill entirely).
  (store as any).bandCache.clear();
  rangeCalls.length = 0;
  const preSummary = summaryCalls;
  await store.loadView("v1");
  ok(await waitFilled(), "fill 2: banded fill completed");
  ok(summaryCalls === preSummary + 1, "fill 2: cache candidate → single revision probe");
  ok(rangeCalls.length > 0 && rangeCalls.every((c) => c.channels == null),
    "fill 2: every cell_range went values-only (channels: null) on cache hit");
  const dv2 = viewCells()!.map((c: any) => c.display_value);
  ok(dv2.every((d: string, i: number) => d === dv1[i]), "fill 2: replayed formats — display_value identical to fill 1");
  ok(viewCells()!.every((c: any) => c.xfId != null), "fill 2: replay stamped xfIds");

  // ── fill 3: revision bump (a value edit) — stale entry must miss ───────
  rev = 6;
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "fill 3: fill completed + re-cached at new revision");
  ok(rangeCalls.every((c) => Array.isArray(c.channels)), "fill 3: revision bump → miss → channels refetched");
  ok((store as any).fmtResCache.peek("v1", SEL_KEY)?.revision === 6, "fill 3: new entry tagged at revision 6");

  // ── fill 4: workspace load — cache dies with the table ─────────────────
  await (store as any).resetWorkspaceUi(null, false, false);
  rangeCalls.length = 0;
  const preSummary4 = summaryCalls;
  await store.loadView("v1");
  ok(await waitCached(), "fill 4: fill completed after workspace reset");
  ok(summaryCalls === preSummary4, "fill 4: no candidate → no revision probe spent");
  ok(rangeCalls.every((c) => Array.isArray(c.channels)), "fill 4: load cleared the cache → channels refetched");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
