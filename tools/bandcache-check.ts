/* plan-27 S1 — headless Store check of the bandCache lifecycle (the DoD
 * seeded tests; rescache-check precedent):
 *
 *   fill 1 (cold):     cell_range fills bands; the completed matrix caches
 *                      under the fill's revision tag.
 *   fill 2 (warm):     THE BUG — a re-load must issue ZERO cell_range
 *                      calls and install the identical matrix, paying only
 *                      one workspace_summary probe.
 *   fill 3 (rev bump): the stale tag misses, refetches, re-caches.
 *   fill 4 (sameKeys): different row keys at the SAME rev miss — content
 *                      guard, not just shape.
 *   fill 5 (null probe): a workspace_summary without the revision field
 *                      fails soft — miss WITHOUT evicting the entry.
 *   fill 6 (detach):   writes into the installed viewStates cells must not
 *                      corrupt the cached snapshot.
 *   undo/redo matrix:  stepHistory clears BOTH caches (G3 hole — revisions
 *                      are non-monotonic across snapshot-undo), incl. the
 *                      deterministic collision-stale case.
 *   completeness:      a failed pageSelection query → incomplete pageSel
 *                      → no put AND no hit (zf-0057 mislabel guard).
 *   close:             closeViewTab evicts the view's entries.
 *   unit:              BandCache budget — global-LRU eviction + over-budget
 *                      skip.
 *
 * DOM shims land before `new Store` (state.ts touches DOM only in dialogs +
 * applyMarkColors — dimcache-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:bandcache).
 */
import { Store } from "../webview/state";
import { BandCache } from "../webview/formatPipeline";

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

let RK = [["r0"], ["r1"], ["r2"], ["r3"], ["r4"], ["r5"]];
const CK = [["c0"], ["c1"], ["c2"]];
const SEL_KEY = JSON.stringify([["d3", "p0"]]); // loadView's pageSelKey for the fixture below

let rev = 5;
let summaryCalls = 0;
let summaryBroken = false;   // workspace_summary omits eval_workspace_revision
let pageSelFail = false;     // page_selection query fails → incomplete pageSel
let cellTag = "old";         // sentinel stamped into each fetched cell's value/display
let undoChanged = true;
const rangeCalls: { channels: any }[] = [];

const cell = (rk: string[][], ck: string[][], i: number) => ({
  view_id: "v1", cube_id: "cu1",
  row_key: rk[Math.floor(i / ck.length)], col_key: ck[i % ck.length],
  addr: [], value: cellTag, display_value: cellTag, kind: "text",
  explain: { source: "rule", rule_body: null, error: null, depends: [] },
});

const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  dimensionList: async () => ({ dimensions: [{ id: "d1", name: "Rows" }, { id: "d2", name: "Cols" }, { id: "d3", name: "Page" }] }),
  cubeList: async () => ({ cubes: [{ id: "cu1", name: "C" }] }),
  viewList: async () => ({ views: [{ id: "v1", name: "V1" }] }),
  dimensionDetail: async (dimId: string) => ({
    id: dimId, name: dimId,
    items: (dimId === "d3" ? ["p0"] : dimId === "d1" ? ["i0", "i1", "i2", "i3", "i4", "i5"] : ["j0", "j1", "j2"]).map((id) => ({ id, name: id })),
  }),
  viewDetail: async () => ({ name: "V1", cube_id: "cu1", row_dim_ids: ["d1"], col_dim_ids: ["d2"], page_dim_ids: ["d3"] }),
  pageSelection: async () => ({ item_id: pageSelFail ? null : "p0" }),
  viewRowKeys: async () => ({ keys: RK }),
  viewColKeys: async () => ({ keys: CK }),
  viewRowHeaders: async () => ({ headers: ["h"] }),
  viewColHeaders: async () => ({ headers: ["h"] }),
  workspaceSummary: async () => { summaryCalls++; return summaryBroken ? {} : { eval_workspace_revision: rev }; },
  diagnosticsDependencyTrackingState: async () => null,
  calculationModeState: async () => null,
  workspaceRules: async () => ({ rules: [] }),
  undoState: async () => ({ can_undo: true, can_redo: true }),
  undo: async () => ({ changed: undoChanged }),
  redo: async () => ({ changed: true }),
  recalc: async () => ({}),
  selectionStats: async () => ({}),
  gridViewportSnapshot: async () => ({ channels: {} }),
  viewPaneSnapshot: async () => null,   // warm-front RPC absent — clean no-op
  cellRange: async (_v: string, rk: string[][], ck: string[][], opts: any) => {
    rangeCalls.push({ channels: opts?.channels });
    const n = rk.length * ck.length;
    const cells = Array.from({ length: n }, (_, i) => cell(rk, ck, i));
    return {
      view_id: _v, cube_id: "cu1", row_start: 0, col_start: 0,
      row_end: rk.length, col_end: ck.length,
      cells, row_keys: rk, col_keys: ck,
      eval_workspace_revision: rev,
      ...(opts?.channels ? { channels: {} } : {}),
    };
  },
};

const store = new Store(api);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bandPeek = () => (store as any).bandCache.peek("v1", SEL_KEY);

// plan-39 E9.2: the mounted cell object is a band store — read it through
// the store's window accessor (dense index r*colTotal+c).
const viewCells = () => { const v = store.state.viewStates.v1; return v?.cells ? store.cellsInWindow(v, 0, v.rowTotal, 0, v.colTotal) : null; };
const waitFilled = async (): Promise<boolean> => {
  for (let i = 0; i < 400; i++) {
    const cs = viewCells();
    if (cs?.every((c: any) => c != null)) { await sleep(30); return true; }
    await sleep(10);
  }
  return false;
};
const waitCached = async (): Promise<boolean> => {
  for (let i = 0; i < 400; i++) {
    if ((await waitFilled()) && bandPeek()) return true;
  }
  return false;
};

async function main() {
  // ── fill 1: cold — bands fetch, matrix caches ─────────────────────────
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "fill 1: fill completed + matrix cached");
  ok(rangeCalls.length > 0, "fill 1: cell_range issued");
  ok(bandPeek()?.revision === 5, "fill 1: entry tagged at revision 5");
  const dv1 = viewCells()!.map((c: any) => c.display_value);

  // ── fill 2: warm re-open — ZERO cell_range, one probe, identical cells ─
  rangeCalls.length = 0;
  const preSummary2 = summaryCalls;
  await store.loadView("v1");
  await sleep(30);
  ok(rangeCalls.length === 0, "fill 2: ZERO cell_range on warm hit (the bug's regression)");
  ok(summaryCalls === preSummary2 + 1, "fill 2: candidate → exactly one revision probe");
  const dv2 = viewCells()!.map((c: any) => c.display_value);
  ok(dv2.every((d: string, i: number) => d === dv1[i]), "fill 2: installed matrix identical to fill 1");

  // ── fill 3: revision bump → miss → refetch → re-cache ─────────────────
  rev = 6;
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "fill 3: fill completed + re-cached at rev 6");
  ok(rangeCalls.length > 0, "fill 3: revision bump refetched");
  ok(bandPeek()?.revision === 6, "fill 3: new entry tagged at revision 6");

  // ── fill 4: sameKeys — same rev, different key CONTENT must miss ──────
  RK = [["x0"], ["x1"], ["x2"], ["x3"], ["x4"], ["x5"]];
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitFilled(), "fill 4: fill completed");
  ok(rangeCalls.length > 0, "fill 4: different key content at same rev → miss (content guard)");
  ok(bandPeek()?.rk?.[0]?.[0] === "x0", "fill 4: re-cached entry carries new keys");
  RK = [["r0"], ["r1"], ["r2"], ["r3"], ["r4"], ["r5"]];
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "fill 4b: restored keys refilled + cached");
  ok(rangeCalls.length > 0, "fill 4b: restored keyspace misses the x-entry too");

  // ── fill 5: null probe fails SOFT — miss without evicting ──────────────
  summaryBroken = true;
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitFilled(), "fill 5: fill completed under broken probe");
  ok(rangeCalls.length > 0, "fill 5: absent revision → miss");
  ok(bandPeek() != null, "fill 5: entry SURVIVES the failed probe (no eager-drop on null)");
  summaryBroken = false;
  rangeCalls.length = 0;
  await store.loadView("v1");
  await sleep(30);
  ok(rangeCalls.length === 0, "fill 5b: probe restored → the preserved entry hits");

  // ── fill 6: installed-array writes must not corrupt the entry ─────────
  // The store's writeCellsRect copy detaches entries (r2-V1: CellDTOs are
  // never written in place post-install) — the real vector is band-slot
  // replacement, which the band store writes reach directly.
  const liveStore = store.state.viewStates.v1!.cells!;
  (liveStore.bands.get("0:0") as any[])[0] = { kind: "text", value: "CORRUPT", display_value: "CORRUPT" };
  await store.loadView("v1");
  await sleep(30);
  ok((store.state.viewStates.v1!.cells!.bands.get("0:0")![0] as any).display_value !== "CORRUPT",
    "fill 6: hit installs a detached snapshot (live writes never reach the entry)");

  // ── undo/redo matrix (register the tab so stepHistory's refreshModel ──
  // doesn't reap the ungrouped viewState — r5-M1) ─────────────────────────
  store.state.viewGroups[0] = { id: "g0", tabs: [{ viewId: "v1" }], activeTab: "v1", rulesOpen: true, rulesCollapsed: false } as any;

  // activeTab=null during the clear assertion — reloadOpenViews only
  // touches g.activeTab, so the refetch+re-put can't race the peek check.
  store.state.viewGroups[0].activeTab = null as any;
  rangeCalls.length = 0;
  await (store as any).stepHistory("undo");
  ok(bandPeek() == null, "undo: bandCache cleared");
  ok((store as any).fmtResCache.peek("v1", SEL_KEY) == null, "undo: fmtResCache cleared (shared-hole fix)");
  store.state.viewGroups[0].activeTab = "v1";
  await store.loadView("v1");
  ok(rangeCalls.length > 0, "undo: post-clear loadView refetches at unchanged rev");
  ok(await waitCached(), "undo: refetched matrix re-cached");

  // collision-stale — the G3 hole made observable: entry at rev 6 serving
  // "old"; simulate a mutation that does NOT reload the entry (inactive-tab
  // path — reloadOpenViews only touches g.activeTab) then undo to a
  // colliding rev where fresh data is "post-undo".
  rev = 1; cellTag = "old";
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitCached(), "collision setup: cached at rev 1");
  store.state.viewGroups[0].activeTab = null as any;   // tab dormant → mutation leaves the entry alone
  rev = 3;                                            // mutation (no reload of v1)
  rev = 1; cellTag = "post-undo";                     // undo resets the counter; content differs
  await (store as any).stepHistory("undo");           // clear must fire regardless of reloads
  store.state.viewGroups[0].activeTab = "v1";
  await store.loadView("v1");
  ok((store.state.viewStates.v1!.cells!.bands.get("0:0")![0] as any).display_value === "post-undo",
    "collision-stale: post-undo loadView serves post-undo data, never the rev-1-collision entry");
  ok(await waitCached(), "collision-stale: post-undo matrix re-cached");

  store.state.viewGroups[0].activeTab = null as any;
  await (store as any).stepHistory("redo");
  ok(bandPeek() == null, "redo: bandCache cleared (same funnel)");
  store.state.viewGroups[0].activeTab = "v1";

  // changed:false — a no-op undo changes nothing; the cache survives
  // (pins the clear's placement AFTER the early return).
  await store.loadView("v1");
  ok(await waitCached(), "changed:false setup: re-cached");
  undoChanged = false;
  await (store as any).stepHistory("undo");
  ok(bandPeek() != null, "changed:false undo → cache survives");
  undoChanged = true;

  store.state.viewGroups[0].activeTab = null as any;
  await (store as any).stepHistory("undo");
  ok(bandPeek() == null, "multi-undo: second consecutive undo still clears");
  store.state.viewGroups[0].activeTab = "v1";

  // ── completeness gate: failed pageSelection → under-specified selKey ──
  await store.loadView("v1");
  ok(await waitCached(), "completeness setup: cached");
  pageSelFail = true;
  rangeCalls.length = 0;
  await store.loadView("v1");
  ok(await waitFilled(), "completeness: fill completed with incomplete pageSel");
  ok(rangeCalls.length > 0, "completeness: failed pageSelection → miss, not a mislabeled hit");
  ok((store as any).bandCache.peek("v1", JSON.stringify([["d3", null]])) == null,
    "completeness: no entry cached under the under-specified selKey");
  pageSelFail = false;

  // ── closeViewTab → evictView ──────────────────────────────────────────
  await store.loadView("v1");
  ok(await waitCached(), "close setup: re-cached");
  await store.closeViewTab("g0", "v1");
  ok(bandPeek() == null, "closeViewTab → evictView drops the view's entries");

  // ── unit: BandCache budget — global LRU + over-budget skip ────────────
  const bc = new BandCache(100, 8);
  const big = (n: number) => Array.from({ length: n }, () => ({ kind: "text", value: 1 } as any));
  bc.put("va", "s1", { revision: 1, cells: big(60), rk: [], ck: [] });
  bc.put("vb", "s1", { revision: 1, cells: big(60), rk: [], ck: [] });
  ok(bc.peek("va", "s1") == null, "budget: over-budget put evicts the globally-oldest entry");
  ok(bc.peek("vb", "s1") != null, "budget: the newer entry survives");
  bc.put("vc", "s1", { revision: 1, cells: big(200), rk: [], ck: [] });
  ok(bc.peek("vc", "s1") == null, "budget: single entry over budget is never cached");
  bc.evictView("vb");
  ok(bc.peek("vb", "s1") == null, "evictView: whole-view drop");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
