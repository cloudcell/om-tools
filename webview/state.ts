import { OmApi, DimSummary, DimDetail, CubeSummary, ViewSummary, ViewDetail, CellRangeDTO, RuleDTO, WorkspaceSummary, CellDTO } from "./api";
import { mark as rpcMark, measure as rpcMeasure } from "./rpcStats";
import { formatCellValue } from "./formatting";
import { FMT_PIPELINE, FormatTable, GRID_FORMAT_CHANNELS, GRID_PAINT_CHANNELS, mergeChannels, mergeChannelsRuns, ResolutionCache, BandCache, FMT_NO_XF } from "./formatPipeline";
import type { ResolutionEntry, BandEntry } from "./formatPipeline";
import { alertDialog, confirmDialog } from "./components/dialogs";
import { newItemName } from "./itemNames";
import { applyMarkColors } from "./markColors";
import { DEFAULT_DOCK, DEFAULT_OPTIONS, unitGid, unitOfPanel, unitOfViews, unitPanel, type DockPanelId, type DockZoneId, type PaneUnit, type ToolPaneState, type UiLayout, type UiOptions, type WorkspaceAreaNode } from "../shared/messages";
import { SESSION_SCHEMA, sessionModelKind, type SessionAreaNode, type SessionDescriptor, type SessionViewState } from "../shared/session";
import { VIEWPREFS_SCHEMA, viewPrefsFromObject, type ViewPrefsDescriptor, type ViewPrefsView, type ViewPresentation } from "../shared/viewprefs";

/** Viewport render-pipeline tunables (plan-22 F5) — the named home for the
 *  bounds loadView's fill chain relies on; no bare literals in that logic. */
const VIEWPORT_LIMITS = {
  bandCells: 2000,        // max value cells per band cell_range — bounds the packed-key payload (~1 MB/band under the 4 MB request cap)
  firstRows: 32,          // pane first-request row estimate when the grid isn't mounted (no clientHeight)
  firstCols: 28,          // pane first-request col estimate (no clientWidth)
  windowBandSpan: 4,      // fallback windowed-snapshot span, in bands, starting one band above the pane
  bandNotifyMs: 250,      // band-landed repaint throttle
  anchorNearBelow: 40,    // anchor-proximity repaint bound (data rows below the anchor)
  anchorNearAbove: 8,     // anchor-proximity repaint bound (data rows above the anchor)
  resumeQuietMs: 250,     // resumeWhenQuiet: quiet gap before a held notify emits
  resumeQuietCapMs: 2500, // resumeWhenQuiet: hard cap on the hold
  rowHeightPx: 22,        // mirrors multilevelGrid METRICS.rowH (scroll px → row estimate)
  colWidthPx: 90,         // mirrors multilevelGrid METRICS.colW (scroll px → col estimate; per-view colWidths make it approximate — tail bands cover)
  horizonScreens: 8,      // plan-34 B1: fill horizon in SCREENFULS each side of the pane (sized off visibleRows like the pane — never band count: bandRows is a cell budget, 8 bands < 1 screen at 365 cols)
  prefetchStopMs: 120,    // plan-34 B2: scroll-stop debounce — prefetch arms only after the scroll stream goes quiet
  prefetchMaxBands: 2,    // plan-34 B2 (F11): prefetch band budget — scheduled per stop AND in-flight cap
  prefetchMinScreensPerSec: 0.5, // plan-34 B2: sustained-velocity threshold for arming prefetch (screenfuls/s)
  // ── plan-39 E9.2: the key-window + band-chunked-store bounds ──
  keyWinCap: 8192,        // resolved leaf-key tuples kept per axis (bounded LRU — misses re-resolve)
  cacheCellCap: 262144,   // flat-buffer product cap — mirrors BandCache.cellBudget: a bigger matrix can't be cached anyway, so its flat arrays are never allocated
  hdrColScreens: 2,       // col-header window slack, in screenfuls of cols each side of the pane
  // ── plan-39 E8.4: demand-side burst folding ──
  demandFold: 4,          // under sustained velocity, demand chunks this many bandRows per request (bigger bands, fewer evaluate_cells calls)
  demandFoldMinScreensPerSec: 1.0, // sustained-velocity threshold for the fold (screenfuls/s)
};

/** plan-34 B1: a sorted, disjoint, non-empty [lo,hi) interval set — the
 *  shape coverage bookkeeping, in-flight row ranges and header coverage
 *  all share. Sets stay tiny (tens of intervals), so linear scans and an
 *  insert-merge normalize are the right cost. */
function normRanges(list: [number, number][]): [number, number][] {
  const out = list.filter(([lo, hi]) => hi > lo).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let w = 0;
  for (const cur of out) {
    const last = w ? out[w - 1] : null;
    if (last && cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else out[w++] = cur;
  }
  out.length = w;
  return out;
}
/** Insert-merge [lo,hi) into a normalized set, in place (live references
 *  like ViewState.cellsCoverage keep pointing at the same set). */
function covInsert(cov: [number, number][], lo: number, hi: number): void {
  if (hi <= lo) return;
  const merged = normRanges([...cov, [lo, hi]]);
  cov.length = 0;
  cov.push(...merged);
}
/** True when [lo,hi) is fully inside the set's union (normalized sets have
 *  no adjacent intervals, so a single interval must contain it). */
function covCovers(cov: [number, number][], lo: number, hi: number): boolean {
  return cov.some(([a, b]) => a <= lo && b >= hi);
}
/** Remove [lo,hi) from the set, in place. */
function rangeRemove(set: [number, number][], lo: number, hi: number): void {
  const keep: [number, number][] = [];
  for (const [a, b] of set) {
    if (b <= lo || a >= hi) { keep.push([a, b]); continue; }
    if (a < lo) keep.push([a, lo]);
    if (b > hi) keep.push([hi, b]);
  }
  set.length = 0;
  set.push(...keep);
}
/** [lo,hi) minus the union of a normalized set — the sub-ranges still needing work. */
function rangesSubtract(set: [number, number][], lo: number, hi: number): [number, number][] {
  const out: [number, number][] = [];
  let cur = lo;
  for (const [a, b] of set) {
    if (b <= cur) continue;
    if (a >= hi) break;
    if (a > cur) out.push([cur, Math.min(a, hi)]);
    cur = Math.max(cur, b);
    if (cur >= hi) break;
  }
  if (cur < hi) out.push([cur, hi]);
  return out;
}
/** Inclusive-exclusive index list [lo, hi) — for per-section header fallbacks. */
function rangeIdx(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let i = lo; i < hi; i++) out.push(i);
  return out;
}
/** plan-34 B1 (F10) — windowed variant (plan-39 E9.2): install a headers
 *  reply into a sparse axis map indexed by global position. A reply at
 *  least as long as the axis came from an engine ignoring the range params
 *  — install it globally; anything shorter is the requested slice, landed
 *  at `off`. Returns the installed [lo,hi) coverage. */
function installHeaders(dst: Map<number, string>, headers: string[], off: number, total: number): [number, number] {
  if (headers.length >= total) {
    for (let i = 0; i < headers.length; i++) dst.set(i, headers[i] ?? "");
    return [0, headers.length];
  }
  const hi = Math.min(total, off + headers.length);
  for (let i = off; i < hi; i++) dst.set(i, headers[i - off] ?? "");
  return [off, hi];
}

// ── plan-39 E9.2: band-chunked cell store + bounded key-window ────────────
//
// The view leaf space is `rowTotal × colTotal` — both fetched via the
// ranged `view_*_keys` reply's `total` field, never materialized client-
// side (a 1e9-leaf view must not allocate its product). CellDTOs land in
// `CellStore.bands` — a Map of band-keyed fixed-size arrays — so a band
// write patches O(band) memory; cells resolve positionally via `cellAt` /
// `cellsInWindow`. Leaf-key tuples resolve on demand: a bounded Map window
// of ranged-RPC replies, with a zero-wire mixed-radix fallback mirroring
// the engine's `buildAxisKeys` (`axisItem`: `l[(index/stride) % l.len]`,
// last-dim-fastest) when the effective-order item ids are known.

/** One axis's key material. */
export interface AxisKeys {
  /** Leaf extent — also mirrored on the view as rowTotal/colTotal (the
   *  pinned contract names); embedded here so axis-level helpers carry
   *  the bound. */
  total: number;
  /** Effective-order item ids per axis dim (positional with the axis's
   *  dim_ids) — the mixed-radix resolution base. null when the engine
   *  can't report it: key-at-index then resolves only through `win`. */
  itemIds: string[][] | null;
  /** strides[d] = ∏ itemIds[d+1..].length — last-dim-fastest, Number-typed
   *  (f64-exact to 2^53, matching the engine's u64 for every sane leaf
   *  count). null with itemIds. */
  strides: number[] | null;
  /** Complete leaf-tuple list — only when the engine shipped it (legacy
   *  unbounded reply, or an axis small enough to resolve eagerly). `win`
   *  is bypassed while present. */
  full: string[][] | null;
  /** Resolved-tuple windows from ranged replies — bounded LRU keyed by
   *  leaf index. */
  win: Map<number, string[]>;
}

/** The mounted cell store — band-chunked, never denser than its bands. */
export interface CellStore {
  view_id: string;
  cube_id: string;
  rowTotal: number;
  colTotal: number;
  /** Band grid: each entry `bands.get(`${rowBand}:${colBand}`)` is a
   *  row-major CellDTO[] sized (bandRows×bandCols, clamped at the axis
   *  edge). bandRows ≈ the fill runner's band granularity; bandCols
   *  ≈ the largest width a single fetch window carries. */
  bandRows: number;
  bandCols: number;
  bands: Map<string, CellDTO[]>;
  /** Cubes mid-hydration-storm for this view (r27/F1): absent slots on a
   *  pending cube resolve to the PENDING_CELL sentinel instead of a hole
   *  so the pane can mark them with the pending glyph until data lands. */
  pendingCubeIds: Set<string>;
}

/** plan-39 E1/E5: the pending sentinel — one shared instance for slots a
 *  band never wrote on a cube whose hydration storm is still in flight.
 *  Frozen: writers never mutate it (provisional writes always stamp fresh
 *  objects; channel merges only ever touch stored band slots). */
export const PENDING_CELL: CellDTO = Object.freeze({
  view_id: "", cube_id: "", row_key: [], col_key: [], addr: [],
  value: null, display_value: "", kind: "pending",
  explain: { source: "pending", rule_body: null, error: null, depends: [] },
}) as CellDTO;

/** Band write target — inserts or returns the band array for the band
 *  containing global row `r`, col `c`. */
function bandAt(store: CellStore, r: number, c: number): { band: CellDTO[]; base: number } | null {
  if (r < 0 || c < 0 || r >= store.rowTotal || c >= store.colTotal) return null;
  const rb = Math.floor(r / store.bandRows), cb = Math.floor(c / store.bandCols);
  const bR0 = rb * store.bandRows, bC0 = cb * store.bandCols;
  const bRows = Math.min(store.bandRows, store.rowTotal - bR0);
  const bCols = Math.min(store.bandCols, store.colTotal - bC0);
  if (bRows <= 0 || bCols <= 0) return null;
  const key = `${rb}:${cb}`;
  let band = store.bands.get(key);
  if (!band) { band = new Array(bRows * bCols); store.bands.set(key, band); }
  return { band, base: (r - bR0) * bCols + (c - bC0) };
}

/** Raw band slot — no sentinel synthesis. Writers/mergers read this (the
 *  shared frozen PENDING_CELL must never reach a mutating path). */
export function storeCellRaw(store: CellStore, r: number, c: number): CellDTO | undefined {
  const hit = bandAt(store, r, c);
  return hit ? hit.band[hit.base] : undefined;
}

/** Cell at global row `r`, col `c` — undefined for never-written slots,
 *  the PENDING_CELL sentinel when the slot's cube is mid-storm. */
export function storeCellAt(store: CellStore, r: number, c: number): CellDTO | undefined {
  const cell = storeCellRaw(store, r, c);
  if (cell === undefined && store.pendingCubeIds.size) return PENDING_CELL;
  return cell;
}

/** Write a row-major `rows×cols` rect of cells into the store at [r0,c0).
 *  Undefined src slots never write — a wire hole carries no data, and
 *  erasing the old slot would regress coverage to blank. noClobber refuses
 *  to overwrite an already-written slot (stored-read merge rule — slots
 *  holding data are never clobbered by a re-snapshot); provisional stamps
 *  `provisional: true` on written cells (fresh objects — never mutate the
 *  wire DTO in place). Returns the written row range [lo,hi) for
 *  markCellsDirty bookkeeping, or null when nothing landed. */
export function writeCellsRect(store: CellStore, r0: number, c0: number, rows: number, cols: number,
  src: (CellDTO | undefined)[],
  opts?: { noClobber?: boolean; provisional?: boolean }): [number, number] | null {
  const noClobber = opts?.noClobber === true;
  const stampProv = opts?.provisional === true;
  let lo = Infinity, hi = -1;
  for (let r = r0; r < r0 + rows; r++) {
    for (let c = c0; c < c0 + cols; c++) {
      const s = src[(r - r0) * cols + (c - c0)];
      if (s === undefined) continue;
      const hit = bandAt(store, r, c);
      if (!hit) continue;                                   // out of bounds — clipped
      if (noClobber && hit.band[hit.base] != null && hit.band[hit.base]!.kind !== "pending") continue;
      hit.band[hit.base] = stampProv ? { ...s, provisional: true } : s;
      if (r < lo) lo = r;
      if (r + 1 > hi) hi = r + 1;
    }
  }
  return hi < 0 ? null : [lo, hi];
}

/** Iterate the store's written cells as [globalFlatIndex, cell] pairs —
 *  globalFlatIndex = r × colTotal + c (the dense-space index selection,
 *  calcFlow and jump maps operate on). */
export function* iterStoreCells(store: CellStore): Generator<[number, CellDTO]> {
  for (const [key, band] of store.bands) {
    const ci = key.indexOf(":");
    const rb = Number(key.slice(0, ci)), cb = Number(key.slice(ci + 1));
    const bC0 = cb * store.bandCols;
    const bCols = Math.min(store.bandCols, store.colTotal - bC0);
    for (let i = 0; i < band.length; i++) {
      const cell = band[i];
      if (cell === undefined) continue;
      const r = rb * store.bandRows + Math.floor(i / bCols);
      const c = bC0 + (i % bCols);
      yield [r * store.colTotal + c, cell];
    }
  }
}

/** Number-typed strides for mixed-radix key resolution — strides[d] =
 *  ∏ itemIds[d+1..].length (last-dim-fastest, mirroring buildAxisKeys). */
function axisStrides(itemIds: string[][]): number[] {
  const strides = new Array<number>(itemIds.length);
  let acc = 1;
  for (let d = itemIds.length - 1; d >= 0; d--) { strides[d] = acc; acc *= Math.max(1, itemIds[d].length); }
  return strides;
}

/** Zero-wire key-at-index over the axis's effective-order item ids —
 *  mirrors the engine's axisItem mixed-radix: tuple[d] = ids[(index /
 *  strides[d]) % ids.length], f64-exact to 2^53. */
export function axisKeyAt(ax: AxisKeys, i: number): string[] | null {
  if (i < 0) return null;
  if (ax.full) return ax.full[i] ?? null;
  const hit = ax.win.get(i);
  if (hit) return hit;
  if (!ax.itemIds || !ax.strides) return null;
  const tuple = new Array<string>(ax.itemIds.length);
  for (let d = 0; d < ax.itemIds.length; d++) {
    const l = ax.itemIds[d];
    if (!l.length) return null;
    const it = l[Math.floor(i / ax.strides[d]) % l.length];
    if (it === undefined) return null;
    tuple[d] = it;
  }
  return tuple;
}

/** LRU-insert a resolved tuple into the bounded window. */
function winInsert(ax: AxisKeys, i: number, tuple: string[]): void {
  if (ax.win.size >= VIEWPORT_LIMITS.keyWinCap) {
    const oldest = ax.win.keys().next();
    if (!oldest.done) ax.win.delete(oldest.value);
  }
  ax.win.set(i, tuple);
}

/** plan-34 B1 — one resumable fill run per view, keyed on the mounted cells
 *  matrix (the runner is restartable: a same-shape reload refreshes the
 *  record in place, a new matrix replaces it). Replaces the one-shot fill
 *  IIFE: the eager chain streams the horizon window, then the ctx stays
 *  registered so a viewport scroll into unfetched rows demand-fills through
 *  the same band machinery (queue → in-flight → coverage → merge → notify). */
interface FillCtx {
  viewId: string;
  /** The mounted band store — the band write target AND the staleness key:
   *  the run dies when viewStates[viewId].cells moves on. */
  cells: CellStore;
  /** Axis leaf extents — replace the full rk/ck arrays (plan-39 E9.2):
   *  key tuples resolve window-sized from the view's key machinery. */
  rowTotal: number; colTotal: number;
  detail: ViewDetail;
  pageSel: Record<string, string>;
  pageSelKey: string;
  pageSelComplete: boolean;
  bandRows: number;
  anchor: number; fillStart: number; vRows: number;
  /** Horizon window in data rows — eager bands never issue outside it. */
  winLo: number; winHi: number;
  /** Fetched data-row intervals (normalized). UNFETCHED rows are exactly the
   *  rows outside coverage AND outside inFlight — the demand path marks them
   *  from coverage, never from the in-flight set. */
  coverage: [number, number][];
  /** Data rows with an outstanding band request — the dedupe set for
   *  demand regions overlapping a still-running chain's horizon edge. */
  inFlight: [number, number][];
  /** Fetched row-header indexes — headers follow cell coverage (F10). */
  hdrCoverage: [number, number][];
  /** Eager bands remaining (two-stream horizon order), [r0, n] pairs. */
  queue: [number, number][];
  /** Scroll-demand bands — drained ahead of the eager queue. */
  demand: [number, number][];
  /** plan-34 B2: prefetch lane — [r0, n, dir] pieces behind demand+eager;
   *  dir = the trajectory sign that queued them (reversal cancels). */
  prefetch: [number, number, number][];
  /** In-flight prefetch pieces — band-level cancel is impossible (the RPC
   *  is out), so reversal mark-skips: cancelled pieces still merge + cache. */
  prefetchInFlight: { lo: number; hi: number; dir: number; cancelled: boolean }[];
  /** Data rows landed via prefetch — the prefetchHit attribution set (⊆ coverage). */
  prefetchCov: [number, number][];
  /** Last sampled scroll velocity (px/ms, +down) — the trajectory signal. */
  vel: number;
  /** Scroll-stop debounce — the prefetch arm waits for the stream to quiet. */
  prefetchTimer: ReturnType<typeof setTimeout> | null;
  running: boolean;                       // a pumpFill is live
  finishing: boolean; finishAgain: boolean; // fillTail reentrancy guard
  winSnapDone: boolean;                   // the !packing windowed-snapshot pass ran this load
  /** Waiters released at pump quiescence — the initial chain's ctl ownership joins here. */
  waiters: (() => void)[];
  /** Bands that exhausted the retry — drives fillError + the cache-put gates. */
  failed: [number, number][];
  fmtRec: { xf: Uint32Array; stride: number } | null;
  fmtRev: number;
  fmtHit: boolean;
  fmtEntry: ResolutionEntry | null;
  fmtFlipped: boolean;
  fillRev: number;
  liveRev: number | null;
  lastNotify: number;
}

/** Default panel sizes, px (T-045); same as the CSS variables in styles.css. */
export const DEFAULT_LAYOUT: Required<UiLayout> = {
  leftDockWidth: 250, leftCollapsed: false, rightDockWidth: 280, rightCollapsed: false,
  rulePanelHeight: 200, rulePanelCollapsed: false,
  fnListWidth: 140, fnListCollapsed: false, dock: DEFAULT_DOCK,
  area: { kind: "pane", tid: "t_v_g0" },
};

export type SelMode = "cell" | "row" | "col" | "all";

export interface ViewState {
  viewId: string;
  viewName: string;
  cubeId: string;
  rowDimIds: string[];
  colDimIds: string[];
  pageDimIds: string[];
  pageSelections: Record<string, string>;
  /** plan-39 E9.2: axis leaf extents — the product rowTotal×colTotal is
   *  never materialized (replaces the full rowKeys/colKeys arrays). */
  rowTotal: number;
  colTotal: number;
  /** Per-axis key material — key-at-index resolves via `rowKeyAt` /
   *  `colKeyAt` / `rowKeyRange` / `colKeyRange`. */
  rowAxis: AxisKeys;
  colAxis: AxisKeys;
  /** Sparse header labels indexed by global leaf position. */
  rowHeaders: Map<number, string>;
  colHeaders: Map<number, string>;
  cells: CellStore | null;
  /** Cubes mid-hydration-storm for this view (plan-39 r27/F1) — written by
   *  the cells.hydrated wiring via `setCubePending`, read by the grid's
   *  pending-marker paint. Absent band slots on a pending cube resolve to
   *  the PENDING_CELL sentinel (cellAt). */
  pendingCubeIds: Set<string>;
  /** Visual grid row/col index -> cell-data index, published by MultilevelGrid.buildGrid.
   *  -1 = group/placeholder entry with no cell data. Selection state below is in VISUAL
   *  grid coordinates; translate through these maps before indexing cells/keys
   *  (Qt does the same via _leaf_row_index). Absent on flat grids -> identity map. */
  cellRowMap?: number[];
  cellColMap?: number[];
  selectedRow: number;
  selectedCol: number;
  selMode: SelMode;
  /** plan-39 E6 (F4): mode-shapes the contents — row/col modes hold leaf
   *  indices (Set<number>); cell mode holds "r,c" string keys (Set<string>)
   *  in VISUAL grid coordinates (multilevelGrid's cellKey convention), so
   *  persistence survives the session round-trip unchanged. */
  selIndices: Set<number> | Set<string>;
  anchorRow: number;
  anchorCol: number;
  /** Per-view column pixel widths (col_index → px), persisted by the engine. */
  colWidths: Record<number, number>;
  /** Per-view row-header level pixel widths (depth_or_index → px). */
  rowHeaderWidths: Record<number, number>;
  /** Header presentation — bundle pref (viewprefs.json), never model data. */
  presentation?: "normal" | "outline";
  /** Row-axis nesting level → extra child-depth indent steps (bundle pref). */
  levelIndent?: Record<string, number>;
  /** Set by jumpToErrorCell — the grid scrolls the new selection into view
   *  on the next selection paint. Transient. */
  revealCell?: boolean;
  /** A band fill exhausted its retries — the grid shows a subtle
   *  retry affordance instead of permanent sparse holes (plan-21 P1). */
  fillError?: boolean;
  /** Transient band-fill hint: the cells-rows range (cellRowMap space) the
   *  fill mutated since the last consumed "cells" notify. updateDataCells
   *  scopes its sig scan to it instead of walking every mounted cell; the
   *  reader clears it — absent/null means rescan everything. */
  cellsDirtyRows?: { lo: number; hi: number } | null;
  /** plan-34 B1: the fill runner's coverage set (sorted disjoint [lo,hi)
   *  data-row intervals with fetched cells) — live reference, mutated in
   *  place as bands land. Rows outside it are unfetched (they render the
   *  same sparse-hole hint as in-flight rows) until a scroll demand-fills
   *  them. Diagnostic/verification surface; the grid paints holes either way. */
  cellsCoverage?: [number, number][];
  loading: boolean;
}

/** One aggregate pane: a view tab strip + grid + optional rules subpane. A view lives
 *  in exactly one group at a time (dragging it out moves it, like VS Code). */
export interface ViewGroupState {
  id: string;
  tabs: { viewId: string; viewName: string }[];
  activeTab: string | null;
  /** The pane's rules subpane is completely hidable — this is that hide flag. */
  rulesOpen: boolean;
  /** rules subpane collapsed to just its section strip (pane separator). */
  rulesCollapsed: boolean;
  /** rules subpane height in px (session state — each pane owns its own, like split sizes). */
  rulesH?: number;
  /** The pane's lower-panel tab ("rules" | "calcflow" | "circrefs") — per-pane,
   *  unset groups fall back to the shared state.rulesTab default. */
  rulesTab?: string;
  /** Rule-shading: the pane-focused rule row (its cell coverage shades the
   *  grid). Transient inspection state — never serialized (serializeGroups
   *  allowlist must not add it). */
  selectedRuleId?: string | null;
  /** Rule-shading latch — which gesture came last: "rule" = a pane row click
   *  (grid coverage marks may show), "cell" = a grid selection (grid marks
   *  suppressed, pane claimant hatch shows). Always >=0 selection means marks
   *  can't be gated on selection existence — this latch is the gate.
   *  Transient — never serialized. */
  ruleMarkSource?: "rule" | "cell";
  /** One-shot jump target set by "Go to Source Rule" on an error cell: the
   *  rules pane scrolls to the rule and marks the dead ref's text span.
   *  Transient — never serialized. */
  ruleSourceJump?: { ruleId: string; span?: [number, number] };
}

/** Where a dropped view tab lands relative to its target pane. */
export type AreaSide = "left" | "right" | "top" | "bottom" | "center";

/** Split tree for the workspace: EVERY leaf is a pane — `tid` resolves through
 *  `layout.dock.panes` to member units (`p:<panel>` / `v:<gid>`). A solo views
 *  pane is `[v:gN]`; merged panes mix units (Info+Assistant style). */
export type AreaNode = WorkspaceAreaNode;

/** A tree leaf reference — every leaf is a pane (`tid` in `layout.dock.panes`). */
export type AreaLeaf = { kind: "pane"; tid: string };

/** Where a pane lives: an edge-zone slot or a view-area leaf (tid in both cases). */
export type ToolPaneHome = { kind: "zone"; zone: DockZoneId; tid: string } | { kind: "leaf"; tid: string };

export interface AppState {
  connected: boolean;
  statusMessage: string;
  /** What the host says to do about a lost connection ("" when connected or none given); shown as a banner. */
  statusHint: string;
  showSystemElements: boolean;
  endpoint: string;
  dimensions: DimSummary[];
  cubes: CubeSummary[];
  views: ViewSummary[];
  workspaceSummary: WorkspaceSummary | null;
  rules: RuleDTO[];
  ruleOrder: string[];
  activeView: ViewState | null;
  openTabs: { viewId: string; viewName: string }[];
  activeTab: string | null;
  focusPath: string;
  selectionStats: Record<string, any>;
  /** Status-bar stats widget: which metrics render (Qt _selection_stats_actions).
   *  In-memory like Qt; empty set == "None" checked. */
  statsMetrics: Set<"selcount" | "count" | "counta" | "sum" | "avg" | "min" | "max">;
  statsSci: boolean;
  dirty: boolean;
  /** plan-26 S2: engine-emitted monotonic workspace epoch (u64) — bumped on
   *  every mutation/undo/redo/load, never reset in-process. null on engines
   *  predating the field: the no-op save gate and epoch-driven dirty ● stay
   *  disabled and the legacy `dirty` flag keeps working. */
  workspaceEpoch: number | null;
  /** plan-26 S2: epoch whose bytes were last persisted (or the loaded
   *  baseline — a freshly loaded workspace IS the saved state).
   *  `workspaceEpoch === lastSavedEpoch` ⇒ nothing to save. */
  lastSavedEpoch: number | null;
  /** plan-26 S3: a save is in flight — the status bar shows "Saving…". */
  saving: boolean;
  /** plan-26 r4-J1: Date.now() of the last completed save — the status
   *  bar's "saved HH:MM". null = never saved (or just loaded). */
  lastSavedAt: number | null;
  filePath: string | null;
  /** From the host config: native Open/Save dialogs (VS Code) or a text field (browser). */
  nativeFileDialogs: boolean;
  /** Host answers `fsList` (bridge): Open/Save use a server-side file-browser dialog. */
  serverFileBrowse: boolean;
  /** From the host config: absolute folder for default file paths in the text field. */
  defaultDir: string;
  /** Connected engine's build string (status-bar version chip); "" when unknown. */
  engineVersion: string;
  /** Host extension's build string; "" when the host isn't the VS Code extension. */
  extVersion: string;
  /** Host repo's full commit sha (om-tools-web on web, om-tools in the
   *  extension) — drives the `git` element in the status bar. */
  hostGitSha: string;
  /** getConfig has resolved (or failed): the status bar's git/version fallbacks
   *  to the webview bundle's own build stamp only mean something once we know
   *  the host can't report — on the web that stamp is the WRONG repo
   *  (om-tools, not om-tools-web), so it must not show pre-config. */
  hostInfoLoaded: boolean;
  /** TS runtime's build string; "" when the backend can't report one. */
  tsRuntimeVersion: string;
  canUndo: boolean;
  canRedo: boolean;
  undoDesc: string;
  redoDesc: string;
  engineType: string;
  depTrackingEnabled: boolean;
  /** Edits seen on command.*.succeeded while depTrackingEnabled was false —
   *  the status-bar pill's "·N pending" count. Client-side and approximate. */
  pendingEditsWhileUntracked: number;
  /** Bumped when a refetch flips depTrackingEnabled and the change did not
   *  originate from this client's own toggle — the pill flashes on change. */
  depTrackingFlipSeq: number;
  /** User-facing calc mode (plan: calc-modes-excel-parity). Engine-session
   *  state — engine is authoritative; always read, never remembered. */
  calculationMode: "automatic" | "manual";
  /** False once the engine has failed to answer get_calculation_mode —
   *  old zig/Python runtimes lack the RPC; the pill then falls back to
   *  the dep-tracking display. Legacy, kept for compat — remove when
   *  support for socket engines without get_calculation_mode is dropped. */
  calcModeAvailable: boolean;
  /** Engine-reported dirty cells awaiting recompute — the pill's
   *  "·N pending" under Manual. */
  calcDirtyCount: number;
  /** Bumped when a refetch flips calculationMode and the change did not
   *  originate from this client's own toggle — the pill flashes. */
  calcModeFlipSeq: number;
  mtEnabled: boolean;
  isRemote: boolean;
  dockVisible: { browser: boolean; info: boolean; format: boolean; perf: boolean; timeline: boolean; rules: boolean; assistant: boolean; flow: boolean; functions: boolean };
  /** Shared lower panel's active tab ("rules" | "calcflow" | "circrefs") — session-restored. */
  rulesTab: string;
  /** Aggregate panes (Quantrix editor groups): each group owns a tab list, an active
   *  tab and its own rules subpane. `openTabs`/`activeTab`/`activeView` remain the
   *  FOCUSED group's mirrors — kept in sync by syncViewMirror() so unscoped readers
   *  (menus, status bar, actions) never need to know about groups. */
  viewGroups: ViewGroupState[];
  /** Loaded ViewState keyed by viewId — two panes can show different views at once. */
  viewStates: Record<string, ViewState>;
  focusedGroup: string;
  /** Split tree describing how group panes tile the views area (runtime only). */
  viewArea: AreaNode;
  /** Left column / bottom panel sizes and collapsed state (T-045). Sizes change without notify() while
   *  dragging; notify() only when a panel collapses or expands. Persisted via api.saveUiState. */
  layout: Required<UiLayout>;
  /** Display options (Tools → Options). Persisted via api.saveUiState. */
  options: Required<UiOptions>;
}

type Listener = () => void;

export class Store {
  state: AppState = {
    connected: false,
    statusMessage: "disconnected",
    statusHint: "",
    showSystemElements: false,
    endpoint: "",
    dimensions: [],
    cubes: [],
    views: [],
    workspaceSummary: null,
    rules: [],
    ruleOrder: [],
    activeView: null,
    openTabs: [],
    activeTab: null,
    focusPath: "OM Core",
    selectionStats: {},
    statsMetrics: new Set(["avg", "sum"]),   // Qt default: Average and Sum enabled
    statsSci: false,
    dirty: false,
    workspaceEpoch: null,
    lastSavedEpoch: null,
    saving: false,
    lastSavedAt: null,
    filePath: null,
    nativeFileDialogs: false,
    serverFileBrowse: false,
    defaultDir: "",
    engineVersion: "",
    extVersion: "",
    hostGitSha: "",
    hostInfoLoaded: false,
    tsRuntimeVersion: "",
    canUndo: false,
    canRedo: false,
    undoDesc: "",
    redoDesc: "",
    engineType: "python",
    depTrackingEnabled: true,
    pendingEditsWhileUntracked: 0,
    depTrackingFlipSeq: 0,
    calculationMode: "automatic",
    calcModeAvailable: true,
    calcDirtyCount: 0,
    calcModeFlipSeq: 0,
    mtEnabled: false,
    isRemote: false,
    // perf/timeline are outside the MVP (their View menu items are disabled), so start hidden.
    dockVisible: { browser: true, info: false, format: false, perf: false, timeline: false, rules: true, assistant: false, flow: true, functions: false },
    rulesTab: "rules",
    viewGroups: [{ id: "g0", tabs: [], activeTab: null, rulesOpen: true, rulesCollapsed: false }],
    viewStates: {},
    focusedGroup: "g0",
    viewArea: { kind: "pane", tid: "t_v_g0" },
    layout: { ...DEFAULT_LAYOUT, dock: structuredClone(DEFAULT_DOCK) },
    options: { ...DEFAULT_OPTIONS },
  };
  api: OmApi;
  private listeners = new Set<Listener>();
  private uiEventListeners = new Set<(name: string) => void>();
  /** Set for the whole duration of applySession — restored panes/tabs/subpanes are not
   *  "first use". UI-event subscribers check it to suppress tips mid-restore (T-tips). */
  private restoring = false;
  isRestoring() { return this.restoring; }
  /** Why the in-flight notify() is running — a subscriber whose rebuild is expensive,
   *  or whose DOM may be the target of a press in progress, can skip a reason that
   *  cannot change what it renders. "focus" = only focusedGroup moved. "cells" =
   *  ONLY the cell store's contents mutated — structure (axes/cellRowMap),
   *  formatTable, view identity and all non-cell viewState fields are unchanged.
   *  Rebuilding the press target mid-gesture makes browsers retarget the rest of
   *  the gesture (mousedown/click) to a live ancestor, losing the cell/header hit. */
  notifyReason: string | null = null;
  dimCache = new Map<string, DimDetail>();
  cubeCache = new Map<string, any>();

  constructor(api: OmApi) {
    this.api = api;
    this.state.options = { ...DEFAULT_OPTIONS, ...(api.loadUiState()?.options ?? {}) };
    applyMarkColors(this.state.options);
  }

  /** Persist + apply display options; a set() repaint follows via subscribers. */
  setOptions(patch: UiOptions) {
    this.set({ options: { ...this.state.options, ...patch } });
    applyMarkColors(this.state.options);
    this.api.updateUiState({ options: this.state.options });
    // App-level listeners outside the webview bundle (om-tools-web Assistant
    // panel) get a DOM event — it is a no-op where nothing listens.
    document.dispatchEvent(new CustomEvent("omCore.optionsChanged", { detail: this.state.options }));
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    const unsub = () => this.listeners.delete(fn);
    this.capture?.add(unsub);
    return unsub;
  }
  notify(reason?: string) {
    if (this.notifyDepth > 0) {
      // Suspended — heavy (full-render) notifies are recorded and coalesce
      // into one emit at resume; a held transaction also re-arms the quiet
      // timer so the suspension outlives the trailing engine-echo burst.
      // Disjoint reasons can't merge — a mismatch escalates to generic (a
      // superset repaint covering every pending surface), so a later
      // "cells" never downgrades a held structural repaint. Surgical
      // reasons pass through: a click's selection paint must stay instant
      // even mid-hold.
      const soft = reason === "selection" || reason === "focus" || reason === "stats";
      if (!soft) {
        if (!this.pendingHeavy) this.pendingHeavy = { reason };
        else if (this.pendingHeavy.reason !== reason) this.pendingHeavy = { reason: undefined };
        this.bumpQuiet();
        return;
      }
    }
    this.notifyReason = reason ?? null;
    // A throwing subscriber must not starve the rest — or unwind into a caller
    // mid-gesture (a drag's update→set→apply→notify chain dies with it).
    for (const l of [...this.listeners]) {
      try { l(); } catch (e) { console.error("[state] notify subscriber failed", e); }
    }
    this.notifyReason = null;
  }

  /** Notify coalescing for multi-step mutations. Without it every step's
   *  notify() — and every asynchronously delivered engine echo of those
   *  steps — triggers a full grid rebuild, so the user sees each
   *  intermediate state as jitter (a column reorder paints the drag's
   *  in-between layouts ~10x). Suspend around the ops, repaint the final
   *  state directly, then resumeWhenQuiet(): the echo tail (refreshModel,
   *  recalc → reloadOpenViews) arrives while still suspended and collapses
   *  into one deferred emit once notifies go quiet. */
  private notifyDepth = 0;
  /** Per-view load coalescing — see loadView's head comment. */
  private loadCtl = new Map<string, { inFlight: boolean; pending: boolean }>();
  /** plan-34 B1: the resumable fill runner per view — lives past loadView's
   *  return so demand fetch (viewport scroll into unfetched rows) re-enters
   *  the same band machinery. Replaced on every fill start; stale runs kill
   *  themselves via the cells-identity check. */
  private fillCtx = new Map<string, FillCtx>();
  private pendingHeavy: { reason?: string } | null = null;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private quietCapTimer: ReturnType<typeof setTimeout> | null = null;
  private quietMs = 0;
  suspendNotify() { this.notifyDepth++; }
  resumeNotify() {
    if (--this.notifyDepth > 0) return;
    this.clearQuiet();
    const h = this.pendingHeavy;
    this.pendingHeavy = null;
    if (h) this.notify(h.reason);
  }
  /** End the current suspension only after heavy notifies go quiet for
   *  `quietMs` — trailing engine echoes each re-arm the timer. `capMs`
   *  bounds the hold so a sustained external command stream can't suspend
   *  painting forever. */
  resumeWhenQuiet(quietMs = VIEWPORT_LIMITS.resumeQuietMs, capMs = VIEWPORT_LIMITS.resumeQuietCapMs) {
    if (this.notifyDepth <= 0) return;
    this.quietMs = quietMs;
    this.clearQuiet();
    this.quietTimer = setTimeout(() => this.finishQuiet(), quietMs);
    this.quietCapTimer = setTimeout(() => this.finishQuiet(), capMs);
  }
  private bumpQuiet() {
    if (this.quietTimer === null) return;
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => this.finishQuiet(), this.quietMs);
  }
  private finishQuiet() {
    this.clearQuiet();
    // Depth may be >0 only from this hold — resume emits the coalesced notify.
    while (this.notifyDepth > 0) this.resumeNotify();
  }
  private clearQuiet() {
    if (this.quietTimer !== null) { clearTimeout(this.quietTimer); this.quietTimer = null; }
    if (this.quietCapTimer !== null) { clearTimeout(this.quietCapTimer); this.quietCapTimer = null; }
  }

  /** Run a mutation chain under suspended notify(): every step's notify() —
   *  and the async engine echoes it schedules (command.*.succeeded →
   *  recalc → reloadOpenViews behind a 200ms debounce) — would otherwise
   *  repaint a half-applied intermediate state. fn() runs to completion;
   *  the held notifies emit once for the final state, then a second hold
   *  absorbs the trailing echo burst until quiet. Same contract as the
   *  grid's drop path. */
  async mutationWindow(fn: () => Promise<void>) {
    this.suspendNotify();
    try { await fn(); }
    finally {
      this.resumeNotify();        // one emit for the final state
      this.suspendNotify();       // hold again for the echo tail
      this.resumeWhenQuiet();
    }
  }

  /** Typed UI-action events for app-level observers (T-tips onboarding): a GUI-local
   *  signal channel (a-07 permits it for UI-only concerns), not the engine MessageBus.
   *  Kebab-case names; `emitUiEvent` is fire-and-forget like `notify()` — a throwing
   *  subscriber is logged and dropped, it must never unwind into the caller. */
  onUiEvent(fn: (name: string) => void): () => void {
    this.uiEventListeners.add(fn);
    return () => this.uiEventListeners.delete(fn);
  }
  emitUiEvent(name: string) {
    for (const l of [...this.uiEventListeners]) {
      try { l(name); } catch (e) { console.error("[state] uiEvent subscriber failed", e); }
    }
  }

  /** While set, every subscribe() also lands in this bag. See captureSubscriptions(). */
  private capture: Set<() => void> | null = null;
  /** Views that last loaded all-blank — dedups the diagnostic warn per
   *  blank episode (cleared when the view returns non-blank). */
  private blankWarned = new Set<string>();
  /** plan-25 D4: workspace-scoped interned format table — cells carry
   *  `xfId` (u16) into it instead of the six per-cell format string fields.
   *  Per-view state holds only the cell → xfId resolution; the table is
   *  recreated on workspace load (fmtrecs are pure functions of spec
   *  strings, so identical specs across cubes intern once). */
  formatTable = new FormatTable();
  /** plan-25 D4 piece 3: per-view resolution-map cache — (viewId,
   *  pageSelection, eval_workspace_revision) → resolved xfId map. Its
   *  entries reference this formatTable's xfIds, so it must die with the
   *  table — both are cleared together on workspace load / runtime swap
   *  (the engine's revision counter resets there too). */
  private fmtResCache = new ResolutionCache();
  /** plan-27 S1: per-view completed-matrix cache — the value-level twin of
   *  fmtResCache; a warm tab switch installs cells outright (zero
   *  evaluate_cells). Global cell budget + revision/epoch gating live in
   *  BandCache; cleared on load/runtime-replace and on undo/redo. */
  private bandCache = new BandCache();
  /** plan-22 F1-fallback: while true, band fills request channel-packed
   *  cell_range. A successful packed reply lacking the `channels` key means
   *  the backend ignored the params (stock python runtime) — pin false for
   *  the session and revert to values-only bands + the snapshot pair. Reset
   *  on workspace load / runtime swap so a packing backend re-detects. */
  private packing = true;

  /** Run fn() and collect every subscription it makes (components subscribe inside render());
   *  `dispose` releases them all at once. Lets the shell rebuild a subtree without leaking
   *  listeners onto detached DOM (T-dock body swap on the docking option toggle). */
  captureSubscriptions<T>(fn: () => T): { result: T; dispose: () => void } {
    const bag = new Set<() => void>();
    const prev = this.capture;
    this.capture = bag;
    try {
      const result = fn();
      return { result, dispose: () => { for (const u of bag) u(); bag.clear(); } };
    } finally {
      this.capture = prev;
    }
  }

  /** Register a cleanup callback into the active capture bag — for listeners that
   *  are not store subscriptions (e.g. window events wired inside a body build). */
  onDispose(fn: () => void): void { this.capture?.add(fn); }

  set(partial: Partial<AppState>) { Object.assign(this.state, partial); this.notify(); }

  setStatus(connected: boolean, message: string, hint = "") {
    this.state.connected = connected;
    this.state.statusMessage = message;
    this.state.statusHint = connected ? "" : hint;
    this.notify();
  }

  markDirty(d = true) { this.state.dirty = d; this.notify(); }

  // ── plan-26 S2/S3: save epoch tracking + serial save queue ──

  /** Merge an engine-emitted `workspace_epoch` (workspace_summary /
   *  dependency_metrics / save replies). The FIRST sighting after a load or
   *  fresh runtime is adopted as the saved baseline — a freshly loaded
   *  workspace is the persisted state — UNLESS edits already landed
   *  (dirty flag set): absorbing a post-edit epoch as "saved" would
   *  falsely un-light the ●. null/absent values are ignored: never gate
   *  against an absent counter. */
  noteWorkspaceEpoch(raw: any) {
    const e = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    if (e === null) return;
    this.state.workspaceEpoch = e;
    if (this.state.lastSavedEpoch === null && !this.state.dirty) this.state.lastSavedEpoch = e;
  }

  /** plan-26 r4-J1: the dirty ● — epoch drift when the engine reports it
   *  (catches MCP/second-client edits the local flag can't see), else the
   *  legacy flag. */
  get dirtyNow(): boolean {
    const s = this.state;
    if (s.workspaceEpoch !== null && s.lastSavedEpoch !== null)
      return s.workspaceEpoch !== s.lastSavedEpoch;
    return s.dirty;
  }

  /** plan-26 S2 no-op gate: the workspace provably hasn't moved since the
   *  last successful save AND the destination is unchanged → a repeat save
   *  completes without re-serializing. `sameTarget` is the caller's claim
   *  that it would write the same file (same path / retained handle).
   *  Disabled — never true — on engines without workspace_epoch. */
  epochGateHit(sameTarget: boolean): boolean {
    const s = this.state;
    return sameTarget && s.workspaceEpoch !== null && s.lastSavedEpoch !== null
      && s.workspaceEpoch === s.lastSavedEpoch;
  }

  /** Record a completed save: epoch E's bytes are persisted → dirty clears,
   *  "saved HH:MM" stamps. `epoch` is the capture-time epoch the serialize
   *  carried (absent → the latest observed workspaceEpoch; still absent →
   *  the gate simply stays off). */
  noteSaved(epoch?: number | null) {
    if (typeof epoch === "number" && Number.isFinite(epoch)) {
      // The save reply's epoch is a fresh engine observation — stamp BOTH
      // fields. Storing only lastSavedEpoch while workspaceEpoch still holds
      // a stale merged value leaves the ● lit on a clean save. A mutation
      // that genuinely landed post-capture re-advances workspaceEpoch on
      // the next merge and relights the ● honestly.
      this.state.lastSavedEpoch = epoch;
      this.state.workspaceEpoch = epoch;
    } else if (this.state.workspaceEpoch !== null) this.state.lastSavedEpoch = this.state.workspaceEpoch;
    this.state.lastSavedAt = Date.now();
    this.state.dirty = false;
    this.state.saving = false;
    this.notify();
  }

  /** plan-26 S5: one serial save queue — pending saves coalesce, never
   *  interleave (the VS Code save/backup race class: two streaming writes
   *  to overlapping targets must not interleave temp+rename sequences). */
  private saveTail: Promise<unknown> = Promise.resolve();
  private saveActive = 0;
  /** A save is running or queued — callers coalesce a duplicate trigger. */
  get saveBusy(): boolean { return this.saveActive > 0; }
  enqueueSave<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.saveTail.then(async () => {
      this.saveActive++;
      try { return await fn(); }
      finally { this.saveActive--; }
    });
    this.saveTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** File name for the title and the status bar; `New_Model.json` while the workspace has no file. */
  fileName(): string { return this.state.filePath ? this.state.filePath.split(/[\\/]/).pop() || this.state.filePath : "New_Model.json"; }

  isSystem(name: string): boolean { return typeof name === "string" && name.startsWith("%"); }
  visibleDims(): DimSummary[] { return this.state.showSystemElements ? this.state.dimensions : this.state.dimensions.filter((d) => !this.isSystem(d.name)); }
  visibleCubes(): CubeSummary[] { return this.state.showSystemElements ? this.state.cubes : this.state.cubes.filter((c) => !this.isSystem(c.name)); }
  visibleViews(): ViewSummary[] { return this.state.showSystemElements ? this.state.views : this.state.views.filter((v) => !this.isSystem(v.name)); }

  dimName(dimId: string): string {
    const d = this.dimCache.get(dimId);
    if (d) return d.name;
    const sum = this.state.dimensions.find((x) => x.id === dimId);
    return sum?.name || dimId.slice(0, 8);
  }
  dimIsSeq(dimId: string): boolean {
    const d = this.dimCache.get(dimId);
    return !!(d && (d as any).dim_type === "seq");
  }
  dimItems(dimId: string): { id: string; name: string }[] {
    const d = this.dimCache.get(dimId);
    return d?.items || [];
  }
  async ensureDimCache(dimIds: string[]) {
    const missing = dimIds.filter((id) => !this.dimCache.has(id));
    if (!missing.length) return;
    const details = await Promise.all(missing.map((id) => this.api.dimensionDetail(id).catch(() => null)));
    for (const d of details) if (d) this.dimCache.set(d.id, d);
  }

  invalidateDimCache(dimId?: string) {
    if (dimId) this.dimCache.delete(dimId);
    else { this.dimCache.clear(); this.cubeCache.clear(); }
  }

  /** `dimension_ids` of a cube in cube order (the `@` channel included), once `ensureCubeDetail` has run. */
  cubeDimensionIds(cubeId: string): string[] | null {
    const ids = this.cubeCache.get(cubeId)?.dimension_ids;
    return Array.isArray(ids) ? ids : null;
  }
  /** Loads `cube_detail` once per cube; a failure is cached too (as `{}`), so callers do not retry in a loop.
   *  Dropped with the dimension cache on structure changes and when another workspace is loaded. */
  async ensureCubeDetail(cubeId: string) {
    if (this.cubeCache.has(cubeId)) return;
    let detail: any = null;
    try { detail = await this.api.cubeDetail(cubeId); } catch { /* fall through: cached as empty */ }
    this.cubeCache.set(cubeId, detail || {});
  }

  /** Set by openOptions() before it sends set_dependency_tracking — the next
   *  flag refetch is our own toggle's echo, not an external flip. */
  private depTrackingToggledLocally = false;
  noteLocalDepTrackingToggle() { this.depTrackingToggledLocally = true; }

  /** command.*.succeeded accounting for the recalc pill's "·N pending": edits
   *  made while tracking is off can't have marked dependents dirty. Recalc
   *  echoes do NOT clear the count while off — the topic carries no scope, a
   *  dirty-scope recalc recomputes nothing untracked, and scheduleExternalRefresh
   *  fires a no-op one after every external command. Reset happens on the flag
   *  refetching true and on workspace (re)load. */
  notePendingEdit(cmd: string | undefined) {
    if (this.state.depTrackingEnabled || !cmd) return;
    if (cmd === "set_dependency_tracking" || cmd === "run_recalculation" || cmd === "recompute_dirty") return;
    this.set({ pendingEditsWhileUntracked: this.state.pendingEditsWhileUntracked + 1 });
  }

  /** Merge a refetched dep-tracking flag into state. A flip that did not
   *  originate from this client's own toggle bumps depTrackingFlipSeq → the
   *  pill flashes; refetching true also drains the pending counter. */
  private applyDepTracking(raw: any) {
    const depEnabled = typeof raw === "boolean" ? raw
      : (raw?.dependency_tracking_enabled ?? this.state.depTrackingEnabled);
    const flipped = depEnabled !== this.state.depTrackingEnabled;
    const externalFlip = flipped && !this.depTrackingToggledLocally;
    this.depTrackingToggledLocally = false;
    this.set({
      depTrackingEnabled: depEnabled,
      depTrackingFlipSeq: this.state.depTrackingFlipSeq + (externalFlip ? 1 : 0),
      pendingEditsWhileUntracked: depEnabled ? 0 : this.state.pendingEditsWhileUntracked,
    });
  }

  /** Direct flag refetch — used after this client's own toggle so the pill
   *  doesn't depend on the command echo round-trip to show truth. */
  async refreshDepTracking() {
    const dep = await this.api.diagnosticsDependencyTrackingState().catch(() => null);
    if (dep !== null) this.applyDepTracking(dep);
  }

  /** Merge a refetched calc-mode state into store. Same external-flip
   *  flash semantics as depTracking — calcModeFlipSeq bumps when the
   *  change didn't originate from this client's own toggle. */
  noteLocalCalcModeToggle() { this.calcModeToggledLocally = true; }
  private calcModeToggledLocally = false;
  private applyCalcMode(raw: any) {
    const mode: "automatic" | "manual" = raw?.mode === "manual" ? "manual" : "automatic";
    const flipped = mode !== this.state.calculationMode;
    const externalFlip = flipped && !this.calcModeToggledLocally;
    this.calcModeToggledLocally = false;
    this.set({
      calculationMode: mode,
      calcModeFlipSeq: this.state.calcModeFlipSeq + (externalFlip ? 1 : 0),
      calcDirtyCount: typeof raw?.dirty_count === "number" ? raw.dirty_count : this.state.calcDirtyCount,
    });
  }

  async refreshCalcMode() {
    const cm = await this.api.calculationModeState().catch(() => null);
    if (cm !== null) {
      if (!this.state.calcModeAvailable) this.set({ calcModeAvailable: true });
      this.applyCalcMode(cm);
    } else if (this.state.calcModeAvailable) {
      this.set({ calcModeAvailable: false });
    }
  }

  async refreshModel() {
    const [dims, cubes, views, ws, dep, cm] = await Promise.all([
      this.api.dimensionList(),
      this.api.cubeList(),
      this.api.viewList(),
      this.api.workspaceSummary(),
      this.api.diagnosticsDependencyTrackingState().catch(() => null),
      this.api.calculationModeState().catch(() => null),
    ]);
    this.set({ dimensions: dims.dimensions, cubes: cubes.cubes, views: views.views, workspaceSummary: ws });
    // plan-26 S2: workspace_epoch piggybacks on workspace_summary — every
    // refreshModel keeps the save gate and the dirty ● current.
    this.noteWorkspaceEpoch(ws?.workspace_epoch);
    if (dep !== null) this.applyDepTracking(dep);
    if (cm !== null) {
      if (!this.state.calcModeAvailable) this.set({ calcModeAvailable: true });
      this.applyCalcMode(cm);
    } else if (this.state.calcModeAvailable) {
      this.set({ calcModeAvailable: false });
    }
    this.syncTabsWithViews();
    // Externally-driven changes (MCP agent, second client) re-run refreshModel via
    // event.* subscriptions but never invalidateDimCache — a dim cached before its
    // items existed stays stale and stacked axes render raw item_ids. dimension_list
    // already returns item_list; drop entries that no longer match it.
    const freshIds = new Set(dims.dimensions.map((d) => d.id));
    for (const id of [...this.dimCache.keys()]) if (!freshIds.has(id)) this.dimCache.delete(id);
    for (const s of dims.dimensions) {
      const c = this.dimCache.get(s.id);
      if (!c) continue;
      const list = s.item_list;
      const sameItems = list
        ? c.items.length === list.length && c.items.every((it, i) => it.id === list[i].id && it.name === list[i].name)
        : c.items.length === s.items;
      if (c.name !== s.name || !sameItems) this.dimCache.delete(s.id);
    }
    // cubeCache: evict deleted cubes and cubes whose attached-dim list changed.
    // cube_list carries only the count, but attach/detach always moves it —
    // evicting by count keeps every other cube's `↳` children rendered
    // (a blanket clear made all expanded cube nodes flash empty for seconds).
    const freshCubeIds = new Set(cubes.cubes.map((c) => c.id));
    for (const id of [...this.cubeCache.keys()]) if (!freshCubeIds.has(id)) this.cubeCache.delete(id);
    for (const c of cubes.cubes) {
      const cached = this.cubeCache.get(c.id);
      if (!cached) continue;
      const ids = cached.dimension_ids;
      if (!Array.isArray(ids) || ids.length !== c.dimensions) this.cubeCache.delete(c.id);
    }
    // dimension_list has no dim_type, so the Model Browser knew "sequential" only for dimensions of an opened view.
    // Fetch the missing details once (the cache lives until the next model load), then redraw (issue #2).
    const missing = dims.dimensions.some((d) => !this.dimCache.has(d.id));
    if (missing) this.ensureDimCache(dims.dimensions.map((d) => d.id)).then(() => this.notify()).catch(() => {});
  }

  /** Tabs follow the runtime's views: a deleted view (Delete View, Delete Cube) loses its tab, a renamed one
   *  its old name. When the active view is gone the first remaining tab opens, or none. */
  private syncTabsWithViews() {
    const byId = new Map(this.state.views.map((v) => [v.id, v.name]));
    let changed = false;
    const reload: string[] = [];
    for (const g of this.state.viewGroups) {
      const kept = g.tabs.filter((t) => byId.has(t.viewId));
      if (kept.length !== g.tabs.length) changed = true;
      for (const t of kept) { const n = byId.get(t.viewId)!; if (t.viewName !== n) { t.viewName = n; changed = true; } }
      g.tabs = kept;
      if (g.activeTab && !byId.has(g.activeTab)) {
        g.activeTab = kept[0]?.viewId ?? null;
        this.clearRuleSelection(g);
        if (g.activeTab) reload.push(g.activeTab);
        changed = true;
      }
    }
    for (const id of Object.keys(this.state.viewStates)) {
      if (!this.groupForView(id)) { delete this.state.viewStates[id]; this.bandCache.evictView(id); this.loadCtl.delete(id); this.fillCtx.delete(id); changed = true; }
    }
    if (!changed) return;
    this.syncViewMirror();
    for (const vid of reload) void this.loadView(vid);
    this.notify();
  }

  /** Qt `_finalize_structure_change`: after creating or deleting dimensions, items, cubes, views —
   *  model browser, rules and the active view are reloaded; `focus` opens a new view (New Cube, New View). */
  async afterStructureChange(focus?: { viewId: string; viewName: string }) {
    await this.mutationWindow(async () => {
      this.markDirty();
      // No blanket dim/cube cache clear here — refreshModel prunes surgically,
      // so expanded cube nodes keep their children instead of flashing empty.
      try { await this.refreshModel(); await this.refreshRules(); }
      catch (e: any) { await alertDialog("Refresh failed", e?.message || String(e)); return; }
      if (focus) await this.openView(focus.viewId, focus.viewName);
      else if (this.state.activeView && this.state.views.some((v) => v.id === this.state.activeView!.viewId)) await this.loadView(this.state.activeView.viewId);
    });
  }

  async refreshUndoState() {
    try {
      const s = await this.api.undoState();
      const next = { canUndo: s.can_undo, canRedo: s.can_redo, undoDesc: s.undo_description || "", redoDesc: s.redo_description || "" };
      const cur = this.state;
      // Every activity burst ends here — skip set() (and its notify) when the
      // engine reports byte-identical undo state, or poll tails repaint forever.
      if (next.canUndo === cur.canUndo && next.canRedo === cur.canRedo
        && next.undoDesc === cur.undoDesc && next.redoDesc === cur.redoDesc) return;
      this.set(next);
    } catch {}
  }

  async openView(viewId: string, viewName: string) {
    // A view already open in another pane gets focused there, not duplicated.
    const gid = this.groupForView(viewId) ?? this.state.focusedGroup;
    const g = this.group(gid)!;
    if (!g.tabs.find((t) => t.viewId === viewId)) g.tabs.push({ viewId, viewName });
    if (g.activeTab !== viewId) this.clearRuleSelection(g);
    g.activeTab = viewId;
    this.setFocusedGroup(gid);
    this.syncViewMirror();
    this.notify();
    await this.loadView(viewId);
  }

  async loadView(viewId: string) {
    const cur = this.state.viewStates[viewId];
    // Coalesce re-entrant loads while one is in flight (await-chain, skeleton,
    // or the banded fill it launched): each interleaving load replaces
    // viewStates, orphans the in-flight fetch via the staleness check, and
    // re-pays skeleton+backfill+fetch — measured as the residual zf-0058
    // rebuild storm. Mark and run ONE deferred load at the end instead. The
    // ctl record lives off viewStates so it survives vs replacement.
    const ctl = this.loadCtl.get(viewId) ?? { inFlight: false, pending: false };
    this.loadCtl.set(viewId, ctl);
    if (ctl.inFlight) { ctl.pending = true; return; }
    ctl.inFlight = true;
    let fillOwnsCtl = false;
    // plan-22 F2: re-activating an already-painted view (cells != null — e.g.
    // a tab switch inside the apply window) runs the whole chain quiet so it
    // never re-arms the "Rendering views…" overlay. cells == null is the
    // non-quiet discriminator: cold first paint keeps the pane request non-quiet,
    // which is what opens the backend's prewarm gate (firstRender.lastAt).
    const quiet = cur?.cells != null;
    if (!cur) {
      const prefs = this.viewPrefsByView[viewId];
      this.state.viewStates[viewId] = { viewId, viewName: "", cubeId: "", rowDimIds: [], colDimIds: [], pageDimIds: [], pageSelections: {}, rowTotal: 0, colTotal: 0, rowAxis: { total: 0, itemIds: null, strides: null, full: null, win: new Map() }, colAxis: { total: 0, itemIds: null, strides: null, full: null, win: new Map() }, rowHeaders: new Map(), colHeaders: new Map(), cells: null, pendingCubeIds: new Set(), selectedRow: -1, selectedCol: -1, selMode: "cell", selIndices: new Set<number>(), anchorRow: 0, anchorCol: 0, colWidths: {}, rowHeaderWidths: {}, presentation: prefs?.presentation, levelIndent: prefs?.levelIndent ? { ...prefs.levelIndent } : undefined, loading: true };
    } else {
      cur.loading = true;
    }
    this.syncViewMirror();
    this.notify();
    try {
      const detail = await this.api.viewDetail(viewId, quiet);
      const allDimIds = [...detail.row_dim_ids, ...detail.col_dim_ids, ...detail.page_dim_ids];
      await this.ensureDimCache(allDimIds);
      // One page_selection query per page dimension (the runtime has no "all selections" query).
      const pageSel: Record<string, string> = {};
      await Promise.all(detail.page_dim_ids.map(async (dimId: string) => {
        try {
          const ps = await this.api.pageSelection(viewId, dimId);
          if (ps?.item_id) pageSel[dimId] = ps.item_id;
        } catch (e) {
          // Non-fatal: grid data still uses the view's server-side selection; only the page chip label may be stale.
          console.error(`[state] page_selection failed for dim ${dimId}`, e);
        }
      }));
      // plan-39 E9.2: axes load via the ranged probe — a `total` reply
      // ships only the extent (key tuples resolve on demand); a legacy
      // unbounded reply ships the whole list (compat). Both paths carry
      // only `total` + resolution material — never a product of them.
      const rowAx = await this.loadAxisKeys(viewId, "row", detail.row_dim_ids);
      const colAx = await this.loadAxisKeys(viewId, "col", detail.col_dim_ids);
      const rowTotal = rowAx.total, colTotal = colAx.total;
      // Axis equality — sameKeys' job under the key-window store (r2-M1:
      // same shape/different membership under an unchanged revision would
      // silently serve wrong values). Only same-kind material can certify:
      // identical mixed-radix bases, identical full lists, or (both
      // unresolvable) identical totals + every cached window tuple equal.
      const sameKeys = (a: string[] | undefined, b: string[] | undefined) =>
        !!a && !!b && a.length === b.length && a.every((p, j) => p === b[j]);
      const sameAxis = (a: AxisKeys, b: AxisKeys | undefined): boolean => {
        if (!b || a.total !== b.total) return false;
        if (a.itemIds && b.itemIds) {
          return a.itemIds.length === b.itemIds.length
            && a.itemIds.every((l, d) => l.length === b.itemIds![d].length
              && l.every((id, i) => id === b.itemIds![d][i]));
        }
        if (a.full && b.full) {
          return a.full.length === b.full.length
            && a.full.every((k, i) => sameKeys(k, b.full![i]));
        }
        if (a.itemIds || b.itemIds || a.full || b.full) return false;   // mixed material — uncertifiable
        if (a.win.size !== b.win.size) return false;
        for (const [i, k] of a.win) if (!sameKeys(k, b.win.get(i))) return false;
        return true;
      };
      // plan-25 D4 piece 3: a cached resolution map for this (viewId, page
      // selection) lets the whole fill run values-only when the workspace
      // revision still matches. The cache peek decides whether the extra
      // workspace_summary probe is worth it (revP runs concurrent with the
      // header fetches below and is awaited right before the fill).
      const pageSelKey = JSON.stringify(detail.page_dim_ids.map((d) => [d, pageSel[d] ?? null]));
      const fmtCand = FMT_PIPELINE.enabled && !this.formatTable.saturated
        ? this.fmtResCache.peek(viewId, pageSelKey) : null;
      // plan-27 S1: the value-level cache — a hit installs the completed
      // matrix (values + merged channel paints) and skips paneP + the
      // banded fill. The completeness gate keeps a pageSelection-query
      // failure from persisting a mislabeled entry (zf-0057: a missing
      // page dim resolves differently per backend handler).
      const pageSelComplete = detail.page_dim_ids.every((d) => pageSel[d] != null);
      const bandCand = pageSelComplete ? this.bandCache.peek(viewId, pageSelKey) : null;
      const revP = fmtCand || bandCand
        ? this.api.workspaceSummary().then((s) => s).catch(() => null)
        : null;
      // The first fetch is the visible PANE rectangle — the engine is
      // single-threaded FIFO, so it returns first and paints the viewport
      // in one pass; the banded tail streams the rest in when it lands
      // (holes render as empty cells).
      // Pane anchor/extent from the same scroll state the fill's anchorRow()
      // reads — live scroll on a mounted grid, else the session scroll
      // seeded into pendingScrollByView (populated before the eager
      // restore loop, so a scrolled restore anchors here too). Anchor
      // translation on both axes goes through `cur` — the PREVIOUS
      // viewState's visual→data maps (the new one doesn't exist yet; a
      // flat/skeleton state maps vis→data identically).
      const rowH = VIEWPORT_LIMITS.rowHeightPx;
      const st = this.scrollProbe?.(viewId) ?? this.pendingScrollByView.get(viewId) ?? null;
      const visRow = Math.max(0, Math.floor((st?.top ?? 0) / rowH));
      const visCol = Math.max(0, Math.floor((st?.left ?? 0) / VIEWPORT_LIMITS.colWidthPx));
      const dr = cur ? this.dataRowIndex(cur, visRow) : visRow;
      const anchor = Math.max(0, Math.min(rowTotal - 1, dr >= 0 ? dr : visRow));
      const dc = cur ? this.dataColIndex(cur, visCol) : visCol;
      const colAnchor = Math.max(0, Math.min(colTotal - 1, dc >= 0 ? dc : visCol));
      // Extent: the scroll element's client size when mounted, else the
      // firstRows/firstCols estimate. Cells bound the request — shrink
      // cols before rows (vertical staging was the reported symptom; the
      // tail bands are row-oriented and cover the rest).
      const visibleRows = st?.clientHeight ? Math.ceil(st.clientHeight / rowH) : VIEWPORT_LIMITS.firstRows;
      const visibleCols = st?.clientWidth ? Math.ceil(st.clientWidth / VIEWPORT_LIMITS.colWidthPx) : VIEWPORT_LIMITS.firstCols;
      const paneCols = Math.max(1, Math.min(visibleCols, colTotal - colAnchor));
      // The pane is the instant-paint rect — rows past it wait behind the
      // serial full-width bands, so under-covering it (the firstRows
      // estimate on a cold mount, a shallow clientHeight) leaves visible
      // bottom rows painting ~100ms+ × nBands late. Cover as many rows as
      // the cells budget affords at pane width; vRows stays ≤
      // floor(bandCells/paneCols) so vCols = paneCols always holds.
      const vRows = Math.min(Math.max(visibleRows, Math.floor(VIEWPORT_LIMITS.bandCells / paneCols)), rowTotal - anchor);
      const vCols = Math.max(1, Math.min(paneCols, Math.floor(VIEWPORT_LIMITS.bandCells / vRows)));
      // plan-34 B1: the fill horizon — a row window sized in SCREENFULS off
      // visibleRows (never band count: bandRows is a cell budget). Bands
      // step both ways from the pane inside it; rows outside stay unfetched
      // until a scroll demand-fills them. fillStart keeps the partial-width
      // pane rule: a pane narrower than the col axis leaves its rows in the
      // band order so full-width bands cover the missed cols.
      const fillStart = vCols === colTotal ? anchor + vRows : anchor;
      const horRows = VIEWPORT_LIMITS.horizonScreens * visibleRows;
      const horLo = Math.max(0, anchor - horRows);
      const horHi = Math.min(rowTotal, fillStart + horRows);
      // plan-34 D: the warm-pane front — the pane rect's PERSISTED last-known
      // values. A stored read (no eval) issued ahead of the pane request in
      // the engine's FIFO, so last-known numbers paint while evaluate_cells
      // is still running; the real pane/bands then overwrite slot-by-slot.
      // Cold open only — a mounted matrix already shows real values. The
      // epoch gate stamps the workspace generation at ISSUE time; the reply
      // is discarded wholesale if it lands across a mutation/session change.
      const frontGate = {
        epoch: this.state.workspaceEpoch,
        rev: this.state.workspaceSummary?.eval_workspace_revision ?? null,
      };
      // Issued synchronously, BEFORE paneP below — the engine FIFO is
      // serial, so the stored read must reach the wire ahead of the pane
      // eval or the front can never paint first. (viewPaneSnapshot already
      // resolves null on old engines / empty payloads.)
      const frontP = !cur?.cells && rowTotal && colTotal && typeof this.api.viewPaneSnapshot === "function"
        ? this.api.viewPaneSnapshot(viewId, anchor, anchor + vRows, colAnchor, colAnchor + vCols,
            { view_detail: detail, page_selections: pageSel })
          .catch(() => null)
        : Promise.resolve(null);
      // plan-34 B1 (F10) + plan-39 E9.2: headers bound to a coverage
      // window — ranged row_header/col_header params (old engines ignore
      // them and answer full-length; the install below indexes globally
      // either way). Col headers cover a pane-anchored window too — the
      // col axis is no longer assumed small. Both kicked off now so they
      // overlap the revision probe + pane fetch; awaited at publish.
      const hdrColLo = Math.max(0, colAnchor - VIEWPORT_LIMITS.hdrColScreens * visibleCols);
      const hdrColHi = Math.min(colTotal, colAnchor + vCols + VIEWPORT_LIMITS.hdrColScreens * visibleCols);
      const rowHeadersP = this.api.viewRowHeaders(viewId, horLo, horHi).then((r) => r.headers).catch(() =>
        Promise.all(rangeIdx(horLo, horHi).map((i) => this.api.viewRowHeader(viewId, i).then((r) => r.header).catch(() => ""))));
      const colHeadersP = this.api.viewColHeaders(viewId, hdrColLo, hdrColHi).then((r) => r.headers).catch(() =>
        Promise.all(rangeIdx(hdrColLo, hdrColHi).map((i) => this.api.viewColHeader(viewId, i).then((r) => r.header).catch(() => ""))));
      // Resolve the piece-3 cache hit before the fill starts — a hit means
      // every fetch below goes values-only and formats replay from the
      // cached xfId map. The entry's xf length double-guards the key-space
      // shape (revision covers semantic changes; shape equality is cheap).
      let fmtEntry: ResolutionEntry | null = null;
      let bandEntry: BandEntry | null = null;
      let liveRev: number | null = null;
      if ((fmtCand || bandCand) && revP) {
        const ws = await revP;
        liveRev = typeof ws?.eval_workspace_revision === "number" ? ws.eval_workspace_revision : null;
        fmtEntry = liveRev != null ? this.fmtResCache.get(viewId, pageSelKey, liveRev) : null;
        if (fmtEntry && fmtEntry.xf.length !== rowTotal * colTotal) fmtEntry = null;
        // r3-M1: a failed/absent probe fails SOFT (entry survives) — never
        // feed null into get's eager-drop.
        bandEntry = liveRev != null ? this.bandCache.get(viewId, pageSelKey, liveRev) : null;
        if (bandEntry && !(bandEntry.cells.length === rowTotal * colTotal
          && this.axisListSame(bandEntry.rk, rowAx) && this.axisListSame(bandEntry.ck, colAx))) bandEntry = null;
      }
      let fmtHit = fmtEntry != null;
      // plan-34 B1 (r5-F6): the coverage stamp decides hit completeness —
      // the request region is the horizon window. A partial entry still
      // installs its covered rows (the matrix seeds below) and the fill
      // demand-covers the rest; a horizon-truncated chain must NOT be
      // mistaken for a complete fill on reload.
      const entryCov = bandEntry ? normRanges((bandEntry.coverage ?? [[0, rowTotal]]) as [number, number][]) : ([] as [number, number][]);
      // The pane request packs GRID_PAINT_CHANNELS too (the plan-22 preserved
      // option — ~+100ms first-touch for a formatted first paint). Without
      // it the pane painted raw, then a band's channels reformatted it —
      // the visible raw→formatted cascade. Backends that ignore `channels`
      // omit the key and the merge below no-ops; the first band still
      // detects that and pins packing=false. On a cache hit channels are
      // skipped entirely (values-only) — the cached xfId map replays instead.
      const wantChannels = this.packing && !fmtHit ? GRID_PAINT_CHANNELS : null;
      // plan-27 S1: on a bandCache hit paneP itself is a ~200ms
      // evaluate_cells — the hit decision lands BEFORE it issues.
      // plan-34 B1: the pane only fetches rows seeded coverage doesn't
      // already serve — a partial hit covering the pane pays zero
      // evaluate_cells for first paint, same as a complete hit.
      // plan-39 E9.2: window-sized key tuples — resolved through the key
      // machinery (mixed-radix or ranged RPC), never sliced from a full array.
      const paneRkP = this.axisKeyRange(viewId, rowAx, anchor, anchor + vRows, "row");
      const paneCkP = this.axisKeyRange(viewId, colAx, colAnchor, colAnchor + vCols, "col");
      const paneP = rowTotal && colTotal && !covCovers(entryCov, anchor, anchor + vRows)
        ? Promise.all([paneRkP, paneCkP]).then(([paneRk, paneCk]) =>
            this.api.cellRange(viewId, paneRk, paneCk, {
              channels: wantChannels,
              channels_rle: wantChannels != null && FMT_PIPELINE.enabled,
              quiet, view_detail: detail, page_selections: pageSel,
            }))
        : Promise.resolve(null);
      // plan-34 D: paneP is issued above but awaited only AFTER the viewState
      // publishes — the skeleton (headers + warm front) paints while the eval
      // is still in flight. Everything paneCells-derived (fmtRec/fillRev init,
      // the fmtHit flip check, the pane's own channel merge) moved below with it.
      let paneCells: CellRangeDTO | null = null;
      // Miss-path recording buffer: resolved xfIds over the whole key
      // space, filled by each merge and stored under the fill's revision
      // tag (paneCells' tag is the minimum contributor — mid-fill
      // mutations can only make the entry miss, never hit stale).
      let fmtRec: { xf: Uint32Array; stride: number } | null = null;
      let fmtRev = -1;
      // plan-27: the matrix's revision tag — minimum contributor across
      // paneCells and each band (FMT_PIPELINE-independent; a lower tag can
      // only make a future get miss, never hit stale).
      let fillRev = -1;
      // plan-39 E9.2: the band-chunked cell store — NEVER an
      // Array(rowTotal*colTotal). bandRows mirrors the fill runner's
      // granularity; bandCols is at most the widest fetch window. Bands
      // allocate per band (bandRows×bandCols) on first write — the pane's
      // band writes land in a few arrays, not a billion-slot hole.
      const bandCols = Math.max(1, Math.min(colTotal, VIEWPORT_LIMITS.bandCells));
      const bandRows = Math.max(1, Math.min(rowTotal, Math.floor(VIEWPORT_LIMITS.bandCells / bandCols)));
      // ONE Set instance shared by the ViewState (the grid's contract
      // surface) and the store (cellAt's sentinel gate) — r27/F1.
      const pendingIds = this.state.viewStates[viewId]?.pendingCubeIds ?? new Set<string>();
      let cells: CellStore | null = rowTotal && colTotal
        ? { view_id: viewId, cube_id: detail.cube_id,
            rowTotal, colTotal, bandRows, bandCols,
            bands: new Map(), pendingCubeIds: pendingIds }
        : null;
      // updateDataCells scopes its sig scan to the cells-rows mutated
      // since the last repaint — merged across suppressed notifies.
      const markCellsDirty = (lo: number, hi: number) => this.markCellsDirtyRows(viewId, lo, hi);
      // plan-27 S1 hit: seed the cached matrix into the store — cells copy
      // through writeCellsRect so live edits never reach the entry (r1-M1:
      // the store owns fresh band arrays; entry cells move by reference —
      // CellDTOs are never written in place post-install).
      if (bandEntry && cells)
        writeCellsRect(cells, 0, 0, rowTotal, colTotal, bandEntry.cells as (CellDTO | undefined)[]);
      const prev = this.state.viewStates[viewId];
      // Echo-deferred reloads mostly change nothing user-visible: identical
      // cube + axes + page selection ⇒ the live cell store can be REFILLED
      // in place — the fill writes bands into the mounted store and the
      // "cells" notifies repaint diffs, no skeleton swap at all. (Revisions
      // deliberately NOT compared: undo can reset the publication counter —
      // equal tags can't certify equal data, so the fill always verifies.)
      const samePageSel = (a: Record<string, string>, b: Record<string, string> | undefined) =>
        !!b && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
      const sameShape = !!(prev?.cells && prev.cubeId === detail.cube_id
        && sameAxis(rowAx, prev.rowAxis) && sameAxis(colAx, prev.colAxis)
        && samePageSel(pageSel, prev.pageSelections));
      if (sameShape) {
        cells = prev!.cells;
        // bandCache hit on a live-store reload: splice the cached matrix
        // into the mounted store instead of reseeding it — the
        // identity-guarded preserve survives, diffs repaint via the "cells"
        // notify.
        // plan-34 B1: splice only the entry's COVERED rows — a partial
        // entry's uncovered slots are undefined and must not erase live
        // values the previous fill already landed.
        if (bandEntry) {
          for (const [lo, hi] of entryCov) {
            const to = Math.min(hi, rowTotal);
            for (let r = Math.max(0, lo); r < to; r++)
              writeCellsRect(cells!, r, 0, 1, colTotal,
                bandEntry.cells.slice(r * colTotal, (r + 1) * colTotal) as (CellDTO | undefined)[]);
          }
        }
      }
      // Visual->data maps survive a reload only while the key space is identical;
      // a regrouped/reordered axis rebuilds them on the grid's next render.
      const keepMaps = !!(prev && prev.viewId === viewId && sameAxis(rowAx, prev.rowAxis) && sameAxis(colAx, prev.colAxis));
      const visRows = keepMaps ? (prev!.cellRowMap?.length ?? rowTotal) : rowTotal;
      const visCols = keepMaps ? (prev!.cellColMap?.length ?? colTotal) : colTotal;
      // plan-34 B1 (F10) + plan-39 E9.2: headers install by global position
      // into a sparse map — a ranged reply lands at its offset; a
      // full-length reply (old engine ignoring the range params) installs
      // over the whole axis. On a same-axis reload the previous labels
      // survive outside the horizon window (demand fills refresh them on
      // scroll); "" = the dimCache/iid label fallback until then.
      const rowHeaders = keepMaps && prev!.rowHeaders
        ? new Map(prev!.rowHeaders) : new Map<number, string>();
      const hdrCov = installHeaders(rowHeaders, await rowHeadersP, horLo, rowTotal);
      const colHeaders = keepMaps && prev!.colHeaders
        ? new Map(prev!.colHeaders) : new Map<number, string>();
      installHeaders(colHeaders, await colHeadersP, hdrColLo, colTotal);
      this.state.viewStates[viewId] = {
        viewId, viewName: detail.name, cubeId: detail.cube_id,
        rowDimIds: detail.row_dim_ids, colDimIds: detail.col_dim_ids, pageDimIds: detail.page_dim_ids,
        pageSelections: pageSel,
        rowTotal, colTotal, rowAxis: rowAx, colAxis: colAx, rowHeaders, colHeaders,
        cells, pendingCubeIds: pendingIds,
        cellRowMap: keepMaps ? prev!.cellRowMap : undefined,
        cellColMap: keepMaps ? prev!.cellColMap : undefined,
        selectedRow: prev && prev.viewId === viewId && prev.selectedRow >= 0 && prev.selectedRow < visRows ? prev.selectedRow : (rowTotal ? 0 : -1),
        selectedCol: prev && prev.viewId === viewId && prev.selectedCol >= 0 && prev.selectedCol < visCols ? prev.selectedCol : (colTotal ? 0 : -1),
        selMode: prev && prev.viewId === viewId ? prev.selMode : "cell",
        selIndices: prev && prev.viewId === viewId ? prev.selIndices : new Set<number>(),
        anchorRow: prev && prev.viewId === viewId ? prev.anchorRow : 0,
        anchorCol: prev && prev.viewId === viewId ? prev.anchorCol : 0,
        // Native: engine-emitted col_widths/row_header_widths use string keys.
        colWidths: Object.fromEntries(Object.entries(detail.col_widths ?? {}).map(([k, w]) => [Number(k), w as number])),
        rowHeaderWidths: Object.fromEntries(Object.entries(detail.row_header_widths ?? {}).map(([k, w]) => [Number(k), w as number])),
        presentation: prev?.presentation,
        levelIndent: prev?.levelIndent,
        loading: false,
      };
      // A session-restored tab loading late (inactive at apply) picks up
      // its saved selection/scroll here, once cells exist to clamp them.
      if (this.pendingSessionViews?.[viewId])
        this.applySessionViewState([{ viewId }], this.pendingSessionViews);
      // The rule bar / window title describe the focused pane — a background pane
      // reloading its view must not retitle the app.
      if (this.viewOf(this.state.focusedGroup)?.viewId === viewId) this.state.focusPath = `OM Core View: ${detail.name}`;
      this.syncViewMirror();
      this.notify();
      // plan-34 D: seed the warm front the instant the snapshot lands —
      // provisional last-known values write into still-empty slots and paint
      // through the normal "cells" path while the pane eval is still awaited.
      // Real data always wins: the pane merge below and every landed band
      // overwrite provisional slots unconditionally.
      void frontP.then((snap) => { if (snap && cells) this.seedFrontCells(viewId, cells, snap, frontGate, anchor, colAnchor); });
      paneCells = await paneP;
      // Mutation raced the revision probe → the cached map is stale; drop
      // it and fill with channels (this request's channels already went out
      // values-only — a band's merge covers the pane rows).
      if (fmtHit && typeof paneCells?.eval_workspace_revision === "number"
        && paneCells.eval_workspace_revision !== liveRev) {
        fmtHit = false;
        this.fmtResCache.delete(viewId, pageSelKey);
      }
      fillRev = typeof paneCells?.eval_workspace_revision === "number"
        ? paneCells.eval_workspace_revision : -1;
      if (!fmtHit && FMT_PIPELINE.enabled && !this.formatTable.saturated
        && typeof paneCells?.eval_workspace_revision === "number"
        // plan-39 E9.2 (r28): the resolution map is a flat product array —
        // allocate it only when the product stays inside the flat-buffer
        // cap (a 1e9-leaf view skips the fmt-path entirely; the format
        // pipeline never reached it anyway).
        && rowTotal * colTotal <= VIEWPORT_LIMITS.cacheCellCap) {
        fmtRev = paneCells.eval_workspace_revision;
        fmtRec = { xf: new Uint32Array(rowTotal * colTotal).fill(FMT_NO_XF), stride: colTotal };
      }
      // Merge onto the REPLY cells, not the store — writeCellsRect below
      // stores these same objects by reference, so the paint rides along
      // (a storeCellRaw accessor would read still-empty slots and skip
      // every merge — the write only lands after this).
      if (paneCells?.channels || paneCells?.channels_rle)
        this.mergeChannelPaints((i) => paneCells.cells[i] as CellDTO | undefined,
          await paneRkP, await paneCkP, paneCells,
          { recRowOff: anchor, recColOff: colAnchor, rec: fmtRec ?? undefined });
      else if (fmtHit && paneCells)
        this.replayCachedFormats(paneCells.cells, vCols, fmtEntry!, anchor, colTotal, colAnchor);
      // Write the pane rect into whichever store the identity resolution
      // picked — merging BEFORE it built a fresh store that the sameShape
      // branch then discarded, leaving stale prev values in the pane (the
      // tail bands skip pane-covered rows now — r4-U3). src stride is
      // vCols; dst is the full key space at (anchor, colAnchor). The merge
      // lands AFTER publish now (provisional front cells in the rect are
      // overwritten), so the dirty-mark + "cells" repaint is unconditional
      // — the grid is already mounted either way.
      if (paneCells && cells && this.state.viewStates[viewId]?.cells === cells) {
        writeCellsRect(cells, anchor, colAnchor, vRows, vCols, paneCells.cells as (CellDTO | undefined)[]);
        markCellsDirty(anchor, anchor + vRows);
        this.notify("cells");
      }
      // Row-band fills: one monolithic range over a cold aggregate cube
      // blocked the single-threaded FIFO engine for 20s+ (OM diagnostics
      // 20261231 get_range=22.7s). Bands keep each RPC ~seconds, so user
      // work interleaves between them and cells stream in anchored to the
      // live viewport. plan-22 F1: while `packing` holds, each band's
      // cell_range packs every @-channel probe into the same evaluate_cells
      // — the band merges its own channels before the grid copy, so every
      // band paints formatted exactly once and the snapshot pair is gone.
      // Guarded against a newer loadView having replaced cells meanwhile.
      // __omBandedFill pauses backend prewarm slices so they never steal
      // engine time between user-facing bands (plan-21 P1).
      // plan-27: a bandCache hit installs the completed matrix outright —
      // no fill runs (fmtRev/fmtFlipped moot on this path).
      // plan-33: every request in this fill tail (windowed snapshot, band
      // cell_range, full snapshot) is quiet — NOT the pane's `quiet` flag —
      // so the loading overlay detaches at pane paint; band work is tracked
      // by the inline pending-band hint, not the modal.
      // plan-34 B1: the tail is a RESUMABLE runner (FillCtx) keyed on the
      // mounted matrix instead of a one-shot IIFE — the eager chain streams
      // the horizon window [horLo, horHi) in two interleaved streams, the
      // coverage set records fetched rows, and the ctx stays registered so
      // a scroll into unfetched rows demand-fills through the same band
      // machinery. A partial bandCache entry seeds the matrix; the runner
      // covers the window's remainder.
      if (cells) {
        const ctx = this.beginFillRun(viewId, cells, detail, pageSel, pageSelKey, pageSelComplete,
          { anchor, fillStart, vRows, winLo: horLo, winHi: horHi },
          { entryCov, paneCov: paneCells && vCols === colTotal ? [anchor, anchor + vRows] : null, hdrCov },
          { fmtRec, fmtRev, fillRev, fmtHit, fmtEntry, liveRev });
        if (ctx.queue.length || ctx.demand.length) {
          fillOwnsCtl = true;
          this.drainFill(ctx).catch((e) => {
            // Band fill failed after the windowed render succeeded — the
            // view keeps its sparse cells and offers a retry affordance.
            const vs = this.state.viewStates[viewId];
            if (vs?.cells === cells) { vs.fillError = true; this.notify(); }
            console.error("[state] loadView banded cell_range failed", e);
          }).finally(() => {
            // The fill owns the load's in-flight slot until now — release
            // it and run the one deferred reload if anything asked mid-flight.
            ctl.inFlight = false;
            if (ctl.pending) { ctl.pending = false; void this.loadView(viewId); }
          });
        } else if (!(bandEntry && covCovers(entryCov, 0, rowTotal))) {
          // No bands to pump — the pane (or seeded coverage) already filled
          // the window — but the tail still owes its formats snapshot and
          // the coverage-stamped cache put: small views must cache too.
          // A complete-coverage cache hit skips it, matching the old
          // "a hit installs outright — no fill runs" rule (no re-put, no
          // extra snapshot RPC on every warm open).
          void this.finishFill(ctx);
        }
      } else this.fillCtx.delete(viewId);
      await this.refreshRules();
      this.updateSelectionStats();
      await this.refreshUndoState();
    } catch (e: any) {
      this.state.viewStates[viewId] = { ...this.state.viewStates[viewId]!, loading: false };
      this.syncViewMirror();
      this.notify();
      console.error("[state] loadView failed", e);
    } finally {
      // No banded fill launched (cache hit, empty view, or a failure above) —
      // the slot clears here; when a fill did launch it owns the slot through
      // its own finally.
      if (!fillOwnsCtl) {
        ctl.inFlight = false;
        if (ctl.pending) { ctl.pending = false; void this.loadView(viewId); }
      }
    }
  }

  // ── plan-34 B1: resumable fill runner + demand fetch ─────────────────
  // The fill tail is a runner (FillCtx), not a one-shot chain: the eager
  // pass streams the horizon window in two interleaved streams (down from
  // fillStart, up from anchor−1), then the ctx stays keyed on the mounted
  // matrix so a viewport scroll into unfetched rows demand-fills through
  // the same band path — same merge, same notify discipline, same
  // fillSeq-style staleness (cells identity). Coverage — not the in-flight
  // set — is the source of truth for "does this row need a request".

  /** The mounted matrix moved on (or another run took over) — the run dies. */
  private fillStale(ctx: FillCtx): boolean {
    return this.fillCtx.get(ctx.viewId) !== ctx
      || this.state.viewStates[ctx.viewId]?.cells !== ctx.cells;
  }

  /** updateDataCells' scoped-repaint hint — merged across suppressed notifies. */
  private markCellsDirtyRows(viewId: string, lo: number, hi: number) {
    const vs = this.state.viewStates[viewId];
    if (!vs) return;
    const d = vs.cellsDirtyRows;
    vs.cellsDirtyRows = d ? { lo: Math.min(d.lo, lo), hi: Math.max(d.hi, hi) } : { lo, hi };
  }

  /** Create-or-refresh the run for this load. A same-shape reload keeps the
   *  mounted matrix, so the run RESUMES on the same record — its in-flight
   *  demand pump keeps draining and coverage carries over; a new matrix
   *  orphans the old record (its pump dies on the stale check). */
  private beginFillRun(viewId: string, cells: CellStore,
    detail: ViewDetail, pageSel: Record<string, string>, pageSelKey: string, pageSelComplete: boolean,
    geom: { anchor: number; fillStart: number; vRows: number; winLo: number; winHi: number },
    seed: { entryCov: [number, number][]; paneCov: [number, number] | null; hdrCov: [number, number] },
    fmt: { fmtRec: FillCtx["fmtRec"]; fmtRev: number; fillRev: number; fmtHit: boolean; fmtEntry: ResolutionEntry | null; liveRev: number | null }): FillCtx {
    const prev = this.fillCtx.get(viewId);
    const ctx: FillCtx = prev && prev.cells === cells ? prev : {
      viewId, cells, rowTotal: cells.rowTotal, colTotal: cells.colTotal,
      detail, pageSel, pageSelKey, pageSelComplete,
      bandRows: 1, anchor: 0, fillStart: 0, vRows: 0, winLo: 0, winHi: 0,
      coverage: [], inFlight: [], hdrCoverage: [], queue: [], demand: [],
      prefetch: [], prefetchInFlight: [], prefetchCov: [], vel: 0, prefetchTimer: null,
      running: false, finishing: false, finishAgain: false, winSnapDone: false,
      waiters: [], failed: [], fmtRec: null, fmtRev: -1, fmtHit: false,
      fmtEntry: null, fmtFlipped: false, fillRev: -1, liveRev: null, lastNotify: 0,
    };
    if (ctx !== prev) this.fillCtx.set(viewId, ctx);
    ctx.rowTotal = cells.rowTotal; ctx.colTotal = cells.colTotal; ctx.detail = detail;
    ctx.pageSel = pageSel; ctx.pageSelKey = pageSelKey; ctx.pageSelComplete = pageSelComplete;
    ctx.bandRows = Math.max(1, Math.floor(VIEWPORT_LIMITS.bandCells / cells.colTotal));
    ctx.anchor = geom.anchor; ctx.fillStart = geom.fillStart; ctx.vRows = geom.vRows;
    ctx.winLo = geom.winLo; ctx.winHi = geom.winHi;
    ctx.fmtRec = fmt.fmtRec; ctx.fmtRev = fmt.fmtRev;
    ctx.fmtHit = fmt.fmtHit; ctx.fmtEntry = fmt.fmtEntry; ctx.fmtFlipped = false;
    ctx.fillRev = fmt.fillRev; ctx.liveRev = fmt.liveRev;
    ctx.lastNotify = 0; ctx.failed = []; ctx.winSnapDone = false;
    // plan-34 B2: a resumed run drops the previous trajectory's prefetch
    // queue — the new anchor/horizon re-derives what's wanted. Landed
    // prefetch coverage (prefetchCov ⊆ coverage) stays valid and keeps its
    // hit attribution.
    ctx.prefetch = []; ctx.prefetchInFlight = []; ctx.vel = 0;
    if (ctx.prefetchTimer) { clearTimeout(ctx.prefetchTimer); ctx.prefetchTimer = null; }
    for (const [lo, hi] of seed.entryCov) covInsert(ctx.coverage, lo, hi);
    if (seed.paneCov) covInsert(ctx.coverage, seed.paneCov[0], seed.paneCov[1]);
    // Row headers: only this load's install is marked covered — on a reused
    // ctx the surviving outside-window labels re-probe on scroll (they may
    // have renamed under it).
    ctx.hdrCoverage = normRanges([seed.hdrCov]);
    ctx.queue = this.horizonQueue(ctx);
    const vs = this.state.viewStates[viewId];
    if (vs && vs.cells === ctx.cells) vs.cellsCoverage = ctx.coverage;
    return ctx;
  }

  /** Two-stream eager order inside the horizon window (r7-F7): bands step
   *  DOWN from fillStart and UP from anchor−1, interleaved, each bounded by
   *  the window — the wrap-clamp rule (up bands end at the pane's first
   *  row, pane rows are never refetched) is preserved, and a partial-width
   *  pane (fillStart = anchor) keeps its rows in the down stream so
   *  full-width bands cover the cols the pane missed. Bands outside the
   *  window are never queued eagerly; fully-covered bands drop out. */
  private horizonQueue(ctx: FillCtx): [number, number][] {
    const { bandRows, anchor, fillStart, winLo, winHi } = ctx;
    const down: [number, number][] = [];
    for (let r0 = fillStart; r0 < winHi; r0 += bandRows) down.push([r0, Math.min(bandRows, winHi - r0)]);
    const up: [number, number][] = [];
    for (let e = anchor; e > winLo;) {
      const r0 = Math.max(winLo, e - bandRows);
      up.push([r0, e - r0]);
      e = r0;
    }
    const q: [number, number][] = [];
    for (let i = 0; i < Math.max(down.length, up.length); i++) {
      if (i < down.length) q.push(down[i]);
      if (i < up.length) q.push(up[i]);
    }
    return q.filter(([r0, n]) => !covCovers(ctx.coverage, r0, r0 + n));
  }

  /** The initial chain's ctl ownership: wait until the queues and every
   *  in-flight range drain — joining a foreign pump instead of racing it
   *  (a demand fill can already be running when a reload launches). */
  private async drainFill(ctx: FillCtx): Promise<void> {
    while (!this.fillStale(ctx)
           && (ctx.running || ctx.queue.length || ctx.demand.length || ctx.prefetch.length || ctx.inFlight.length)) {
      if (ctx.running) await new Promise<void>((r) => ctx.waiters.push(r));
      else await this.pumpFill(ctx);
    }
  }

  /** plan-34 F14/B2 probe: `window.__omBandedFill` — the live-pump count the
   *  backend prewarm gates on, extended with the demand/prefetch counters.
   *  valueOf() returns `active` so the legacy numeric reads
   *  (`(__omBandedFill ?? 0) > 0`) keep working; a plain-number overwrite
   *  (the web backend's own fill marker) re-wraps on next access. */
  private fillProbe(): { active: number; demandIssued: number; prefetchIssued: number; prefetchHit: number; prefetchCancelled: number; prefetchLanded: number } {
    const w = window as any;
    let p = w.__omBandedFill;
    if (typeof p !== "object" || p === null) {
      const active = typeof p === "number" ? p : 0;
      p = w.__omBandedFill = {
        active,
        demandIssued: 0, prefetchIssued: 0, prefetchHit: 0, prefetchCancelled: 0, prefetchLanded: 0,
        valueOf() { return this.active; },
      };
    }
    return p;
  }

  /** The issue loop — demand bands ahead of the eager queue ahead of
   *  prefetch (F11 lane order: prefetch issues only while both lanes are
   *  drained AND under the ≤prefetchMaxBands in-flight budget — the pump is
   *  serial today, so the bound stands ready for a parallel pump), each
   *  clipped to rows neither covered nor in-flight (a demand region can
   *  overlap the horizon edge of a still-running chain). Re-entrant-safe:
   *  a second invocation while one is live just leaves the shared queues to it. */
  private async pumpFill(ctx: FillCtx): Promise<void> {
    if (ctx.running) return;
    ctx.running = true;
    const probe = this.fillProbe();
    probe.active++;
    try {
      // Windowed channel snapshot — the packing=false fallback's early
      // formats pass over the pane-relative window (see fillWindowedSnapshot).
      if (!ctx.winSnapDone && !this.packing) {
        ctx.winSnapDone = true;
        if (!(await this.fillWindowedSnapshot(ctx))) return;
      }
      while (!this.fillStale(ctx)) {
        let band = ctx.demand.shift();
        let lane: 0 | 1 | 2 = 0;
        if (!band) { band = ctx.queue.shift(); lane = 1; }
        let pfDir = 0;
        if (!band) {
          if (ctx.prefetchInFlight.length >= VIEWPORT_LIMITS.prefetchMaxBands) break;
          const pf = ctx.prefetch.shift();
          if (!pf) break;
          band = [pf[0], pf[1]]; lane = 2; pfDir = pf[2];
        }
        const covered = normRanges([...ctx.coverage, ...ctx.inFlight]);
        const pieces = rangesSubtract(covered, band[0], band[0] + band[1]);
        for (const [p0, p1] of pieces) {
          if (this.fillStale(ctx)) return;
          if (lane === 0) probe.demandIssued++;
          let pfRec: { lo: number; hi: number; dir: number; cancelled: boolean } | null = null;
          if (lane === 2) {
            pfRec = { lo: p0, hi: p1, dir: pfDir, cancelled: false };
            ctx.prefetchInFlight.push(pfRec);
            probe.prefetchIssued++;
          }
          ctx.inFlight.push([p0, p1]);
          try {
            if (!(await this.fillBand(ctx, p0, p1 - p0))) return;
            if (pfRec) {
              if (!pfRec.cancelled) probe.prefetchLanded++;
              covInsert(ctx.prefetchCov, p0, p1);
            }
          } finally {
            rangeRemove(ctx.inFlight, p0, p1);
            if (pfRec) {
              const i = ctx.prefetchInFlight.indexOf(pfRec);
              if (i >= 0) ctx.prefetchInFlight.splice(i, 1);
            }
          }
        }
      }
    } finally {
      probe.active = Math.max(0, probe.active - 1);
      ctx.running = false;
    }
    if (!this.fillStale(ctx)) await this.finishFill(ctx);
    const waiters = ctx.waiters;
    ctx.waiters = [];
    for (const f of waiters) f();
  }

  /** One band request + merge — the shared body of eager and demand fills:
   *  one retry, fillSeq staleness, min-revision tag, fmt flip re-issue,
   *  packing-loss detection, channel merge / cached-format replay, cells
   *  write + coverage stamp + scoped repaint. Returns false on abort. */
  private async fillBand(ctx: FillCtx, r0: number, n: number): Promise<boolean> {
    const { viewId } = ctx;
    const vs = this.state.viewStates[viewId];
    // Window-sized key tuples — resolved through the key machinery (never
    // sliced from a full-axis array — plan-39 E9.2). The col list spans the
    // full axis: bands are full-width row ranges, same as before.
    const bandRk = await this.axisKeyRange(viewId, vs?.rowAxis ?? null, r0, r0 + n, "row");
    const bandCk = await this.axisKeyRange(viewId, vs?.colAxis ?? null, 0, ctx.colTotal, "col");
    if (this.fillStale(ctx)) return false;
    // fmtHit bands go values-only + replay — UNLESS the cached xf map has
    // unrecorded slots in this range (NO_XF = never fetched, e.g. a
    // horizon-truncated region), which takes real channels instead.
    const xfMissing = !!(ctx.fmtHit && ctx.fmtEntry && this.fmtEntryHasHole(ctx.fmtEntry, r0, n, ctx.colTotal));
    const bandChannels = this.packing && (!ctx.fmtHit || xfMissing) ? GRID_PAINT_CHANNELS : null;
    const req = () => this.api.cellRange(viewId, bandRk, bandCk, {
      channels: bandChannels,
      channels_rle: bandChannels != null && FMT_PIPELINE.enabled,
      quiet: true, view_detail: ctx.detail, page_selections: ctx.pageSel,
    }).catch(() => null);
    const band = (await req()) ?? (await req()); // one retry before surrender
    if (band == null) { ctx.failed.push([r0, n]); return true; }
    if (this.fillStale(ctx)) return false;
    // plan-27: minimum-contributor tag for the matrix cache.
    if (typeof band.eval_workspace_revision === "number"
      && (ctx.fillRev < 0 || band.eval_workspace_revision < ctx.fillRev))
      ctx.fillRev = band.eval_workspace_revision;
    // piece 3 flip-check: the workspace revision moved mid-fill — the
    // cached map replayed so far is stale. Drop the entry, re-issue this
    // band at demand front with channels, and let the tail's snapshot
    // repaint formats over the earlier values-only bands.
    if (ctx.fmtHit && typeof band.eval_workspace_revision === "number"
      && band.eval_workspace_revision !== ctx.liveRev) {
      ctx.fmtHit = false;
      ctx.fmtFlipped = true;
      this.fmtResCache.delete(viewId, ctx.pageSelKey);
      ctx.demand.unshift([r0, n]);
      return true;
    }
    // F1-fallback: a successful packed reply lacking both channel keys means
    // the backend ignored the params — pin packing=false for the session;
    // bands go back to values-only and the windowed+coverage snapshot pair
    // restores formats. A failed cell_range never reaches here, so it can't
    // flip the flag. Values-only cache-hit bands (bandChannels == null)
    // never reach this check either.
    const lostPacking = bandChannels != null && this.packing
      && band.channels == null && band.channels_rle == null;
    if (lostPacking) this.packing = false;
    // fmtRec lazy init — a pane-skipping load (covered partial hit) or a
    // demand fill starts the recording buffer at its first contributing band.
    // plan-39 E9.2 (r28): only under the flat-buffer product cap.
    if (!ctx.fmtHit && FMT_PIPELINE.enabled && !this.formatTable.saturated && !ctx.fmtRec
      && typeof band.eval_workspace_revision === "number"
      && ctx.rowTotal * ctx.colTotal <= VIEWPORT_LIMITS.cacheCellCap) {
      ctx.fmtRev = band.eval_workspace_revision;
      ctx.fmtRec = { xf: new Uint32Array(ctx.rowTotal * ctx.colTotal).fill(FMT_NO_XF), stride: ctx.colTotal };
    }
    // Merge the band's own channel paints before the grid copy — the band
    // paints formatted exactly once.
    if (band.channels || band.channels_rle)
      this.mergeChannelPaints((i) => band.cells[i] as CellDTO | undefined, bandRk, bandCk, band,
        { recRowOff: r0, rec: ctx.fmtRec ?? undefined });
    else if (ctx.fmtHit && ctx.fmtEntry)
      this.replayCachedFormats(band.cells, bandCk.length, ctx.fmtEntry, r0, ctx.colTotal);
    writeCellsRect(ctx.cells, r0, 0, n, bandCk.length, band.cells as (CellDTO | undefined)[]);
    covInsert(ctx.coverage, r0, r0 + n);
    this.markCellsDirtyRows(viewId, r0, r0 + n);
    // On the flip, paint the anchor window now that its band cells are in
    // the grid (the snapshot only merges non-empty slots).
    if (lostPacking && !(await this.fillWindowedSnapshot(ctx))) return false;
    // Repaint discipline: a landed band repaints only when it covers the
    // live viewport or ~bandNotifyMs elapsed — per-band full notifies
    // restart the rAF backfill and thrash under scroll.
    const liveAnchor = this.fillAnchorRow(ctx);
    const now = performance.now();
    if ((r0 < liveAnchor + VIEWPORT_LIMITS.anchorNearBelow && r0 + n > liveAnchor - VIEWPORT_LIMITS.anchorNearAbove) || now - ctx.lastNotify >= VIEWPORT_LIMITS.bandNotifyMs) {
      this.notify("cells");
      ctx.lastNotify = now;
    }
    return true;
  }

  /** fmtEntry slots the band would replay — FMT_NO_XF anywhere means the
   *  range was never format-resolved (unfetched under the horizon), so the
   *  band must carry real channels. */
  private fmtEntryHasHole(entry: ResolutionEntry, r0: number, n: number, stride: number): boolean {
    const xf = entry.xf;
    for (let r = 0; r < n; r++) {
      const base = (r0 + r) * stride;
      for (let c = 0; c < stride; c++) if (xf[base + c] === FMT_NO_XF) return true;
    }
    return false;
  }

  /** Windowed channel snapshot — the packing=false fallback's early formats
   *  pass over the pane-relative window: one band of slack above the pane,
   *  windowBandSpan bands of span, always covering [anchor, anchor+vRows).
   *  Under packing the pane's own channels cover the window, so it doesn't
   *  run. False only on staleness (a failed RPC merges nothing). */
  private async fillWindowedSnapshot(ctx: FillCtx): Promise<boolean> {
    const { viewId } = ctx;
    const vs = this.state.viewStates[viewId];
    const winLo = Math.max(0, ctx.anchor - ctx.bandRows);
    const winHi = Math.min(ctx.rowTotal, Math.max(winLo + VIEWPORT_LIMITS.windowBandSpan * ctx.bandRows, ctx.anchor + ctx.vRows));
    const winRk = await this.axisKeyRange(viewId, vs?.rowAxis ?? null, winLo, winHi, "row");
    const winCk = await this.axisKeyRange(viewId, vs?.colAxis ?? null, 0, ctx.colTotal, "col");
    const snapWin = await this.api
      .gridViewportSnapshot(viewId, winRk, winCk, ctx.pageSel, GRID_PAINT_CHANNELS, true)
      .catch(() => null);
    if (this.fillStale(ctx)) return false;
    const w = winCk.length;
    this.mergeChannelPaints((i) => storeCellRaw(ctx.cells, winLo + Math.floor(i / w), i % w), winRk, winCk, snapWin,
      { recRowOff: winLo, rec: ctx.fmtRec ?? undefined });
    this.markCellsDirtyRows(viewId, winLo, winHi);
    this.notify("cells");
    return true;
  }

  /** Fill quiescence → the tail pass (formats snapshot, cache puts,
   *  fillError, blank diagnostic). Reentrancy-guarded: demand fills can
   *  reach it while an earlier tail is still awaiting — one runs at a time
   *  and re-runs when work landed mid-pass. */
  private async finishFill(ctx: FillCtx): Promise<void> {
    if (ctx.finishing) { ctx.finishAgain = true; return; }
    ctx.finishing = true;
    try {
      do {
        ctx.finishAgain = false;
        if (this.fillStale(ctx)) return;
        // Not quiescent — the live pump's own finish covers the tail.
        if (ctx.demand.length || ctx.queue.length || ctx.prefetch.length || ctx.inFlight.length) return;
        await this.fillTail(ctx);
      } while (ctx.finishAgain);
    } finally {
      ctx.finishing = false;
    }
  }

  /** The post-fill pass: packing=false / fmtFlipped gets a snapshot per
   *  coverage interval (bounded — never a whole-axis fetch); the caches
   *  put under the fill's minimum-contributor tag with the coverage stamp;
   *  fillError and the all-blank diagnostic update as before. */
  private async fillTail(ctx: FillCtx): Promise<void> {
    const { viewId } = ctx;
    const vs0 = this.state.viewStates[viewId];
    const tailCk = vs0 ? await this.axisKeyRange(viewId, vs0.colAxis, 0, ctx.colTotal, "col") : [];
    let fmtSnapOk = false;
    if (!this.packing || ctx.fmtFlipped) {
      let ok = true;
      for (const [lo, hi] of ctx.coverage) {
        const vs = this.state.viewStates[viewId];
        const rngRk = vs ? await this.axisKeyRange(viewId, vs.rowAxis, lo, hi, "row") : [];
        const snap = await this.api.gridViewportSnapshot(viewId, rngRk, tailCk, ctx.pageSel, GRID_PAINT_CHANNELS, true).catch(() => null);
        if (this.fillStale(ctx)) return;
        ok = ok && snap != null;
        const w = tailCk.length || 1;
        this.mergeChannelPaints((i) => storeCellRaw(ctx.cells, lo + Math.floor(i / w), i % w), rngRk, tailCk, snap,
          { recRowOff: lo, rec: ctx.fmtRec ?? undefined });
        this.markCellsDirtyRows(viewId, lo, hi);
      }
      fmtSnapOk = ok;
    }
    // Demand re-coverage clears a band's failure — fillError reflects what
    // is still unfetched, not what once failed.
    ctx.failed = ctx.failed.filter(([lo, hi]) => !covCovers(ctx.coverage, lo, lo + hi));
    // piece 3: store the recorded resolution map keyed on the fill's
    // (minimum) revision tag — only when the fetched coverage's bands all
    // landed (packing: every band merged its own channels; fallback: the
    // interval snapshots painted). NO_XF holes in the recorded map mark
    // unfetched rows — a later fmtHit load replays them as unformatted and
    // the demand path re-requests their channels (fmtEntryHasHole).
    if (ctx.fmtRec && !ctx.fmtFlipped && !this.formatTable.saturated) {
      const complete = this.packing ? ctx.failed.length === 0 : fmtSnapOk;
      if (complete)
        this.fmtResCache.put(viewId, ctx.pageSelKey, { revision: ctx.fmtRev, xf: ctx.fmtRec.xf });
    }
    // plan-27 S1 store: the fetched matrix — values + merged paints — under
    // the fill's minimum contributor tag, with the plan-34 coverage stamp a
    // later load needs to tell complete from partial. Gate (r2-V5,
    // deliberately NOT fmtRec's): every band wrote in BOTH modes AND
    // channels landed AND no mid-fill flip AND a fully-specified selection
    // key. plan-39 E9.2 (r28): the entry is a flat array — allocated only
    // under the flat-buffer product cap (a larger matrix can't be cached
    // anyway: the budget would refuse it).
    if (ctx.pageSelComplete && !ctx.fmtFlipped && ctx.fillRev >= 0
      && ctx.failed.length === 0 && (this.packing || fmtSnapOk)
      && ctx.rowTotal * ctx.colTotal <= VIEWPORT_LIMITS.cacheCellCap) {
      const flat = new Array<CellDTO | undefined>(ctx.rowTotal * ctx.colTotal);
      for (const [i, c] of iterStoreCells(ctx.cells)) flat[i] = c;
      this.bandCache.put(viewId, ctx.pageSelKey, {
        revision: ctx.fillRev, cells: flat as CellDTO[],
        rk: this.axisKeyList(vs0?.rowAxis ?? null, ctx.rowTotal),
        ck: this.axisKeyList(vs0?.colAxis ?? null, ctx.colTotal),
        coverage: ctx.coverage.map((r) => [r[0], r[1]] as [number, number]),
      });
    }
    if (this.fillStale(ctx)) return;
    const vs = this.state.viewStates[viewId];
    if (vs) vs.fillError = ctx.failed.length > 0;
    // Diagnostic: a full grid of empty display_values fires no
    // renderDataCells warn — catch it once per blank episode (post-fmt).
    // Band-chunked store: scan the written slots, not a dense array.
    let written = 0, blank = true;
    for (const [, c] of iterStoreCells(ctx.cells)) {
      written++;
      if (c.display_value) { blank = false; break; }
    }
    if (written) {
      if (blank) {
        if (!this.blankWarned.has(viewId)) {
          this.blankWarned.add(viewId);
          console.warn("[loadView] all-blank cell_range", { viewId, rows: ctx.rowTotal, cols: ctx.colTotal, pageSel: ctx.pageSel });
        }
      } else this.blankWarned.delete(viewId);
    }
    this.notify();
  }

  /** Viewport anchor in DATA rows: live scroll on a mounted grid, else the
   *  session scroll pending restore — translated through the maps the grid
   *  publishes (identity on flat grids). Re-read live per band: a mid-fill
   *  scroll re-anchors the repaint proximity gate. */
  private fillAnchorRow(ctx: FillCtx): number {
    const st = this.scrollProbe?.(ctx.viewId) ?? this.pendingScrollByView.get(ctx.viewId) ?? null;
    const vis = Math.max(0, Math.floor((st?.top ?? 0) / VIEWPORT_LIMITS.rowHeightPx));
    const vs = this.state.viewStates[ctx.viewId];
    const d = vs ? this.dataRowIndex(vs, vis) : vis;
    return Math.max(0, Math.min(ctx.rowTotal - 1, d >= 0 ? d : vis));
  }

  /** Visible viewport → data-row span [lo,hi) via the grid's published
   *  cellRowMap (placeholders skip). Shared by the demand trigger and the
   *  B2 prefetch arm. null when the report can't map to data rows. */
  private viewportDataRows(ctx: FillCtx, st: { top: number; clientHeight?: number }): [number, number] | null {
    const vs = this.state.viewStates[ctx.viewId];
    if (!vs || vs.cells !== ctx.cells || !st.clientHeight) return null;
    const rowH = VIEWPORT_LIMITS.rowHeightPx;
    const vis0 = Math.max(0, Math.floor(st.top / rowH));
    const visEnd = Math.min(vs.cellRowMap?.length ?? ctx.rowTotal,
      vis0 + Math.ceil(st.clientHeight / rowH) + 1);
    let lo = -1, hi = -1;
    for (let i = vis0; i < visEnd; i++) {
      const d = this.dataRowIndex(vs, i);
      if (d >= 0 && d < ctx.rowTotal) { if (lo < 0 || d < lo) lo = d; if (d + 1 > hi) hi = d + 1; }
    }
    return lo < 0 ? null : [lo, hi];
  }

  /** plan-34 B1 demand fetch: the grid's scroll listener reports the
   *  viewport (rAF-throttled); rows inside it that are neither covered nor
   *  in-flight get quiet band fetches — same evalFill path, same merge +
   *  markCellsDirty + notify("cells") as the eager tail, never touching the
   *  activity feed or the loading gate (plan-33 quiet rules).
   *  plan-34 B2: the report also carries the trajectory signal the grid
   *  samples at the scroll seam — `vel` (px/ms, +down) and `jump` (>2
   *  screenfuls between samples = discontinuity reset: samples flushed
   *  grid-side, wrong-direction prefetch cancelled here, and the jump
   *  target flows through normal demand below). A direction flip without a
   *  jump cancels only the now-wrong-direction prefetch lane. */
  onViewportScroll(viewId: string, st: { top: number; left: number; clientHeight: number; vel?: number; jump?: boolean }): void {
    const ctx = this.fillCtx.get(viewId);
    const vs = this.state.viewStates[viewId];
    if (!ctx || !vs || vs.cells !== ctx.cells || !st.clientHeight) return;
    if (st.jump) {
      ctx.vel = 0;
      this.cancelPrefetch(ctx, 0);
    } else {
      const vel = st.vel ?? 0;
      const dir = Math.sign(vel), prevDir = Math.sign(ctx.vel);
      if (dir !== 0 && prevDir !== 0 && dir !== prevDir) this.cancelPrefetch(ctx, dir);
      ctx.vel = vel;
    }
    // Scroll-stop debounce → the prefetch arm checks sustained velocity.
    if (ctx.prefetchTimer) clearTimeout(ctx.prefetchTimer);
    ctx.prefetchTimer = setTimeout(() => {
      ctx.prefetchTimer = null;
      this.armPrefetch(ctx);
    }, VIEWPORT_LIMITS.prefetchStopMs);
    const rows = this.viewportDataRows(ctx, st);
    if (rows) this.scheduleDemand(ctx, rows[0], rows[1]);
  }

  /** plan-34 B2 (F12): drop queued prefetch bands whose direction no longer
   *  matches the trajectory and mark-skip wrong-direction in-flight pieces
   *  — the RPC can't be aborted, so cancelled pieces still merge + cache
   *  (their coverage stays valid); the cancelled flag only withholds the
   *  prefetchLanded count. dir=0 = discontinuity reset (cancel all). */
  private cancelPrefetch(ctx: FillCtx, dir: number) {
    const probe = this.fillProbe();
    const kept: typeof ctx.prefetch = [];
    for (const p of ctx.prefetch) {
      if (dir !== 0 && p[2] === dir) kept.push(p);
      else probe.prefetchCancelled++;
    }
    ctx.prefetch = kept;
    for (const f of ctx.prefetchInFlight) {
      if (!f.cancelled && (dir === 0 || f.dir !== dir)) { f.cancelled = true; probe.prefetchCancelled++; }
    }
  }

  /** plan-34 B2: scroll-stop with sustained velocity — prefetch 1–2 bands
   *  just past the leading viewport edge in the motion direction (the
   *  horizon extends on that side only; the other side's edge is demand's).
   *  Rows already covered / in-flight / queued in ANY lane dedupe out.
   *  Always quiet — prefetch rides the same fillBand path and never
   *  preempts: it queues behind demand+eager in the pump's pick order. */
  private armPrefetch(ctx: FillCtx) {
    if (this.fillStale(ctx) || !ctx.vel) return;
    const st = this.scrollProbe?.(ctx.viewId) ?? this.pendingScrollByView.get(ctx.viewId) ?? null;
    const screenPx = st?.clientHeight || VIEWPORT_LIMITS.rowHeightPx * VIEWPORT_LIMITS.firstRows;
    if (Math.abs(ctx.vel) * 1000 < VIEWPORT_LIMITS.prefetchMinScreensPerSec * screenPx) return;
    const dir = Math.sign(ctx.vel);
    const rows = st ? this.viewportDataRows(ctx, st) : null;
    if (!rows) return;
    const [lo, hi] = rows;
    const n = ctx.bandRows;
    // Target bands are [lo,hi) ranges — the prefetch queue holds [r0,n,dir].
    const targets: [number, number][] = [];
    if (dir > 0) {
      for (let r = hi; r < Math.min(ctx.rowTotal, hi + VIEWPORT_LIMITS.prefetchMaxBands * n); r += n)
        targets.push([r, Math.min(r + n, ctx.rowTotal)]);
    } else {
      for (let e = lo; e > Math.max(0, lo - VIEWPORT_LIMITS.prefetchMaxBands * n);) {
        const r0 = Math.max(0, e - n);
        targets.unshift([r0, e]);
        e = r0;
      }
    }
    const taken = normRanges([...ctx.coverage, ...ctx.inFlight,
      ...ctx.demand.map(([a, b]) => [a, a + b] as [number, number]),
      ...ctx.queue.map(([a, b]) => [a, a + b] as [number, number]),
      ...ctx.prefetch.map(([a, b]) => [a, a + b] as [number, number])]);
    let any = false;
    for (const [t0, t1] of targets)
      for (const [m0, m1] of rangesSubtract(taken, t0, t1)) {
        ctx.prefetch.push([m0, m1 - m0, dir]);
        any = true;
      }
    if (!any) return;
    // Nearest-to-the-leading-edge first; the lane only ever holds one
    // direction at a time (a flip cancels the rest).
    const lead = dir > 0 ? hi : lo;
    ctx.prefetch.sort((a, b) => Math.abs(a[0] - lead) - Math.abs(b[0] - lead));
    // Headers travel the same coverage as cells (F10) — fetch the span.
    this.ensureHeaderRange(ctx,
      Math.min(...ctx.prefetch.map((p) => p[0])),
      Math.max(...ctx.prefetch.map((p) => p[0] + p[1])));
    void this.pumpFill(ctx).catch((e) => console.error("[state] prefetch fill failed", e));
  }

  /** plan-34 D: write the warm-pane snapshot into the mounted matrix as
   *  PROVISIONAL cells — persisted last-known values, replaced in place by
   *  the real pane/band writes. Slots already holding data (the pane or a
   *  band landed first) are never clobbered.
   *  Epoch gate (correctness): the whole front is discarded when the
   *  mounted matrix moved on (a session change reloads viewStates — same
   *  staleness key as fillStale) or the workspace generation advanced since
   *  the request issued — a wrong-data front is worse than a spinner. On
   *  engines that report neither counter the gate degrades to the identity
   *  check (those engines also lack the RPC, so the front no-ops anyway). */
  private seedFrontCells(viewId: string, cells: CellStore,
    snap: { rk: string[][]; ck: string[][]; cells: (CellDTO | null)[] },
    gate: { epoch: number | null; rev: number | null }, rowLo: number, colLo: number): void {
    const vs = this.state.viewStates[viewId];
    if (!vs || vs.cells !== cells) return;
    if (gate.epoch !== null && this.state.workspaceEpoch !== gate.epoch) return;
    if (gate.rev !== null && this.state.workspaceSummary?.eval_workspace_revision !== gate.rev) return;
    const rows = Math.min(snap.rk.length, cells.rowTotal - rowLo);
    const cols = Math.min(snap.ck.length, cells.colTotal - colLo);
    if (rows <= 0 || cols <= 0) return;
    // noClobber: slots holding data (the pane or a band landed first) are
    // never clobbered — provisional marks only ever write empty slots.
    const wrote = writeCellsRect(cells, rowLo, colLo, rows, cols,
      snap.cells as (CellDTO | undefined)[], { noClobber: true, provisional: true });
    if (!wrote) return;
    this.markCellsDirtyRows(viewId, wrote[0], wrote[1]);
    this.notify("cells");
  }

  /** Queue the demand bands for [lo,hi): rows already covered or in-flight
   *  dedupe out; eager-queue bands overlapping the need promote to the
   *  demand lane (serving in-window work now beats re-chunking it) — and so
   *  do queued prefetch pieces (they were already the right region); the
   *  remaining hole chunks at bandRows. Headers for the region fetch
   *  alongside the cells (F10). */
  private scheduleDemand(ctx: FillCtx, lo: number, hi: number) {
    for (let i = 0; i < ctx.queue.length; i++) {
      const [r0, n] = ctx.queue[i];
      if (r0 < hi && r0 + n > lo) { ctx.queue.splice(i--, 1); ctx.demand.push([r0, n]); }
    }
    // plan-34 B2: a queued prefetch piece the viewport now needs promotes to
    // demand — it was already the right region, just scheduled early.
    for (let i = 0; i < ctx.prefetch.length; i++) {
      const [r0, n] = ctx.prefetch[i];
      if (r0 < hi && r0 + n > lo) { ctx.prefetch.splice(i--, 1); ctx.demand.push([r0, n]); }
    }
    // plan-39 E8.4: demand-side burst folding — under sustained velocity
    // the uncovered hole chunks at a multiple of bandRows (bigger bands,
    // fewer evaluate_cells calls); at rest it stays at bandRows.
    const st0 = this.scrollProbe?.(ctx.viewId) ?? this.pendingScrollByView.get(ctx.viewId) ?? null;
    const screenPx = st0?.clientHeight || VIEWPORT_LIMITS.rowHeightPx * VIEWPORT_LIMITS.firstRows;
    const folding = Math.abs(ctx.vel) * 1000 >= VIEWPORT_LIMITS.demandFoldMinScreensPerSec * screenPx;
    const chunk = folding ? ctx.bandRows * VIEWPORT_LIMITS.demandFold : ctx.bandRows;
    const taken = normRanges([...ctx.coverage, ...ctx.inFlight,
      ...ctx.demand.map(([a, b]) => [a, a + b] as [number, number])]);
    for (const [hlo, hhi] of rangesSubtract(taken, lo, hi)) {
      for (let r = hlo; r < hhi; r += chunk)
        ctx.demand.push([r, Math.min(chunk, hhi - r)]);
    }
    // prefetchHit: the checked region overlaps rows a landed prefetch
    // already covered — demand need that never became a request.
    if (ctx.prefetchCov.some(([a, b]) => a < hi && b > lo)) this.fillProbe().prefetchHit++;
    if (!ctx.demand.length) return;
    ctx.demand.sort((a, b) => a[0] - b[0]);
    this.ensureHeaderRange(ctx, lo, hi);
    void this.pumpFill(ctx).catch((e) => console.error("[state] demand fill failed", e));
  }

  /** Ranged row-header fetch for a demand region (F10) — cells and labels
   *  travel the same coverage. Installs by global position like the load
   *  path; a failure drops coverage so a later scroll can retry (labels
   *  degrade to the dimCache/iid fallback meanwhile, never fatal). */
  private ensureHeaderRange(ctx: FillCtx, lo: number, hi: number) {
    const vs = this.state.viewStates[ctx.viewId];
    if (!vs || vs.cells !== ctx.cells) return;
    const missing = rangesSubtract(ctx.hdrCoverage, lo, hi);
    if (!missing.length) return;
    for (const [mlo, mhi] of missing) covInsert(ctx.hdrCoverage, mlo, mhi);
    const fetchOne = async (mlo: number, mhi: number) => {
      try {
        const r = await this.api.viewRowHeaders(ctx.viewId, mlo, mhi);
        return { mlo, mhi, headers: r.headers ?? [] };
      } catch {
        // Engines without the batch query: per-section fallback over the range.
        try {
          const headers = await Promise.all(rangeIdx(mlo, mhi).map((i) =>
            this.api.viewRowHeader(ctx.viewId, i).then((r) => r.header).catch(() => "")));
          return { mlo, mhi, headers };
        } catch { return { mlo, mhi, headers: null as string[] | null }; }
      }
    };
    void Promise.all(missing.map(([mlo, mhi]) => fetchOne(mlo, mhi))).then((parts) => {
      const v = this.state.viewStates[ctx.viewId];
      if (!v || v.cells !== ctx.cells) return;
      for (const p of parts) {
        if (!p) continue;
        if (p.headers) installHeaders(v.rowHeaders, p.headers, p.mlo, v.rowTotal);
        else rangeRemove(ctx.hdrCoverage, p.mlo, p.mhi);
      }
      this.notify();
    });
  }

  // ── plan-39 E9.2: key machinery + cell accessors ─────────────────────

  /** One axis's leaf material: probe the ranged key RPC; a `total` reply
   *  ships only the extent (tuples resolve on demand through `itemIds` —
   *  the effective-order mixed-radix base — or the bounded `win` of ranged
   *  replies); an engine that ignores lo/hi answers the full list (compat).
   *  The leaf PRODUCT is never materialized on either path. */
  private async loadAxisKeys(viewId: string, axis: "row" | "col", dimIds: string[]): Promise<AxisKeys> {
    const fetch = axis === "row" ? this.api.viewRowKeys : this.api.viewColKeys;
    const probe = await fetch.call(this.api, viewId, 0, 0);
    if (typeof probe?.total === "number" && (probe.keys?.length ?? 0) === 0) {
      // Ranged engine — resolve tuples on demand. Mixed-radix needs the
      // effective-order item ids (graph-flattened order, not dim order);
      // without the RPC the axis is win-only (ranged replies fill it).
      const itemIds = await this.axisItemIds(dimIds);
      if (itemIds) {
        // Sanity: the effective-order product must equal the key total —
        // a disagreement means the ids can't compose this axis's tuples
        // (drop to win-only rather than resolve wrong keys).
        let product = 1;
        for (const l of itemIds) product *= Math.max(1, l.length);
        if (product !== probe.total) return { itemIds: null, strides: null, full: null, win: new Map(), total: probe.total };
      }
      return { itemIds, strides: itemIds ? axisStrides(itemIds) : null, full: null, win: new Map(), total: probe.total };
    }
    // Legacy engine — the unbounded reply IS the axis (bounded by the
    // wire it already shipped; ranged engines never take this path).
    const full = (probe?.keys ?? []) as string[][];
    return { itemIds: null, strides: null, full, win: new Map(), total: full.length };
  }

  /** Effective-order item ids for an axis's dims — the mixed-radix base.
   *  Only the dedicated RPC can certify the engine's enumeration order
   *  (graph-flattened, then live-item append): a dimItems-order guess
   *  would compose silently WRONG tuples on grouped axes, so a missing
   *  RPC means "unresolvable" (win-only), never a guess. */
  private async axisItemIds(dimIds: string[]): Promise<string[][] | null> {
    try {
      const lists = await Promise.all(dimIds.map(async (d) => {
        const r = await this.api.dimensionEffectiveOrder(d);
        return Array.isArray(r?.item_ids) ? r.item_ids as string[] : null;
      }));
      return lists.every((l): l is string[] => Array.isArray(l)) ? lists as string[][] : null;
    } catch { return null; }
  }

  /** Key tuples for [lo,hi): mixed-radix + window first; unresolvable
   *  indices fetch a ranged reply (bounded — callers ask for window-sized
   *  spans: a pane, a band). Never materializes the whole axis. */
  private async axisKeyRange(viewId: string, ax: AxisKeys | null, lo: number, hi: number, axis?: "row" | "col"): Promise<string[][]> {
    if (!ax) return [];
    if (axis === undefined) axis = this.state.viewStates[viewId]?.colAxis === ax ? "col" : "row";
    lo = Math.max(0, lo); hi = Math.min(ax.total, hi);
    if (hi <= lo) return [];
    const out = new Array<string[]>(hi - lo);
    const missing: number[] = [];
    for (let i = lo; i < hi; i++) {
      const k = axisKeyAt(ax, i);
      if (k) out[i - lo] = k;
      else missing.push(i);
    }
    if (!missing.length) return out;
    // Fill the holes contiguously — one ranged fetch spanning the misses
    // (misses cluster at the window's unfetched edge in practice).
    const mLo = missing[0], mHi = missing[missing.length - 1] + 1;
    const r = await (axis === "row" ? this.api.viewRowKeys(viewId, mLo, mHi)
      : this.api.viewColKeys(viewId, mLo, mHi)).catch(() => null);
    const keys = (r?.keys ?? []) as string[][];
    for (let i = 0; i < keys.length; i++) {
      const idx = mLo + i;
      if (idx >= mHi) break;
      winInsert(ax, idx, keys[i]);
      if (idx >= lo && idx < hi && !out[idx - lo]) out[idx - lo] = keys[i];
    }
    // Still-unresolvable slots (older engine, truncated reply): fabricate
    // placeholder tuples — a cell_range carrying them just answers nothing
    // for those rows, matching a sparse hole.
    for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = [`__unresolved_${lo + i}`];
    return out;
  }

  /** A dense tuple list over [0,total) — bounded callers only (bandCache
   *  entries, band RPC payloads); the product-cap gate upstream keeps this
   *  inside the flat-buffer cap. */
  private axisKeyList(ax: AxisKeys | null, total: number): string[][] {
    const out = new Array<string[]>(Math.max(0, total));
    if (!ax) return out;
    for (let i = 0; i < total; i++) out[i] = axisKeyAt(ax, i) ?? [];
    return out;
  }

  /** bandEntry key-content guard — a cached full tuple list vs a loaded
   *  axis. Legacy axes compare list-wise; ranged axes compare the
   *  mixed-radix base derived from the entry's first-column tuples… —
   *  cheapest honest check: resolve every entry index through the axis
   *  (bounded — entries only exist under the cacheCellCap product cap). */
  private axisListSame(list: string[][], ax: AxisKeys): boolean {
    if (!list || list.length !== ax.total) return false;
    if (ax.full) {
      if (ax.full.length !== list.length) return false;
      for (let i = 0; i < list.length; i++) {
        const a = list[i], b = ax.full[i];
        if (!a || !b || a.length !== b.length || a.some((p, j) => p !== b[j])) return false;
      }
      return true;
    }
    for (let i = 0; i < list.length; i++) {
      const k = axisKeyAt(ax, i);
      const a = list[i];
      if (!k || !a || k.length !== a.length || k.some((p, j) => p !== a[j])) return false;
    }
    return true;
  }

  // ── cell + key accessors (multilevelGrid's pinned contract) ──────────

  /** Cell at DATA row r, col c — undefined for never-written slots, the
   *  PENDING_CELL sentinel when the slot's cube is mid-hydration-storm. */
  cellAt(v: ViewState, r: number, c: number): CellDTO | undefined {
    return v.cells ? storeCellAt(v.cells, r, c) : undefined;
  }

  /** Row-major window read [rlo,rhi)×[clo,chi) — sparse like the old dense
   *  array (never-written slots stay undefined). */
  cellsInWindow(v: ViewState, rlo: number, rhi: number, clo: number, chi: number): (CellDTO | undefined)[] {
    const out = new Array<CellDTO | undefined>(Math.max(0, rhi - rlo) * Math.max(0, chi - clo));
    const store = v.cells;
    if (!store) return out;
    const cols = chi - clo;
    for (let r = Math.max(0, rlo); r < Math.min(rhi, store.rowTotal); r++)
      for (let c = Math.max(0, clo); c < Math.min(chi, store.colTotal); c++)
        out[(r - rlo) * cols + (c - clo)] = storeCellAt(store, r, c);
    return out;
  }

  /** Key tuple at DATA leaf index — synchronous: mixed-radix, full list,
   *  or the resolved window; null when unresolved (fetch via
   *  rowKeyRange/colKeyRange). */
  rowKeyAt(v: ViewState, i: number): string[] | null { return axisKeyAt(v.rowAxis, i); }
  colKeyAt(v: ViewState, i: number): string[] | null { return axisKeyAt(v.colAxis, i); }

  /** Key tuples for [lo,hi) — resolves through the key machinery incl. the
   *  ranged-RPC fallback. */
  rowKeyRange(v: ViewState, lo: number, hi: number): Promise<string[][]> {
    return this.axisKeyRange(v.viewId, v.rowAxis, lo, hi, "row");
  }
  colKeyRange(v: ViewState, lo: number, hi: number): Promise<string[][]> {
    return this.axisKeyRange(v.viewId, v.colAxis, lo, hi, "col");
  }

  /** Header label at DATA leaf index — "" until the window covering it
   *  lands (the dimCache/iid fallback paints in the meantime). */
  rowHeaderAt(v: ViewState, i: number): string { return v.rowHeaders.get(i) ?? ""; }
  colHeaderAt(v: ViewState, i: number): string { return v.colHeaders.get(i) ?? ""; }

  /** plan-39 r27: a cube's hydration-storm flag — the cells.hydrated
   *  wiring (app.ts) toggles it; absent band slots resolve to the pending
   *  sentinel while the flag holds. */
  setCubePending(viewId: string, cubeId: string, pending: boolean): void {
    const vs = this.state.viewStates[viewId];
    if (!vs) return;
    const changed = pending ? !vs.pendingCubeIds.has(cubeId) : vs.pendingCubeIds.delete(cubeId);
    if (pending && changed) vs.pendingCubeIds.add(cubeId);
    if (changed) this.notify("cells");
  }

  // ---- Aggregate panes (Quantrix editor groups) ----
  // `openTabs`/`activeTab`/`activeView` are mirrors of the focused group so legacy
  // unscoped readers keep working; group-aware code uses the helpers below.

  group(gid: string): ViewGroupState | undefined {
    return this.state.viewGroups.find((g) => g.id === gid);
  }

  groupTabs(gid: string) { return this.group(gid)?.tabs ?? []; }

  /** The view a pane shows. Without `gid` — the focused group's (same as state.activeView). */
  viewOf(gid?: string): ViewState | null {
    if (gid === undefined) return this.state.activeView;
    const g = this.group(gid);
    return g?.activeTab ? this.state.viewStates[g.activeTab] ?? null : null;
  }

  /** Which group a view's tab lives in (a view is in at most one group), or null. */
  groupForView(viewId: string): string | null {
    for (const g of this.state.viewGroups) if (g.tabs.some((t) => t.viewId === viewId)) return g.id;
    return null;
  }

  /** Re-derive the focused-group mirrors. Call after every group/viewStates mutation. */
  private syncViewMirror() {
    const g = this.group(this.state.focusedGroup);
    this.state.openTabs = this.state.viewGroups.flatMap((x) => x.tabs);
    this.state.activeTab = g?.activeTab ?? null;
    this.state.activeView = g?.activeTab ? this.state.viewStates[g.activeTab] ?? null : null;
  }

  /** Rule selection is a transient "show me this rule's coverage" gesture —
   *  it dies with the context that produced it: the pane losing focus, or the
   *  pane's active tab changing. Returns true when a selection cleared — the
   *  caller must then emit a heavy notify so the dead wash/highlight repaints
   *  ("focus" is a soft reason grids skip). */
  private clearRuleSelection(g: ViewGroupState): boolean {
    if (!g.selectedRuleId) return false;
    g.selectedRuleId = null;
    g.ruleSourceJump = undefined;
    g.ruleMarkSource = undefined;
    return true;
  }

  /** focusedGroup assignment funnel — clears the outgoing pane's rule
   *  selection so a stale highlight never survives a pane switch. Returns
   *  true when a selection was cleared. */
  private setFocusedGroup(gid: string): boolean {
    if (this.state.focusedGroup === gid) return false;
    const prev = this.group(this.state.focusedGroup);
    const cleared = prev ? this.clearRuleSelection(prev) : false;
    this.state.focusedGroup = gid;
    return cleared;
  }

  /** Menus, the rule bar and keyboard commands act on the focused pane; clicking
   *  anywhere inside a pane (tab, grid, rules) focuses it first. */
  focusGroup(gid: string) {
    if (this.state.focusedGroup === gid || !this.group(gid)) return;
    const cleared = this.setFocusedGroup(gid);
    this.syncViewMirror();
    this.notify(cleared ? undefined : "focus");
  }

  /** Tab click in a pane: show that view there and focus the pane. */
  async activateViewTab(gid: string, viewId: string) {
    const g = this.group(gid);
    if (!g || !g.tabs.some((t) => t.viewId === viewId)) return;
    if (g.activeTab !== viewId) this.clearRuleSelection(g);
    g.activeTab = viewId;
    this.setFocusedGroup(gid);
    this.syncViewMirror();
    this.notify();
    await this.loadView(viewId);
  }

  /** × on a tab: remove it; an emptied pane collapses out of the split tree. */
  async closeViewTab(gid: string, viewId: string) {
    const g = this.group(gid);
    if (!g) return;
    const idx = g.tabs.findIndex((t) => t.viewId === viewId);
    if (idx < 0) return;
    g.tabs.splice(idx, 1);
    if (g.activeTab === viewId) { g.activeTab = g.tabs[Math.max(0, idx - 1)]?.viewId ?? null; this.clearRuleSelection(g); }
    if (!this.groupForView(viewId)) { delete this.state.viewStates[viewId]; this.bandCache.evictView(viewId); this.loadCtl.delete(viewId); this.fillCtx.delete(viewId); }
    const emptied = g.tabs.length === 0 && this.state.viewGroups.length > 1;
    if (emptied) this.removeGroup(gid);
    this.syncViewMirror();
    this.notify();
    if (!emptied && g.activeTab) await this.loadView(g.activeTab);
  }

  /** Drop a view tab: `center` merges it into the target pane; an edge splits that
   *  pane and the moved view opens in the new sibling. */
  moveTab(viewId: string, target: AreaLeaf, side: AreaSide) {
    const d = this.state.layout.dock;
    const tgt = d.panes[target.tid];
    if (!tgt) return;
    const srcGid = this.groupForView(viewId);
    const src = srcGid ? this.group(srcGid) : undefined;
    const name = src?.tabs.find((t) => t.viewId === viewId)?.viewName
      ?? this.state.views.find((v) => v.id === viewId)?.name ?? "View";
    // The target pane's views member — centre drops merge a view into it.
    const tgtGid = tgt.members.map(unitGid).find((g): g is string => !!g);
    if (srcGid && side === "center" && srcGid === tgtGid) { void this.activateViewTab(srcGid, viewId); return; }
    if (src) {
      src.tabs = src.tabs.filter((t) => t.viewId !== viewId);
      if (src.activeTab === viewId) { src.activeTab = src.tabs[0]?.viewId ?? null; this.clearRuleSelection(src); }
    }
    if (side === "center") {
      if (tgtGid && this.group(tgtGid)) {
        const tg = this.group(tgtGid)!;
        tg.tabs.push({ viewId, viewName: name });
        if (tg.activeTab !== viewId) this.clearRuleSelection(tg);
        tg.activeTab = viewId;
        this.setFocusedGroup(tgtGid);
      } else {
        // A pane with no views unit: the tab becomes one — [tools…][Views].
        const ng: ViewGroupState = { id: `g${++Store.gidSeq}`, tabs: [{ viewId, viewName: name }], activeTab: viewId, rulesOpen: true, rulesCollapsed: false };
        this.state.viewGroups.push(ng);
        tgt.members.push(unitOfViews(ng.id));
        tgt.active = unitOfViews(ng.id);
        this.setFocusedGroup(ng.id);
        this.emitUiEvent("view-split");
      }
    } else {
      const ng: ViewGroupState = { id: `g${++Store.gidSeq}`, tabs: [{ viewId, viewName: name }], activeTab: viewId, rulesOpen: true, rulesCollapsed: false };
      this.state.viewGroups.push(ng);
      const tid = this.newTid();
      d.panes[tid] = { id: tid, members: [unitOfViews(ng.id)], active: unitOfViews(ng.id) };
      this.splitLeaf(target, side, { kind: "pane", tid });
      this.setFocusedGroup(ng.id);
      this.emitUiEvent("view-split");
    }
    if (src && src.tabs.length === 0 && this.state.viewGroups.length > 1) this.removeGroup(src.id);
    this.syncViewMirror();
    this.notify();
    void this.loadView(viewId);
  }

  /** Tab-strip drop: insert `viewId` into `gid`'s tab list at `index`.
   *  `index` is the pre-removal slot the cursor resolved (midpoint count) —
   *  same-group reorders shift it past the removed entry so the tab lands
   *  where the caret showed. Same-group is a pure reorder (activeTab
   *  untouched, matching VSCode); cross-group is a positional merge — the
   *  moved tab activates in its new pane, mirroring moveTab's centre-drop
   *  bookkeeping. */
  reorderTab(viewId: string, gid: string, index: number) {
    const srcGid = this.groupForView(viewId);
    const src = srcGid ? this.group(srcGid) : undefined;
    const tg = this.group(gid);
    if (!src || !srcGid || !tg) return;
    const name = src.tabs.find((t) => t.viewId === viewId)?.viewName
      ?? this.state.views.find((v) => v.id === viewId)?.name ?? "View";
    if (srcGid === gid) {
      const from = tg.tabs.findIndex((t) => t.viewId === viewId);
      if (from < 0) return;
      const to = Math.max(0, Math.min(index - (index > from ? 1 : 0), tg.tabs.length - 1));
      if (to === from) return;                      // identity drop — no repaint
      tg.tabs.splice(to, 0, ...tg.tabs.splice(from, 1));
    } else {
      src.tabs = src.tabs.filter((t) => t.viewId !== viewId);
      if (src.activeTab === viewId) { src.activeTab = src.tabs[0]?.viewId ?? null; this.clearRuleSelection(src); }
      tg.tabs = tg.tabs.filter((t) => t.viewId !== viewId);   // defensive dedupe
      tg.tabs.splice(Math.max(0, Math.min(index, tg.tabs.length)), 0, { viewId, viewName: name });
      if (tg.activeTab !== viewId) this.clearRuleSelection(tg);
      tg.activeTab = viewId;
      this.setFocusedGroup(gid);
      if (src.tabs.length === 0 && this.state.viewGroups.length > 1) this.removeGroup(src.id);
      void this.loadView(viewId);
    }
    this.syncViewMirror();
    this.notify();
  }

  private static gidSeq = 0;

  /** Wrap the target leaf in a split; `side` picks the new pane's direction/position.
   *  `center` stacks the fresh leaf ON TOP (y-split, fresh first) — the cross-kind
   *  "placed on top of one another" gesture. */
  splitLeaf(target: AreaLeaf, side: AreaSide, fresh: AreaLeaf) {
    const dir = side === "left" || side === "right" ? "x" : "y";
    const first = side === "left" || side === "top" || side === "center";
    const wrap = (node: AreaNode): AreaNode => {
      if (Store.leafMatches(node, target))
        return { kind: "split", dir, sizes: [50, 50], children: first ? [fresh, node] : [node, fresh] };
      if (node.kind === "split") return { ...node, children: node.children.map(wrap) };
      return node;
    };
    this.state.viewArea = wrap(this.state.viewArea);
  }

  static leafMatches(node: AreaNode, leaf: AreaLeaf): boolean {
    return node.kind === "pane" && leaf.kind === "pane" && node.tid === leaf.tid;
  }

  /** A group's views unit leaves whichever pane holds it; a pane that empties
   *  dies. The group leaves `viewGroups` FIRST so the anchor fallback picks a
   *  live group, not the dying one. */
  private removeGroup(gid: string) {
    const unit = unitOfViews(gid);
    this.state.viewGroups = this.state.viewGroups.filter((g) => g.id !== gid);
    if (!this.group(this.state.focusedGroup)) this.setFocusedGroup(this.state.viewGroups[0]?.id ?? "g0");
    for (const tid of Object.keys(this.state.layout.dock.panes)) {
      if (this.state.layout.dock.panes[tid].members.includes(unit)) this.detachUnit(tid, unit);
    }
  }

  /** Remove one leaf from the split tree and collapse dead splits (a kept sibling
   *  inherits the space). Tree can never end empty — falls back to the first view
   *  group (there is always ≥1). */
  pruneAreaLeaf(leaf: AreaLeaf) {
    const prune = (node: AreaNode): AreaNode | null => {
      if (Store.leafMatches(node, leaf)) return null;
      if (node.kind !== "split") return node;
      const kept = node.children
        .map((c, i) => ({ c: prune(c), s: node.sizes[i] ?? 1 }))
        .filter((p): p is { c: AreaNode; s: number } => p.c !== null);
      if (kept.length === 0) return null;
      if (kept.length === 1) return kept[0].c;
      return { ...node, children: kept.map((p) => p.c), sizes: kept.map((p) => p.s) };
    };
    const pruned = prune(this.state.viewArea);
    this.state.viewArea = pruned ?? this.viewsAnchorLeaf();
  }

  /** The fallback leaf: a views pane anchored on the first live group (there is
   *  always ≥1 — the workspace can never show an empty tree). Reuses the
   *  canonical `t_v_<gid>` pane when it exists: pulled out of any zone slot and
   *  its views member restored — a pane has exactly ONE placement, and a unit
   *  exactly ONE pane (a persisted state that parked the unit elsewhere is
   *  pulled back). */
  private viewsAnchorLeaf(): AreaNode {
    const gid = this.state.viewGroups[0]?.id ?? "g0";
    const tid = `t_v_${gid}`;
    const d = this.state.layout.dock;
    const unit = unitOfViews(gid);
    const prior = this.paneTidOfUnit(unit);
    if (prior && prior !== tid) {
      const src = d.panes[prior];
      src.members = src.members.filter((m) => m !== unit);
      if (src.active === unit) src.active = src.members[0] ?? null;
    }
    for (const z of ["left", "right", "bottom"] as DockZoneId[])
      d[z].panes = d[z].panes.filter((t) => t !== tid);
    const pane = d.panes[tid] ??= { id: tid, members: [], active: null };
    if (!pane.members.includes(unit)) pane.members.push(unit);
    pane.active ??= unit;
    return { kind: "pane", tid };
  }

  /** Drop every leaf whose id is not live (dead gids/tids after a reset or a
   *  sanitized load) and collapse dead splits — same walk as pruneAreaLeaf.
   *  A pane is ONE DOM element: a second leaf with the same tid drops too. */
  pruneDeadAreaLeaves(live: (leaf: AreaNode) => boolean) {
    const seen = new Set<string>();
    const prune = (node: AreaNode): AreaNode | null => {
      if (node.kind !== "split") {
        if (node.kind === "pane") { if (seen.has(node.tid) || !live(node)) return null; seen.add(node.tid); return node; }
        return live(node) ? node : null;
      }
      const kept = node.children
        .map((c, i) => ({ c: prune(c), s: node.sizes[i] ?? 1 }))
        .filter((p): p is { c: AreaNode; s: number } => p.c !== null);
      if (kept.length === 0) return null;
      if (kept.length === 1) return kept[0].c;
      return { ...node, children: kept.map((p) => p.c), sizes: kept.map((p) => p.s) };
    };
    return prune(this.state.viewArea);
  }

  /** The tree always keeps a views anchor (≥1 pane holding a views unit — the
   *  "No view open" home). Dead leaves (missing/emptied panes, duplicate tids)
   *  drop first; a `t_v_<gid>` leaf that LOST its views member gets it back in
   *  place — appending a fresh leaf for an already-placed tid would put one
   *  pane in two spots. Otherwise append the anchor on the right. */
  ensureViewLeaf(area: AreaNode | null): AreaNode {
    const d = this.state.layout.dock;
    const gid = this.state.viewGroups[0]?.id ?? "g0";
    const seen = new Set<string>();
    const clean = (n: AreaNode | null): AreaNode | null => {
      if (!n) return null;
      if (n.kind === "pane") {
        if (seen.has(n.tid) || !(d.panes[n.tid]?.members.length)) return null;
        seen.add(n.tid);
        return n;
      }
      const kept = n.children.map(clean).filter((c): c is AreaNode => !!c);
      if (!kept.length) return null;
      if (kept.length === 1) return kept[0];
      return { ...n, children: kept };
    };
    area = clean(area);
    const hasViews = (n: AreaNode): boolean => {
      if (n.kind === "split") return n.children.some(hasViews);
      const pane = n.kind === "pane" ? d.panes[n.tid] : undefined;
      return !!pane?.members.some((m) => { const g = unitGid(m); return !!g && !!this.group(g); });
    };
    const hasLeaf = (n: AreaNode, tid: string): boolean =>
      n.kind === "pane" ? n.tid === tid : n.children.some((c) => hasLeaf(c, tid));
    if (!area) return this.viewsAnchorLeaf();
    if (hasViews(area)) return area;
    const canonical = `t_v_${gid}`;
    if (hasLeaf(area, canonical)) {
      const unit = unitOfViews(gid);
      const pane = d.panes[canonical];
      if (pane && !pane.members.includes(unit)) { pane.members.push(unit); pane.active ??= unit; }
      return area;
    }
    return { kind: "split", dir: "x", sizes: [2, 1], children: [area, this.viewsAnchorLeaf()] };
  }

  /** Does the tree contain a leaf for this tid? */
  treeHasTid(tid: string): boolean {
    const walk = (n: AreaNode): boolean => (n.kind === "pane" && n.tid === tid) || (n.kind === "split" && n.children.some(walk));
    return walk(this.state.viewArea);
  }

  /** Hide/show a pane's rules subpane (View → Rule Panel acts on the focused pane). */
  toggleGroupRules(gid?: string) {
    const g = this.group(gid ?? this.state.focusedGroup);
    if (!g) return;
    g.rulesOpen = !g.rulesOpen;
    this.notify();
    if (g.rulesOpen) this.emitUiEvent("rules-opened");
  }

  groupRulesOpen(gid?: string): boolean {
    return this.group(gid ?? this.state.focusedGroup)?.rulesOpen ?? false;
  }

  /** `@`-channel paints (fill/font_color rules) for the loaded tile — engine-side
   *  styling, merged onto the CellDTOs. Cosmetic: failures leave cells unpainted.
   *
   *  rk/ck are THIS payload's row/col slices (a band's own key range, or the
   *  window slice for a windowed snapshot) — cell i sits at rk[floor(i/ck)],
   *  ck[i%ck]. plan-39 E9.2: `at` is an accessor — the band store's
   *  positional read or a reply DTO's own array — so nothing here needs a
   *  dense full matrix.
   *  opts.rec + opts.recRowOff/recColOff record resolved xfIds into the
   *  piece-3 fill buffer at the payload's absolute row/col
   *  (rec.stride = full col-key count). */
  private mergeChannelPaints(at: (i: number) => CellDTO | undefined, rk: string[][], ck: string[][], snap: any,
    opts?: { recRowOff?: number; recColOff?: number; rec?: { xf: Uint32Array; stride: number } }) {
    try {
      const fmtChannels = GRID_FORMAT_CHANNELS;
      const recRowOff = opts?.recRowOff ?? 0;
      const recColOff = opts?.recColOff ?? 0;
      const rec = opts?.rec;
      const bandCols = ck.length;
      const nCells = rk.length * bandCols;
      const cellKeyAt = (i: number) =>
        makeViewportCellKey(rk[Math.floor(i / bandCols)] ?? [], ck[i % bandCols] ?? []);
      const record = () => {
        if (!rec) return;
        for (let i = 0; i < nCells; i++) {
          const cell = at(i);
          rec.xf[(recRowOff + Math.floor(i / bandCols)) * rec.stride + recColOff + (i % bandCols)] =
            cell?.xfId ?? FMT_NO_XF;
        }
      };
      // plan-25 D4 piece 1: channels → fmtrec → xfId interning + compiled
      // formatters (FMT_PIPELINE is the A/B flag — the naive path below
      // stays as the parity-suite oracle and bench control).
      if (FMT_PIPELINE.enabled) {
        const rle = snap?.channels_rle;
        if (rle) {
          // piece 2: run-packed channel block — the resolved spec tuple is
          // interned once per run combination instead of once per cell.
          mergeChannelsRuns(this.formatTable, at, nCells, rle);
        } else {
          const chans = snap?.channels ?? {};
          for (let i = 0; i < nCells; i++) {
            const cell = at(i);
            if (!cell) continue;
            mergeChannels(this.formatTable, cell, chans, cellKeyAt(i));
          }
        }
        record();
        return;
      }
      const chans = snap?.channels ?? {};
      const fills = chans.fill ?? {}, fonts = chans.font_color ?? {};
      for (let i = 0; i < nCells; i++) {
        const cell = at(i);
        if (!cell) continue;
        const key = cellKeyAt(i);
        if (fills[key] != null) cell.fill = String(fills[key]);
        if (fonts[key] != null) cell.font_color = String(fonts[key]);
        let hasFmt = false;
        for (const ch of fmtChannels) {
          const v = (chans[ch] ?? {})[key];
          if (v != null) { (cell as any)[ch] = String(v); hasFmt = true; }
        }
        if (hasFmt) cell.display_value = formatCellValue(cell.value, cell, cell.kind);
      }
      record();
    } catch { /* channels are cosmetic — the grid still renders without them */ }
  }

  /** plan-25 D4 piece 3 hit path: replay a cached xfId map onto a band's
   *  fresh value cells — stamps the interned id and reruns the compiled
   *  formatter when the entry carries format channels (display_value is
   *  value-dependent, so it can't be cached). dstCells is row-major within
   *  the band (bandCols wide); absRowOff/absColOff + stride locate cells
   *  inside the full key-space map. */
  private replayCachedFormats(dstCells: (CellDTO | undefined)[], bandCols: number,
    entry: ResolutionEntry, absRowOff: number, stride: number, absColOff = 0) {
    for (let i = 0; i < dstCells.length; i++) {
      const cell = dstCells[i];
      if (!cell) continue;
      const xf = entry.xf[(absRowOff + Math.floor(i / bandCols)) * stride + absColOff + (i % bandCols)];
      if (xf === FMT_NO_XF) continue;
      cell.xfId = xf;
      const e = this.formatTable.entry(xf);
      if (e.hasFormat) cell.display_value = e.format(cell.value, cell.kind);
    }
  }

  async moveDimension(dimId: string, dest: "row" | "col" | "page", index?: number, gid?: string) {
    const v = this.viewOf(gid);
    if (!v) return;
    await this.mutationWindow(async () => {
      try {
        await this.api.moveViewDimension(v.viewId, dimId, dest, index);
        this.markDirty();
        await this.loadView(v.viewId);
      } catch (e: any) { console.error("[state] moveDimension failed", e); await alertDialog("Move dimension failed", e?.message || String(e)); }
    });
  }

  async setPageItem(dimId: string, itemId: string, gid?: string) {
    const v = this.viewOf(gid);
    if (!v) return;
    await this.mutationWindow(async () => {
      try {
        await this.api.setPageItemId(v.viewId, dimId, itemId);
        v.pageSelections[dimId] = itemId;
        // No notify() here: it would repaint the grid with the OLD slice's
        // cells first. loadView notifies once, with the new values.
        await this.loadView(v.viewId);
      } catch (e: any) { console.error("[state] setPageItem failed", e); }
    });
  }

  async refreshRules() {
    try {
      const r = await this.api.workspaceRules();
      this.set({ rules: r.rules || [], ruleOrder: r.rule_order || [] });
    } catch {}
  }

  /** Visual grid index -> cell-data index, via the maps MultilevelGrid publishes
   *  (-1 for group/placeholder entries). Identity when no map exists (flat grids). */
  dataRowIndex(v: ViewState, visRow: number): number {
    return v.cellRowMap ? v.cellRowMap[visRow] ?? -1 : (visRow < v.rowTotal ? visRow : -1);
  }
  dataColIndex(v: ViewState, visCol: number): number {
    return v.cellColMap ? v.cellColMap[visCol] ?? -1 : (visCol < v.colTotal ? visCol : -1);
  }
  /** plan-34 B1 (r5-F6): the renderer's unfetched mark — true while a fill
   *  run is mounted and the data row sits OUTSIDE its coverage set: pending,
   *  NOT in-flight (no request has gone out — the demand path is the only
   *  way in). No run mounted / no coverage published → nothing pending. */
  isDataRowUnfetched(viewId: string, dataRow: number): boolean {
    const cov = this.state.viewStates[viewId]?.cellsCoverage;
    return !!cov && !covCovers(cov, dataRow, dataRow + 1);
  }
  /** Cell-data index -> visual grid index (selection coordinates). -1 when the
   *  data row/col has no visible entry (shouldn't happen for leaf keys). */
  visualRowIndex(v: ViewState, dataRow: number): number {
    return v.cellRowMap ? v.cellRowMap.indexOf(dataRow) : (dataRow < v.rowTotal ? dataRow : -1);
  }
  visualColIndex(v: ViewState, dataCol: number): number {
    return v.cellColMap ? v.cellColMap.indexOf(dataCol) : (dataCol < v.colTotal ? dataCol : -1);
  }
  /** Look up the cell under a VISUAL grid coordinate. Selection state is visual;
   *  v.cells is indexed by data coordinates. */
  cellAtVisual(v: ViewState, visRow: number, visCol: number): CellDTO | undefined {
    const dr = this.dataRowIndex(v, visRow);
    const dc = this.dataColIndex(v, visCol);
    return dr >= 0 && dc >= 0 ? this.cellAt(v, dr, dc) : undefined;
  }

  private statsTimer: any = null;
  private statsGen = 0;

  /** Qt debounces 100ms (_stats_debounce_timer) so arrow-key sweeps and drags
   *  don't flood the engine with stats queries; a generation counter drops
   *  stale replies the same way Qt's _generation does. */
  updateSelectionStats() {
    const gen = ++this.statsGen;
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => { void this.doSelectionStats(gen); }, 100);
  }

  private async doSelectionStats(gen: number) {
    const v = this.state.activeView;
    if (!v || !v.cells || v.selectedRow < 0 || v.selectedCol < 0) {
      if (gen === this.statsGen) { this.state.selectionStats = {}; this.notify("stats"); }
      return;
    }
    // Local-first: the grid's loaded cells already carry values, so stats
    // compute without a roundtrip — the RPC path exists for selections
    // that reach outside loaded cells (row/col/all on partial grids).
    const local = this.localSelectionStats(v);
    if (local !== null) {
      if (gen !== this.statsGen) return;
      this.state.selectionStats = local;
      this.notify("stats");
      return;
    }
    try {
      // plan-39 E6 (r20/F1): the session's selection_stats port takes DATA
      // indices — the client must not enumerate key tuples on a key-window
      // store (a row/col/all selection can span the whole 1e9-leaf axis).
      // MAX_KEYS bounds the indices list the same way it bounded keys.
      const MAX_KEYS = 10_000;
      const params: any = { view_id: v.viewId, mode: v.selMode, page_selections: v.pageSelections };
      if (v.selMode === "cell") {
        const pairs: [number, number][] = [];
        for (const [r, c] of this.iterSelectedCells()) {
          const dr = this.dataRowIndex(v, r), dc = this.dataColIndex(v, c);
          if (dr < 0 || dc < 0) continue;
          pairs.push([dr, dc]);
          if (pairs.length >= MAX_KEYS) break;
        }
        params.cell_indices = pairs;
      } else if (v.selMode === "row") {
        params.row_indices = [...(v.selIndices as Set<number>)]
          .map((i) => this.dataRowIndex(v, i)).filter((i) => i >= 0 && i < v.rowTotal)
          .slice(0, MAX_KEYS);
      } else if (v.selMode === "col") {
        params.col_indices = [...(v.selIndices as Set<number>)]
          .map((i) => this.dataColIndex(v, i)).filter((i) => i >= 0 && i < v.colTotal)
          .slice(0, MAX_KEYS);
      }
      const stats = await this.api.selectionStats(params);
      if (gen !== this.statsGen) return;
      this.state.selectionStats = stats;
      this.notify("stats");
    } catch {
      // fallback: compute locally — counta counts every non-empty value, count only numerics
      // (cmd_selection_stats semantics; cell.value == engine.get_cell_by_addr)
      let count = 0, counta = 0, sum = 0, min: number | null = null, max: number | null = null, total = 0;
      for (const [r, c] of this.iterSelectedCells()) {
        const cell = this.cellAtVisual(v, r, c);
        if (!cell) continue;
        total++;
        if (cell.value === null || cell.value === undefined || cell.value === "") continue;
        counta++;
        const num = Number(cell.value);
        if (!isNaN(num)) {
          count++; sum += num;
          if (min === null || num < min) min = num;
          if (max === null || num > max) max = num;
        }
      }
      if (gen !== this.statsGen) return;
      this.state.selectionStats = { total_count: total, count, counta, sum, avg: count ? sum / count : 0, min, max, sampled: false };
      this.notify("stats");
    }
  }

  /** Stats from loaded grid cells; null if any selected cell isn't loaded. */
  private localSelectionStats(v: ViewState) {
    let count = 0, counta = 0, sum = 0, min: number | null = null, max: number | null = null, total = 0;
    for (const [r, c] of this.iterSelectedCells()) {
      const cell = this.cellAtVisual(v, r, c);
      if (!cell) return null;
      total++;
      if (cell.value === null || cell.value === undefined || cell.value === "") continue;
      counta++;
      const num = Number(cell.value);
      if (!isNaN(num)) {
        count++; sum += num;
        if (min === null || num < min) min = num;
        if (max === null || num > max) max = num;
      }
    }
    return { total_count: total, count, counta, sum, avg: count ? sum / count : 0, min, max, sampled: false };
  }

  *iterSelectedCells(gid?: string): Generator<[number, number]> {
    const v = this.viewOf(gid);
    if (!v || !v.cells) return;
    // Yields VISUAL grid coordinates — translate via dataRowIndex/cellAtVisual at use.
    const visRows = v.cellRowMap?.length ?? v.rowTotal;
    const visCols = v.cellColMap?.length ?? v.colTotal;
    if (v.selMode === "all") {
      for (let r = 0; r < visRows; r++) for (let c = 0; c < visCols; c++) yield [r, c];
    } else if (v.selMode === "row") {
      for (const idx of v.selIndices as Set<number>) for (let c = 0; c < visCols; c++) yield [idx, c];
    } else if (v.selMode === "col") {
      for (const idx of v.selIndices as Set<number>) for (let r = 0; r < visRows; r++) yield [r, idx];
    } else if (v.selMode === "cell") {
      if ((v.selIndices as Set<string>).size === 0) {
        if (v.selectedRow >= 0 && v.selectedCol >= 0) yield [v.selectedRow, v.selectedCol];
      } else {
        for (const key of v.selIndices as Set<string>) {
          const [r, c] = key.split(",").map(Number);
          yield [r, c];
        }
      }
    }
  }

  /** Rule-shading latch (plan-20261206): set on the view's group BEFORE the
   *  notify fires — a listener-set latch would re-render against stale state.
   *  A cell gesture also clears the pane focus wash: selecting cells, not rules,
   *  means no rule is "selected" (claimant hatch still shows on the rows whose
   *  mask covers the cell). */
  private markCellGesture(v: ViewState, gid?: string) {
    const g = this.group(gid ?? this.groupForView(v.viewId) ?? "");
    if (g) { g.ruleMarkSource = "cell"; g.selectedRuleId = null; g.ruleSourceJump = undefined; }
  }

  /** Rule-shading: pane row click — selects the rule (re-click clears) and
   *  flips the latch so grid coverage marks may show; pane claimant hatch
   *  clears. "rule-selection" is deliberately outside the soft reason set —
   *  the grid needs a full refresh() to paint marks. */
  setRuleSelection(ruleId: string | null, gid?: string) {
    const g = this.group(gid ?? this.state.focusedGroup);
    if (!g) return;
    // Rule selection is exclusive across panes — one selected rule total.
    for (const o of this.state.viewGroups) if (o !== g) this.clearRuleSelection(o);
    g.selectedRuleId = g.selectedRuleId === ruleId ? null : ruleId;
    g.ruleMarkSource = "rule";
    g.ruleSourceJump = undefined;
    this.notify("rule-selection");
  }

  /** "Go to Source Rule" from an error cell: select the dead-ref's rule
   *  unconditionally (not a toggle) and hand the pane the ref's byte span in
   *  the rule expression so it can scroll + mark it. */
  goToErrorSource(ruleId: string, span: [number, number] | undefined, gid?: string) {
    const g = this.group(gid ?? this.state.focusedGroup);
    if (!g) return;
    for (const o of this.state.viewGroups) if (o !== g) this.clearRuleSelection(o);
    g.selectedRuleId = ruleId;
    g.ruleMarkSource = "rule";
    g.ruleSourceJump = { ruleId, span };
    // Make sure the rules pane can show the row — open the subpane + its tab.
    g.rulesTab = "rules";
    if (g.rulesCollapsed) g.rulesCollapsed = false;
    this.notify("rule-selection");
  }

  /** First error cell in the loaded view → data [row, col]; null when the
   *  loaded cell_range has none. Also the fallback counter for engines
   *  without `error_count` — pass `countOnly` to skip selection math. */
  firstErrorCell(gid?: string): { row: number; col: number; count: number } | null {
    const v = this.viewOf(gid);
    if (!v?.cells || !v.colTotal) return null;
    const cols = v.colTotal;
    let firstRow = -1, firstCol = -1, count = 0;
    for (const [i, c] of iterStoreCells(v.cells)) {
      if (c.kind === "error") {
        count++;
        if (firstRow < 0) { firstRow = Math.floor(i / cols); firstCol = i % cols; }
      }
    }
    return count ? { row: firstRow, col: firstCol, count } : null;
  }

  /** Per-cube problem census — stored verbatim from `error_count.by_cube` so
   *  views added after a poll still flag correctly (a map lookup, not a
   *  precomputed set). Cleared on workspace load (resetWorkspaceUi). */
  problemCubes = new Map<string, { roots_count: number; affected_rules_count: number; error_cells_count: number; unknown_count: number; rule_ids?: string[]; error_addrs?: string[] }>();
  /** Engines without `by_cube` degrade to the pill's "this view" semantics:
   *  the focused view flags when its loaded cell_range has error cells
   *  (viewId → error cell count). Cleared whenever by_cube is present. */
  private degradedProblemViews = new Map<string, number>();
  /** Cubes with a view creation in flight — a second click during
   *  `create_view` must not double-create (name uniqueness reads
   *  state.views, which lags the in-flight call). */
  private creatingViews = new Set<string>();

  /** Poll resolution → badge state. Dedicated "problems" reason: the badge
   *  consumers (browser rows, view tabs) paint it surgically, and grids +
   *  the pill's own poll list it in their skip sets. Skips the notify when
   *  nothing changed — poll bursts aren't a repaint storm. */
  setProblemCubes(byCube?: Record<string, { roots_count: number; affected_rules_count: number; error_cells_count: number; unknown_count: number; rule_ids?: string[]; error_addrs?: string[] }> | null, degradedView?: { viewId: string; count: number } | null) {
    const next = new Map(Object.entries(byCube ?? {}));
    const sameMap = next.size === this.problemCubes.size && [...next].every(([k, v]) => {
      const c = this.problemCubes.get(k);
      return !!c && c.roots_count === v.roots_count && c.affected_rules_count === v.affected_rules_count
        && c.error_cells_count === v.error_cells_count && c.unknown_count === v.unknown_count
        && (c.rule_ids ?? []).join("") === (v.rule_ids ?? []).join("");
    });
    const nextDeg = new Map<string, number>();
    if (byCube === undefined && degradedView && degradedView.count > 0) nextDeg.set(degradedView.viewId, degradedView.count);
    const sameDeg = nextDeg.size === this.degradedProblemViews.size && [...nextDeg].every(([k, v]) => this.degradedProblemViews.get(k) === v);
    if (sameMap && sameDeg) return;
    this.problemCubes = next;
    this.degradedProblemViews = nextDeg;
    this.notify("problems");
  }

  problemsForCube(cubeId: string) {
    const cc = this.problemCubes.get(cubeId);
    return cc && (cc.roots_count + cc.unknown_count + cc.error_cells_count) > 0 ? cc : null;
  }

  problemsForView(viewId: string) {
    const cubeId = this.state.views.find((v) => v.id === viewId)?.cube_id ?? this.state.viewStates[viewId]?.cubeId;
    const cc = cubeId ? this.problemsForCube(cubeId) : null;
    if (cc) return cc;
    const deg = this.degradedProblemViews.get(viewId);
    return deg ? { roots_count: deg, affected_rules_count: 0, error_cells_count: deg, unknown_count: 0, rule_ids: [] as string[] } : null;
  }

  /** A cube's views — three-state because "none" is only trustworthy when
   *  the view→cube mapping exists at all: an engine whose view_list lacks
   *  cube_id AND with no opened views (no viewStates backfill) leaves every
   *  view unmapped → "unknown" — degrade, never create on a guess. */
  viewsForCube(cubeId: string): { kind: "views"; list: ViewSummary[] } | { kind: "none" } | { kind: "unknown" } {
    const views = this.visibleViews();
    if (!views.length) return { kind: "none" };
    const anyMapped = views.some((v) => v.cube_id != null || this.state.viewStates[v.id]?.cubeId);
    if (!anyMapped) return { kind: "unknown" };
    const list = views.filter((v) => (v.cube_id ?? this.state.viewStates[v.id]?.cubeId) === cubeId);
    return list.length ? { kind: "views", list } : { kind: "none" };
  }

  private uniqueViewName(base: string): string {
    const taken = new Set(this.state.views.map((v) => v.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; ; i++) {
      const n = `${base} ${i}`;
      if (!taken.has(n.toLowerCase())) return n;
    }
  }

  /** Open the cube's first (name-sorted, visible) view — or create a default
   *  view when it has none ("View of {name}", suffixed until unique). Null
   *  on unknown mapping (old engine) or a create failure — callers degrade,
   *  never act on a guess. */
  async openOrCreateViewForCube(cubeId: string): Promise<{ viewId: string; viewName: string } | null> {
    const r = this.viewsForCube(cubeId);
    if (r.kind === "unknown") return null;
    if (r.kind === "views") {
      const v = [...r.list].sort((a, b) => a.name.localeCompare(b.name))[0];
      await this.openView(v.id, v.name);
      return { viewId: v.id, viewName: v.name };
    }
    if (this.creatingViews.has(cubeId)) return null;
    this.creatingViews.add(cubeId);
    try {
      const cube = this.state.cubes.find((c) => c.id === cubeId);
      let detail;
      try { detail = await this.api.cubeDetail(cubeId); }
      catch (e: any) { await alertDialog("Open Cube", e?.message || String(e)); return null; }
      const user: string[] = (detail?.dimension_ids || []).filter((d: string) => d !== "@");
      const name = this.uniqueViewName(`View of ${cube?.name ?? cubeId}`);
      let res;
      try { res = await this.api.createView(name, cubeId, user.length ? [user[0]] : [], user[1] ? [user[1]] : [], ["@", ...user.slice(2)]); }
      catch (e: any) { await alertDialog("Create View", e?.message || String(e)); return null; }
      if (!res?.id) return null;
      await this.afterStructureChange({ viewId: res.id, viewName: name });
      return { viewId: res.id, viewName: name };
    } finally {
      this.creatingViews.delete(cubeId);
    }
  }

  /** Problems-pill click: select the first error cell — in the loaded view
   *  when it has one; else probe flagged views (name-sorted like the
   *  browser) until one shows an error (a flagged view can still open
   *  clean — page pins hide cells); else a flagged cube with no view gets
   *  one created and jumped to. */
  async jumpToErrorCell(gid?: string): Promise<boolean> {
    const v = this.viewOf(gid);
    const hit = this.firstErrorCell(gid);
    if (v && hit) {
      const vr = this.visualRowIndex(v, hit.row), vc = this.visualColIndex(v, hit.col);
      if (vr >= 0 && vc >= 0) { v.revealCell = true; this.setSelection(vr, vc, gid); return true; }
    }
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    for (const vw of this.visibleViews().filter((x) => this.problemsForView(x.id)).sort(byName)) {
      await this.openView(vw.id, vw.name);
      if (this.jumpInLoadedView(vw.id)) return true;
      if (await this.jumpViaErrorAddrs(vw.id)) return true;
    }
    for (const cube of this.visibleCubes().filter((c) => this.problemsForCube(c.id)).sort(byName)) {
      if (this.viewsForCube(cube.id).kind !== "none") continue;
      const made = await this.openOrCreateViewForCube(cube.id);
      if (made && this.jumpInLoadedView(made.viewId)) return true;
      if (made && (await this.jumpViaErrorAddrs(made.viewId))) return true;
    }
    // No error cell visible in any view — the problems may live on a
    // channel no grid displays (@fill, @format_number, …). Fall back to
    // revealing the first affected rule the engine reported for each
    // flagged cube (name-sorted, same order as the browser).
    for (const cube of this.visibleCubes().filter((c) => this.problemsForCube(c.id)).sort(byName)) {
      const cc = this.problemCubes.get(cube.id);
      if (!cc?.rule_ids?.length && !cc?.error_addrs?.length) continue;
      const target = await this.openOrCreateViewForCube(cube.id);
      if (!target) continue;
      if (await this.jumpViaErrorAddrs(target.viewId)) return true;
      if (!cc?.rule_ids?.length) continue;
      this.goToErrorSource(cc.rule_ids![0], undefined, this.groupForView(target.viewId) ?? undefined);
      return true;
    }
    return false;
  }

  /** Page-chip flip to a reported error cell: takes the cube's
   *  `error_addrs` (normalized addr_keys — item ids in cube
   *  `dimension_ids` order, `@` slot first), maps each addr onto the
   *  view's axes, flips differing page selections in ONE mutationWindow
   *  (batched set_page_item_id + single loadView — not per-chip
   *  setPageItem), then rescans the loaded slice. Tries successive
   *  addrs when the first doesn't surface an error cell (e.g. its
   *  row/col item filtered off a grouped axis). Generic across page
   *  dims — `@.format_number` ↔ `@.value` flips and Year.2026 ↔ 2030
   *  use the same path. */
  private async jumpViaErrorAddrs(viewId: string): Promise<boolean> {
    const v = this.state.viewStates[viewId];
    const cubeId = v?.cubeId ?? this.state.views.find((x) => x.id === viewId)?.cube_id;
    const addrs = cubeId ? this.problemCubes.get(cubeId)?.error_addrs : undefined;
    if (!v || !cubeId || !addrs?.length) return false;
    await this.ensureCubeDetail(cubeId);
    const dimIds = this.cubeDimensionIds(cubeId);
    if (!dimIds) return false;
    for (const addr of addrs) {
      const parts = addr.split("|");
      if (parts.length !== dimIds.length) continue;
      const flips: [string, string][] = [];
      let mappable = true;
      for (const pd of v.pageDimIds) {
        const i = dimIds.indexOf(pd);
        if (i < 0) { mappable = false; break; }
        if (v.pageSelections[pd] !== parts[i]) flips.push([pd, parts[i]]);
      }
      if (!mappable || !flips.length) continue;
      try {
        await this.mutationWindow(async () => {
          // plan-30 P4: ≥3 flips commit as one engine tx (the chip-restore
          // pattern — rollback on error, then per-chip unwrapped so the
          // failure lands on the outer catch → next addr). Fewer chips
          // aren't worth the envelope; the single-chip path stays bare.
          const applyFlips = async () => {
            for (const [d, it] of flips) await this.api.setPageItemId(v.viewId, d, it);
          };
          let inTx = false;
          if (flips.length >= 3)
            try { await this.api.txBegin(); inTx = true; } catch { /* engine lacks tx_* — apply unwrapped */ }
          if (inTx) {
            try { await applyFlips(); await this.api.txCommit(); }
            catch {
              try { await this.api.txRollback(); } catch {}
              await applyFlips();
            }
          } else await applyFlips();
          await this.loadView(v.viewId);
        });
      } catch { continue; }
      if (this.jumpInLoadedView(viewId)) return true;
    }
    return false;
  }

  private jumpInLoadedView(viewId: string): boolean {
    const v = this.state.viewStates[viewId];
    if (!v?.cells || !v.colTotal) return false;
    const cols = v.colTotal;
    let row = -1, col = -1;
    for (const [i, c] of iterStoreCells(v.cells)) {
      if (c.kind === "error" && row < 0) { row = Math.floor(i / cols); col = i % cols; }
    }
    if (row < 0) return false;
    const vr = this.visualRowIndex(v, row), vc = this.visualColIndex(v, col);
    if (vr < 0 || vc < 0) return false;
    v.revealCell = true;
    this.setSelection(vr, vc, this.groupForView(viewId) ?? undefined);
    return true;
  }

  /** Pane-focused rule (grid coverage source) for a group. */
  selectedRule(gid?: string): string | null {
    return this.group(gid ?? this.state.focusedGroup)?.selectedRuleId ?? null;
  }

  setSelection(row: number, col: number, gid?: string) {
    const v = this.viewOf(gid);
    if (!v) return;
    v.selectedRow = row;
    v.selectedCol = col;
    this.markCellGesture(v, gid);
    this.notify("selection");
    this.updateSelectionStats();
  }

  setSelectionFull(row: number, col: number, mode: SelMode, indices: Set<number> | Set<string>, anchorRow?: number, anchorCol?: number, gid?: string) {
    const v = this.viewOf(gid);
    if (!v) return;
    rpcMark("sel");
    v.selectedRow = row;
    v.selectedCol = col;
    v.selMode = mode;
    v.selIndices = indices;
    v.anchorRow = anchorRow ?? row;
    v.anchorCol = anchorCol ?? col;
    this.markCellGesture(v, gid);
    this.notify("selection");
    this.updateSelectionStats();
    try { this.api.setSelection(row, col, mode, v.anchorRow, v.anchorCol, [...indices] as any, v.viewId); } catch {}
    // Click→paint latency: the next frame includes the notify() re-render
    // above — the number that answers "why does selecting feel slow".
    requestAnimationFrame(() => rpcMeasure("ui.select.click_to_paint", "sel"));
  }

  /** Apply text the user typed into a cell editor, the rule bar or the Set Rule dialog.
   *  Grammar is parseCellInput(). `at` is the target for the grid editor: either the
   *  resolved cell (preferred — immune to visual/data index drift) or a VISUAL grid
   *  coordinate; without it the active cell is used and, as in Qt, a multi-cell
   *  selection is refused for cell entries. */
  async applyInput(raw: string, at?: { row?: number; col?: number; cell?: CellDTO }, gid?: string) {
    const v = this.viewOf(gid);
    if (!v || !v.cells) return;
    const input = parseCellInput(raw);
    if (!input) return;
    await this.mutationWindow(async () => {
      try {
        if (input.kind === "cubeRule") {
          const resolved = await this.api.ruleTargetResolve(v.cubeId, input.lhs);
          if (resolved?.error || !resolved?.targets?.length) {
            throw new Error(resolved?.error || `Cannot resolve rule target "${input.lhs}"`);
          }
          await this.api.setRule(v.cubeId, resolved.targets, input.expr, input.anchored);
        } else {
          if (!at && this.hasMultiCellSelection(gid)) {
            await alertDialog("Single cell only", "Several cells are selected. A value or =expression applies to one cell. Select a single cell and try again.");
            return;
          }
          const cell = at?.cell ?? this.cellAtVisual(v, at?.row ?? v.selectedRow, at?.col ?? v.selectedCol);
          if (!cell?.addr) { await alertDialog("No cell selected", "Select a cell and try again."); return; }
          if (input.kind === "cellRule") {
            await this.api.setRuleAnchored(v.viewId, { kind: "ids", row_key: cell.row_key, col_key: cell.col_key }, input.expr);
          } else {
            await this.api.setCellHardvalueByAddr(v.cubeId, cell.addr, input.value);
          }
        }
        this.markDirty();
        await this.api.recalc("dirty");
        await this.reloadOpenViews();   // dependents in other panes (PL_View) change too — not only the edited view
        if (input.kind !== "value") await this.refreshRules();
      } catch (e: any) {
        await alertDialog(input.kind === "value" ? "Set cell failed" : "Rule error", e?.message || String(e));
      }
    });
  }

  private hasMultiCellSelection(gid?: string): boolean {
    let n = 0;
    for (const _ of this.iterSelectedCells(gid)) if (++n > 1) return true;
    return false;
  }

  /** Delete key: remove stored values (override or plain input) from the selection, as Qt does
   *  (clipboard.clear_selection). Cells that only a rule computes, or that are empty, hold
   *  nothing to clear: they are skipped, so no empty undo steps and no false "unsaved" flag.
   *  A cell's own rule (=expr) is not removed — neither does Qt; delete it in the Rules tab. */
  async clearSelectedCells(gid?: string) {
    const v = this.viewOf(gid);
    if (!v || !v.cells) return;
    const cells = [...this.iterSelectedCells(gid)]
      .map(([r, c]) => this.cellAtVisual(v, r, c))
      .filter((cell): cell is CellDTO => !!cell?.addr && !["rule", "cell_rule", "empty"].includes(cell.explain?.source));
    await this.clearHardvalues(cells, v);
  }

  /** Edit → Clear Override: the active cell only, and only when it holds an override (Qt _on_clear_override). */
  async clearActiveOverride(gid?: string) {
    const cell = this.activeCell(gid);
    if (cell?.explain?.source === "override") await this.clearHardvalues([cell], this.viewOf(gid)!);
  }

  activeCell(gid?: string): CellDTO | undefined {
    const v = this.viewOf(gid);
    if (!v || !v.cells || v.selectedRow < 0 || v.selectedCol < 0) return undefined;
    return this.cellAtVisual(v, v.selectedRow, v.selectedCol);
  }

  private async clearHardvalues(cells: CellDTO[], v: ViewState) {
    if (!v || !cells.length) return;
    await this.mutationWindow(async () => {
      try {
        for (const cell of cells) await this.api.clearCellHardvalue(v.viewId, { kind: "ids", row_key: cell.row_key, col_key: cell.col_key });
        this.markDirty();
        await this.api.recalc("dirty");
        await this.reloadOpenViews();
      } catch (e: any) { await alertDialog("Clear failed", e?.message || String(e)); }
    });
  }

  async copySelectionToClipboard(gid?: string): Promise<string> {
    const v = this.viewOf(gid);
    if (!v || !v.cells) return "";
    const cells = [...this.iterSelectedCells(gid)];
    if (!cells.length) return "";
    const rows = new Map<number, Map<number, string>>();
    for (const [r, c] of cells) {
      const cell = this.cellAtVisual(v, r, c);
      const val = cell?.display_value ?? (cell?.value != null ? String(cell.value) : "");
      if (!rows.has(r)) rows.set(r, new Map());
      rows.get(r)!.set(c, val);
    }
    const sortedRows = [...rows.keys()].sort((a, b) => a - b);
    return sortedRows.map(r => {
      const cols = [...rows.get(r)!.keys()].sort((a, b) => a - b);
      return cols.map(c => rows.get(r)!.get(c) || "").join("\t");
    }).join("\n");
  }

  /** Paste a TSV block starting at the selection anchor (ue-plan-20261205-0930--01).
   *  Overflow past an axis end grows the innermost dim on that axis; existing
   *  values get one combined confirm (hardvalue overwrites, rule masks, and
   *  null deletions counted separately). Whole gesture is one engine command
   *  (set_range_values + grow) = one undo step. */
  async pasteFromClipboard(text: string, gid?: string) {
    const v = this.viewOf(gid);
    if (!v || !v.cells) return;
    const lines = text.split("\n").filter((l) => l !== "");
    let grid = lines.map((l) => l.split("\t"));
    if (!grid.length) return;
    const width = Math.max(...grid.map((r) => r.length));
    grid = grid.map((r) => (r.length < width ? [...r, ...Array(width - r.length).fill("")] : r));
    if (grid.length * width > 50000) { await alertDialog("Paste", "This paste is too large (over 50,000 cells)."); return; }

    const leafRows = v.rowTotal, leafCols = v.colTotal;
    const visRows = v.cellRowMap?.length ?? leafRows;
    const visCols = v.cellColMap?.length ?? leafCols;

    // Map each TSV row/col to a leaf index: non-leaf visuals → -1 (dropped,
    // slot still consumed); visuals past the end → successive new leaf
    // positions (growth appends at the axis end).
    const rowTsv = new Map<number, number>();
    {
      let nextLeaf = leafRows;
      for (let dr = 0; dr < grid.length; dr++) {
        const vis = v.selectedRow + dr;
        const leaf = vis < visRows ? this.dataRowIndex(v, vis) : nextLeaf++;
        if (leaf >= 0) rowTsv.set(leaf, dr);
      }
    }
    const colTsv = new Map<number, number>();
    {
      let nextLeaf = leafCols;
      for (let dc = 0; dc < width; dc++) {
        const vis = v.selectedCol + dc;
        const leaf = vis < visCols ? this.dataColIndex(v, vis) : nextLeaf++;
        if (leaf >= 0) colTsv.set(leaf, dc);
      }
    }
    if (!rowTsv.size || !colTsv.size) return;
    const top = Math.min(...rowTsv.keys()), left = Math.min(...colTsv.keys());
    const maxR = Math.max(...rowTsv.keys()), maxC = Math.max(...colTsv.keys());
    const rowDeficit = Math.max(0, maxR + 1 - leafRows);
    const colDeficit = Math.max(0, maxC + 1 - leafCols);
    if (rowDeficit + colDeficit > 10000) { await alertDialog("Paste", "This paste would create too many items (over 10,000)."); return; }

    // Growth spec: names resolved client-side per the Options naming schema.
    const grow: { row?: { dim_id: string; names: string[] }; col?: { dim_id: string; names: string[] } } = {};
    const growLines: string[] = [];
    for (const [axis, deficit, dimIds] of [["row", rowDeficit, v.rowDimIds], ["col", colDeficit, v.colDimIds]] as const) {
      if (!deficit || !dimIds.length) continue;
      const dimId = dimIds[dimIds.length - 1];
      await this.ensureDimCache([dimId]);
      const existing = new Set(this.dimItems(dimId).map((it) => it.name));
      const names: string[] = [];
      for (let i = 0; i < deficit; i++) { const n = newItemName(this.state.options.newItemNaming, this.dimName(dimId), existing); existing.add(n); names.push(n); }
      grow[axis] = { dim_id: dimId, names };
      const dimLabel = this.dimName(dimId);
      growLines.push(dimIds.length > 1
        ? `${names.length} new items will be added to ${dimLabel} — they will appear under every ${this.dimName(dimIds[dimIds.length - 2])}`
        : `${names.length} new items will be added to ${dimLabel}`);
    }

    // Overwrite scan over the in-bounds portion (grown cells are empty by construction).
    let overwriteHard = 0, overwriteRule = 0;
    for (let r = top; r <= Math.min(maxR, leafRows - 1); r++) {
      for (let c = left; c <= Math.min(maxC, leafCols - 1); c++) {
        const cell = this.cellAt(v, r, c);
        if (!cell) continue;
        const tr = rowTsv.get(r), tc = colTsv.get(c);
        if (tr === undefined || tc === undefined) continue;
        const isEmpty = grid[tr][tc] === "" || grid[tr][tc] === undefined;
        const src = cell.explain?.source;
        const hasVal = cell.value !== null && cell.value !== undefined && cell.value !== "";
        if (src === "rule" || src === "cell_rule") {
          if (!isEmpty) overwriteRule++;   // non-empty write masks the rule
        } else if (hasVal) {
          overwriteHard++;                 // overwrite or null-delete of a value
        }
      }
    }

    if (overwriteHard + overwriteRule > 0 || growLines.length) {
      const msgLines: string[] = [];
      if (overwriteHard + overwriteRule > 0) {
        let l = `${overwriteHard + overwriteRule} cells will be overwritten`;
        if (overwriteRule > 0) l += ` (${overwriteRule} are computed by rules — they will become hard values)`;
        msgLines.push("• " + l);
      }
      for (const gl of growLines) msgLines.push("• " + gl);
      const label = overwriteHard + overwriteRule > 0 ? "Overwrite & Paste" : "Add Items & Paste";
      const ok = await confirmDialog("Paste will change existing data", msgLines.join("\n"), label, true);
      if (!ok) return;
    }

    // Dense leaf-space values matrix (holes = pathological mapping — fail loudly).
    const values: any[][] = [];
    for (let r = top; r <= maxR; r++) {
      const tr = rowTsv.get(r);
      if (tr === undefined) { await alertDialog("Paste failed", "internal row mapping error"); return; }
      const out: any[] = [];
      for (let c = left; c <= maxC; c++) {
        const tc = colTsv.get(c);
        if (tc === undefined) { await alertDialog("Paste failed", "internal column mapping error"); return; }
        const raw = grid[tr][tc];
        out.push(raw === "" ? null : (isNaN(Number(raw)) ? raw : Number(raw)));
      }
      values.push(out);
    }

    await this.mutationWindow(async () => {
      try {
        await this.api.setRangeValues(v.viewId, top, left, values, Object.keys(grow).length ? grow : undefined);
        if (grow.row) this.invalidateDimCache(grow.row.dim_id);
        if (grow.col) this.invalidateDimCache(grow.col.dim_id);
        this.markDirty();
        await this.api.recalc("dirty");
        await this.reloadOpenViews();
      } catch (e: any) { await alertDialog("Paste failed", e?.message || String(e)); }
    });
  }

  async undo() { await this.stepHistory("undo"); }
  async redo() { await this.stepHistory("redo"); }

  /** Undo / redo one step, then reload what it may have touched. As in Qt (`_on_undo`), nothing is reloaded and the
   *  "unsaved" flag stays as it was when the runtime reports `changed: false` — e.g. another client on the same
   *  runtime already undid the step, so our `canUndo` is stale (undo_test.js, section 7). */
  private async stepHistory(kind: "undo" | "redo") {
    await this.mutationWindow(async () => {
      try {
        const r: any = await (kind === "undo" ? this.api.undo() : this.api.redo());
        if (r?.changed === false) { await this.refreshUndoState(); return; }
        // plan-27 (G3 hole): eval_workspace_revision is non-monotonic
        // across snapshot-undo — a cached entry's tag can collide with the
        // reset counter. Both caches die BEFORE any view reloads
        // (refreshModel→syncTabsWithViews can reload a pruned activeTab);
        // fmtResCache shares the same latent hole.
        this.fmtResCache.clear();
        this.bandCache.clear();
        this.markDirty();
        await this.refreshModel();
        await this.refreshUndoState();
        await this.reloadOpenViews();
        await this.refreshRules();
      } catch (e: any) { await alertDialog(kind === "undo" ? "Undo failed" : "Redo failed", e?.message || String(e)); }
    });
  }

  /** After update_rule / delete_rule / set_rule_order from the Rules tab (Qt `rules_changed` → reload):
   *  the grid shows new values, the list the new rules. `scope: "all"` for delete and reorder: om-core
   *  does not mark dependents dirty after delete_rule (dirty_count 0, Profit keeps the deleted Rent; T-047). */
  async afterRuleChange(scope: "dirty" | "all" = "dirty") {
    await this.mutationWindow(async () => {
      this.markDirty();
      try {
        await this.api.recalc(scope);
        await this.reloadOpenViews();
      } catch (e: any) { await alertDialog("Recalc failed", e?.message || String(e)); }
      await this.refreshRules();
    });
  }

  async recalc(scope = "all") {
    await this.mutationWindow(async () => {
      try { await this.api.recalc(scope); await this.reloadOpenViews(); } catch (e: any) { await alertDialog("Recalc failed", e?.message || String(e)); }
    });
  }

  /** Commands that change rule coverage or values where a dirty-scope recalc may
   *  not reach every stale cell on older runtimes (T-047) — external events get
   *  a full recalc, matching `afterRuleChange("all")`.
   *  load_workspace / create_new_workspace / restore_checkpoint are NOT here:
   *  they replace the entire workspace state — a freshly loaded state is
   *  authoritative and cannot leave stale dependents the way rule edits can.
   *  A full recalc on load was a silent ~minutes-long stall on large models
   *  (4M covered cells → recalculate_all ~217s); their echoes get "dirty"
   *  scope, which is a no-op on a clean load. */
  private static readonly FULL_RECALC_COMMANDS = new Set([
    "set_rule", "update_rule", "update_rule_full", "delete_rule",
    "set_rule_order", "apply_rule_batch", "set_rule_anchored",
    "delete_rule_anchored", "undo", "redo",
  ]);

  /** Commands that only mutate UI/session state — selection, active view,
   *  persisted widths. Their succeeded events must NOT trigger model/rules
   *  refreshes or a recalc: cell/model data cannot change, and set_selection
   *  fires on every grid click (an echo → repaint → echo → repaint blink). */
  static readonly UI_ONLY_COMMANDS = new Set([
    "set_selection", "move_selection", "set_active_view", "set_view_col_width",
    "set_view_row_header_width", "cancel_operation",
    "clear_profiler_snapshot", "set_property",
    "set_multithread_recompute", "set_page_item_id", "save_workspace",
    // NOT set_engine: it carries a dependency_tracking param, so its echo
    // must reach refreshModel → flag refetch, or the recalc pill lies.
  ]);

  private externalRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private externalRefreshFull = false;
  private viewReloadTimer: ReturnType<typeof setTimeout> | null = null;

  /** Reload views after a calculation finished — ours or another client's.
   *  NO recalc here: `run_recalculation.succeeded`/`event.calculation.finished`
   *  are emitted BY a recalc, so scheduling another one loops forever. */
  scheduleViewReload() {
    if (this.viewReloadTimer !== null) return;
    this.viewReloadTimer = setTimeout(() => {
      this.viewReloadTimer = null;
      void this.reloadOpenViews();
    }, 200);
  }

  /** A `command.*.succeeded` bus event fired — possibly from another client
   *  (MCP `om_command`, REPL, a second GUI) or from this webview. Our own edits
   *  already reloaded synchronously, so the extra reload only repairs views an
   *  external mutation left stale. Debounced: a burst of commands (batch rule
   *  edits) collapses into one recalc + reload. */
  scheduleExternalRefresh(commandId?: string) {
    if (commandId && Store.FULL_RECALC_COMMANDS.has(commandId)) this.externalRefreshFull = true;
    if (this.externalRefreshTimer !== null) return;
    this.externalRefreshTimer = setTimeout(() => {
      this.externalRefreshTimer = null;
      const scope = this.externalRefreshFull ? "all" : "dirty";
      this.externalRefreshFull = false;
      void (async () => {
        try { await this.api.recalc(scope); } catch {}
        await this.reloadOpenViews();
      })();
    }, 200);
  }

  /** Every pane refreshes after model data changes, not only the focused one. */
  private async reloadOpenViews() {
    for (const g of this.state.viewGroups) if (g.activeTab) await this.loadView(g.activeTab);
  }

  /** File → New. Like Qt (`_on_new`), the runtime creates its demo workspace (dims A, B, cube C, view C). */
  async newWorkspace() {
    try { await this.api.createNewWorkspace(); } catch (e: any) { await alertDialog("New workspace failed", e?.message || String(e)); return; }
    await this.resetWorkspaceUi(null, false);
  }
  /** Returns true when saved. `filePath` becomes the path the runtime reports (absolute in VS Code and the bridge). */
  async saveWorkspace(path: string): Promise<boolean> {
    // plan-26 S2: epoch equality + same target ⇒ the file already holds this
    // exact workspace — a repeat save completes instantly (SolidWorks lesson:
    // no-op saves must be free). Never true on engines without the field.
    if (this.epochGateHit(path === this.state.filePath)) { this.noteSaved(this.state.lastSavedEpoch); return true; }
    // S5: serialize through the single save queue — an in-flight bundle
    // stream finishes before an engine-side save starts.
    return this.enqueueSave(async () => {
      this.state.saving = true; this.notify();
      try {
        const r: any = await this.api.saveWorkspace(path);
        this.state.filePath = (r && typeof r.path === "string" && r.path) || path;
        this.noteWorkspaceEpoch(r?.workspace_epoch);
        this.noteSaved(r?.workspace_epoch ?? null);
        if (r?.downloaded) await alertDialog("Saved to Downloads",
          "Your browser doesn't support choosing a save location — the workspace was downloaded to your default Downloads folder.");
        return true;
      } catch (e: any) {
        await alertDialog("Save failed", e?.message || String(e));
        return false;
      } finally {
        this.state.saving = false; this.notify();
      }
    });
  }
  /** File → Open. On failure the runtime keeps the current workspace (cmd_load fails before replacing it),
   *  so the UI is left as it was. */
  async loadWorkspaceFile(path: string) {
    try { await this.api.loadWorkspace(path); } catch (e: any) { await alertDialog("Load failed", e?.message || String(e)); return; }
    await this.resetWorkspaceUi(path, true);
    if (/^om-example:/.test(path)) this.emitUiEvent("example-opened");
  }

  /** The host launched a new runtime since this page was last connected (Stop Runtime, then Start Runtime): what the page
   *  shows came from another model. Same reset as File → New, except that nothing is created in the runtime. A page
   *  that shows nothing yet (the GUI was just opened) only loads the model. */
  async onRuntimeReplaced() {
    this.packing = true; // backend swap — re-detect packed cell_range support
    // piece 3: the new runtime's revision counter restarts — cached maps
    // could collide with old revision tags, and their xfIds bind to the old
    // table. Drop both unconditionally (also covers the !stale path).
    this.fmtResCache.clear();
    this.bandCache.clear(); // plan-27: same reason — the new runtime's counter restarts
    this.fillCtx.clear();   // plan-34 B1: runners bind to dead viewStates — drop them
    this.formatTable = new FormatTable();
    const stale = this.state.openTabs.length > 0 || this.state.activeView !== null || this.state.filePath !== null || this.state.dirty;
    if (!stale) { await this.refreshModel(); return; }
    await this.resetWorkspaceUi(null, false);
  }

  /** After New / Open the runtime holds another workspace: tabs, the active view and cached dims and cubes
   *  refer to the old one. Drop them, reload, then open a view as Qt does (`_reload_active_view`): the saved
   *  default view, else the first one. On Open a workspace with cubes but no views gets one
   *  (Qt `_ensure_default_view`), so the main area is not empty. */
  private async resetWorkspaceUi(filePath: string | null, ensureView: boolean, autoOpen = true) {
    this.dimCache.clear();
    this.cubeCache.clear();
    this.packing = true; // new workspace/session — re-detect packing lazily
    this.formatTable = new FormatTable(); // workspace-scoped — xfIds must not cross a load
    this.fmtResCache.clear(); // piece 3 — the revision counter resets to 0 on load; cached maps die with their table
    this.bandCache.clear(); // plan-27 — same edge: keys and revisions die with the workspace
    this.fillCtx.clear();   // plan-34 B1 — runners bind to dead viewStates
    this.viewPrefsByView = {};
    this.pendingSessionViews = null;
    this.problemCubes.clear();
    this.degradedProblemViews.clear();
    Object.assign(this.state, {
      selectionStats: {}, filePath, dirty: false, pendingEditsWhileUntracked: 0,
      // plan-26: the loaded workspace is the saved state — both epochs clear
      // and the next sighting (refreshModel's workspace_epoch) becomes the
      // new baseline.
      workspaceEpoch: null, lastSavedEpoch: null, saving: false, lastSavedAt: null,
      viewGroups: [{ id: "g0", tabs: [], activeTab: null, rulesOpen: true, rulesCollapsed: false }],
      viewStates: {}, focusedGroup: "g0",
    });
    // Panes are chrome — their members and tree leaves survive a workspace
    // reset; views members pointing at dead gids drop, emptied panes die,
    // and the tree re-anchors on g0.
    this.emitUiEvent("workspace-reset");
    this.reconcilePaneTree();
    this.syncViewMirror();
    this.notify();
    try {
      await this.refreshModel();
      if (ensureView && await this.ensureDefaultView()) await this.refreshModel();
      await this.refreshRules();
      await this.refreshUndoState();
      if (autoOpen) {
        const views = this.visibleViews();
        const saved = this.state.workspaceSummary?.saved_default_view_id;
        const v = views.find((x) => x.id === saved) || views[0];
        if (v) await this.openView(v.id, v.name);
      }
    } catch (e: any) { await alertDialog("Reload failed", e?.message || String(e)); }
  }

  /** Qt `_ensure_default_view`: no views but a cube → a view of the first cube, rows = first dim,
   *  columns = second, the rest (and the `@` channel) on the page. Returns true when a view was created. */
  private async ensureDefaultView(): Promise<boolean> {
    if (this.visibleViews().length) return false;
    const cube = this.visibleCubes()[0];
    if (!cube) return false;
    const detail = await this.api.cubeDetail(cube.id);
    const dims: string[] = (detail?.dimension_ids || []).filter((d: string) => d !== "@");
    if (!dims.length) return false;
    await this.api.createView(`View of ${cube.name}`, cube.id, [dims[0]], dims[1] ? [dims[1]] : [], ["@", ...dims.slice(2)]);
    return true;
  }

  // ---- Session descriptors (*.omsession.json) ----

  /** Scroll offsets waiting for a session-restored view's first grid render — viewId → px.
   *  Consumed by MultilevelGrid at its scroll-restore points. */
  pendingScrollByView = new Map<string, { left: number; top: number; clientHeight?: number; clientWidth?: number }>();
  /** Session `views` entries for tabs whose first loadView hasn't run yet
   *  (session apply renders only active tabs eagerly — the rest lazy-load
   *  on activation). Consumed by applySessionViewState at that view's
   *  first successful load. Cleared in resetWorkspaceUi. */
  private pendingSessionViews: Record<string, SessionViewState> | null = null;
  /** Session-seeded per-view presentation prefs (viewprefs.json member /
   *  session `viewprefs` key), consulted at viewStates[viewId] skeleton init.
   *  Persists for the session's lifetime — viewStates GC'd on tab-close must
   *  re-find prefs on reopen — and clears in resetWorkspaceUi so a later
   *  non-session open never inherits them. */
  private viewPrefsByView: Record<string, ViewPrefsView> = {};
  /** Set by the app shell: returns a mounted grid's scroll offsets + client
   *  size, or null when the view is not any group's rendered tab (inactive
   *  tabs have no live scroll). The client size sizes loadView's pane first
   *  request. */
  scrollProbe: ((viewId: string) => { left: number; top: number; clientHeight: number; clientWidth: number } | null) | null = null;

  /** Insert text into the rule-editing field — set by appShell's ruleBar() at build,
   *  null-safe everywhere else (functions pane's Enter/dblclick insert). The contract
   *  is "the active rule-edit field", so a future in-cell editor routes through the
   *  same slot without changing callers. */
  insertIntoRuleBar?: (text: string) => void;

  takePendingScroll(viewId: string | null | undefined): { left: number; top: number } | null {
    if (!viewId) return null;
    const p = this.pendingScrollByView.get(viewId) ?? null;
    if (p) this.pendingScrollByView.delete(viewId);
    return p;
  }

  /** Per-view header presentation + indent — bundle prefs, NOT model data:
   *  no engine RPC, no markDirty (quitting without a session/.omz save drops
   *  them, same standing risk as selection/scroll). */
  setPresentation(viewId: string, mode: ViewPresentation) {
    const v = this.state.viewStates[viewId];
    if (!v || v.presentation === mode || (mode === "normal" && !v.presentation)) return;
    v.presentation = mode;
    this.notify("view-layout");
  }

  /** Absolute set — the mouse-drag indent gesture commits final step counts
   *  (callers compute `startVal + round(dx/INDENT_STEP)` themselves). */
  setLevelIndent(viewId: string, level: number, steps: number) {
    const v = this.state.viewStates[viewId];
    if (!v) return;
    const key = String(level);
    const cur = v.levelIndent?.[key] ?? 0;
    const next = Math.max(0, Math.min(8, Math.trunc(steps)));
    if (next === cur) return;
    v.levelIndent = { ...(v.levelIndent ?? {}) };
    if (next === 0) delete v.levelIndent[key]; else v.levelIndent[key] = next;
    this.notify("view-layout");
  }

  /** Non-default view prefs → the `om.viewprefs/1` descriptor for capture.
   *  null when every view is default, so bundles/sessions stay unchanged. */
  captureViewPrefs(): ViewPrefsDescriptor | null {
    const views: Record<string, ViewPrefsView> = {};
    for (const v of Object.values(this.state.viewStates)) {
      const vp: ViewPrefsView = {};
      if (v.presentation && v.presentation !== "normal") vp.presentation = v.presentation;
      if (v.levelIndent && Object.keys(v.levelIndent).length) vp.levelIndent = { ...v.levelIndent };
      if (vp.presentation || vp.levelIndent) views[v.viewId] = vp;
    }
    if (!Object.keys(views).length) return null;
    return { schema: VIEWPREFS_SCHEMA, views };
  }

  /** Resolve `session.model` to the `load_workspace` path arg: `om-example:` refs and
   *  http(s) URLs pass through; a relative path resolves against the session file's
   *  own directory (a bare filename — the web picker's shape — resolves site-relative). */
  private sessionModelTarget(session: SessionDescriptor, sessionPath: string | null): string {
    const kind = sessionModelKind(session.model);
    if (kind === "example") return session.model.ref!;
    if (kind === "url") return session.model.url!;
    if (kind === "bundle") {
      // The model is a zip member next to the session inside the .omz it came
      // from. On web the backend stashed the bundle bytes when it served the
      // session — the om-bundle: token reads the member from the stash and
      // never re-triggers the picked-file stash (that would reenter the apply).
      // Filesystem hosts get the .omz path; the host extracts the model member.
      if (this.api.supportsNativeExternalLinks) return `om-bundle:${session.model.bundle || "model.json"}`;
      return sessionPath!;
    }
    const p = session.model.path!;
    if (/^https?:\/\//.test(p) || /^([a-zA-Z]:[\\/]|[\\/]|~)/.test(p)) return p;
    const dir = sessionPath ? sessionPath.replace(/[\\/][^\\/]*$/, "") : "";
    if (dir) return `${dir.replace(/[\\/]+$/, "")}/${p}`;
    // Web: a picked session file arrives as a bare name — no directory to resolve
    // against. Resolve site-relative instead so the backend fetches it outright:
    // a bare name could otherwise lose to a stale pickedFile byte source.
    if (this.api.supportsNativeExternalLinks && typeof document !== "undefined")
      return new URL(p, document.baseURI).href;
    return p;
  }

  /** Load the descriptor's model then overlay pane/tab/subpane/chip/selection/scroll
   *  state. Never dirties the model; every unknown ID is skipped and reported. Returns
   *  the skip notes (empty = fully applied). Throws on fatal model-load failures —
   *  the caller shows the alert. `restoring` marks the whole duration (T-tips). */
  async applySession(session: SessionDescriptor, sessionPath: string | null): Promise<string[]> {
    this.restoring = true;
    try { return await this.applySessionBody(session, sessionPath); }
    // A final notify after the flag clears — subscribers gated on
    // isRestoring() (status-bar error census, calc-flow trace) fire once
    // for the finished state instead of once per eager view load.
    finally { this.restoring = false; this.notify("restore"); }
  }

  private async applySessionBody(session: SessionDescriptor, sessionPath: string | null): Promise<string[]> {
    const skips: string[] = [];
    const target = this.sessionModelTarget(session, sessionPath);
    // A URL reaches the engine only in the browser host (fetch → bytes); the
    // socket/embedded engines read local paths — fail fast with a clear message.
    if (/^https?:\/\//.test(target) && !this.api.supportsNativeExternalLinks)
      throw new Error("URL model sources are supported in the browser build only");
    try { await this.api.loadWorkspace(target); }
    catch (e: any) { throw new Error(`model could not be loaded: ${e?.message || e}`); }
    // autoOpen=false: the descriptor's own tabs open — the saved-default-view tail
    // would flash a stray tab and load a view the session may not even list.
    await this.resetWorkspaceUi(target, false, false);
    // Session-seeded view prefs (viewprefs member merged into the descriptor by
    // the host, or the standalone `viewprefs` key) — consulted at each view's
    // skeleton init in loadView, and re-consulted on tab reopens.
    this.viewPrefsByView = viewPrefsFromObject(session.viewprefs)?.views ?? {};

    const views = this.visibleViews();
    const byId = new Map(views.map((v) => [v.id, v]));

    // Fresh live gids — descriptor gid labels never collide with live state.
    const gidMap = new Map<string, string>();
    const newGroups: ViewGroupState[] = [];
    for (const [dgid, dg] of Object.entries(session.groups ?? {})) {
      const live = `g${++Store.gidSeq}`;
      gidMap.set(dgid, live);
      const tabs: { viewId: string; viewName: string }[] = [];
      for (const vid of dg?.tabs ?? []) {
        const sum = byId.get(vid);
        if (sum) tabs.push({ viewId: vid, viewName: sum.name });
        else skips.push(`view not in model: ${vid}`);
      }
      newGroups.push({
        id: live, tabs,
        activeTab: dg?.activeTab && tabs.some((t) => t.viewId === dg.activeTab) ? dg.activeTab : tabs[0]?.viewId ?? null,
        rulesOpen: dg?.rulesOpen !== false,
        rulesCollapsed: dg?.rulesCollapsed === true,
        rulesH: typeof dg?.rulesH === "number" && dg.rulesH > 0 ? dg.rulesH : undefined,
        rulesTab: typeof dg?.rulesTab === "string" ? dg.rulesTab : undefined,
      });
    }
    if (!newGroups.length) newGroups.push({ id: `g${++Store.gidSeq}`, tabs: [], activeTab: null, rulesOpen: true, rulesCollapsed: false });

    const mapNode = (n: SessionAreaNode | undefined): AreaNode | null => {
      if (!n || typeof n !== "object") return null;
      if (n.kind === "group") {
        const live = typeof n.gid === "string" ? gidMap.get(n.gid) : undefined;
        if (!live) return null;
        const tid = this.newTid();
        this.state.layout.dock.panes[tid] = { id: tid, members: [unitOfViews(live)], active: unitOfViews(live) };
        return { kind: "pane", tid };
      }
      if (n.kind === "split") {
        const children = (Array.isArray(n.children) ? n.children : []).map(mapNode).filter((c): c is AreaNode => !!c);
        if (!children.length) return null;
        const dir = n.dir === "y" ? "y" : "x";
        const raw = Array.isArray(n.sizes) ? n.sizes.filter((x): x is number => typeof x === "number" && x > 0) : [];
        const sizes = raw.length === children.length ? raw : children.map(() => 100 / children.length);
        return { kind: "split", dir, sizes, children };
      }
      return null;
    };
    const mapped = mapNode(session.viewArea);
    const usedGids = new Set<string>();
    const collect = (n: AreaNode): void => {
      if (n.kind === "pane") {
        for (const m of this.state.layout.dock.panes[n.tid]?.members ?? []) {
          const g = unitGid(m); if (g) usedGids.add(g);
        }
      } else if (n.kind === "split") n.children.forEach(collect);
    };
    if (mapped) collect(mapped);
    const area = mapped ?? this.viewsAnchorLeaf();
    if (mapped) usedGids.size === 0 && usedGids.add(newGroups[0].id);
    const kept = newGroups.filter((g) => !mapped || usedGids.has(g.id));
    // Tabs of groups a partial viewArea dropped are merged into the first kept pane — never lost.
    const dropped = newGroups.filter((g) => mapped && !usedGids.has(g.id));
    if (dropped.length) {
      const host = kept[0];
      for (const g of dropped) {
        host.tabs.push(...g.tabs.filter((t) => !host.tabs.some((h) => h.viewId === t.viewId)));
        if (!host.activeTab && g.activeTab) host.activeTab = g.activeTab;
      }
      if (dropped.some((g) => g.tabs.length)) skips.push("some panes were merged — the saved layout did not reference them");
    }
    this.state.viewGroups = kept;
    this.state.viewArea = area;
    const firstGid = (n: AreaNode): string | null =>
      n.kind === "pane"
        ? (this.state.layout.dock.panes[n.tid]?.members.map(unitGid).find((g): g is string => !!g) ?? null)
        : n.children.map(firstGid).find(Boolean) ?? null;
    const wantFocus = typeof session.focusedGroup === "string" ? gidMap.get(session.focusedGroup) : undefined;
    this.setFocusedGroup(wantFocus && kept.some((g) => g.id === wantFocus) ? wantFocus : (firstGid(area) ?? kept[0].id));

    // Chips first (engine-side page selection), then one loadView per unique tab —
    // the first fetch already carries the session's selections.
    const pendingViews = session.views ?? {};
    const uniqueTabs = [...new Map(kept.flatMap((g) => g.tabs).map((t) => [t.viewId, t])).values()];
    // plan-30 P4: the whole chip burst commits as ONE engine tx — each
    // set_page_item_id joins the open user tx engine-side (~N commits → 1).
    // Engines lacking tx_* (python runtime, old zig) fail txBegin → the
    // loop runs unwrapped exactly as before. A chip error aborts the tx —
    // rollback, then the unwrapped pass lands the bad chip in `skips`.
    const applyChips = async (batched: boolean) => {
      for (const t of uniqueTabs) {
        const chips = pendingViews[t.viewId]?.chips;
        if (!chips) continue;
        for (const [dimId, itemId] of Object.entries(chips)) {
          if (typeof itemId !== "string") { skips.push(`bad chip on ${t.viewId}: ${dimId}`); continue; }
          try { await this.api.setPageItemId(t.viewId, dimId, itemId); }
          catch (e) {
            if (batched) throw e; // abort the tx — the unwrapped retry lands it in skips
            skips.push(`chip not applied on ${t.viewId}: ${dimId} → ${itemId} — ${(e as Error)?.message || e}`);
          }
        }
      }
    };
    let inTx = false;
    try { await this.api.txBegin(); inTx = true; } catch { /* engine lacks tx_* — apply unwrapped */ }
    if (inTx) {
      try {
        await applyChips(true);
        await this.api.txCommit();
      } catch {
        try { await this.api.txRollback(); } catch {}
        await applyChips(false);
      }
    } else await applyChips(false);
    // Only each pane's ACTIVE tab renders eagerly — serially loadView'ing
    // every restored tab blocked apply behind ~N cold first-opens on large
    // models (each pays the lazy-eval cascade). Inactive tabs render on
    // activation (tab click → loadView); the backend's idle prewarm warms
    // their cells meanwhile. Their selection/scroll state stashes in
    // pendingSessionViews and applies at first load.
    this.pendingSessionViews = pendingViews;
    // plan-30: seed every restored tab's scroll BEFORE the eager loadView
    // loop — the pane-anchored first request reads this map (the grids
    // aren't mounted yet and applySessionViewState's own seeding only runs
    // after the loads, so without this a scrolled restore anchors at 0,0).
    // applySessionViewState re-sets the same entries idempotently.
    for (const t of uniqueTabs) {
      const sc = pendingViews[t.viewId]?.scroll;
      if (sc && (typeof sc.left === "number" || typeof sc.top === "number"))
        this.pendingScrollByView.set(t.viewId, { left: Math.max(0, sc.left ?? 0), top: Math.max(0, sc.top ?? 0) });
    }
    const eagerTabs = new Set(kept.map((g) => g.activeTab).filter((v): v is string => !!v));
    for (const t of uniqueTabs) {
      if (!eagerTabs.has(t.viewId)) continue;
      try { await this.loadView(t.viewId); }
      catch { skips.push(`view failed to load: ${t.viewId}`); }
    }
    this.applySessionViewState(uniqueTabs, pendingViews);

    // Dock zones mirror DockLayout; dockVisible derives from pane placement.
    const dock = session.dock;
    if (dock) {
      const valid = new Set<DockPanelId>(["browser", "info", "format", "perf", "timeline", "rules", "assistant", "flow", "functions"]);
      const zones: DockZoneId[] = ["left", "right", "bottom"];
      const d = this.state.layout.dock;
      for (const z of zones) {
        const sz = dock[z];
        if (!sz) continue;
        const panels = (sz.panels ?? []).filter((p): p is DockPanelId => valid.has(p as DockPanelId) && p !== "rules");
        for (const p of panels) { const t = this.paneTidOfUnit(unitOfPanel(p)); if (t) this.detachUnit(t, unitOfPanel(p)); }
        if (panels.length) {
          const tid = this.newTid();
          d.panes[tid] = {
            id: tid, members: panels.map(unitOfPanel),
            active: unitOfPanel(panels.includes(sz.active as DockPanelId) ? sz.active as DockPanelId : panels[0]),
          };
          d[z].panes = [tid];
        } else {
          d[z].panes = [];
        }
      }
      for (const [k, z] of Object.entries(dock.lastZone ?? {})) {
        if (valid.has(k as DockPanelId) && zones.includes(z as DockZoneId)) d.lastZone[k as DockPanelId] = z as DockZoneId;
      }
      this.sweepOrphanPanes();
      for (const p of ["browser", "info", "format", "perf", "timeline", "assistant", "flow", "functions"] as const)
        this.state.dockVisible[p] = this.toolPaneLocation(p) !== null;
      const szs = dock.sizes ?? {};
      if (typeof szs.leftDockWidth === "number" && szs.leftDockWidth > 0) this.state.layout.leftDockWidth = szs.leftDockWidth;
      if (typeof szs.rightDockWidth === "number" && szs.rightDockWidth > 0) this.state.layout.rightDockWidth = szs.rightDockWidth;
      if (typeof szs.rulePanelHeight === "number" && szs.rulePanelHeight > 0) this.state.layout.rulePanelHeight = szs.rulePanelHeight;
      this.saveLayout();
    }
    const lower = session.lower;
    if (lower) {
      if (typeof lower.tab === "string") this.state.rulesTab = lower.tab;
      if (typeof lower.collapsed === "boolean") { this.state.layout.rulePanelCollapsed = lower.collapsed; this.saveLayout(); }
    }

    this.syncViewMirror();
    this.notify();
    return skips;
  }

  /** Apply a session descriptor's saved selection/scroll to views that have
   *  cells — the eager (active) tabs right after apply, deferred tabs at
   *  first loadView. Entries consumed get dropped from `views`. */
  private applySessionViewState(tabs: { viewId: string }[], views: Record<string, SessionViewState>) {
    const clamp = (x: unknown, hi: number) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.min(Math.floor(x), hi - 1) : 0;
    for (const t of tabs) {
      const sv = views[t.viewId];
      const v = this.state.viewStates[t.viewId];
      if (!sv || !v || !v.cells) continue;
      const sel = sv.selection;
      if (sel && v.rowTotal && v.colTotal) {
        if (sel.mode === "cell" || sel.mode === "row" || sel.mode === "col" || sel.mode === "all") v.selMode = sel.mode;
        if (sel.row !== undefined) v.selectedRow = clamp(sel.row, v.rowTotal);
        if (sel.col !== undefined) v.selectedCol = clamp(sel.col, v.colTotal);
        if (sel.anchorRow !== undefined) v.anchorRow = clamp(sel.anchorRow, v.rowTotal);
        if (sel.anchorCol !== undefined) v.anchorCol = clamp(sel.anchorCol, v.colTotal);
        // plan-39 E6: mode-shaped indices — cell mode restores "r,c" string
        // keys (the grids' cellKey convention), row/col restore numbers.
        if (Array.isArray(sel.indices)) v.selIndices = v.selMode === "cell"
          ? new Set<string>(sel.indices.filter((i): i is string => typeof i === "string" && /^\d+,\d+$/.test(i)))
          : new Set<number>(sel.indices.filter((i): i is number => typeof i === "number"));
      }
      const sc = sv.scroll;
      if (sc && (typeof sc.left === "number" || typeof sc.top === "number"))
        this.pendingScrollByView.set(t.viewId, { left: Math.max(0, sc.left ?? 0), top: Math.max(0, sc.top ?? 0) });
      delete views[t.viewId];
    }
  }

  /** Live UI state → descriptor JSON. `model` points at the current file (`om-example:`
   *  refs and URLs keep their scheme); an unsaved workspace points at a suggested name —
   *  saving the model first gives a real path. */
  captureSession(theme?: "light" | "dark"): SessionDescriptor {
    const s = this.state;
    const groups: SessionDescriptor["groups"] = {};
    for (const g of s.viewGroups) {
      groups[g.id] = {
        tabs: g.tabs.map((t) => t.viewId),
        activeTab: g.activeTab,
        rulesOpen: g.rulesOpen,
        rulesCollapsed: g.rulesCollapsed,
        rulesH: g.rulesH,
        rulesTab: g.rulesTab,
      };
    }
    const views: SessionDescriptor["views"] = {};
    for (const v of Object.values(s.viewStates)) {
      if (v.loading || !v.cells) continue;
      const isActive = s.viewGroups.some((g) => g.activeTab === v.viewId);
      const scroll = isActive ? this.scrollProbe?.(v.viewId) : null;
      views[v.viewId] = {
        ...(Object.keys(v.pageSelections).length ? { chips: { ...v.pageSelections } } : {}),
        ...(v.selectedRow >= 0 ? {
          selection: {
            mode: v.selMode, row: v.selectedRow, col: v.selectedCol,
            anchorRow: v.anchorRow, anchorCol: v.anchorCol,
            indices: [...v.selIndices],
          },
        } : {}),
        // The probe payload also carries clientHeight/clientWidth (pane
        // sizing) — the session schema keeps offsets only.
        ...(scroll ? { scroll: { left: scroll.left, top: scroll.top } } : {}),
      };
    }
    const fp = s.filePath;
    const model = fp?.startsWith("om-example:") ? { ref: fp } : /^https?:\/\//.test(fp ?? "") ? { url: fp! } : { path: fp ?? "model.json" };
    const dock = s.layout.dock;
    // Sessions stay old-reader compatible: zones list member panels (not pane
    // ids) and centre-held members fold into their lastZone slot; `tools` tree
    // leaves are dropped entirely.
    const zonesOut: Record<DockZoneId, { panels: DockPanelId[]; active: DockPanelId | null }> = {
      left: { panels: [], active: null },
      right: { panels: [], active: null },
      bottom: { panels: [], active: null },
    };
    for (const z of ["left", "right", "bottom"] as DockZoneId[]) {
      for (const tid of dock[z].panes) {
        const pane = dock.panes[tid];
        if (!pane) continue;
        zonesOut[z].panels.push(...pane.members.map(unitPanel).filter((p): p is DockPanelId => !!p));
        const activePanel = pane.active ? unitPanel(pane.active) : null;
        if (activePanel && !zonesOut[z].active) zonesOut[z].active = activePanel;
      }
    }
    for (const [tid, pane] of Object.entries(dock.panes)) {
      if (!this.treeHasTid(tid)) continue;
      for (const m of pane.members) {
        const p = unitPanel(m);
        if (p) zonesOut[dock.lastZone[p] ?? "left"].panels.push(p);
      }
    }
    const toSessionArea = (n: AreaNode): SessionAreaNode | null => {
      if (n.kind === "pane") {
        const gid = dock.panes[n.tid]?.members.map(unitGid).find((g): g is string => !!g);
        return gid ? { kind: "group", gid } : null;
      }
      const kept = n.children.map(toSessionArea).filter((c): c is SessionAreaNode => c !== null);
      if (!kept.length) return null;
      if (kept.length === 1) return kept[0];
      return { ...n, children: kept };
    };
    return {
      schema: SESSION_SCHEMA,
      model,
      ...(theme ? { theme } : {}),
      dock: {
        left: zonesOut.left,
        right: zonesOut.right,
        bottom: zonesOut.bottom,
        lastZone: { ...dock.lastZone },
        sizes: {
          leftDockWidth: s.layout.leftDockWidth,
          rightDockWidth: s.layout.rightDockWidth,
          rulePanelHeight: s.layout.rulePanelHeight,
        },
      },
      viewArea: toSessionArea(s.viewArea) ?? undefined,
      groups,
      focusedGroup: s.focusedGroup,
      views,
      lower: { tab: s.rulesTab, collapsed: s.layout.rulePanelCollapsed },
      ...(this.captureViewPrefs() ? { viewprefs: this.captureViewPrefs()! } : {}),
    };
  }

  toggleDock(name: keyof AppState["dockVisible"]) {
    this.state.dockVisible[name] = !this.state.dockVisible[name];
    this.notify();
    if (name === "rules" && this.state.dockVisible.rules) this.emitUiEvent("rules-opened");
  }

  // ---- Dock-zone layout (T-dock) ----
  // Presentation state only: these mutate state.layout.dock and persist, never notify()
  // (same convention as splitter sizes — the caller reconciles the zone DOM directly).

  /** Persist the whole layout blob (sizes + dock + the workspace tree) to the
   *  host's UiState store. `area` keeps tool-pane leaves across reloads; view
   *  leaves prune to live gids on load (view membership is session state). */
  saveLayout() {
    this.api.updateUiState({ layout: { ...this.state.layout, area: this.state.viewArea } });
  }

  /** The pane (tid) holding a member unit (`p:<panel>` / `v:<gid>`). */
  paneTidOfUnit(unit: PaneUnit): string | null {
    const panes = this.state.layout.dock.panes;
    for (const tid of Object.keys(panes)) if (panes[tid].members.includes(unit)) return tid;
    return null;
  }

  /** Where a unit's pane sits — an edge-zone slot or a view-area leaf. */
  unitLocation(unit: PaneUnit): ToolPaneHome | null {
    const tid = this.paneTidOfUnit(unit);
    if (!tid) return null;
    const d = this.state.layout.dock;
    for (const zone of ["left", "right", "bottom"] as DockZoneId[]) {
      if (d[zone].panes.includes(tid)) return { kind: "zone", zone, tid };
    }
    if (this.treeHasTid(tid)) return { kind: "leaf", tid };
    return null;
  }

  /** Panel-id spellings kept for the callers that speak them. */
  toolPaneLocation(panel: DockPanelId): ToolPaneHome | null {
    return this.unitLocation(unitOfPanel(panel));
  }
  dockPanelZone(panel: DockPanelId): DockZoneId | null {
    const loc = this.toolPaneLocation(panel);
    return loc?.kind === "zone" ? loc.zone : null;
  }
  pane(tid: string): ToolPaneState | undefined { return this.state.layout.dock.panes[tid]; }

  /** Fresh tool-pane id (never collides with a persisted or live tid). */
  private newTid(): string {
    const panes = this.state.layout.dock.panes;
    let n = 1;
    while (panes[`t${n}`]) n++;
    return `t${n}`;
  }

  /** Remove a member unit from its pane; an emptied pane dies — zone slot
   *  cleared, registry entry dropped, view-area leaf pruned. */
  private detachUnit(tid: string, unit: PaneUnit) {
    const d = this.state.layout.dock;
    const pane = d.panes[tid];
    if (!pane) return;
    pane.members = pane.members.filter((m) => m !== unit);
    if (pane.active === unit) pane.active = pane.members[0] ?? null;
    if (pane.members.length === 0) {
      for (const z of ["left", "right", "bottom"] as DockZoneId[])
        d[z].panes = d[z].panes.filter((t) => t !== tid);
      delete d.panes[tid];
      this.pruneAreaLeaf({ kind: "pane", tid });
    }
  }

  /** Join a zone's first pane as a tab, or make a fresh pane when it is empty. */
  private dockUnitInZone(unit: PaneUnit, zone: DockZoneId) {
    const d = this.state.layout.dock;
    const tid = d[zone].panes[0];
    if (tid && d.panes[tid]) {
      const pane = d.panes[tid];
      if (!pane.members.includes(unit)) pane.members.push(unit);
      pane.active = unit;
    } else {
      const fresh = this.newTid();
      d.panes[fresh] = { id: fresh, members: [unit], active: unit };
      d[zone].panes.push(fresh);
    }
  }

  /** Move a member unit into a zone (merge into its pane as a tab, made
   *  active). No-op→activate to the same zone. Views units never leave the
   *  workspace tree — the anchor must not be stealable. */
  moveUnitToZone(unit: PaneUnit, zone: DockZoneId) {
    if (unitGid(unit)) return;
    const d = this.state.layout.dock;
    const loc = this.unitLocation(unit);
    if (loc?.kind === "zone" && loc.zone === zone) { this.activateToolTab(loc.tid, unit); return; }
    if (loc) this.detachUnit(loc.tid, unit);
    this.dockUnitInZone(unit, zone);
    const p = unitPanel(unit);
    if (p) d.lastZone[p] = zone;
    this.saveLayout();
    // A leaf-sourced move pruned the tree — the shell must rebuild for it.
    if (loc?.kind === "leaf") this.notify();
  }

  /** Move a member unit onto a view-area leaf. Centre merges into the target
   *  pane — Info+Assistant style, for ANY unit kind (the "combine" gesture);
   *  edge cells split the leaf with a fresh single-member pane (a stack). */
  moveUnitToLeaf(unit: PaneUnit, target: AreaLeaf, side: AreaSide) {
    const d = this.state.layout.dock;
    const loc = this.unitLocation(unit);
    if (loc && target.tid === loc.tid) {
      if (side === "center") { this.activateToolTab(loc.tid, unit); return; }
      const pane = d.panes[loc.tid];
      if (!pane || pane.members.length < 2) return;  // splitting self alone is a no-op
    }
    if (loc) this.detachUnit(loc.tid, unit);
    const tgt = d.panes[target.tid];
    if (tgt && side === "center") {
      if (!tgt.members.includes(unit)) tgt.members.push(unit);
      tgt.active = unit;
    } else {
      const tid = this.newTid();
      d.panes[tid] = { id: tid, members: [unit], active: unit };
      this.splitLeaf(target, side, { kind: "pane", tid });
    }
    this.saveLayout();
    this.notify();
  }

  /** Edge-cell drop on a ZONE pane: zones cannot split, so the zone's whole
   *  pane converts to a workspace leaf and splits with the dragged unit — the
   *  visual result matches the gesture ("my unit lands on this side of that
   *  pane"). The pair lands at the tree edge adjacent to the zone; an emptied
   *  zone hides itself. */
  moveUnitToZoneEdge(unit: PaneUnit, zone: DockZoneId, side: Exclude<AreaSide, "center">) {
    const d = this.state.layout.dock;
    const zd = d[zone];
    const paneTid = zd.panes[0];
    const loc = this.unitLocation(unit);
    if (loc) this.detachUnit(loc.tid, unit);   // may have died paneTid if it held only `unit`
    const utid = this.newTid();
    d.panes[utid] = { id: utid, members: [unit], active: unit };
    const uleaf: AreaLeaf = { kind: "pane", tid: utid };
    const livePane = paneTid && d.panes[paneTid] ? paneTid : null;
    zd.panes = [];
    const dir = side === "left" || side === "right" ? "x" : "y";
    const first = side === "left" || side === "top";
    const node: AreaNode = livePane
      ? { kind: "split", dir, sizes: [1, 1], children: first ? [uleaf, { kind: "pane", tid: livePane }] : [{ kind: "pane", tid: livePane }, uleaf] }
      : uleaf;
    // The zone's side of the workspace is where the pair lands.
    const rdir = zone === "bottom" ? "y" : "x";
    const rfirst = zone === "left";
    const cur = this.state.viewArea;
    if (cur.kind === "split" && cur.dir === rdir) {
      if (rfirst) { cur.children.unshift(node); cur.sizes.unshift(1); }
      else { cur.children.push(node); cur.sizes.push(1); }
    } else {
      this.state.viewArea = { kind: "split", dir: rdir, sizes: [1, 1], children: rfirst ? [node, cur] : [cur, node] };
    }
    this.saveLayout();
    this.notify();
  }

  /** Show a pane member's tab (click). */
  activateToolTab(tid: string, unit: PaneUnit) {
    const pane = this.state.layout.dock.panes[tid];
    if (!pane?.members.includes(unit)) return;
    pane.active = unit;
    this.saveLayout();
  }

  /** dockVisible flag → pane membership. Hide records the zone in lastZone and
   *  removes the member (an emptied pane dies); show re-docks via lastZone.
   *  `"rules"` is skipped — a view-pane subpane, not a dock member.
   *  Returns true when membership changed — callers reconcile DOM only then, so
   *  a notify() during a drag cannot rebuild the strip mid-gesture. */
  syncDockMembership(): boolean {
    const s = this.state;
    const d = s.layout.dock;
    let changed = false, treeChanged = false;
    for (const name of Object.keys(s.dockVisible) as (keyof AppState["dockVisible"])[]) {
      if (name === "rules") continue;   // rules is a subpane of each views unit, not a dock member
      const unit = unitOfPanel(name);
      const loc = this.unitLocation(unit);
      if (s.dockVisible[name] && !loc) {
        this.dockUnitInZone(unit, d.lastZone[name] ?? "left");
        changed = true;
      } else if (!s.dockVisible[name] && loc) {
        if (loc.kind === "zone") d.lastZone[name] = loc.zone;
        this.detachUnit(loc.tid, unit);
        changed = true;
        if (loc.kind === "leaf") treeChanged = true;
      }
    }
    if (changed) this.saveLayout();
    // A leaf-sourced detach pruned the tree — ViewArea rebuilds on notify only,
    // and callers reaching here via applyDockVisibility may not notify (e.g. the
    // om-assistant-visibility path). Same convention as moveUnitToZone.
    if (treeChanged) this.notify();
    return changed;
  }

  /** Registry hygiene: panes referenced nowhere (no zone slot, no view leaf —
   *  e.g. a leaf pruned on session apply) die. Their members re-home: panels
   *  join `lastZone` zones; views units get a fresh leaf appended at the root
   *  right edge (the workspace's "no view open" anchor never disappears). */
  sweepOrphanPanes() {
    const d = this.state.layout.dock;
    const placed = new Set<string>([...d.left.panes, ...d.right.panes, ...d.bottom.panes]);
    const walk = (n: AreaNode) => {
      if (n.kind === "pane") placed.add(n.tid);
      else if (n.kind === "split") n.children.forEach(walk);
    };
    walk(this.state.viewArea);
    for (const tid of Object.keys(d.panes)) {
      if (placed.has(tid)) continue;
      const members = [...d.panes[tid].members];
      delete d.panes[tid];
      for (const m of members) {
        const g = unitGid(m);
        if (g && this.group(g)) {
          const fresh = this.newTid();
          d.panes[fresh] = { id: fresh, members: [m], active: m };
          this.state.viewArea = {
            kind: "split", dir: "x", sizes: [2, 1],
            children: [this.state.viewArea, { kind: "pane", tid: fresh }],
          };
        } else {
          const p = unitPanel(m);
          if (p) this.dockUnitInZone(m, d.lastZone[p] ?? "left");
          // Dead views member (group gone): dropped with the pane.
        }
      }
    }
  }

  /** Member+leaf hygiene for a fresh viewGroups set (reset/session): views
   *  members with dead gids drop, emptied panes die (zone slot + leaf +
   *  registry), then the tree re-anchors and orphans re-home. */
  reconcilePaneTree() {
    const d = this.state.layout.dock;
    for (const pane of Object.values(d.panes)) {
      pane.members = pane.members.filter((m) => !unitGid(m) || !!this.group(unitGid(m)!));
      if (pane.active && !pane.members.includes(pane.active)) pane.active = pane.members[0] ?? null;
    }
    for (const tid of Object.keys(d.panes)) {
      if (d.panes[tid].members.length !== 0) continue;
      for (const z of ["left", "right", "bottom"] as DockZoneId[])
        d[z].panes = d[z].panes.filter((t) => t !== tid);
      delete d.panes[tid];
    }
    this.state.viewArea = this.ensureViewLeaf(this.pruneDeadAreaLeaves(
      (n) => n.kind !== "pane" || !!d.panes[n.tid],
    ));
    this.sweepOrphanPanes();
  }
}

/** What the rule bar shows for the active cell. Qt (lib_gui/app.py, _sync_rule_bar_from_current)
 *  shows `=expr` for any cell a rule computes (cube rules too, via the rule_detail query) and for
 *  error cells, otherwise the value. One deliberate difference: for an override Qt shows the rule
 *  hidden under it (`=3` while the cell holds 5); here the bar shows the value the cell holds. */
/** om-core `make_viewport_cell_key`: JSON keys joined by U+F8FF (private-use). */
export function makeViewportCellKey(rowKey: string[], colKey: string[]): string {
  return JSON.stringify(rowKey) + "\uf8ff" + JSON.stringify(colKey);
}

export function ruleBarText(cell: CellDTO | null | undefined): string {
  if (!cell) return "";
  const ex = cell.explain;
  if (ex && (ex.source === "rule" || ex.source === "cell_rule" || ex.source === "error") && ex.rule_body != null) return `=${ex.rule_body}`;
  return cell.value == null ? "" : String(cell.value);
}

/** Hint shown wherever a value or rule is typed (Set Rule dialog). */
export const SET_RULE_PLACEHOLDER = "value, =expr for this cell, or Dim.Item = expr";

export type CellInput =
  | { kind: "cubeRule"; lhs: string; expr: string; anchored: boolean }
  | { kind: "cellRule"; expr: string }
  | { kind: "value"; value: string | number };

/** Classify typed text the way the Qt rule bar does (om-core lib_gui/app.py, _on_rule_bar_enter):
 *  - `=expr`               → rule for the target cell (set_rule_anchored);
 *  - `Dim.Item = expr`     → rule for the cube; `$` before the target makes it anchored (set_rule);
 *  - anything else         → value (hardvalue override); numeric text becomes a number.
 *  Surrounding double quotes are stripped. Returns null for empty input. */
export function parseCellInput(raw: string): CellInput | null {
  let text = raw.trim();
  if (text.length >= 2 && text.startsWith("\"") && text.endsWith("\"")) text = text.slice(1, -1).trim();
  if (!text) return null;
  if (text.startsWith("=")) {
    const expr = text.slice(1).trim();
    return expr ? { kind: "cellRule", expr } : null;
  }
  // Split on the first "=" only, so the expression may contain "=" itself.
  const m = /^(.*?)\s*=\s*([\s\S]+)$/.exec(text);
  if (m && m[1].trim()) {
    let lhs = m[1].trim();
    let anchored = false;
    if (lhs.startsWith("$")) { anchored = true; lhs = lhs.slice(1).trim(); }
    if (lhs === "*") lhs = "*.*";
    return { kind: "cubeRule", lhs, expr: m[2].trim(), anchored };
  }
  return { kind: "value", value: isNaN(Number(text)) ? text : Number(text) };
}
