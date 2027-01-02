/* plan-34 B2 + D — headless Store check (bandcache-check precedent):
 *
 *   lane order:   a queued prefetch band never issues ahead of a demand
 *                 band — demand is picked first even though prefetch was
 *                 scheduled earlier.
 *   arm path:     scroll + sustained velocity → scroll-stop debounce →
 *                 prefetch lands the rows just past the leading edge.
 *   jump reset:   a >2-screenful report (jump flag) flushes queued prefetch
 *                 and mark-skips an in-flight prefetch band — its data still
 *                 merges/caches, but prefetchLanded stays uncounted.
 *   dir flip:     velocity sign reversal cancels wrong-direction prefetch.
 *   warm front:   view_pane_snapshot seeds PROVISIONAL cells before the
 *     (D)         pane eval lands; the real pane then overwrites them.
 *                 Epoch gate: an epoch bump between issue and reply
 *                 discards the front; an erroring RPC is a clean no-op.
 *
 * DOM shims land before `new Store` (bandcache-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:fillrunner).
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

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cell = (rk: string[][], ck: string[][], i: number, tag = "live") => ({
  view_id: "v1", cube_id: "cu1",
  row_key: rk[Math.floor(i / ck.length)], col_key: ck[i % ck.length],
  addr: [], value: tag, display_value: tag, kind: "text",
  explain: { source: "rule", rule_body: null, error: null, depends: [] },
});

// ── fixture A: 600×8 grid — bandRows=250, pane=[0,250)×8, horizon→506 ────
const RK = Array.from({ length: 600 }, (_, i) => [`r${i}`]);
const CK = Array.from({ length: 8 }, (_, i) => [`c${i}`]);
const rowNum = (key: string) => Number(key.slice(1));
const rev = 5;
const rangeCalls: { first: number; n: number }[] = [];
// Band gate: a cellRange whose first row key equals holdAtKey returns a
// promise held until heldResolve() fires (in-flight prefetch cancellation).
let holdAtKey: string | null = null;
let heldResolve: (() => void) | null = null;
const rangeDTO = (_v: string, rk: string[][], ck: string[][], opts: any) => ({
  view_id: _v, cube_id: "cu1", row_start: 0, col_start: 0,
  row_end: rk.length, col_end: ck.length,
  cells: Array.from({ length: rk.length * ck.length }, (_, i) => cell(rk, ck, i)),
  row_keys: rk, col_keys: ck,
  eval_workspace_revision: rev,
  ...(opts?.channels ? { channels: {} } : {}),
});

const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  dimensionList: async () => ({ dimensions: [{ id: "d1", name: "Rows" }, { id: "d2", name: "Cols" }] }),
  cubeList: async () => ({ cubes: [{ id: "cu1", name: "C" }] }),
  viewList: async () => ({ views: [{ id: "v1", name: "V1" }] }),
  dimensionDetail: async (dimId: string) => ({ id: dimId, name: dimId, items: [] }),
  viewDetail: async () => ({ name: "V1", cube_id: "cu1", row_dim_ids: ["d1"], col_dim_ids: ["d2"], page_dim_ids: [] }),
  pageSelection: async () => ({ item_id: null }),
  viewRowKeys: async () => ({ keys: RK }),
  viewColKeys: async () => ({ keys: CK }),
  viewRowHeaders: async (_v: string, lo = 0, hi = RK.length) => ({ headers: new Array(hi - lo).fill("h") }),
  viewColHeaders: async () => ({ headers: new Array(CK.length).fill("h") }),
  workspaceSummary: async () => ({ eval_workspace_revision: rev }),
  diagnosticsDependencyTrackingState: async () => null,
  calculationModeState: async () => null,
  workspaceRules: async () => ({ rules: [] }),
  undoState: async () => ({ can_undo: true, can_redo: true }),
  selectionStats: async () => ({}),
  gridViewportSnapshot: async () => ({ channels: {} }),
  viewPaneSnapshot: async () => null,   // fixture A: RPC absent — clean no-op
  cellRange: async (v: string, rk: string[][], ck: string[][], opts: any) => {
    rangeCalls.push({ first: rowNum(rk[0][0]), n: rk.length });
    const dto = rangeDTO(v, rk, ck, opts);
    if (holdAtKey && rk[0][0] === holdAtKey) {
      holdAtKey = null;
      return new Promise<any>((r) => { heldResolve = () => r(dto); });
    }
    return dto;
  },
};

const store = new Store(api);
const ctx = () => (store as any).fillCtx.get("v1");
const probe = () => (store as any).fillProbe();
const covOf = () => (ctx()?.coverage ?? []).map(([a, b]: number[]) => `${a}-${b}`).join(",");
const coveredRow = (r: number) => (ctx()?.coverage ?? []).some(([a, b]: number[]) => a <= r && b > r);

const waitQuiescent = async (): Promise<boolean> => {
  for (let i = 0; i < 600; i++) {
    const c = ctx();
    if (!c || (!c.running && !c.queue.length && !c.demand.length && !c.prefetch.length
      && !c.inFlight.length && !c.finishing)) { await sleep(30); return true; }
    await sleep(10);
  }
  const c = ctx();
  console.log("  [debug] stuck:", JSON.stringify({ running: c?.running, queue: c?.queue, demand: c?.demand, prefetch: c?.prefetch, inFlight: c?.inFlight, finishing: c?.finishing, pfInFlight: c?.prefetchInFlight }));
  return false;
};

const groupWith = (s: Store) => {
  s.state.viewGroups[0] = { id: "g0", tabs: [{ viewId: "v1", viewName: "V1" }], activeTab: "v1", rulesOpen: true, rulesCollapsed: false } as any;
};

async function main() {
  // ── eager fill: pane + horizon, tail stays unfetched ──────────────────
  groupWith(store);
  await store.loadView("v1");
  ok(await waitQuiescent(), "fill: eager chain drained");
  ok(covOf() === "0-506", `fill: coverage is pane+horizon window (got ${covOf()})`);
  ok(store.isDataRowUnfetched("v1", 550), "fill: row 550 beyond horizon → unfetched");

  // ── lane order: prefetch queued FIRST, demand still issues first ──────
  rangeCalls.length = 0;
  const iPre = probe().prefetchIssued;
  ctx()!.prefetch.push([560, 40, 1]);                    // queued prefetch, rows 560-600
  store.onViewportScroll("v1", { top: 506 * 22, left: 0, clientHeight: 660, vel: 0 });
  ok(await waitQuiescent(), "order: demand+prefetch settled");
  const firstDemand = rangeCalls.findIndex((c) => c.first >= 506 && c.first < 560);
  const firstPrefetch = rangeCalls.findIndex((c) => c.first >= 560);
  ok(firstDemand >= 0 && firstPrefetch > firstDemand,
    `order: demand issued before prefetch (demand@${firstDemand} < prefetch@${firstPrefetch})`);
  ok(probe().demandIssued >= 1 && probe().prefetchIssued === iPre + 1,
    "order: demandIssued/prefetchIssued counted on the probe");
  ok(coveredRow(506) && coveredRow(536) && coveredRow(560) && coveredRow(590),
    `order: demand+prefetch coverage landed (${covOf()})`);

  // ── armPrefetch: scroll + sustained velocity lands rows past the edge ──
  // Coverage is [0,537)+[560,600): the parked viewport's leading edge sits
  // just above the 537-560 hole — prefetch fills it (and only it).
  store.scrollProbe = () => ({ top: 500 * 22, left: 0, clientHeight: 660, clientWidth: 720 });
  const i0 = probe().prefetchIssued;
  store.onViewportScroll("v1", { top: 500 * 22, left: 0, clientHeight: 660, vel: 3.0 });
  await sleep(300);                                     // outlast prefetchStopMs
  ok(await waitQuiescent(), "arm: prefetch bands settled");
  ok(probe().prefetchIssued > i0, "arm: scroll-stop + velocity issued prefetch");
  ok(!store.isDataRowUnfetched("v1", 545) && !store.isDataRowUnfetched("v1", 555),
    "arm: rows just past the leading edge now covered");
  // prefetchHit: a scroll parked over prefetch-covered rows — demand need
  // that never became a request.
  const h0 = probe().prefetchHit;
  store.onViewportScroll("v1", { top: 540 * 22, left: 0, clientHeight: 660, vel: 0 });
  ok(probe().prefetchHit > h0, "arm: scroll over prefetch-covered rows counted a hit");

  // ── jump reset: queued prefetch cancelled ─────────────────────────────
  const cx = ctx()!;
  const can0 = probe().prefetchCancelled;
  cx.prefetch.push([550, 10, 1]);
  store.onViewportScroll("v1", { top: 0, left: 0, clientHeight: 660, jump: true });
  ok(cx.prefetch.length === 0 && probe().prefetchCancelled === can0 + 1,
    "jump: queued prefetch cancelled (probe counted)");

  // ── jump reset mid-flight: in-flight band mark-skipped — its data still
  // merges + caches, but prefetchLanded is not counted. ──────────────────
  // Everything is covered by now — splice a hole into the ctx coverage so
  // the staged prefetch piece actually issues (test pokes internals).
  cx.coverage.splice(0, cx.coverage.length, [0, 540], [560, 600]);
  holdAtKey = "r545";
  cx.prefetch.push([545, 9, 1]);
  const lan0 = probe().prefetchLanded, can1 = probe().prefetchCancelled;
  void (store as any).pumpFill(cx);
  for (let i = 0; i < 200 && !heldResolve; i++) await sleep(10);
  ok(!!heldResolve, "jump: prefetch band in-flight (held)");
  ok(cx.prefetchInFlight.length === 1, "jump: in-flight prefetch tracked");
  store.onViewportScroll("v1", { top: 0, left: 0, clientHeight: 660, jump: true });
  heldResolve!(); heldResolve = null;
  ok(await waitQuiescent(), "jump: held band landed");
  ok(coveredRow(550), "jump: cancelled in-flight band still cached its coverage");
  ok(probe().prefetchLanded === lan0 && probe().prefetchCancelled === can1 + 1,
    "jump: cancelled band landed data but not the landed counter");

  // ── direction flip: only wrong-direction prefetch cancels ─────────────
  cx.prefetch.push([598, 2, 1], [10, 5, -1]);
  const can2 = probe().prefetchCancelled;
  cx.vel = 1.0;                                         // previous sample: moving down
  store.onViewportScroll("v1", { top: 300 * 22, left: 0, clientHeight: 660, vel: -1.0 });
  ok(cx.prefetch.length === 1 && cx.prefetch[0][2] === -1 && probe().prefetchCancelled === can2 + 1,
    "flip: wrong-direction prefetch cancelled, new-direction piece kept");

  // ── fixture B: warm-pane front (small grid, deferred snapshot/pane) ───
  const RK2 = [["r0"], ["r1"], ["r2"], ["r3"], ["r4"], ["r5"]];
  const CK2 = [["c0"], ["c1"], ["c2"]];
  const snapParams: { rowLo: number; rowHi: number; colLo: number; colHi: number }[] = [];
  let snapMode: "off" | "ok" | "throw" | "hold" = "ok";
  let snapRelease: (() => void) | null = null;
  let paneHeld: (() => void) | null = null;
  const api2: any = {
    ...api,
    viewRowKeys: async () => ({ keys: RK2 }),
    viewColKeys: async () => ({ keys: CK2 }),
    viewRowHeaders: async () => ({ headers: new Array(RK2.length).fill("h") }),
    viewColHeaders: async () => ({ headers: new Array(CK2.length).fill("h") }),
    viewPaneSnapshot: (_v: string, rowLo: number, rowHi: number, colLo: number, colHi: number) => {
      snapParams.push({ rowLo, rowHi, colLo, colHi });
      if (snapMode === "throw") return Promise.reject(new Error("unknown query"));
      if (snapMode === "off") return Promise.resolve(null);
      const res = {
        rk: RK2.slice(rowLo, rowHi), ck: CK2.slice(colLo, colHi),
        cells: Array.from({ length: (rowHi - rowLo) * (colHi - colLo) }, (_, i) =>
          cell(RK2.slice(rowLo, rowHi), CK2.slice(colLo, colHi), i, "snap")),
      };
      if (snapMode === "hold") return new Promise<any>((r) => { snapRelease = () => r(res); });
      return Promise.resolve(res);
    },
    cellRange: async (v: string, rk: string[][], ck: string[][], opts: any) => {
      const dto = rangeDTO(v, rk, ck, opts);
      if (paneHeld === null && !paneHeldUsed) { paneHeldUsed = true; return new Promise<any>((r) => { paneHeld = () => r(dto); }); }
      return dto;
    },
  };
  let paneHeldUsed = false;   // only the first cellRange call is held
  const store2 = new Store(api2);
  groupWith(store2);
  (store2.state as any).workspaceEpoch = 5;

  const lp = store2.loadView("v1");
  // Provisional phase: the pane eval is held → the front's stored values
  // must already be painted (provisional) once the matrix is published.
  let provisionalSeen = false;
  for (let i = 0; i < 300 && !provisionalSeen; i++) {
    const cs = store2.state.viewStates.v1?.cells?.cells;
    if (cs?.some((c: any) => c?.provisional === true && c.display_value === "snap")) provisionalSeen = true;
    else await sleep(10);
  }
  ok(provisionalSeen, "front: provisional last-known cells painted before first eval");
  ok(snapParams.length === 1 && snapParams[0].rowLo === 0 && snapParams[0].rowHi === 6 && snapParams[0].colHi === 3,
    `front: snapshot asked for the pane rect (got ${JSON.stringify(snapParams[0])})`);
  paneHeld!();
  await lp;
  await sleep(80);
  const cPost = store2.state.viewStates.v1!.cells!.cells as any[];
  ok(cPost.every((c: any) => c && c.display_value === "live" && c.provisional === undefined),
    "front: real pane/fill overwrote every provisional cell");

  // Epoch gate: bump the workspace epoch between issue and reply → discard.
  await store2.closeViewTab("g0", "v1");
  groupWith(store2);
  (store2.state as any).workspaceEpoch = 7;
  snapParams.length = 0;
  snapMode = "hold";
  const lp2 = store2.loadView("v1");
  for (let i = 0; i < 300 && !snapRelease; i++) await sleep(10);
  ok(!!snapRelease, "front: deferred snapshot issued");
  (store2.state as any).workspaceEpoch = 9;              // mutation landed mid-flight
  snapRelease!(); snapRelease = null;
  await lp2;
  await sleep(80);
  const cGate = store2.state.viewStates.v1!.cells!.cells as any[];
  ok(cGate.every((c: any) => c?.provisional !== true),
    "front: epoch bump between issue and reply discards the front wholesale");
  ok(cGate.every((c: any) => c?.display_value === "live"),
    "front: post-discard fill still lands live values");

  // Erroring snapshot RPC → clean no-op.
  await store2.closeViewTab("g0", "v1");
  groupWith(store2);
  snapMode = "throw";
  await store2.loadView("v1");
  await sleep(80);
  ok((store2.state.viewStates.v1!.cells!.cells as any[]).every((c: any) => c?.display_value === "live"),
    "front: throwing RPC is a clean no-op — normal fill path");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
