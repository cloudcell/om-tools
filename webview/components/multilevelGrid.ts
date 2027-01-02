import { Store, SelMode, SET_RULE_PLACEHOLDER, PENDING_CELL, axisKeyAt, storeCellAt, type AxisKeys, type CellStore } from "../state";
import { newItemName } from "../itemNames";
import { el, clear, NOT_IN_MVP_TITLE } from "../dom";
import { CellDTO, DimDetail } from "../api";
import { PivotBar } from "./pivotBar";
import { inputDialog, confirmDialog, alertDialog, pickDialog } from "./dialogs";
import { aggregateClassifier, classifyCellsForRule, type CellMark } from "../ruleMarks";
import { paintCell, type CellPaint, type CellPaintCtx } from "../cellDecorators";
import { GRID_PAINT_CHANNELS, type FormatTable } from "../formatPipeline";
import { HydrateChip, hydrateProgressFor, onHydrateProgress } from "./hydrateChip";

// ---- Types ----
interface AxisEntry {
  is_leaf: boolean;
  item_id: string | null;
  key?: string[];            // the axis key tuple this entry maps to (e.g. [itemId], multi-dim tuple, or [] for empty axis)
  keyIdx?: number;           // leaf index in data space (row/col axis position) — the cellRowMap/cellColMap target
  labels: string[];           // [group1, group2, ..., leafLabel]
  label_paths: (number[] | null)[];  // outline path per label level
  label_dims?: (number | null)[];    // dim index per label level (stacked mode)
  path: number[];            // full outline path (in the entry's own dim for stacked axes)
  dim?: number;              // dim index on the axis (stacked mode)
  is_aggregate: boolean;
  agg_dims?: number[];       // stacked dims whose key item is an aggregate (Σ marker placement)
  node_id?: string | null;
}

interface Band {
  level: number;
  start: number;  // r0 or c0
  end: number;    // r1 or c1
  label: string;
  path: number[] | null;
  dim?: number;   // dim index on the axis (stacked mode)
  shaded: boolean;
  is_group: boolean;
  is_aggregate?: boolean;  // item band for an aggregate item — carries the Σ marker
}

type DropZone =
  | { mode: "reorder"; index: number; after: boolean; dim?: number }
  | { mode: "into"; groupPath: number[]; dim?: number }
  | { mode: "before"; groupPath: number[]; dim?: number }
  | { mode: "after"; groupPath: number[]; dim?: number };

interface GridMetrics {
  rowHeaderW: number;   // per-level width
  colHeaderH: number;   // per-level height
  rowH: number;
  colW: number;
}

const METRICS: GridMetrics = { rowHeaderW: 100, colHeaderH: 24, rowH: 22, colW: 90 };
/** plan-34 B2 trajectory model (F12): scroll samples over this many events,
 *  and a single-sample delta beyond this many screenfuls is a discontinuity
 *  (scrollbar drags, PageUp/Down, Ctrl+Arrow, scrollToActiveCell) — the
 *  model resets and the jump lands on demand, not prefetch. */
const SCROLL_SAMPLE_MAX = 8;
const SCROLL_JUMP_SCREENS = 2;
/** --ml-indent-step token (styles.css) mirrored for px math — theme-independent. */
const INDENT_STEP = 14;
const COLORS = {
  gridline: "var(--ml-line)",
  headerBg: "var(--ml-header-bg)",
  headerFg: "var(--ml-header-fg)",
  selBg: "var(--ml-sel-bg)",
  selFg: "var(--ml-sel-fg)",
  relatedBg: "#d8deeb",
  groupShade: "#d0d0d0",
  hardnumberBg: "var(--ml-hard-bg)",
  hardnumberTri: "var(--ml-hard-tri)",
  groupOutline: "rgb(25, 118, 210)",
  currentCell: "var(--ml-current)",
  badgeBg: "rgb(220, 220, 220)",
  badgeBorder: "rgb(100, 100, 100)",
  badgeFg: "rgb(50, 50, 50)",
  // Not part of the original palette: cell and text colours that used to be literals in the cell renderer (T-039 D4).
  cellBg: "var(--ml-cell-bg)",
  cellFg: "var(--ml-cell-fg)",
  error: "var(--ml-error)",
};

/** Width of ")" in the data-cell font, measured once. With negative=parentheses
 *  formats, Excel and the Qt grid leave room for the missing ")" after
 *  non-negative numbers so digits line up with parenthesized negatives.
 *  formatAmount pads with a space, but CSS collapses it — compensate with
 *  real padding instead (see renderDataCells). */
let _parenPadPx: number | null = null;
function parenPadPx(): number {
  if (_parenPadPx === null) {
    const ctx = document.createElement("canvas").getContext("2d");
    if (ctx) {
      const fam = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim() || "sans-serif";
      ctx.font = `11px ${fam}`;
      _parenPadPx = ctx.measureText(")").width;
    } else {
      _parenPadPx = 4; // close enough to ")" at 11px
    }
  }
  return _parenPadPx;
}

/** MultilevelGrid — custom-painted multilevel grid with band computation,
 *  outline groups, collapse/expand, aggregate items, and Quantrix-like grouping.
 *  Mirrors lib_gui_elements/matrix_grid.py paintEvent + banding.py. */
export class MultilevelGrid {
  /** `gid` binds the grid to one aggregate pane (its own tab list, active tab and
   *  view state); without it the grid follows the focused group — the legacy use. */
  constructor(private store: Store, private gid?: string) {}

  /** Live scroll offsets + client size of this grid's scroll element (null when
   *  not mounted) — session capture reads the offsets for the view the grid
   *  currently renders; loadView's pane first request sizes off the client. */
  scrollOffsets(): { left: number; top: number; clientHeight: number; clientWidth: number } | null {
    const el = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement | null;
    return el ? { left: el.scrollLeft, top: el.scrollTop, clientHeight: el.clientHeight, clientWidth: el.clientWidth } : null;
  }
  root = el("div", { class: "center ml-grid", tabindex: "0" }) as HTMLElement;
  private pivot = new PivotBar(this.store, this.gid);
  /** The pane this grid belongs to (its own, or the focused one when unscoped). */
  private effGid() { return this.gid ?? this.store.state.focusedGroup; }
  private gridMount: HTMLElement | null = null;

  // Grid state
  private rows: AxisEntry[] = [];
  private cols: AxisEntry[] = [];
  private entriesViewId: string | null = null;
  private entriesRowDimIds: string[] = [];
  private entriesColDimIds: string[] = [];
  /** plan-39 E9.2: per-axis key material — `AxisKeys` (full | itemIds+strides
   *  | bounded `win`) resolving tuples on demand via `axisKeyAt`. The Raw
   *  fields keep whatever object `ViewState` carries for identity-staleness
   *  checks (a same-shape reload preserves the AxisKeys instance). */
  private rowAxis: AxisKeys | null = null;
  private colAxis: AxisKeys | null = null;
  private rowAxisRaw: any = null;
  private colAxisRaw: any = null;
  /** The mounted cell surface — `CellStore` (band-chunked) under the new
   *  contract; a legacy dense `CellDTO[]`/CellRangeDTO is wrapped in a
   *  single-band store so all reads go through `storeCellAt`. */
  private cells: CellStore | null = null;
  private cellsRaw: any = null;           // v.cells identity (staleness key)
  /** plan-39 E9: axis extents — the product is never materialized. */
  private rowTotalN = 0;
  private colTotalN = 0;
  private cellRowMap: number[] = [];  // grid row index -> cell data row index (-1 = placeholder)
  /** Rule-coverage marks parallel to `cells` (null = shading off / suppressed). */
  private cellMarks: CellMark[] | null = null;
  /** Engine `view_rule_coverage` cache — single slot, keyed by view+rule+key
   *  fingerprint (only the focused rule is ever queried). The fingerprint
   *  carries the full key tuples, not their lengths — a same-size axis swap
   *  must not paint stale statuses. `ruleCoverageCells` ties statuses to the
   *  exact cells array they were computed for: `loadView` replaces that array
   *  on every model mutation, so a stale hit is impossible without a fresh
   *  fetch. "unsupported" means the engine lacks the RPC — probed once per
   *  grid instance, then the client-side classifier stands alone (old
   *  engines degrade, never break). */
  private ruleCoverageKey = "";
  private ruleCoverageStatuses: string[] | null = null;
  private ruleCoverageCells: any = null;   // raw v.cells identity the statuses were computed for
  private ruleCoveragePending = "";
  private ruleCoverageUnsupported = false;

  /** Rule shading (plan-20261206): classify every data cell once per render
   *  against the pane-focused rule — live wash / dormant hatch.
   *  Suppressed when the last selection gesture was a cell (latch), when the
   *  option is off, or when no rule row is focused. Engine statuses, when the
   *  RPC exists, sharpen live/dormant (unreachable/masked distinctions the
   *  classifier can't see). */
  private computeRuleMarks(v: any): CellMark[] | null {
    if (!this.store.state.options.shadeSelectedRule) return null;
    const g = this.store.group(this.effGid());
    if (!g?.selectedRuleId || g.ruleMarkSource === "cell") return null;
    const rules = this.store.state.rules.filter((r) => r.cube_id === v.cubeId);
    if (!rules.length) return null;
    const order = this.store.state.ruleOrder;
    const pos = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
    const sorted = rules.map((r, i) => ({ r, i })).sort((a, b) => pos(a.r.id) - pos(b.r.id) || a.i - b.i).map((x) => x.r);
    const dimIds = this.store.cubeDimensionIds(v.cubeId);
    const atSlot = dimIds ? (dimIds.indexOf("@") >= 0 ? dimIds.indexOf("@") : null) : 0;
    const isAgg = aggregateClassifier(dimIds, (id) => this.store.dimCache.get(id)?.outline);
    // plan-39: the classifier wants the row-major window view of the
    // band-chunked store (sparse: unfetched slots must stay holes, .map
    // skips them — a packed array of undefineds would crash winnerId;
    // pending slots resolve to the PENDING_CELL sentinel, which classifies
    // like any other cell-kind).
    const cellsArr = this.dtosInWindow(v, 0, this.rowTotalN, 0, this.colTotalN);
    const marks = classifyCellsForRule(sorted, g.selectedRuleId, cellsArr, atSlot, isAgg);
    const eng = this.engineCoverageMarks(v, g.selectedRuleId);
    if (eng && eng.length === marks.length) for (let i = 0; i < marks.length; i++) marks[i] = eng[i];
    return marks;
  }

  /** Engine statuses for the focused rule → marks, same indexing as `cells`.
   *  Fires the RPC once per (view, rule, keys) fingerprint; until it lands the
   *  classifier renders alone and a refresh applies the statuses on arrival. */
  private engineCoverageMarks(v: any, ruleId: string): CellMark[] | null {
    // Resolve the wire tuples on demand (AxisKeys window/mixed-radix) — a
    // null anywhere means the axis can't report that leaf; wrong-key
    // statuses are worse than none, so the classifier stands alone then.
    const rowKeys = this.axisTuples(this.rowAxis, this.rowTotalN);
    const colKeys = this.axisTuples(this.colAxis, this.colTotalN);
    if (!rowKeys || !colKeys) return null;
    const key = `${v.viewId}|${ruleId}|${JSON.stringify(rowKeys)}|${JSON.stringify(colKeys)}`;
    if (this.ruleCoverageKey === key && this.ruleCoverageStatuses && this.ruleCoverageCells === this.cellsRaw) {
      const s = this.ruleCoverageStatuses;
      return s.map((st) => st === "live" ? "live" : st === "overridden" ? "dormant" : "out");
    }
    if (this.ruleCoverageUnsupported || this.ruleCoveragePending === key) return null;
    this.ruleCoveragePending = key;
    const cellsNow = this.cellsRaw;
    this.store.api.ruleCoverage(v.viewId, ruleId, rowKeys, colKeys)
      .then((r) => { this.ruleCoverageKey = key; this.ruleCoverageStatuses = r.statuses; this.ruleCoverageCells = cellsNow; this.refresh(); })
      .catch(() => { this.ruleCoverageUnsupported = true; })
      .finally(() => { if (this.ruleCoveragePending === key) this.ruleCoveragePending = ""; });
    return null;
  }
  private cellColMap: number[] = [];  // grid col index -> cell data col index (-1 = placeholder)
  private rowBands: Band[] = [];
  private colBands: Band[] = [];
  private rowHeaderLevels = 1;
  private colHeaderLevels = 1;
  private rowBandLevels = 0;
  private colBandLevels = 0;
  private rowCollapsed = new Set<string>();  // path keys
  private colCollapsed = new Set<string>();

  // User-resizable widths (native _col_widths / _row_header_widths)
  private colWidths: Record<number, number> = {};
  private rowLevelWidths: Record<number, number> = {};
  private colOffsets: number[] = [];      // colOffsets[c] = data-x of col c; [len] = total data width
  private rowLevelOffsets: number[] = []; // rowLevelOffsets[l] = x of header level l; [levels] = total row-header width
  private resizeState: { kind: "col" | "rowLevel"; index: number; startX: number; startW: number; moved: boolean } | null = null;
  private suppressClickOnce = false;

  private colW(c: number) { return this.colWidths[c] ?? METRICS.colW; }
  private rowLevelW(l: number) { return this.rowLevelWidths[l] ?? METRICS.rowHeaderW; }

  // ---- plan-39 cell-store contract accessors ----
  // Cells resolve through `storeCellAt` on the band-chunked CellStore —
  // never `v.cells.cells[r * ck.length + c]` positionally. Unwritten slots
  // on a pending cube come back as the PENDING_CELL sentinel (kind:
  // "pending" → .ml-cell.pending) straight from the accessor.
  private dtoAt(v: any, cellR: number, cellC: number): CellDTO | undefined {
    const s = v?.cells?.bands instanceof Map ? v.cells : this.cells;
    if (!s) return undefined;
    const cell = storeCellAt(s, cellR, cellC);
    // Belt: the store's own pendingCubeIds already resolves the sentinel;
    // fall back to the view-level flag for stores mounted before it syncs.
    if (cell === undefined && this.cubePending(v)) return PENDING_CELL;
    return cell;
  }
  /** Row-major window read (`[rlo,rhi) × [clo,chi)`), sparse like the old
   *  dense array — unfetched slots stay holes so Array.map skips them. */
  private dtosInWindow(v: any, rlo: number, rhi: number, clo: number, chi: number): CellDTO[] {
    const s = v?.cells?.bands instanceof Map ? v.cells : this.cells;
    const out: CellDTO[] = [];
    if (!s) return out;
    const cols = Math.max(0, chi - clo);
    const pending = this.cubePending(v);
    for (let r = rlo; r < rhi; r++) {
      for (let c = clo; c < chi; c++) {
        const dto = storeCellAt(s, r, c) ?? (pending ? PENDING_CELL : undefined);
        if (dto !== undefined) out[(r - rlo) * cols + (c - clo)] = dto;
      }
    }
    return out;
  }
  /** Normalize `v.rowAxis`/`v.colAxis` to AxisKeys — the field is `any` at
   *  this seam so a legacy `rowKeys: string[][]` view still resolves. */
  private axisOf(v: any, axis: "row" | "col"): AxisKeys {
    const raw = axis === "row" ? (v?.rowAxis ?? null) : (v?.colAxis ?? null);
    if (raw && (raw.full || raw.itemIds || raw.win instanceof Map)) return raw;
    // Legacy bridge: full key array on the view (pre-E9.2 shape).
    const full = axis === "row" ? ((v as any)?.rowKeys ?? null) : ((v as any)?.colKeys ?? null);
    return {
      total: full?.length ?? 0,
      itemIds: null, strides: null,
      full,
      win: new Map(),
    };
  }
  /** Normalize `v.cells` to CellStore — a band-map passes through; a legacy
   *  dense cells array (or {cells} range DTO) wraps as one full-extent band
   *  so storeCellAt reads it unchanged. */
  private cellStoreOf(v: any): CellStore | null {
    const c = v?.cells;
    if (!c) return null;
    if (c.bands instanceof Map) return c as CellStore;
    const arr = Array.isArray(c) ? c : Array.isArray(c.cells) ? c.cells : null;
    if (!arr) return null;
    const rowTotal = Math.max(1, v?.rowTotal ?? v?.rowKeys?.length ?? 0);
    const colTotal = Math.max(1, v?.colTotal ?? v?.colKeys?.length ?? 0);
    return {
      view_id: v?.viewId ?? "", cube_id: v?.cubeId ?? "",
      rowTotal, colTotal, bandRows: rowTotal, bandCols: colTotal,
      bands: new Map<string, CellDTO[]>([["0:0", arr]]),
      pendingCubeIds: v?.pendingCubeIds instanceof Set ? v.pendingCubeIds : new Set(),
    };
  }
  /** Header label at global leaf index — Map (new contract) or array
   *  (legacy). */
  private headerGet(headers: any, i: number): string {
    if (!headers) return "";
    if (typeof headers.get === "function") return headers.get(i) ?? "";
    return headers[i] ?? "";
  }
  /** Resolve the full key-tuple list for an axis — null when any leaf is
   *  unresolvable (callers that feed the wire bail rather than send wrong
   *  tuples). */
  private axisTuples(ax: AxisKeys | null, total: number): string[][] | null {
    if (!ax) return null;
    const out = new Array<string[]>(total);
    for (let i = 0; i < total; i++) {
      const t = axisKeyAt(ax, i);
      if (!t) return null;
      out[i] = t;
    }
    return out;
  }
  /** plan-39 r27/F1: cube still mid-hydration-storm? The pending flag
   *  arrives as `v.pendingCubeIds` (view-level) or a store-level map —
   *  both shapes tolerated (Set / array / record). */
  private cubePending(v: any): boolean {
    const cid = v?.cubeId;
    if (!cid) return false;
    const pend = v?.pendingCubeIds ?? (this.store as unknown as { pendingCubeIds?: unknown }).pendingCubeIds;
    if (!pend) return false;
    if (typeof (pend as Set<string>).has === "function") return (pend as Set<string>).has(cid);
    if (Array.isArray(pend)) return pend.includes(cid);
    return !!(pend as Record<string, unknown>)[cid];
  }
  /** Any bands materialized? The early-return "has data" test under the
   *  band-chunked store (bands insert on first write — `size` counts
   *  allocated bands, not slots, which is the right granularity here). */
  private cellStoreSize(store: CellStore | null): number {
    return store?.bands.size ?? 0;
  }

  private isOutline(): boolean { return this.store.viewOf(this.gid)?.presentation === "outline"; }

  /** Σ levelIndent[0..d-1] in px — a label at depth d's accumulated indent.
   *  O6: clamped so the deepest label stays inside the header strip. */
  private indentSumPx(d: number): number {
    const li = this.store.viewOf(this.gid)?.levelIndent;
    if (!li) return 0;
    let sum = 0;
    for (let i = 0; i < d; i++) sum += (li[String(i)] ?? 0) * INDENT_STEP;
    const maxDepth = Math.max(0, this.rowHeaderLevels - 1);
    const cap = Math.max(0, this.rowHeaderWTotal() - 4 - maxDepth * INDENT_STEP - 8);
    return Math.min(sum, cap);
  }

  /** The item under a band — LL1 shared resolver: a label row at `band.start`
   *  carries `item_id` of its own dim; a leaf's item_id is the last dim's. */
  private bandItemId(entries: AxisEntry[], band: Band, dimIdx: number): string | null {
    const e = entries[band.start];
    if (!e) return null;
    return e.dim === dimIdx && !e.is_leaf ? e.item_id : (e.key?.[dimIdx] ?? null);
  }

  /** Entry at `index` if leaf, else the next leaf in `dir` (NN1 — arrow nav
   *  must never park the cursor on a label row). */
  private nearestLeaf(axis: "row" | "col", index: number, dir: 1 | -1): number | null {
    const entries = axis === "row" ? this.rows : this.cols;
    if (index < 0 || index >= entries.length) return null;
    if (entries[index].is_leaf) return index;
    for (let i = index + dir; i >= 0 && i < entries.length; i += dir) if (entries[i].is_leaf) return i;
    for (let i = index - dir; i >= 0 && i < entries.length; i -= dir) if (entries[i].is_leaf) return i;
    return null;
  }

  // ---- Drag-to-indent gesture (Phase C — mouse-only levelIndent editing) ----
  private indentDrag: {
    level: number; startX: number; startVal: number; newVal: number; pointerId: number;
    previews: { el: HTMLElement; base: number; cap: number }[]; appliedDelta: number;
  } | null = null;

  /** Grip zone = the last INDENT_STEP of the cell's indent run, clamped to a
   *  minimum 8px sliver and starting right of a collapse toggle (HH1/HH2). */
  private inIndentGripZone(cell: HTMLElement, e: MouseEvent): boolean {
    const rect = cell.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const textIndent = parseFloat(cell.style.paddingLeft || "4") || 4;
    const zoneEnd = Math.max(8, textIndent);
    let zoneStart = Math.max(0, textIndent - INDENT_STEP);
    const toggle = cell.querySelector(".ml-collapse-toggle") as HTMLElement | null;
    if (toggle) {
      // The zone starts right of a collapse toggle only when they actually
      // overlap (a right-edge chevron never covers the left-side grip).
      const tr = toggle.getBoundingClientRect();
      const tLeft = tr.left - rect.left, tRight = tr.right - rect.left;
      if (tLeft < zoneEnd && tRight > zoneStart) zoneStart = Math.max(zoneStart, tRight);
    }
    return x >= zoneStart && x < zoneEnd;
  }

  /** Wire the indent-drag affordance onto a header cell stamped data-depth.
   *  depth ≥ 1 only — a depth-0 element has no parent gap to adjust.
   *  Outline mode only — Normal's per-level columns size by their own grips. */
  private attachIndentGrip(cell: HTMLElement, depth: number) {
    if (depth < 1 || !this.isOutline()) return;
    const origCursor = cell.style.cursor;
    cell.addEventListener("mousemove", (e) => {
      if (this.indentDrag) return;
      cell.style.cursor = this.inIndentGripZone(cell, e) ? "ew-resize" : origCursor;
    });
    cell.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || this.indentDrag || !this.inIndentGripZone(cell, e)) return;
      e.preventDefault();
      e.stopPropagation();
      this.suppressClickOnce = true; // swallow the click the cell wiring would select on
      const level = depth - 1;
      const v = this.store.viewOf(this.gid);
      const startVal = v?.levelIndent?.[String(level)] ?? 0;
      // Live preview targets every header cell deeper than the dragged level —
      // Σ-accumulation shifts all deeper elements, not just this one (HH3).
      const layer = cell.closest(".ml-row-headers") as HTMLElement | null;
      const previews: { el: HTMLElement; base: number; cap: number }[] = [];
      if (layer) {
        const outline = this.isOutline();
        for (const hc of layer.querySelectorAll<HTMLElement>("[data-depth]")) {
          const d = Number(hc.dataset.depth);
          if (d > level) {
            const base = parseFloat(hc.style.paddingLeft || "4") || 4;
            const cap = outline ? Infinity : Math.max(4, this.rowLevelW(d) - 28 + 4);
            previews.push({ el: hc, base, cap });
          }
        }
      }
      this.indentDrag = { level, startX: e.clientX, startVal, newVal: startVal, pointerId: e.pointerId, previews, appliedDelta: 0 };
      cell.setPointerCapture(e.pointerId);
    });
    cell.addEventListener("pointermove", (e) => {
      const d = this.indentDrag;
      if (!d || d.pointerId !== e.pointerId) return;
      // Smooth preview — follow the raw pixel delta (clamped to the valid
      // step range); only the pointerup commit snaps to whole steps.
      const delta = Math.max(-d.startVal * INDENT_STEP, Math.min((8 - d.startVal) * INDENT_STEP, e.clientX - d.startX));
      d.newVal = d.startVal + Math.round(delta / INDENT_STEP);
      if (delta !== d.appliedDelta) {
        d.appliedDelta = delta;
        for (const p of d.previews) p.el.style.paddingLeft = Math.max(4, Math.min(p.cap, p.base + delta)) + "px";
      }
    });
    const finish = (e: PointerEvent, commit: boolean) => {
      const d = this.indentDrag;
      if (!d || d.pointerId !== e.pointerId) return;
      this.indentDrag = null;
      try { cell.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      const v = this.store.viewOf(this.gid);
      if (commit && v && d.newVal !== d.startVal) this.store.setLevelIndent(v.viewId, d.level, d.newVal);
      else for (const p of d.previews) p.el.style.paddingLeft = p.base + "px";
    };
    cell.addEventListener("pointerup", (e) => finish(e, true));
    cell.addEventListener("pointercancel", (e) => finish(e, false));
  }

  // Convert client coordinates to (r, c) cell coordinates (for drag-select)
  private cellAtPoint(clientX: number, clientY: number): { r: number; c: number } | null {
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    if (!scroll) return null;
    const rect = scroll.getBoundingClientRect();
    const viewX = clientX - rect.left + scroll.scrollLeft;
    const viewY = clientY - rect.top + scroll.scrollTop;
    const rowHeaderW = this.rowHeaderWTotal();
    const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
    if (viewX < rowHeaderW || viewY < colHeaderH) return null;
    const x = viewX - rowHeaderW;
    const y = viewY - colHeaderH;
    let c = -1;
    for (let i = 0; i < this.cols.length; i++) {
      if (this.colOffsets[i] <= x && x < this.colOffsets[i + 1]) { c = i; break; }
    }
    if (c < 0) return null;
    const r = Math.floor(y / METRICS.rowH);
    if (r < 0 || r >= this.rows.length) return null;
    return { r, c };
  }
  private rebuildOffsets() {
    const co = new Array<number>(this.cols.length + 1);
    let x = 0;
    for (let c = 0; c < this.cols.length; c++) { co[c] = x; x += this.colW(c); }
    co[this.cols.length] = x;
    this.colOffsets = co;
    const ro = new Array<number>(this.rowHeaderLevels + 1);
    let rx = 0;
    for (let l = 0; l < this.rowHeaderLevels; l++) { ro[l] = rx; rx += this.rowLevelW(l); }
    ro[this.rowHeaderLevels] = rx;
    this.rowLevelOffsets = ro;
  }
  private rowHeaderWTotal() {
    // Outline: the strip IS the leaf-level column (O2 — the leaf grip resizes
    // the whole strip; inner level widths only exist in Normal).
    if (this.isOutline()) return this.rowLevelW(this.rowBandLevels);
    return this.rowLevelOffsets[this.rowHeaderLevels] ?? this.rowHeaderLevels * METRICS.rowHeaderW;
  }
  private dataWTotal() { return this.colOffsets[this.cols.length] ?? this.cols.length * METRICS.colW; }

  // Drag state (mirrors native matrix_grid.py drag/drop)
  private dragPayload: {
    axis: "row" | "col";
    itemId: string | null;         // leaf item being dragged
    groupPath: number[] | null;    // group band outline path (if dragging a group)
    groupDim?: number;             // dim index of the dragged group (stacked mode)
    groupNodeId: string | null;    // group graph node id
    selectedItems: string[] | null; // multi-selection item ids
  } | null = null;
  private dropIndicator: HTMLElement | null = null;
  private dropHighlight: HTMLElement | null = null;

  // Cell drag-select (rubberband) state
  private cellDragActive = false;
  private cellDragCtrl = false;

  // Selection
  private selRow = -1;
  private selCol = -1;
  private selMode: SelMode = "cell";
  private selIndices: Set<any> = new Set();
  private anchorRow = 0;
  private anchorCol = 0;

  // Elements for every real cell position — landed cells AND sparse-fill
  // holes — registered during render so notify("selection") and
  // notify("cells") can repaint in place instead of rebuilding the grid
  // DOM (the ~500ms click latency on large views / the fill repaint storm).
  // `sig` is the input tuple the node was painted from; `tri` the
  // hardnumber triangle element (null when unmarked).
  private dataCellEls = new Map<string, { r: number; c: number; node: HTMLElement; sig: unknown[]; tri: HTMLElement | null }>();
  // The cells array + format table the registry was rendered against — a
  // notify("cells") that finds either swapped (view switch, workspace
  // load) falls back to a full refresh.
  private renderedFor: any = null;   // raw v.cells identity token (CellStore or legacy range DTO)
  private renderedTable: FormatTable | null = null;
  private selPaintRowHeaders = new Map<number, HTMLElement>();
  private selPaintColHeaders = new Map<number, HTMLElement>();
  private selDataLayer: HTMLElement | null = null;
  private selIndicatorEl: HTMLElement | null = null;
  private dataLayerGen = 0;
  /** plan-39 E8.5: header virtualization — leaf headers paint only inside
   *  the scroll window (+overscan); the rest queue into headerQueue and
   *  backfill over frames, re-armed on scroll (the data layer's own
   *  pendingCellPaints pattern). */
  private headerQueue: { axis: "row" | "col"; i: number }[] = [];
  private headerQueued = new Set<string>();
  private headerRowLayer: HTMLElement | null = null;
  private headerColLayer: HTMLElement | null = null;
  private headerFlushArmed = false;
  /** plan-39 E4: the pane-edge "hydrating N cells" chip — reads the
   *  hydrateChip.ts bus fed by cells.hydrated events in app.ts. */
  private hydrateChip = new HydrateChip();
  /** Geometry signature the mounted data layer was rendered with — cell
   *  left/width are baked into each node, so a colWidths change must force a
   *  real rebuild instead of preserving a stale-positioned layer. */
  private renderedGeomSig = "";
  private missCellWarned = false;
  /** plan-25 D4: scratch for the decorator-registry paint path — the table
   *  ref is read fresh per paint so a workspace reset can swap it. */
  private paintCtxObj: CellPaintCtx = { table: null as any };
  private paintScratch: CellPaint = {};
  private paintCtx(): CellPaintCtx {
    this.paintCtxObj.table = this.store.formatTable;
    return this.paintCtxObj;
  }

  // Editor
  private editor: HTMLInputElement | null = null;
  // Cell the open editor belongs to — selection can move while it is open
  private editorCell: { r: number; c: number } | null = null;
  /** The data-space cell resolved at startEdit — the commit target. editorCell stays
   *  visual (editor placement); committing on visual indices would mis-write cells in
   *  views whose visual rows/cols diverge from v.cells (group/placeholder entries). */
  private editorTarget: CellDTO | null = null;

  // Header label editor (native: inline QLineEdit over leaf header / group band / item band)
  private headerEdit: {
    input: HTMLInputElement;
    type: "leaf" | "group" | "band";
    axis: "row" | "col";
    index?: number;        // leaf entry index
    blockPrefix?: string | null; // stacked-axis block key (stable across rebuilds)
    groupPath?: number[];  // group band outline path
    dimIdx?: number;       // dim index of the band/item (stacked mode)
    bandLevel?: number;    // band level (item bands)
    bandStart?: number;    // first entry index of the band's span
    itemId?: string;       // leaf/item-band item id
    dimId: string;
    origName: string;
    committing: boolean;
  } | null = null;

  render(): HTMLElement {
    // "focus" is grid-internal scroll focus; "stats" only updates the status
    // bar's selection aggregates — neither touches cells, headers or bands.
    this.store.subscribe(() => {
      const reason = this.store.notifyReason;
      if (reason === "selection") this.updateSelectionPaint();
      else if (reason === "problems") this.syncProblemBadges();
      else if (reason === "cells") this.updateDataCells();
      else if (reason !== "focus" && reason !== "stats") this.refresh();
    });
    // Collapse state is dimId-keyed — stale keys can't collide across
    // workspaces, but a fresh workspace should start fully expanded.
    this.store.onUiEvent((n) => {
      if (n === "workspace-reset") { this.rowCollapsed.clear(); this.colCollapsed.clear(); }
    });
    // plan-39 E4: the hydrate chip tracks cells.hydrated progress for this
    // pane's cube — in-place sync, never a rebuild (per-event cadence).
    onHydrateProgress(() => this.syncHydrateChip());
    this.refresh();
    // Keydown is handled on the scroll element (inside renderGrid) to avoid
    // double-firing: root contains scroll, so a root-level listener would
    // fire alongside the scroll-level one, moving selection by 2.
    return this.root;
  }

  copyToClipboard() { this.doCopy(); }
  pasteFromClipboard() { this.doPaste(); }

  // ---- Refresh ----
  private refresh() {
    // The grid DOM (incl. the scroll element) is rebuilt on every refresh —
    // carry scroll position over so re-renders never jump back to top-left.
    const oldScroll = this.root.querySelector(".ml-grid-scroll") as HTMLElement | null;
    const sl = oldScroll?.scrollLeft ?? 0, stp = oldScroll?.scrollTop ?? 0;
    clear(this.root);

    // tab bar — this pane's tabs; a tab is the handle for drag-out to a new pane (S3).
    const gid = this.effGid();
    const grpTabs = this.store.groupTabs(gid);
    const grpActive = this.store.group(gid)?.activeTab;
    const tabbar = el("div", { class: "tabbar" });
    tabbar.dataset.gid = gid;
    for (const tab of grpTabs) {
      const t = el("div", { class: "tab" + (tab.viewId === grpActive ? " active" : "") + (this.store.problemsForView(tab.viewId) ? " has-problems" : ""), ...(tab.viewId === grpActive ? { "data-tour": "view-tab" } : {}) }, []);
      t.dataset.viewId = tab.viewId;
      t.append(
        document.createTextNode(tab.viewName),
        el("span", { class: "tab-close", title: "Close", onclick: (e: Event) => { e.stopPropagation(); this.closeTab(tab.viewId); } }, ["×"]),
      );
      t.addEventListener("click", () => { void this.store.activateViewTab(gid, tab.viewId); });
      this.onViewTab?.(t, tab.viewId);
      tabbar.appendChild(t);
    }
    if (grpTabs.length === 0) tabbar.appendChild(el("div", { class: "muted", style: { padding: "6px 10px" } }, ["No view open. Click a view in the Model Browser →"]));
    this.onPaneHandle?.(tabbar);
    this.root.appendChild(tabbar);

    const v = this.store.viewOf(this.gid);
    if (!v) {
      this.root.appendChild(el("div", { class: "grid-empty", style: { flex: "1", display: "flex", alignItems: "center", justifyContent: "center" } }, ["Open a view from the Model Browser to begin."]));
      return;
    }

    // pivot canvas (3 zones + grid mount)
    const { container, gridMount } = this.pivot.render();
    this.gridMount = gridMount;
    this.root.appendChild(container);

    // plan-39 E4: the pane-edge chip renders on every path — a mid-storm
    // "Loading view…" pane still wants the busy signal.
    this.syncHydrateChip();

    // Stale-while-revalidate: a reload with cells already present keeps
    // painting the current grid until fresh data lands — the "Loading view…"
    // placeholder is only for the first load, otherwise every refresh
    // (drops schedule a deferred reload + recalc on top of their own) blanks
    // the pane twice.
    if (v.loading && !v.cells) { gridMount.appendChild(el("div", { class: "grid-loading" }, ["Loading view…"])); return; }
    // plan-39 E9: extents come from v.rowTotal/v.colTotal — the product is
    // never materialized (legacy `rowKeys`/`colKeys` fallback only).
    if (!v.cells || (v.rowTotal ?? (v as any).rowKeys?.length ?? 0) === 0 || (v.colTotal ?? (v as any).colKeys?.length ?? 0) === 0) {
      gridMount.appendChild(el("div", { class: "grid-empty" }, ["This view has no rows or columns for the current page selection."]));
      return;
    }

    // Rule-mark latch: re-derived every full render so a "cell" latch survives
    // unrelated rebuilds (marks stay suppressed until a rule-row gesture).
    this.root.classList.toggle("cell-active",
      this.store.group(this.effGid())?.ruleMarkSource === "cell");
    // Build the multilevel grid
    this.buildGrid(v);
    this.renderGrid(gridMount);
    const ns = gridMount.querySelector(".ml-grid-scroll") as HTMLElement | null;
    if (ns) { const p = this.store.takePendingScroll(v?.viewId); ns.scrollLeft = p?.left ?? sl; ns.scrollTop = p?.top ?? stp; }
    // A band fill that exhausted its retries leaves sparse holes — offer a
    // subtle, dismissible retry affordance instead of dead cells (plan-21 P1).
    if (v.fillError) {
      const chip = el("button", { class: "grid-fill-error", type: "button" },
        ["تعذّر تحميل بعض الخلايا — إعادة المحاولة"]);
      chip.addEventListener("click", () => { this.store.loadView(v.viewId); });
      gridMount.appendChild(chip);
    }
  }

  /** plan-39 E4: pane-edge "hydrating N cells" chip — keyed to this pane's
   *  cube; progress arrives via the hydrateChip bus (cells.hydrated events
   *  subscribed in app.ts). Removed automatically when nothing is in flight. */
  private syncHydrateChip() {
    const v = this.store.viewOf(this.gid);
    this.hydrateChip.sync(this.gridMount, hydrateProgressFor(v?.cubeId));
  }

  // ---- Build grid entries from view data ----
  private widthsViewId: string | null = null;
  private seededWidths = "";
  private seededRowWidths = "";
  private buildGrid(v: any) {
    // Re-seed when the view changes or the engine's persisted map changes
    // (e.g. a column reorder remaps col_widths server-side). Locally-dragged
    // widths aren't in seededWidths yet, so a mid-resize refresh whose server
    // map still matches the last seed won't clobber the in-flight edit.
    const wSig = JSON.stringify(v.colWidths ?? {});
    const rSig = JSON.stringify(v.rowHeaderWidths ?? {});
    if (this.widthsViewId !== v.viewId || wSig !== this.seededWidths) {
      this.widthsViewId = v.viewId;
      this.seededWidths = wSig;
      this.colWidths = { ...v.colWidths };
    }
    if (rSig !== this.seededRowWidths) {
      this.seededRowWidths = rSig;
      this.rowLevelWidths = { ...v.rowHeaderWidths };
    }
    this.rowAxis = this.axisOf(v, "row");
    this.colAxis = this.axisOf(v, "col");
    this.rowAxisRaw = v.rowAxis ?? v.rowKeys ?? null;
    this.colAxisRaw = v.colAxis ?? v.colKeys ?? null;
    this.rowTotalN = v.rowTotal ?? v.rowKeys?.length ?? 0;
    this.colTotalN = v.colTotal ?? v.colKeys?.length ?? 0;
    this.cells = this.cellStoreOf(v);
    this.cellsRaw = v.cells;
    this.cellMarks = this.computeRuleMarks(v);
    this.selRow = v.selectedRow;
    this.selCol = v.selectedCol;
    this.selMode = v.selMode;
    this.selIndices = v.selIndices;
    this.anchorRow = v.anchorRow;
    this.anchorCol = v.anchorCol;

    // Build row entries. Selection is positional — remap it onto the same
    // entries when this view's axis changed under it (drop reorder, regroup,
    // engine/API reorder, undo). Entries persist across tab switches, so only
    // remap when prev entries belong to this same view.
    const sameView = this.entriesViewId === v.viewId;
    const prevRows = sameView ? this.rows : [];
    const prevCols = sameView ? this.cols : [];
    const prevRowDimIds = sameView ? this.entriesRowDimIds : null;
    const prevColDimIds = sameView ? this.entriesColDimIds : null;
    this.rows = this.buildAxisEntries(v.rowDimIds, this.rowAxis, v.rowHeaders, this.rowTotalN, "row");
    this.cols = this.buildAxisEntries(v.colDimIds, this.colAxis, v.colHeaders, this.colTotalN, "col");
    this.entriesViewId = v.viewId;
    this.entriesRowDimIds = [...(v.rowDimIds ?? [])];
    this.entriesColDimIds = [...(v.colDimIds ?? [])];
    this.remapMovedSelection("row", prevRows, v, prevRowDimIds);
    this.remapMovedSelection("col", prevCols, v, prevColDimIds);

    // Header levels = max label depth (uniform for flat/outlined/stacked axes)
    const rowDepth = this.rows.reduce((mx, e) => Math.max(mx, e.labels.length), 1);
    this.rowBandLevels = Math.max(0, rowDepth - 1);
    this.rowHeaderLevels = Math.max(1, rowDepth);
    const colDepth = this.cols.reduce((mx, e) => Math.max(mx, e.labels.length), 1);
    this.colBandLevels = Math.max(0, colDepth - 1);
    this.colHeaderLevels = Math.max(1, colDepth);

    // Build cell index maps: grid row/col -> cell data row/col.
    // Empty group placeholders (is_leaf=false, item_id=null) have no cell data.
    // plan-39 E6 (residual): the -1 entries make RPC-side consumers
    // (selection_stats key payloads) drop group/label/band rows — a
    // selection spanning group bands undercounts. Key-translation
    // correctness stays as-is per the plan; coverage is the band-row case
    // in tools/selstats-check.ts.
    // plan-39 E9.2: entries carry `keyIdx` — their data-space leaf index,
    // stamped at emit time by buildAxisEntries — so the map is a direct
    // read (the old keyIndex findIndex needed a materialized keys array AND
    // was O(n²) on stacked axes).
    this.cellRowMap = this.rows.map((e) => (!e.is_leaf ? -1 : (e.keyIdx ?? -1)));
    this.cellColMap = this.cols.map((e) => (!e.is_leaf ? -1 : (e.keyIdx ?? -1)));
    // Publish so the store can translate visual selection indices -> cell data
    // (v.selectedRow & co. are grid coordinates; v.cells is data-coordinates).
    v.cellRowMap = this.cellRowMap;
    v.cellColMap = this.cellColMap;
    // console.log("[buildGrid] rowKeys:", v.rowKeys, "colKeys:", v.colKeys, "rows:", this.rows.length, "cols:", this.cols.length, "cellRowMap:", this.cellRowMap, "cellColMap:", this.cellColMap);

    // Compute bands
    this.rowBands = this.computeBands(this.rows, this.rowBandLevels, "row");
    this.colBands = this.computeBands(this.cols, this.colBandLevels, "col");
  }

  /** plan-39 E9.2: builds one AxisEntry per axis leaf — keys resolve lazily
   *  via `axisKeyAt` (bounded win + mixed-radix fallback, never a
   *  materialized rowTotal×colTotal product); headers are the sparse
   *  Map<number,string> (legacy array tolerated). Every leaf entry carries
   *  `keyIdx` — its data-space leaf index — which cellRowMap/cellColMap
   *  read directly. */
  private buildAxisEntries(dimIds: string[], ax: AxisKeys, headers: any, total: number, axis: "row" | "col"): AxisEntry[] {
    if (!total) return [];

    // Empty axis: all dims stacked on other axes → engine returns one empty key
    // [()]; native still renders a single column/row of real cells.
    if (!dimIds.length) {
      return [{ is_leaf: true, item_id: null, key: axisKeyAt(ax, 0) ?? [], keyIdx: 0, labels: [""], label_paths: [null], path: [0], is_aggregate: false }];
    }

    // Get dimension details from cache
    const dimDetails = dimIds.map((id) => this.store.dimCache.get(id)).filter(Boolean) as DimDetail[];

    // Check if we have outline data
    const hasOutline = dimDetails.some((d) => d?.outline && d.outline.length > 0);

    // Outline presentation emits label rows — row axis only (i-review 26 II1:
    // an ungated flag would flatten the col axis's headers too; Normal stays
    // byte-identical).
    const outlineMode = axis === "row" && this.isOutline();

    if (dimIds.length === 1 && hasOutline) {
      return this.buildOutlinedEntries(dimIds[0], dimDetails[0], ax, headers, total, axis, outlineMode);
    }

    if (dimIds.length === 1) {
      // Single dim, no outline: simple entries with 1 label level
      const dim = dimDetails[0];
      const nameMap = new Map<string, string>();
      if (dim) for (const it of dim.items) nameMap.set(it.id, it.name);
      const entries: AxisEntry[] = [];
      for (let i = 0; i < total; i++) {
        const k = axisKeyAt(ax, i);
        const iid = k?.[0] ?? null;
        const hdr = this.headerGet(headers, i);
        const label = (iid ? nameMap.get(iid) : undefined) || hdr || (iid ? iid.slice(0, 8) : "");
        entries.push({ is_leaf: true, item_id: iid, key: k ?? undefined, keyIdx: i, labels: [label], label_paths: [null], path: [i], is_aggregate: false });
      }
      return entries;
    }

    // Stacked dimensions: each dim contributes (max group depth + leaf) label
    // levels — mirrors native _group_labels_by_item / dim_max_depths.
    const dimNameMaps = dimIds.map((id) => {
      const d = this.store.dimCache.get(id);
      const m = new Map<string, string>();
      if (d) for (const it of d.items) m.set(it.id, it.name);
      return m;
    });

    const collapsed = axis === "row" ? this.rowCollapsed : this.colCollapsed;

    // Per-dim outline walk: item_id -> ancestor group labels/paths + aggregate
    // flag + items hidden inside collapsed groups.
    const dimInfos = dimIds.map((id, d) => {
      const dim = this.store.dimCache.get(id);
      const info = new Map<string, { labels: string[]; paths: number[][]; ownPath: number[]; isAggregate: boolean }>();
      const hidden = new Set<string>();
      const hideSubtree = (n: any) => {
        if (typeof n.item_id === "string") { hidden.add(n.item_id); return; }
        for (const c of n.children || []) hideSubtree(c);
      };
      const walk = (nodes: any[], gLabels: string[], gPaths: number[][], prefix: number[]) => {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const p = [...prefix, i];
          const isGroup = n.item_id === null && typeof n.node_id === "string";
          if (isGroup) {
            const children = n.children || [];
            const labels2 = [...gLabels, n.label ?? ""];
            const paths2 = [...gPaths, p];
            const isCollapsed = collapsed.has(`${dimIds[d]}:${p.join(",")}`);
            if (isCollapsed && children.length) {
              const aggs = children.filter((c: any) => c.is_aggregate);
              if (aggs.length) {
                // Collapsed: only direct aggregates stay visible; rest hidden
                for (let ci = 0; ci < children.length; ci++) {
                  const c = children[ci];
                  if (c.is_aggregate && typeof c.item_id === "string") info.set(c.item_id, { labels: labels2, paths: paths2, ownPath: [...p, ci], isAggregate: true });
                }
                for (const c of children) if (!c.is_aggregate) hideSubtree(c);
              } else {
                walk(children, labels2, paths2, p);
              }
            } else {
              walk(children, labels2, paths2, p);
            }
            continue;
          }
          if (typeof n.item_id === "string") {
            info.set(n.item_id, { labels: gLabels, paths: gPaths, ownPath: p, isAggregate: !!n.is_aggregate });
          }
        }
      };
      walk(dim?.outline || [], [], [], []);
      return { info, hidden };
    });
    const dimMaxDepths = dimInfos.map((di) => Math.max(0, ...[...di.info.values()].map((x) => x.labels.length)));

    // Drop keys containing items hidden inside collapsed groups. Tuples
    // resolve on demand via axisKeyAt; an unresolvable leaf can't be
    // hidden (no tuple → no hidden-item match) so it stays visible —
    // better a mystery row than a missing cell rect.
    const visibleKeys: { i: number; k: string[] | null }[] = [];
    for (let i = 0; i < total; i++) {
      const k = axisKeyAt(ax, i);
      if (k && k.some((iid, d) => dimInfos[d].hidden.has(iid))) continue;
      visibleKeys.push({ i, k });
    }

    const leafEntries = visibleKeys.map(({ i, k }) => {
      const labels: string[] = [];
      const labelPaths: (number[] | null)[] = [];
      const labelDims: (number | null)[] = [];
      // view_*_header resolves leaf names server-side (" | "-joined per dim) —
      // covers items the (possibly stale) dimCache doesn't know yet.
      const headerParts = (this.headerGet(headers, i) || "").split(" | ");
      for (let d = 0; d < dimIds.length; d++) {
        const iid = k?.[d];
        const g = iid != null ? dimInfos[d].info.get(iid) : undefined;
        const gl = g?.labels ?? [], gp = g?.paths ?? [];
        for (let lvl = 0; lvl < dimMaxDepths[d]; lvl++) {
          if (lvl < gl.length) { labels.push(gl[lvl]); labelPaths.push(gp[lvl]); }
          else { labels.push(""); labelPaths.push(null); }
          labelDims.push(d);
        }
        labels.push((iid != null && dimNameMaps[d].get(iid)) || headerParts[d] || (typeof iid === "string" ? iid.slice(0, 8) : ""));
        labelPaths.push(null);  // leaf level is not a group
        labelDims.push(d);
      }
      const aggDims: number[] = [];
      k?.forEach((iid, d) => { if (dimInfos[d].info.get(iid)?.isAggregate) aggDims.push(d); });
      const lastDim = dimIds.length - 1;
      const leafPath = (k ? dimInfos[lastDim].info.get(k[lastDim])?.ownPath : undefined) ?? [i];
      return { is_leaf: true, item_id: k?.[k.length - 1] ?? null, key: k ?? undefined, keyIdx: i, labels, label_paths: labelPaths, label_dims: labelDims, path: leafPath, dim: lastDim, is_aggregate: aggDims.length > 0, agg_dims: aggDims };
    });
    if (!outlineMode) return leafEntries;
    return this.interleaveLabelRows(leafEntries, dimIds, dimMaxDepths, dimInfos, dimDetails);
  }

  /** Outline presentation (stacked dims): interleave a label row for every
   *  new prefix — `(dim, outline path)` for group levels, `(dim, item id)`
   *  for item levels — on first divergence from the previous row; deeper
   *  levels re-emit under a diverged ancestor regardless (i-review 26 II2). */
  private interleaveLabelRows(
    leafEntries: AxisEntry[], dimIds: string[], dimMaxDepths: number[],
    dimInfos: { info: Map<string, { ownPath: number[]; isAggregate?: boolean }> }[],
    dimDetails: DimDetail[],
  ): AxisEntry[] {
    // Item-label positions within each dim's level block: offset(d)+depth(d).
    const itemLevelIdx = new Set<number>();
    let off = 0;
    for (let d = 0; d < dimIds.length; d++) { off += dimMaxDepths[d]; itemLevelIdx.add(off); off += 1; }
    const nodeAtPath = (d: number, p: number[] | null | undefined): any | null => {
      if (!Array.isArray(p)) return null;
      let ns = dimDetails[d]?.outline; let node: any = null;
      for (const i of p) { node = ns?.[i] ?? null; ns = node?.children; }
      return node;
    };
    const entries: AxisEntry[] = [];
    let prevIds: (string | null)[] = [];
    for (const leaf of leafEntries) {
      const depth = leaf.labels.length - 1;
      const ids: (string | null)[] = [];
      for (let l = 0; l < depth; l++) {
        const ld = leaf.label_dims?.[l];
        const lp = leaf.label_paths?.[l];
        if (Array.isArray(lp)) ids.push(`g:${ld}:${lp.join(",")}`);
        else if (ld != null && itemLevelIdx.has(l)) ids.push(`i:${ld}:${leaf.key?.[ld]}`);
        else ids.push(null);
      }
      let firstDiv = -1;
      for (let l = 0; l < ids.length; l++) if (ids[l] !== prevIds[l]) { firstDiv = l; break; }
      if (firstDiv >= 0) {
        for (let l = firstDiv; l < depth; l++) {
          if (ids[l] == null) continue;
          const ld = leaf.label_dims![l]!;
          const isItemLvl = itemLevelIdx.has(l);
          const lp = leaf.label_paths?.[l];
          entries.push({
            is_leaf: false,
            item_id: isItemLvl ? (leaf.key?.[ld] ?? null) : null,
            node_id: isItemLvl ? undefined : (nodeAtPath(ld, lp)?.node_id ?? null),
            labels: leaf.labels.slice(0, l + 1),
            label_paths: leaf.label_paths.slice(0, l + 1),
            label_dims: leaf.label_dims?.slice(0, l + 1),
            path: isItemLvl
              ? (dimInfos[ld]?.info.get(leaf.key?.[ld] ?? "")?.ownPath ?? [0])
              : (Array.isArray(lp) ? lp : [0]),
            dim: ld,
            // Item-level label rows ARE the aggregate item's rectangle —
            // carry the flag so the Σ lands there (group rows stay unmarked).
            is_aggregate: isItemLvl && !!dimInfos[ld]?.info.get(leaf.key?.[ld] ?? "")?.isAggregate,
          });
        }
      }
      prevIds = ids;
      entries.push(leaf);
    }
    return entries;
  }

  private buildOutlinedEntries(dimId: string, dim: DimDetail, ax: AxisKeys, headers: any, total: number, axis: "row" | "col", outlineMode = false): AxisEntry[] {
    const outline = dim.outline || [];
    if (!outline.length) {
      const nameMap = new Map<string, string>();
      for (const it of dim.items) nameMap.set(it.id, it.name);
      const entries: AxisEntry[] = [];
      for (let i = 0; i < total; i++) {
        const k = axisKeyAt(ax, i);
        const iid = k?.[0] ?? null;
        const hdr = this.headerGet(headers, i);
        const label = (iid ? nameMap.get(iid) : undefined) || hdr || (iid ? iid.slice(0, 8) : "");
        entries.push({ is_leaf: true, item_id: iid, key: k ?? undefined, keyIdx: i, labels: [label], label_paths: [null], path: [i], is_aggregate: false });
      }
      return entries;
    }

    const nameMap = new Map<string, string>();
    for (const it of dim.items) nameMap.set(it.id, it.name);
    // item_id → {tuple, data index}: the outline walk reorders entries, so
    // each leaf carries keyIdx back to its data-space position.
    const keyMap = new Map<string, { k: string[]; i: number }>();
    const seenIdx = new Set<number>();
    for (let i = 0; i < total; i++) {
      const k = axisKeyAt(ax, i);
      if (k && k.length === 1) keyMap.set(k[0], { k, i });
    }

    const entries: AxisEntry[] = [];
    const collapsed = axis === "row" ? this.rowCollapsed : this.colCollapsed;
    const hiddenItemIds = new Set<string>();

    // Collect item IDs inside collapsed groups so they aren't re-added as root items.
    // A group only truly collapses if it has aggregate children — otherwise it stays expanded.
    // Only the DIRECT aggregates of the collapsed group remain visible; everything else
    // (including nested group aggregates) is hidden.
    const collectHidden = (nodes: any[], prefixPath: number[], insideCollapsed: boolean) => {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const path = [...prefixPath, i];
        const isGroup = n.item_id === null && typeof n.node_id === "string";
        const isCollapsed = isGroup && collapsed.has(`${dimId}:${path.join(",")}`);
        const children = n.children || [];
        const hasAggregates = isGroup && children.some((c: any) => c.is_aggregate);
        const nowHidden = insideCollapsed || (isCollapsed && hasAggregates);
        if (nowHidden && n.item_id) hiddenItemIds.add(n.item_id);
        if (n.children) collectHidden(n.children, path, nowHidden);
      }
    };
    collectHidden(outline, [], false);

    // Outline mode: a group emits a label row only when its subtree yields a
    // visible leaf (i-review 26 II3 — empty groups stay invisible, collapsed
    // groups keep their row followed by aggregate leaves). Mirrors walk's
    // collapse branches exactly.
    const subtreeHasVisibleLeaf = (nodes: any[], prefixPath: number[], hidden: boolean): boolean => {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const path = [...prefixPath, i];
        const isGroup = n.item_id === null && typeof n.node_id === "string";
        if (isGroup) {
          const children = n.children || [];
          const isCollapsed = collapsed.has(`${dimId}:${path.join(",")}`);
          if (isCollapsed && children.length > 0) {
            const aggregates = children.filter((c: any) => c.is_aggregate);
            if (aggregates.length
              ? subtreeHasVisibleLeaf(aggregates, path, false)
              : subtreeHasVisibleLeaf(children, path, hidden)) return true;
          } else if (children.length > 0 && subtreeHasVisibleLeaf(children, path, hidden || isCollapsed)) return true;
          continue;
        }
        if (typeof n.item_id === "string" && keyMap.has(n.item_id) && !hidden) return true;
      }
      return false;
    };

    const walk = (nodes: any[], prefixLabels: string[], prefixPaths: (number[] | null)[], prefixPath: number[], hidden: boolean) => {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const path = [...prefixPath, i];
        // A group is any node with item_id === null (has a node_id).
        // It may have children (items moved into it) or be empty.
        const isGroup = n.item_id === null && typeof n.node_id === "string";
        const pathKey = `${dimId}:${path.join(",")}`;
        const isCollapsed = collapsed.has(pathKey);
        const addLabel = isGroup && typeof n.label === "string" && n.label;
        const labels = addLabel ? [...prefixLabels, n.label] : [...prefixLabels];
        const labelPaths = addLabel ? [...prefixPaths, path] : [...prefixPaths];

        if (isGroup) {
          const children = n.children || [];
          if (outlineMode && !hidden && addLabel) {
            const aggregates = isCollapsed ? children.filter((c: any) => c.is_aggregate) : [];
            const childHidden = isCollapsed && aggregates.length ? false : hidden;
            const scan = isCollapsed && aggregates.length ? aggregates : children;
            if (subtreeHasVisibleLeaf(scan, path, childHidden)) {
              entries.push({
                is_leaf: false, item_id: null, node_id: n.node_id ?? null,
                labels, label_paths: labelPaths, path, is_aggregate: false,
              });
            }
          }
          if (isCollapsed && children.length > 0) {
            // Collapsed group: show only aggregate items (native behavior).
            // If no aggregates exist, don't collapse — show all children.
            const aggregates = children.filter((c: any) => c.is_aggregate);
            if (aggregates.length > 0) {
              walk(aggregates, labels, labelPaths, path, false);
            } else {
              walk(children, labels, labelPaths, path, hidden);
            }
          } else if (children.length > 0) {
            walk(children, labels, labelPaths, path, hidden || isCollapsed);
          }
          // Empty groups are invisible — they don't create grid rows.
          continue;
        }

        if (typeof n.item_id === "string" && keyMap.has(n.item_id)) {
          const hit = keyMap.get(n.item_id)!;
          seenIdx.add(hit.i);   // consumed even when hidden (collapsed)
          if (!hidden) {
            const leafLabel = nameMap.get(n.item_id) || n.item_id.slice(0, 8);
            const finalLabels = [...labels, leafLabel];
            const finalPaths = [...labelPaths, path];
            entries.push({
              is_leaf: true,
              item_id: n.item_id,
              key: hit.k,
              keyIdx: hit.i,
              node_id: n.node_id,
              labels: finalLabels,
              label_paths: finalPaths,
              path,
              is_aggregate: !!n.is_aggregate,
            });
          }
        }
      }
    };

    walk(outline, [], [], [], false);

    // Append ungraphed items (skip items hidden inside collapsed groups)
    const addedIds = new Set(entries.map((e) => e.item_id));
    for (const it of dim.items) {
      if (keyMap.has(it.id) && !addedIds.has(it.id) && !hiddenItemIds.has(it.id)) {
        const hit = keyMap.get(it.id)!;
        seenIdx.add(hit.i);
        entries.push({
          is_leaf: true, item_id: it.id, key: hit.k, keyIdx: hit.i, labels: [it.name], label_paths: [null],
          path: [entries.length], is_aggregate: false,
        });
      }
    }

    // plan-39 E9.2: leaves the bounded key window couldn't resolve (or whose
    // item the dimCache doesn't know yet) never joined keyMap — they still
    // own cell rects, so they trail as flat label rows rather than
    // silently dropping the column/row.
    const hiddenIdx = new Set<number>();
    for (const [iid, rec] of keyMap) if (hiddenItemIds.has(iid)) hiddenIdx.add(rec.i);
    for (let i = 0; i < total; i++) {
      if (seenIdx.has(i) || hiddenIdx.has(i)) continue;
      const k = axisKeyAt(ax, i);
      const hdr = this.headerGet(headers, i);
      const iid = k?.[0] ?? null;
      entries.push({
        is_leaf: true, item_id: iid, key: k ?? undefined, keyIdx: i,
        labels: [hdr || (iid ? iid.slice(0, 8) : "")], label_paths: [null],
        path: [entries.length], is_aggregate: false,
      });
    }

    // Compute band levels from max label depth
    const maxDepth = entries.reduce((mx, e) => Math.max(mx, e.labels.length), 1);
    if (axis === "row") {
      this.rowBandLevels = Math.max(0, maxDepth - 1);
      this.rowHeaderLevels = Math.max(1, maxDepth);
    } else {
      this.colBandLevels = Math.max(0, maxDepth - 1);
      this.colHeaderLevels = Math.max(1, maxDepth);
    }

    return entries;
  }

  // ---- Band computation (mirrors banding.py) ----
  private computeBands(entries: AxisEntry[], bandLevels: number, axis: "row" | "col"): Band[] {
    const bands: Band[] = [];
    const isStacked = (axis === "row" ? (this.store.viewOf(this.gid)?.rowDimIds || []) : (this.store.viewOf(this.gid)?.colDimIds || [])).length > 1;

    for (let level = 0; level < bandLevels; level++) {
      let curLabel: string | null = null;
      let curStart = 0;
      let curPath: number[] | null = null;
      const levelBands: Band[] = [];

      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const labels = e.labels || [];
        // A label row's own label IS a band level — it joins the run at
        // labels.length-1 so band.start covers the label row (GG4). Leaf
        // entries still exclude their last label (it's the item, not a band).
        const labelCeil = e.is_leaf ? labels.length - 1 : labels.length;
        const lab = level < Math.max(0, labelCeil) ? (labels[level] || "") : "";
        const paths = e.label_paths || [];
        let path: number[] | null = null;
        if (lab && level >= 0 && level < paths.length) {
          const p = paths[level];
          path = Array.isArray(p) ? p : null;
        }

        if (curLabel === null) {
          curLabel = lab; curStart = i; curPath = path;
        } else if (lab !== curLabel || this.pathKey(path) !== this.pathKey(curPath)) {
          levelBands.push(this.makeBand(level, curStart, i - 1, curLabel, curPath, isStacked, entries[curStart].label_dims?.[level] ?? undefined, this.isAggregateBand(entries, curStart, level)));
          curLabel = lab; curStart = i; curPath = path;
        }
      }

      if (curLabel !== null && entries.length) {
        levelBands.push(this.makeBand(level, curStart, entries.length - 1, curLabel, curPath, isStacked, entries[curStart].label_dims?.[level] ?? undefined, this.isAggregateBand(entries, curStart, level)));
      }

      // Fill gaps with empty placeholders
      const filled: Band[] = [];
      let nextIdx = 0;
      for (const band of levelBands.sort((a, b) => a.start - b.start)) {
        if (band.start > nextIdx) {
          filled.push({ level, start: nextIdx, end: band.start - 1, label: "", path: null, shaded: false, is_group: false });
        }
        filled.push(band);
        nextIdx = band.end + 1;
      }
      if (nextIdx < entries.length) {
        filled.push({ level, start: nextIdx, end: entries.length - 1, label: "", path: null, shaded: false, is_group: false });
      }
      bands.push(...filled);
    }

    return bands;
  }

  /** Is the label-level band starting at `entries[idx]` the leaf rect of an
   *  aggregate item in that level's dim? (Σ marker goes on that rect — not
   *  the innermost leaf cell, which belongs to a different dim's item.) */
  private isAggregateBand(entries: AxisEntry[], idx: number, level: number): boolean {
    const e = entries[idx];
    const d = e.label_dims?.[level];
    return !!e.is_leaf && d != null && (e.agg_dims ?? []).includes(d);
  }

  private makeBand(level: number, start: number, end: number, label: string, path: number[] | null, isStacked: boolean, dim?: number, aggregate?: boolean): Band {
    const isEmpty = !label && path === null;
    const isGroup = !isEmpty && Array.isArray(path) && path.length >= 1;
    const shaded = isGroup;
    return { level, start, end, label, path, dim, shaded, is_group: isGroup, is_aggregate: !isGroup && !isEmpty && !!aggregate };
  }

  private pathKey(p: number[] | null): string {
    return p ? p.join(",") : "";
  }

  // ---- Rendering ----
  private renderGrid(mount: HTMLElement) {
    const v = this.store.viewOf(this.gid)!;
    // plan-28: a chrome-only repaint (model/rules/dim echoes, tab sync) with an
    // identical data surface reuses the mounted .ml-data node — thousands of
    // cells + their listeners survive the rebuild instead of re-appending on
    // every notify, and the rAF backfill keeps its generation. Mirrors the
    // updateDataCells guard set (cells/table/key identity + populated
    // registry); colWidths changes bake new cell geometry → real rebuild.
    const keepData = !!this.selDataLayer
      && this.dataCellEls.size > 0
      && this.renderedFor === v.cells
      && this.renderedTable === this.store.formatTable
      && this.rowAxisRaw === (v.rowAxis ?? (v as any).rowKeys) && this.colAxisRaw === (v.colAxis ?? (v as any).colKeys)
      && JSON.stringify(this.colWidths) === this.renderedGeomSig;
    const oldDataLayer = keepData ? this.selDataLayer : null;
    const oldIndicator = keepData ? this.selIndicatorEl : null;
    if (!keepData) { this.dataCellEls.clear(); this.pendingCellPaints.clear(); }
    this.selPaintRowHeaders.clear();
    this.selPaintColHeaders.clear();
    // Header virtualization: a rebuild retargets the layers — drop the
    // queue; the isConnected guard kills any armed rAF flush.
    this.headerQueue.length = 0;
    this.headerQueued.clear();
    this.selDataLayer = null;
    this.selIndicatorEl = null;
    this.rebuildOffsets();
    const rowHeaderW = this.rowHeaderWTotal();
    const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
    const dataW = this.dataWTotal();
    const dataH = this.rows.length * METRICS.rowH;
    const contentW = rowHeaderW + dataW;
    const contentH = colHeaderH + dataH;

    // Scroll container
    const scroll = el("div", { class: "ml-grid-scroll", style: { position: "relative", width: "100%", height: "100%", overflow: "auto" } }) as HTMLElement;
    // Newly-visible pending repaints land within a frame of the scroll, and
    // the fill runner hears about viewport moves (plan-34 B1 demand fetch) —
    // scroll events fire at display rate, so the store call is rAF-throttled;
    // the store dedupes covered/in-flight rows itself.
    scroll.addEventListener("scroll", () => {
      this.armPendingPaintFlush();
      this.armHeaderFlush();
      if (this.demandScrollArmed) return;
      this.demandScrollArmed = true;
      requestAnimationFrame(() => {
        this.demandScrollArmed = false;
        const v = this.store.viewOf(this.gid);
        if (v) this.store.onViewportScroll(v.viewId, this.scrollSample(scroll));
      });
    }, { passive: true });

    // Inner canvas (full content size — establishes scrollable area).
    // Elements draw only right+bottom borders; canvas supplies top+left so
    // adjacent elements share a single 1px line instead of doubling up.
    // A 2x2 CSS grid lays out [headers | data]; the three header layers are
    // position:sticky inside spanning grid areas — compositor-native pinning,
    // so scroll needs no JS and the pinned strips can't lag the scrollport.
    const canvas = el("div", { class: "ml-grid-canvas", style: {
      position: "relative", width: contentW + "px", height: contentH + "px",
      display: "grid", gridTemplateColumns: rowHeaderW + "px " + dataW + "px",
      gridTemplateRows: colHeaderH + "px " + dataH + "px",
      borderTop: `1px solid ${COLORS.gridline}`, borderLeft: `1px solid ${COLORS.gridline}`,
    } }) as HTMLElement;

    // Sticky offsets clamp to the element's containing block = its grid area,
    // so pinned layers span enough of the canvas to slide on their pinned
    // axis while riding the content on the free axis. Element boxes (explicit
    // width/height) cover only the header strips — no event shadowing.

    // 1. Data cells (scrolls freely in both directions)
    const dataLayer = oldDataLayer ?? el("div", { class: "ml-data", style: {
      position: "relative", gridArea: "2 / 2",
      width: dataW + "px", height: dataH + "px", zIndex: "1",
    } }) as HTMLElement;
    if (oldDataLayer) {
      // Reused node: refresh the layer box (row/col spans may have shifted)
      // and re-point the selection refs — content syncs post-mount below.
      Object.assign(dataLayer.style, { width: dataW + "px", height: dataH + "px" });
      this.selDataLayer = dataLayer;
      this.selIndicatorEl = oldIndicator;
    } else {
      this.renderDataCells(dataLayer);
    }
    canvas.appendChild(dataLayer);

    // 2. Column headers (pinned to top, scrolls horizontally with data)
    const colHeaderLayer = el("div", { class: "ml-col-headers", style: {
      position: "sticky", top: "1px", gridArea: "1 / 2 / -1 / 3",  // 1px = canvas borderTop
      justifySelf: "start", alignSelf: "start",
      // box-shadow extends the paint 1px past the box into the scrollport-edge
      // seam the 1px offset leaves uncovered — scrolled content would peek through.
      boxShadow: "0 -1px 0 0 " + COLORS.headerBg,
      width: dataW + "px", height: colHeaderH + "px", zIndex: "5",
      background: COLORS.headerBg, overflow: "hidden",
    } }) as HTMLElement;
    this.renderColHeaders(colHeaderLayer, colHeaderH);
    canvas.appendChild(colHeaderLayer);

    // 3. Row headers (pinned to left, scrolls vertically with data)
    const rowHeaderLayer = el("div", { class: "ml-row-headers", style: {
      position: "sticky", left: "1px", gridArea: "2 / 1 / 3 / -1", // 1px = canvas borderLeft
      justifySelf: "start", alignSelf: "start",
      boxShadow: "-1px 0 0 0 " + COLORS.headerBg,
      width: rowHeaderW + "px", height: dataH + "px", zIndex: "4",
      background: COLORS.headerBg, overflow: "hidden",
    } }) as HTMLElement;
    const outlineMode = v.presentation === "outline";
    this.root.classList.toggle("presentation-outline", outlineMode);
    if (outlineMode) this.renderRowHeadersOutline(rowHeaderLayer);
    else this.renderRowHeaders(rowHeaderLayer, colHeaderH);
    canvas.appendChild(rowHeaderLayer);

    // 4. Corner (pinned to top-left, doesn't scroll)
    const corner = el("div", { class: "ml-corner", style: {
      position: "sticky", left: "1px", top: "1px", gridArea: "1 / 1 / -1 / -1", // 1px = canvas borders
      justifySelf: "start", alignSelf: "start", zIndex: "10",
      boxShadow: "-1px -1px 0 0 " + COLORS.headerBg,
      width: rowHeaderW + "px", height: colHeaderH + "px",
      background: COLORS.headerBg, borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
      display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", fontSize: "11px", color: COLORS.headerFg,
      overflow: "hidden",
    } }) as HTMLElement;  // intentionally empty (issue #12): no axis label in the top-left rectangle
    corner.addEventListener("click", () => this.selectAll());
    corner.addEventListener("mousedown", (e) => { e.preventDefault(); this.selectAll(); });
    canvas.appendChild(corner);

    scroll.appendChild(canvas);
    mount.appendChild(scroll);

    // Preserved data layer: nodes still carry their last-painted state — sync
    // content + selection in place (guards all hold: mount is attached, so
    // updateDataCells' isConnected check passes rather than re-entering here).
    if (oldDataLayer && dataLayer.isConnected) {
      this.updateDataCells();
      this.updateSelectionPaint();
    }

    // Catch-all drop listener — logs drops that don't reach bands/leaf headers
    scroll.addEventListener("dragover", (e) => {
      if (this.dragPayload) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; }
    });
    scroll.addEventListener("drop", (e) => {
      if (this.dragPayload) {
        console.log("[scrollDrop] drop on empty space, payload:", this.dragPayload, "target:", (e.target as HTMLElement)?.className);
        this.dragPayload = null;
        this.clearDropIndicator();
        this.clearDropHighlight();
      }
    });

    // Focus for keyboard — but never steal focus from an open editor or from another input
    // (rule bar, dialog). The grid rebuilds several times per action, and taking focus here sent
    // keystrokes typed into the rule bar to the grid, which then wrote them into a cell.
    scroll.tabIndex = 0;
    scroll.addEventListener("keydown", (e) => this.onKeyDown(e));
    const active = document.activeElement;
    // Focus may be reclaimed by this pane (its old scroll was inside mount, or nothing
    // is focused and this IS the focused pane). A background pane must never grab DOM
    // focus on a data refresh — the focused group's grid is the only one that may.
    const focusIsFree = !active || mount.contains(active)
      || (active === document.body && this.effGid() === this.store.state.focusedGroup);
    if (!this.editor && !this.headerEdit && focusIsFree) scroll.focus({ preventScroll: true });
    // Cell and header mousedown handlers call preventDefault (no native focus change), so a
    // click inside the grid takes focus explicitly — e.g. coming back from the rule bar.
    scroll.addEventListener("mousedown", () => { if (!this.editor && !this.headerEdit) scroll.focus({ preventScroll: true }); }, true);

    // Cell drag-select (rubberband): mousemove extends range from anchor, mouseup ends
    scroll.addEventListener("mousemove", (e) => {
      if (!this.cellDragActive) return;
      // The mouseup can land on the scrollbar or outside the window — the
      // scroll-level listeners never see it and the flag sticks, turning every
      // subsequent hover into a drag-select. The buttons bitmask is the truth.
      if (!(e.buttons & 1)) { this.cellDragActive = false; return; }
      const hit = this.cellAtPoint(e.clientX, e.clientY);
      if (hit) this.dragSelectCell(hit.r, hit.c, this.cellDragCtrl);
    });
    scroll.addEventListener("mouseup", () => { this.cellDragActive = false; });
    scroll.addEventListener("mouseleave", () => { this.cellDragActive = false; });

    this.attachResizeHandlers(scroll);
  }

  // ---- Column / row-header-level resize (native _get_resize_col / _get_resize_row_level) ----
  private resizeHit(scroll: HTMLElement, e: MouseEvent): { kind: "col" | "rowLevel"; index: number } | null {
    const r = scroll.getBoundingClientRect();
    const viewX = e.clientX - r.left;
    const viewY = e.clientY - r.top;
    const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
    const rowHeaderW = this.rowHeaderWTotal();
    // Column edge: inside the col header strip (pinned vertically), right of row headers
    if (viewY < colHeaderH && viewX >= rowHeaderW) {
      const x = viewX + scroll.scrollLeft - rowHeaderW;
      for (let c = 0; c < this.cols.length; c++) {
        if (Math.abs(x - (this.colOffsets[c + 1] ?? 0)) <= 6) return { kind: "col", index: c };
      }
    }
    // Row-header level edge: inside the row header strip (pinned horizontally), below col headers
    if (viewY >= colHeaderH && viewX < rowHeaderW) {
      const outline = this.isOutline();
      for (let l = 0; l < this.rowHeaderLevels; l++) {
        // Outline: inner level edges are invisible columns — dragging one
        // would write a model width for a boundary the user can't see (R2/Y1).
        if (outline && l < this.rowBandLevels) continue;
        // Outline's visible right edge is the strip width itself (the leaf
        // level width), not the Normal-laddered offset total.
        const edge = outline ? this.rowHeaderWTotal() : (this.rowLevelOffsets[l + 1] ?? 0);
        if (Math.abs(viewX - edge) <= 6) return { kind: "rowLevel", index: l };
      }
    }
    return null;
  }

  private attachResizeHandlers(scroll: HTMLElement) {
    // Hover cursor feedback (native SplitHCursor over resize edges)
    scroll.addEventListener("mousemove", (e) => {
      if (this.resizeState) return;
      scroll.classList.toggle("resize-hover", !!this.resizeHit(scroll, e));
    });
    scroll.addEventListener("mouseleave", () => scroll.classList.remove("resize-hover"));

    // Capture-phase mousedown so the edge grab beats cell select/drag handlers
    scroll.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      // Native mousePressEvent → _hide_editor(): a click on the grid discards an open
      // cell edit. Cell/header handlers preventDefault, so the editor never blurs on its own.
      // e.target === scroll is the scrollbar — leave the editor open.
      if (this.editor && e.target !== scroll) this.cancelEdit();
      const hit = this.resizeHit(scroll, e);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      const startW = hit.kind === "col" ? this.colW(hit.index) : this.rowLevelW(hit.index);
      this.resizeState = { kind: hit.kind, index: hit.index, startX: e.clientX, startW, moved: false };
      scroll.classList.add("resizing");
      document.body.classList.add("ml-resizing");
      const move = (ev: MouseEvent) => this.onResizeMove(ev);
      const up = () => {
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        const st = this.resizeState;
        this.resizeState = null;
        scroll.classList.remove("resizing", "resize-hover");
        document.body.classList.remove("ml-resizing");
        if (st?.moved) {
          this.suppressClickOnce = true;
          this.persistResizedWidths(st);
        }
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    }, true);

    // Swallow the click emitted after a resize drag so it doesn't select the header
    scroll.addEventListener("click", (e) => {
      if (this.suppressClickOnce) { this.suppressClickOnce = false; e.stopPropagation(); e.preventDefault(); }
    }, true);
  }

  /** Persist resize results on mouse-up (native mouseReleaseEvent → set_view_*_width). */
  private persistResizedWidths(st: { kind: "col" | "rowLevel"; index: number }) {
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    if (st.kind === "col") {
      const isMulti = this.selMode === "col" && this.selIndices.has(st.index) && this.selIndices.size > 1;
      const targets = isMulti ? [...(this.selIndices as Set<number>)] : [st.index];
      for (const i of targets) {
        const w = this.colWidths[i];
        if (w == null) continue;
        v.colWidths[i] = w;
        this.store.api.setViewColWidth(v.viewId, i, w).catch((e) => console.error("[renderDataCells] set_view_col_width failed", e));
      }
    } else {
      const w = this.rowLevelWidths[st.index];
      if (w == null) return;
      v.rowHeaderWidths[st.index] = w;
      this.store.api.setViewRowHeaderWidth(v.viewId, st.index, w).catch((e) => console.error("[renderDataCells] set_view_row_header_width failed", e));
    }
    this.store.markDirty();
  }

  private onResizeMove(e: MouseEvent) {
    const st = this.resizeState;
    if (!st) return;
    const delta = e.clientX - st.startX;
    if (!st.moved && Math.abs(delta) < 2) return;
    st.moved = true;
    if (st.kind === "col") {
      const w = Math.max(20, st.startW + delta);
      // Native: resizing a selected column in a multi-column selection resizes all
      if (this.selMode === "col" && this.selIndices.has(st.index) && this.selIndices.size > 1) {
        for (const i of this.selIndices as Set<number>) this.colWidths[i] = w;
      } else {
        this.colWidths[st.index] = w;
      }
    } else {
      this.rowLevelWidths[st.index] = Math.max(40, st.startW + delta);
    }
    // Live re-render; rerenderGrid() carries scroll offsets from the live
    // element itself — reading them off `scroll` here would clobber the
    // carry on every move after the first (a detached element reports 0
    // on Firefox), and any open header editor is re-anchored below.
    this.rerenderGrid();
    this.repositionHeaderEditor();
  }

  /** Re-anchor a visible header editor after geometry changes (native updates editor width during resize). */
  private repositionHeaderEditor() {
    const he = this.headerEdit;
    if (!he) return;
    let rect: { x: number; y: number; w: number; h: number } | null = null;
    if (he.type === "leaf" && he.index !== undefined) {
      rect = this.headerCellRect(he.axis, "leaf", he.index, 0, 0, 0);
    } else if (he.type === "group" && he.groupPath) {
      const bands = he.axis === "row" ? this.rowBands : this.colBands;
      const band = bands.find((b) => b.is_group && JSON.stringify(b.path) === JSON.stringify(he.groupPath) && (b.dim ?? 0) === (he.dimIdx ?? 0));
      if (band) rect = this.headerCellRect(he.axis, "band", 0, band.level, band.start, band.end);
    }
    if (!rect) return;
    he.input.style.left = rect.x + "px";
    he.input.style.top = rect.y + "px";
    he.input.style.width = rect.w + "px";
    he.input.style.height = rect.h + "px";
  }

  private colDimNames(): string {
    const v = this.store.viewOf(this.gid)!;
    return v.colDimIds.map((id) => this.store.dimName(id)).join(" / ");
  }

  /** Aggregate marker — painted on the rect of the item that IS the aggregate
   *  (its band on stacked axes, the leaf cell on the innermost dim). */
  private sigmaMark(): HTMLElement {
    return el("span", { style: { position: "absolute", top: "1px", right: "2px", fontSize: "9px", color: "var(--text-label)", pointerEvents: "none" } },
      [this.store.state.options.aggregateSign]) as HTMLElement;
  }

  // ---- Column headers (bands + leaf) ----
  private renderColHeaders(layer: HTMLElement, colHeaderH: number) {
    const v = this.store.viewOf(this.gid)!;
    this.headerColLayer = layer;
    // plan-39 E8.5: headers are per-leaf DOM — bound the paint to the
    // scroll window (+overscan) and queue the rest into the rAF backfill.
    // Bands outside the window are skipped outright; leaf headers queue.
    const [, , hc0, hc1] = this.visibleCellRange();

    // Render bands (including empty placeholders so grid lines stay continuous)
    for (const band of this.colBands) {
      if (band.end < hc0 || band.start > hc1) continue;
      const x = this.colOffsets[band.start] ?? 0;
      const w = (this.colOffsets[band.end + 1] ?? x) - x;
      const y = band.level * METRICS.colHeaderH;
      const cell = el("div", { class: "ml-band" + (band.shaded ? " shaded" : ""), style: {
        position: "absolute", left: x + "px", top: y + "px", width: w + "px", height: METRICS.colHeaderH + "px",
        backgroundColor: COLORS.headerBg, borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: band.is_group ? "0 16px" : "0 4px", fontSize: "11px", color: COLORS.headerFg,
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis",
      } }, [band.label]) as HTMLElement;
      if (band.is_aggregate) cell.appendChild(this.sigmaMark());

      // Collapse toggle for group bands — double chevron on the LEFT edge of
      // col cells; hover-revealed, always visible while collapsed.
      if (band.is_group) {
        const pathKey = `${v.colDimIds[band.dim ?? 0]}:${band.path!.join(",")}`;
        const isCollapsed = this.colCollapsed.has(pathKey);
        const toggle = el("span", { class: "ml-collapse-toggle side-left" + (isCollapsed ? " collapsed" : "") }, [isCollapsed ? "»" : "«"]) as HTMLElement;
        toggle.addEventListener("click", (e) => {
          e.stopPropagation();
          this.toggleCollapse("col", pathKey);
        });
        cell.appendChild(toggle);

        // Group selection
        cell.addEventListener("click", (e) => {
          e.preventDefault();
          if (this.headerDblClick("col", `group:${pathKey}`)) { this.startGroupHeaderEdit("col", band.path!, band.dim); return; }
          this.selectGroup("col", band.start, band.end, band.path!, e.ctrlKey || e.metaKey);
        });
        cell.addEventListener("dblclick", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.startGroupHeaderEdit("col", band.path!, band.dim);
        });

        // Group band drag (native: drag group header moves the whole group)
        cell.draggable = true;
        cell.addEventListener("dragstart", (e) => {
          if (this.indentDrag) { e.preventDefault(); return; }
          const node = this.getNodeAtPath(this.dimOutlineFor("col", band.dim ?? 0), band.path!);
          console.log("[dragstart] col group band:", band.label, "path:", band.path, "dim:", band.dim, "node:", node?.label, "node_id:", node?.node_id);
          this.dragPayload = {
            axis: "col",
            itemId: null,
            groupPath: band.path!,
            groupDim: band.dim ?? 0,
            groupNodeId: node?.node_id ?? null,
            selectedItems: null,
          };
          if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", band.label); }
        });
        cell.addEventListener("dragend", () => { this.dragPayload = null; this.clearDropIndicator(); this.clearDropHighlight(); });
      } else if (band.label) {
        // Item band (stacked-axis outer item): click selects the span,
        // dblclick opens the inline item editor — same UX as leaf headers.
        const dimIdx = band.dim ?? 0;
        const itemId = this.bandItemId(this.cols, band, dimIdx);
        if (itemId) {
          cell.style.cursor = "pointer";
          cell.addEventListener("click", (e) => {
            e.preventDefault();
            if (!e.shiftKey && !e.ctrlKey && !e.metaKey && this.headerDblClick("col", `band:${dimIdx}:${itemId}`)) {
              this.startBandItemEdit("col", band);
              return;
            }
            this.selectGroup("col", band.start, band.end, [], e.ctrlKey || e.metaKey);
          });
          cell.addEventListener("dblclick", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.startBandItemEdit("col", band);
          });
        }
      }

      cell.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showContextMenu(e, "col");
      });

      // Band drop zone (native: left/right quarter = reorder, center = into group)
      cell.addEventListener("dragover", (e) => {
        if (!this.dragPayload || this.dragPayload.axis !== "col") return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        this.showColBandDropZone(band, e);
      });
      cell.addEventListener("drop", (e) => {
        if (!this.dragPayload || this.dragPayload.axis !== "col") return;
        e.preventDefault();
        const zone = this.colBandDropZone(band, e);
        this.clearDropIndicator();
        this.clearDropHighlight();
        this.executeDrop("col", zone);
        this.dragPayload = null;
      });

      layer.appendChild(cell);
    }

    // Render leaf headers (bottom row) — virtualized: the visible window
    // paints now, off-window cols queue into the rAF backfill.
    const yLeaf = this.colBandLevels * METRICS.colHeaderH;
    for (let c = 0; c < this.cols.length; c++) {
      if (c < hc0 || c > hc1) { this.queueHeader("col", c); continue; }
      this.appendColLeafHeader(layer, c, yLeaf);
    }
    this.armHeaderFlush();
  }

  /** One column leaf header — extracted so the rAF backfill can paint
   *  queued headers scrolled into view (plan-39 E8.5). */
  private appendColLeafHeader(layer: HTMLElement, c: number, yLeaf: number) {
    const v = this.store.viewOf(this.gid)!;
    {
      const col = this.cols[c];
      const label = col.labels[col.labels.length - 1] || "";
      const x = this.colOffsets[c] ?? 0;
      const isSelected = this.isColSelected(c);
      const isCollapsedGroup = !col.is_leaf && col.item_id === null && col.node_id !== null && col.node_id !== undefined;
      const cell = el("div", { class: "ml-leaf-header" + (isSelected ? " selected" : ""), style: {
        position: "absolute", left: x + "px", top: yLeaf + "px", width: this.colW(c) + "px", height: METRICS.colHeaderH + "px",
        background: isSelected ? COLORS.selBg : COLORS.headerBg,
        borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: isCollapsedGroup ? "0 4px 0 16px" : "0 4px", fontSize: "11px",
        color: isSelected ? COLORS.selFg : COLORS.headerFg,
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", cursor: "pointer",
      } }, [label]) as HTMLElement;
      this.selPaintColHeaders.set(c, cell);

      // Collapse/expand chevron for collapsed groups (col leaf cells)
      if (isCollapsedGroup) {
        const pathKey = `${v.colDimIds[col.dim ?? 0]}:${col.path.join(",")}`;
        const toggle = el("span", { class: "ml-collapse-toggle side-left collapsed" }, ["»"]) as HTMLElement;
        toggle.addEventListener("click", (e) => {
          e.stopPropagation();
          this.toggleCollapse("col", pathKey);
        });
        cell.appendChild(toggle);
      }

      if (col.is_aggregate && (!col.agg_dims || col.agg_dims.includes(col.dim ?? -1))) {
        cell.appendChild(this.sigmaMark());
      }

      cell.addEventListener("click", (e) => {
        e.preventDefault();
        if (!e.shiftKey && !e.ctrlKey && !e.metaKey && this.headerDblClick("col", `leaf:${c}`)) {
          if (isCollapsedGroup && col.path.length) this.startGroupHeaderEdit("col", col.path);
          else this.startHeaderLeafEdit("col", c);
          return;
        }
        this.selectCol(c, e.shiftKey, e.ctrlKey || e.metaKey);
      });
      cell.addEventListener("dblclick", (e) => { e.preventDefault(); this.startHeaderLeafEdit("col", c); });
      cell.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (!(this.selMode === "col" && (this.selIndices as Set<number>).has(c))) this.selectCol(c, false, false);
        this.showContextMenu(e, "col");
      });

      // Drag-and-drop for col reordering (native: leaf drag carries item_id + selected_items)
      if (col.is_leaf && col.item_id) {
        cell.draggable = true;
        cell.addEventListener("dragstart", (e) => {
          if (this.indentDrag) { e.preventDefault(); return; }
          // Only use multi-selection if the dragged item is part of it
          const selItems = (this.selMode === "col" && this.selIndices.size > 1 && this.selIndices.has(c))
            ? [...this.selIndices].map((i: number) => { const en = this.cols[i]; return en?.is_leaf ? en.item_id : null; }).filter(Boolean) as string[]
            : null;
          this.dragPayload = { axis: "col", itemId: col.item_id, groupPath: null, groupDim: col.dim, groupNodeId: null, selectedItems: selItems };
          e.dataTransfer?.setData("text/plain", col.item_id!);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        });
        cell.addEventListener("dragend", () => {
          this.dragPayload = null;
          this.clearDropIndicator();
          this.clearDropHighlight();
        });
        cell.addEventListener("dragover", (e) => {
          if (!this.dragPayload || this.dragPayload.axis !== "col") return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          this.showColDropIndicator(c, e);
        });
        cell.addEventListener("drop", (e) => {
          e.preventDefault();
          if (!this.dragPayload || this.dragPayload.axis !== "col") return;
          const after = this.dropIsAfterCol(c, e);
          this.clearDropIndicator();
          this.clearDropHighlight();
          this.executeDrop("col", { mode: "reorder", index: c, after, dim: col.dim });
          this.dragPayload = null;
        });
      } else if (isCollapsedGroup && col.path.length) {
        // Collapsed group leaf: acts as "into" drop target (native behavior)
        cell.addEventListener("dragover", (e) => {
          if (!this.dragPayload || this.dragPayload.axis !== "col") return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          cell.style.outline = "2px solid rgba(42,118,210,0.5)";
          cell.style.background = "rgba(42,118,210,0.15)";
        });
        cell.addEventListener("dragleave", () => {
          cell.style.outline = "";
          cell.style.background = isSelected ? COLORS.selBg : COLORS.headerBg;
        });
        cell.addEventListener("drop", (e) => {
          e.preventDefault();
          if (!this.dragPayload || this.dragPayload.axis !== "col") return;
          cell.style.outline = "";
          cell.style.background = isSelected ? COLORS.selBg : COLORS.headerBg;
          this.executeDrop("col", { mode: "into", groupPath: col.path, dim: col.dim });
          this.dragPayload = null;
        });
      }

      layer.appendChild(cell);
    }
  }

  // ---- Row headers (bands + leaf) ----
  private renderRowHeaders(layer: HTMLElement, colHeaderH: number) {
    this.headerRowLayer = layer;
    // plan-39 E8.5: same window bound as the col side — bands outside the
    // scroll window don't paint.
    const [hr0, hr1] = this.visibleCellRange();
    // Render bands (including empty placeholders so grid lines stay continuous)
    for (const band of this.rowBands) {
      if (band.end < hr0 || band.start > hr1) continue;
      const y = band.start * METRICS.rowH;
      const h = (band.end - band.start + 1) * METRICS.rowH;
      const x = this.rowLevelOffsets[band.level] ?? 0;
      const cell = el("div", { class: "ml-band" + (band.shaded ? " shaded" : ""), style: {
        position: "absolute", left: x + "px", top: y + "px", width: this.rowLevelW(band.level) + "px", height: h + "px",
        backgroundColor: COLORS.headerBg, borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px", fontSize: "11px", color: COLORS.headerFg,
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis",
      } }, [band.label]) as HTMLElement;
      if (band.is_group) cell.style.paddingRight = "16px";  // clear the » collapse toggle
      if (band.is_aggregate) cell.appendChild(this.sigmaMark());
      // Normal-mode indent is a text offset inside the fixed column (R1),
      // capped at content width so labels never bleed past the column (S2).
      const tIndent = Math.min(this.indentSumPx(band.level), Math.max(0, this.rowLevelW(band.level) - 28));
      if (tIndent > 0) cell.style.paddingLeft = (4 + tIndent) + "px";
      cell.dataset.depth = String(band.level);
      this.wireRowBandCell(cell, band);
      this.attachIndentGrip(cell, band.level);
      layer.appendChild(cell);
    }

    this.renderRowLeafHeaders(layer);
  }

  /** Band-cell interactions — collapse toggle,
   *  group select/rename, item-band edit, context menu, drag/drop.
   *  `labelRow` = the cell is an Outline-mode label row: drop zones collapse
   *  to whole-row semantics (JJ2 — the quarter-split is meaningless at one
   *  row's height) and indicators anchor on the single row. */
  private wireRowBandCell(cell: HTMLElement, band: Band, labelRow?: number) {
    if (band.is_group) {
      const pathKey = `${this.store.viewOf(this.gid)?.rowDimIds[band.dim ?? 0]}:${band.path!.join(",")}`;
      const isCollapsed = this.rowCollapsed.has(pathKey);
      if (labelRow !== undefined) cell.style.paddingRight = "16px";  // outline label: clear the » toggle
      const toggle = el("span", { class: "ml-collapse-toggle side-right" + (isCollapsed ? " collapsed" : "") }, [isCollapsed ? "»" : "«"]) as HTMLElement;
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleCollapse("row", pathKey);
      });
      cell.appendChild(toggle);

      cell.addEventListener("click", (e) => {
        e.preventDefault();
        if (this.headerDblClick("row", `group:${pathKey}`)) { this.startGroupHeaderEdit("row", band.path!, band.dim); return; }
        this.selectGroup("row", band.start, band.end, band.path!, e.ctrlKey || e.metaKey);
      });
      cell.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.startGroupHeaderEdit("row", band.path!, band.dim);
      });

      // Group band drag (native: drag group header moves the whole group)
      cell.draggable = true;
      cell.addEventListener("dragstart", (e) => {
        if (this.indentDrag) { e.preventDefault(); return; }
        console.log("[dragstart] row group:", band.label, "path:", band.path, "dim:", band.dim, "is_group:", band.is_group);
        const node = this.getNodeAtPath(this.dimOutlineFor("row", band.dim ?? 0), band.path!);
        this.dragPayload = {
          axis: "row",
          itemId: null,
          groupPath: band.path!,
          groupDim: band.dim ?? 0,
          groupNodeId: node?.node_id ?? null,
          selectedItems: null,
        };
        if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", band.label); }
      });
      cell.addEventListener("dragend", () => { this.dragPayload = null; this.clearDropIndicator(); this.clearDropHighlight(); });
    } else if (band.label) {
      // Item band (stacked-axis outer item, e.g. y2024): click selects the
      // span, dblclick opens the inline item editor — same UX as leaf headers.
      const dimIdx = band.dim ?? 0;
      const itemId = this.bandItemId(this.rows, band, dimIdx);
      if (itemId) {
        cell.style.cursor = "pointer";
        cell.addEventListener("click", (e) => {
          e.preventDefault();
          if (!e.shiftKey && !e.ctrlKey && !e.metaKey && this.headerDblClick("row", `band:${dimIdx}:${itemId}`)) {
            this.startBandItemEdit("row", band);
            return;
          }
          this.selectGroup("row", band.start, band.end, [], e.ctrlKey || e.metaKey);
        });
        cell.addEventListener("dblclick", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.startBandItemEdit("row", band);
        });
      }
    }

    cell.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.showContextMenu(e, "row");
    });

    // Band drop zone (native: top/bottom quarter = reorder, center = into group).
    // On an Outline label row the zone is whole-row: group → "into", stacked
    // item label → insert-before the block's first leaf (JJ2).
    cell.addEventListener("dragover", (e) => {
      if (!this.dragPayload || this.dragPayload.axis !== "row") return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (labelRow !== undefined) this.showOutlineLabelDropZone(labelRow, band);
      else this.showRowBandDropZone(band, e);
    });
    cell.addEventListener("drop", (e) => {
      console.log("[bandDrop] row band:", band.label, "path:", band.path, "is_group:", band.is_group, "payload:", this.dragPayload);
      if (!this.dragPayload || this.dragPayload.axis !== "row") return;
      e.preventDefault();
      const zone = labelRow !== undefined ? this.outlineLabelDropZone(band) : this.rowBandDropZone(band, e);
      console.log("[bandDrop] zone:", zone);
      this.clearDropIndicator();
      this.clearDropHighlight();
      this.executeDrop("row", zone);
      this.dragPayload = null;
    });
  }

  private renderRowLeafHeaders(layer: HTMLElement) {
    // Render leaf headers (rightmost column) — virtualized like the col
    // side: visible window paints now, the rest queue into the backfill.
    const xLeaf = this.rowLevelOffsets[this.rowBandLevels] ?? this.rowBandLevels * METRICS.rowHeaderW;
    // levelIndent shifts leaf text right inside the fixed column (S2 cap).
    const leafIndent = Math.min(this.indentSumPx(this.rowBandLevels), Math.max(0, this.rowLevelW(this.rowBandLevels) - 28));
    const [hr0, hr1] = this.visibleCellRange();
    for (let r = 0; r < this.rows.length; r++) {
      if (r < hr0 || r > hr1) { this.queueHeader("row", r); continue; }
      this.appendRowLeafHeader(layer, r, xLeaf, leafIndent);
    }
    this.armHeaderFlush();
  }

  /** One row leaf header — extracted so the rAF backfill can paint queued
   *  headers scrolled into view (plan-39 E8.5). */
  private appendRowLeafHeader(layer: HTMLElement, r: number, xLeaf: number, leafIndent: number) {
    {
      const row = this.rows[r];
      const label = row.labels[row.labels.length - 1] || "";
      const y = r * METRICS.rowH;
      const isSelected = this.isRowSelected(r);
      const isCollapsedGroup = !row.is_leaf && row.item_id === null && row.node_id !== null && row.node_id !== undefined;
      const cell = el("div", { class: "ml-leaf-header" + (isSelected ? " selected" : ""), style: {
        position: "absolute", left: xLeaf + "px", top: y + "px", width: this.rowLevelW(this.rowBandLevels) + "px", height: METRICS.rowH + "px",
        background: isSelected ? COLORS.selBg : COLORS.headerBg,
        borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px", paddingLeft: (4 + leafIndent) + "px", fontSize: "11px",
        color: isSelected ? COLORS.selFg : COLORS.headerFg,
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", cursor: "pointer",
      } }, [label]) as HTMLElement;
      if (isCollapsedGroup) cell.style.paddingRight = "16px";  // clear the » toggle
      this.selPaintRowHeaders.set(r, cell);

      // Collapse/expand chevron for collapsed groups (row leaf cells)
      if (isCollapsedGroup) {
        const pathKey = `${this.store.viewOf(this.gid)?.rowDimIds[row.dim ?? 0]}:${row.path.join(",")}`;
        const toggle = el("span", { class: "ml-collapse-toggle side-right collapsed" }, ["»"]) as HTMLElement;
        toggle.addEventListener("click", (e) => {
          e.stopPropagation();
          this.toggleCollapse("row", pathKey);
        });
        cell.appendChild(toggle);
      }

      if (row.is_aggregate && (!row.agg_dims || row.agg_dims.includes(row.dim ?? -1))) {
        cell.appendChild(this.sigmaMark());
      }

      cell.dataset.depth = String(this.rowBandLevels);
      this.wireRowLeafCell(cell, r, row);
      this.attachIndentGrip(cell, this.rowBandLevels);
      layer.appendChild(cell);
    }
  }

  /** Leaf-row header wiring — click/dblclick/contextmenu + reorder drag/drop.
   *  Shared by the Normal leaf column and the Outline single column (x=0,
   *  full-width — the wiring is identical). */
  private wireRowLeafCell(cell: HTMLElement, r: number, row: AxisEntry) {
    const isCollapsedGroup = !row.is_leaf && row.item_id === null && row.node_id !== null && row.node_id !== undefined;
    cell.addEventListener("click", (e) => {
      e.preventDefault();
      if (!e.shiftKey && !e.ctrlKey && !e.metaKey && this.headerDblClick("row", `leaf:${r}`)) {
        if (isCollapsedGroup && row.path.length) this.startGroupHeaderEdit("row", row.path);
        else this.startHeaderLeafEdit("row", r);
        return;
      }
      this.selectRow(r, e.shiftKey, e.ctrlKey || e.metaKey);
    });
    cell.addEventListener("dblclick", (e) => { e.preventDefault(); this.startHeaderLeafEdit("row", r); });
    cell.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!(this.selMode === "row" && (this.selIndices as Set<number>).has(r))) this.selectRow(r, false, false);
      this.showContextMenu(e, "row");
    });

    // Drag-and-drop for row reordering (native: leaf drag carries item_id + selected_items)
    if (row.is_leaf && row.item_id) {
      cell.draggable = true;
      cell.addEventListener("dragstart", (e) => {
        if (this.indentDrag) { e.preventDefault(); return; }
        // Only use multi-selection if the dragged item is part of it
        const selItems = (this.selMode === "row" && this.selIndices.size > 1 && this.selIndices.has(r))
          ? [...this.selIndices].map((i: number) => { const en = this.rows[i]; return en?.is_leaf ? en.item_id : null; }).filter(Boolean) as string[]
          : null;
        this.dragPayload = { axis: "row", itemId: row.item_id, groupPath: null, groupDim: row.dim, groupNodeId: null, selectedItems: selItems };
        e.dataTransfer?.setData("text/plain", row.item_id!);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
      cell.addEventListener("dragend", () => {
        this.dragPayload = null;
        this.clearDropIndicator();
        this.clearDropHighlight();
      });
      cell.addEventListener("dragover", (e) => {
        if (!this.dragPayload || this.dragPayload.axis !== "row") return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        this.showRowDropIndicator(r, e);
      });
      cell.addEventListener("drop", (e) => {
        e.preventDefault();
        console.log("[leafDrop] row leaf:", r, row.labels, "payload:", this.dragPayload);
        if (!this.dragPayload || this.dragPayload.axis !== "row") return;
        const after = this.dropIsAfter(r, e);
        this.clearDropIndicator();
        this.clearDropHighlight();
        this.executeDrop("row", { mode: "reorder", index: r, after, dim: row.dim });
        this.dragPayload = null;
      });
    } else if (isCollapsedGroup && row.path.length) {
      // Collapsed group leaf: acts as "into" drop target (native behavior)
      cell.addEventListener("dragover", (e) => {
        if (!this.dragPayload || this.dragPayload.axis !== "row") return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        cell.style.outline = "2px solid rgba(42,118,210,0.5)";
        cell.style.background = "rgba(42,118,210,0.15)";
      });
      cell.addEventListener("dragleave", () => {
        cell.style.outline = "";
        cell.style.background = this.isRowSelected(r) ? COLORS.selBg : COLORS.headerBg;
      });
      cell.addEventListener("drop", (e) => {
        e.preventDefault();
        if (!this.dragPayload || this.dragPayload.axis !== "row") return;
        cell.style.outline = "";
        cell.style.background = this.isRowSelected(r) ? COLORS.selBg : COLORS.headerBg;
        this.executeDrop("row", { mode: "into", groupPath: row.path, dim: row.dim });
        this.dragPayload = null;
      });
    }
  }

  /** Outline presentation — one header cell per row spanning the whole strip,
   *  text indented by depth + Σ levelIndent (single-column tree list). */
  private renderRowHeadersOutline(layer: HTMLElement) {
    this.headerRowLayer = layer;
    const w = this.rowHeaderWTotal();
    // plan-39 E8.5: same virtualization — one header cell per row, bounded
    // to the scroll window; the rest backfill over frames.
    const [hr0, hr1] = this.visibleCellRange();
    for (let r = 0; r < this.rows.length; r++) {
      if (r < hr0 || r > hr1) { this.queueHeader("row", r); continue; }
      this.appendRowOutlineLabel(layer, r, w);
    }
    this.armHeaderFlush();
  }

  /** One outline label row — extracted for the rAF backfill (E8.5). */
  private appendRowOutlineLabel(layer: HTMLElement, r: number, w: number) {
    {
      const row = this.rows[r];
      const depth = row.labels.length - 1;
      const label = row.labels[depth] || "";
      const y = r * METRICS.rowH;
      const isSelected = this.isRowSelected(r);
      const pad = 4 + depth * INDENT_STEP + this.indentSumPx(depth);
      const cell = el("div", { class: (row.is_leaf ? "ml-leaf-header" : "ml-outline-label") + (isSelected ? " selected" : ""), style: {
        position: "absolute", left: "0px", top: y + "px", width: w + "px", height: METRICS.rowH + "px",
        background: isSelected ? COLORS.selBg : COLORS.headerBg,
        borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", padding: "0 4px", paddingLeft: pad + "px", fontSize: "11px",
        color: isSelected ? COLORS.selFg : COLORS.headerFg,
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", cursor: "pointer",
      } }, [label]) as HTMLElement;
      cell.dataset.depth = String(depth);
      cell.dataset.rowIdx = String(r);
      this.selPaintRowHeaders.set(r, cell);

      // Same rule as the Normal leaf path: Σ on the aggregate item's own
      // rectangle — leaf rows only when their own dim carries the aggregate,
      // item-level label rows whenever flagged (they set is_aggregate directly).
      if (row.is_aggregate && (!row.agg_dims || row.agg_dims.includes(row.dim ?? -1))) {
        cell.appendChild(this.sigmaMark());
      }

      if (row.is_leaf) {
        this.wireRowLeafCell(cell, r, row);
      } else {
        // Label row — band machinery still runs over enriched entries; the
        // row's own band starts at it (band.start === r under pre-order
        // emission + computeBands' non-leaf label-join). wireRowBandCell
        // supplies the collapse toggle + group/item-band affordances; the
        // labelRow arg switches its drop zones to whole-row (JJ2).
        const band = this.rowBands.find((b) => b.level === depth && b.start === r);
        if (band) this.wireRowBandCell(cell, band, r);
      }
      this.attachIndentGrip(cell, depth);
      layer.appendChild(cell);
    }
  }

  // ---- Data cells ----
  private renderDataCells(layer: HTMLElement) {
    const v = this.store.viewOf(this.gid)!;
    this.selDataLayer = layer;
    this.renderedFor = this.cellsRaw;
    this.renderedTable = this.store.formatTable;
    this.renderedGeomSig = JSON.stringify(this.colWidths);
    if (!this.cells || !this.cellStoreSize(this.cells)) {
      console.debug("[renderDataCells] no cells data", { cells: this.cells, cellRowMap: this.cellRowMap, cellColMap: this.cellColMap });
    }
    const gen = ++this.dataLayerGen;
    this.missCellWarned = false;
    // First paint only needs the visible window — cells are absolutely
    // positioned, so off-window cells fill in over a few frames without
    // disturbing layout. Generation-guarded: a re-render abandons the fill.
    const [vr0, vr1, vc0, vc1] = this.visibleCellRange();
    const pending: { r: number; c0: number; c1: number }[] = [];
    const lastC = this.cols.length - 1;
    for (let r = 0; r < this.rows.length; r++) {
      if (r >= vr0 && r <= vr1) {
        for (let c = vc0; c <= Math.min(vc1, lastC); c++) this.appendDataCell(layer, r, c);
        if (vc0 > 0) pending.push({ r, c0: 0, c1: vc0 - 1 });
        if (vc1 < lastC) pending.push({ r, c0: vc1 + 1, c1: lastC });
      } else {
        pending.push({ r, c0: 0, c1: lastC });
      }
    }

    // Current cell indicator (2px border)
    if (this.selRow >= 0 && this.selCol >= 0 && this.selMode === "cell") {
      const x = this.colOffsets[this.selCol] ?? 0;
      const y = this.selRow * METRICS.rowH;
      const indicator = el("div", { style: {
        position: "absolute", left: (x - 1) + "px", top: (y - 1) + "px",
        width: (this.colW(this.selCol) + 1) + "px", height: (METRICS.rowH + 1) + "px",
        border: `2px solid ${COLORS.currentCell}`, pointerEvents: "none", zIndex: "1",
      } }, []);
      layer.appendChild(indicator);
      this.selIndicatorEl = indicator;
    }

    // Backfill off-window cells over a few frames (~3K cells/frame).
    if (pending.length) {
      let ti = 0;
      const fill = () => {
        if (gen !== this.dataLayerGen || !layer.isConnected) return;
        let budget = 3000;
        while (budget > 0 && ti < pending.length) {
          const t = pending[ti];
          while (budget > 0 && t.c0 <= t.c1) { this.appendDataCell(layer, t.r, t.c0++); budget--; }
          if (t.c0 > t.c1) ti++;
        }
        if (ti < pending.length) requestAnimationFrame(fill);
      };
      requestAnimationFrame(fill);
    }
  }

  private appendDataCell(layer: HTMLElement, r: number, c: number) {
      const cellR = this.cellRowMap[r];
      const isPlaceholder = cellR < 0;
        const cellC = this.cellColMap[c];
        const isColPlaceholder = cellC < 0;
        const x = this.colOffsets[c] ?? 0;
        const y = r * METRICS.rowH;

        // Empty cell for placeholder rows/cols (maintains grid alignment)
        if (isPlaceholder || isColPlaceholder) {
          const cellEl = el("div", { class: "ml-cell empty", style: {
            position: "absolute", left: x + "px", top: y + "px",
            width: this.colW(c) + "px", height: METRICS.rowH + "px",
            // Label rows render as a continuous strip — no vertical separators
            // inside the band (Quantrix look); col placeholders keep theirs.
            borderRight: isPlaceholder ? "none" : `1px solid ${COLORS.gridline}`,
            // …and no separator between consecutive placeholder rows.
            borderBottom: (isPlaceholder && r + 1 < this.rows.length && !this.rows[r + 1].is_leaf)
              ? "none" : `1px solid ${COLORS.gridline}`,
            background: COLORS.headerBg,
          } }, []) as HTMLElement;
          layer.appendChild(cellEl);
          return;
        }

        const cell = this.dtoAt(this.store.viewOf(this.gid), cellR, cellC);
        if (!cell && !this.missCellWarned) {
          // Sparse cell matrix: windowed cell_range returns before the full
          // range lands — holes render as empty cells (gridlines stay
          // continuous) and fill in place on the next notify("cells").
          this.missCellWarned = true;
          console.debug("[renderDataCells] no cell at", r, c, "cellR:", cellR, "cellC:", cellC, "total cells:", this.cellStoreSize(this.cells));
        }

        // Listeners attach to holes too: a hole→real in-place update must be
        // interactive immediately, not after the next rebuild. Verified safe —
        // selectCell/startEdit/commitEdit degrade correctly on an unfetched
        // position (commitEdit falls back to positional applyInput).
        const spec = this.cellSpec(r, c);
        const cellEl = el("div", { class: spec.cls, style: spec.styles }, spec.text ? [spec.text] : []) as HTMLElement;

        // Hardnumber triangle
        let tri: HTMLElement | null = null;
        if (spec.markHard) {
          tri = el("div", { style: {
            position: "absolute", top: "0", right: "0", width: "0", height: "0",
            borderTop: `6px solid ${COLORS.hardnumberTri}`,
            borderLeft: "6px solid transparent",
          } }, []) as HTMLElement;
          cellEl.appendChild(tri);
        }

        cellEl.title = spec.title;
        cellEl.addEventListener("mousedown", (e) => {
          e.preventDefault();
          if (e.button !== 0) {
            // Right click inside the selection keeps it, so Copy in the context menu copies the whole range
            // (issue #8; as in Excel and the Qt grid). Outside it, select just that cell. Never start a drag-select.
            if (e.button === 2 && !this.isCellSelected(r, c)) this.selectCell(r, c, false, false);
            return;
          }
          if (!e.shiftKey) {
            // Start drag-select (native mousePressEvent → mouseMoveEvent rubberband)
            this.cellDragActive = true;
            this.cellDragCtrl = e.ctrlKey || e.metaKey;
          }
          this.selectCell(r, c, e.shiftKey, e.ctrlKey || e.metaKey);
          // Double-click → edit (native mouseDoubleClickEvent). Detected via the click
          // count on mousedown: selectCell re-renders the grid, so this element is gone
          // before mouseup and the browser never fires click/dblclick on it.
          if (e.detail === 2 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
            this.cellDragActive = false;
            this.startEdit(r, c);
          }
        });
        cellEl.addEventListener("contextmenu", (e) => { e.preventDefault(); this.showContextMenu(e, "cell"); });
        layer.appendChild(cellEl);
        this.dataCellEls.set(this.cellKey(r, c), { r, c, node: cellEl, sig: this.computeInputSig(r, c), tri });
  }

  /** Complete paint spec for one real-position cell — the exact class string
   *  and style dict appendDataCell emits (position/geometry included), so a
   *  hole→real in-place update needs no second path. Covers the landed-cell
   *  and sparse-hole branches; placeholder rows/cols never reach it (they are
   *  never registered). Side-effect-free: missCellWarned stays in
   *  appendDataCell, and paintScratch fields are copied out, never aliased. */
  private cellSpec(r: number, c: number): { cls: string; styles: Record<string, any>; text: string; title: string; markHard: boolean; isReal: boolean } {
    const cellR = this.cellRowMap[r];
    const cellC = this.cellColMap[c];
    const x = this.colOffsets[c] ?? 0;
    const y = r * METRICS.rowH;
    const isSel = this.isCellSelected(r, c);
    const v = this.store.viewOf(this.gid);
    const cell = cellR >= 0 && cellC >= 0 ? this.dtoAt(v, cellR, cellC) : undefined;
    if (!cell) {
      // Sparse-fill hole — selectable like a real cell, so a selected hole
      // paints the same selected class + selBg/selFg a rebuild would show.
      // plan-34 B1 (r5-F6): a hole whose data row is outside the fill run's
      // coverage set is UNFETCHED — pending, not in-flight (no request has
      // gone out for it). The pending tint is the coverage-derived dimmed
      // hint; a demand fill lands the cells and clears it in place on the
      // band's notify("cells") dirty-row repaint.
      // plan-39 r27/F1: the band-chunked store mounts EMPTY — a slot on a
      // cube still mid-hydration-storm gets the synthesized pending state
      // (the … glyph + wash a pending DTO would show) so the grid reads
      // "computing" before the first fill lands.
      const cubePend = !!v && this.cubePending(v);
      const pending = cubePend || this.store.isDataRowUnfetched(v?.viewId ?? "", cellR);
      const baseCls = cubePend ? "ml-cell pending" : pending ? "ml-cell empty pending" : "ml-cell empty";
      return {
        cls: isSel ? baseCls + " selected" : baseCls,
        styles: {
          position: "absolute", left: x + "px", top: y + "px",
          width: this.colW(c) + "px", height: METRICS.rowH + "px",
          borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
          background: isSel ? COLORS.selBg : pending ? "var(--ml-pending-bg)" : COLORS.cellBg,
          color: isSel ? COLORS.selFg : cubePend ? "var(--text-muted)" : COLORS.cellFg,
        },
        text: cubePend ? "…" : "", title: "", markHard: false, isReal: false,
      };
    }
    // plan-39 r5/F3 belt-and-braces: raw tagged maps can reach the grid on
    // the VsCode path (_type set, kind absent) — and a mistranslating
    // session can leave kind:"empty" on a pending cell. Pending wins over
    // both; the session layer's own fix is additive-first-position.
    const kind = (cell as any)._type === "pending" ? "pending" : (cell.kind || "empty");
    // plan-25 D4: paint-visible channels resolve through the decorator
    // registry (xfId → FormatTable, legacy string props as fallback).
    const paint = paintCell(cell, this.paintCtx(), this.paintScratch);
    // A pending cell carries no value — the faint … glyph is the "computing"
    // hint (a-12: never colour alone; the cell stays selectable/editable).
    const disp = kind === "pending" ? "…" : (paint.text ?? "");
    const markHard = this.store.state.options.markHardvalues && cell.explain?.source === "override";
    const ruleMark = this.cellMarks?.[cellR * this.colTotalN + cellC];

    const cls = ["ml-cell", kind];
    if (isSel) cls.push("selected");
    if (kind === "error") cls.push("error");
    if (markHard) cls.push("hardnumber");
    if (ruleMark && ruleMark !== "out") cls.push(`rule-${ruleMark}`);
    if (cell.provisional) cls.push("provisional");

    return {
      cls: cls.join(" "),
      styles: {
        position: "absolute", left: x + "px", top: y + "px",
        width: this.colW(c) + "px", height: METRICS.rowH + "px",
        borderRight: `1px solid ${COLORS.gridline}`, borderBottom: `1px solid ${COLORS.gridline}`,
        display: "flex", alignItems: "center", padding: "0 4px", fontSize: "11px",
        // Accounting alignment: the formatter pads non-negatives with a
        // trailing space standing in for ")", which HTML collapses — replace
        // it with real ")"-wide padding so digits line up with negatives.
        paddingRight: (4 + (kind === "number" && disp.endsWith(" ") ? parenPadPx() : 0)) + "px",
        // Engine '@'-channel paint takes precedence over the hardcoded-cell
        // style (same order as lib_gui_elements/matrix_grid.py: engine_fill > fmt).
        // plan-34 D: the provisional wash is the quiet "refreshing" hint —
        // below paint.background/markHard (a stored hardnumber stays yellow),
        // below selection, above plain cellBg, and distinct from the grey
        // unfetched wash (these ARE values — last-known, possibly stale).
        // plan-39 E5: pending rides the same --ml-pending-bg wash as an
        // unfetched hole (both mean "no value here yet") — the … glyph
        // carries the "computing" distinction.
        background: isSel ? COLORS.selBg : (paint.background ?? (kind === "pending" ? "var(--ml-pending-bg)" : markHard ? COLORS.hardnumberBg : cell.provisional ? "var(--ml-provisional-bg)" : COLORS.cellBg)),
        color: isSel ? COLORS.selFg : (paint.color ?? (kind === "error" ? COLORS.error : kind === "pending" ? "var(--text-muted)" : COLORS.cellFg)),
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", cursor: "pointer",
        justifyContent: kind === "text" || kind === "error" ? "flex-start" : "flex-end",
      },
      text: disp,
      title: cell.provisional ? `${this.cellTitle(cell)}\nlast saved value — refreshing…`
        : kind === "pending" ? `${this.cellTitle(cell)}\npending — the engine is still computing this cell`
        : this.cellTitle(cell),
      markHard,
      isReal: true,
    };
  }

  /** Input tuple a node's paint was computed from — updateDataCells compares
   *  element-wise and recomputes the spec only on a mismatch (~15 compares
   *  per node vs a full paintCell+format per cell per scan).
   *  The sig tuple must cover every field any registered painter reads — a
   *  painter reading a field not in the tuple repaints stale. */
  private computeInputSig(r: number, c: number): unknown[] {
    const cellR = this.cellRowMap[r], cellC = this.cellColMap[c];
    const v = this.store.viewOf(this.gid);
    const cell = cellR >= 0 && cellC >= 0 ? this.dtoAt(v, cellR, cellC) : undefined;
    const sig: unknown[] = [
      cell, cell?.display_value, cell?.xfId, cell?.kind, cell?.value, cell?.explain,
      // plan-39: _type carries the pending state on raw tagged maps; the
      // synthesized-cube flag flips a hole's paint when the storm drains.
      (cell as any)?._type, !!v && this.cubePending(v),
      this.isCellSelected(r, c),
      this.cellMarks?.[cellR * this.colTotalN + cellC],
      this.store.formatTable.saturated,
    ];
    // The six @-channel string fields — under table.saturated mergeChannels
    // writes them directly without xfId (and without display_value when no
    // format channel changed), so they must each be in the tuple.
    for (const ch of GRID_PAINT_CHANNELS) sig.push(cell?.[ch as keyof CellDTO]);
    return sig;
  }

  /** notify("cells") in-place repaint: only the mounted store's band slots
   *  mutated — structure (axes), format table, view identity unchanged; any
   *  swap falls back to a full refresh. Never bumps dataLayerGen — the rAF
   *  backfill keeps running and reads newly-landed values on its own. Fully
   *  synchronous: it runs inside notify()'s listener loop, an await would
   *  let the next notify observe half-applied state. */
  private updateDataCells() {
    const v = this.store.viewOf(this.gid);
    if (!v || !v.cells ||
        this.renderedFor !== v.cells ||
        this.renderedTable !== this.store.formatTable ||
        this.rowAxisRaw !== (v.rowAxis ?? (v as any).rowKeys) || this.colAxisRaw !== (v.colAxis ?? (v as any).colKeys) ||
        !this.selDataLayer || !this.selDataLayer.isConnected ||
        (this.dataCellEls.size === 0 && this.cellStoreSize(this.cells) > 0)) {
      this.refresh();
      return;
    }
    // Belt: selection feeds cellSpec — resync like updateSelectionPaint in
    // case a caller changed it without a "selection" notify.
    this.selRow = v.selectedRow;
    this.selCol = v.selectedCol;
    this.selMode = v.selMode;
    this.selIndices = v.selIndices;
    this.anchorRow = v.anchorRow;
    this.anchorCol = v.anchorCol;

    // Band-fill hint: scope the sig scan to the cells-rows the fill just
    // mutated — a full-view scan per band dominated the inter-band gap on
    // wide grids. Consumed here; absent = rescan all.
    const dirty = v.cellsDirtyRows;
    v.cellsDirtyRows = null;
    // Cells in the live viewport repaint synchronously; off-viewport
    // changes queue into pendingCellPaints — the rAF flush paints them
    // across frames (overlapping the next band's engine RPC) and re-arms
    // on scroll, so scrolled-to cells are correct within a frame.
    const [vr0, vr1, vc0, vc1] = this.visibleCellRange();
    let failed = 0;
    for (const entry of this.dataCellEls.values()) {
      if (dirty) {
        const cr = this.cellRowMap[entry.r];
        if (cr < dirty.lo || cr >= dirty.hi) continue;
      }
      try {
        const sig = this.computeInputSig(entry.r, entry.c);
        let same = sig.length === entry.sig.length;
        if (same) for (let i = 0; i < sig.length; i++) if (sig[i] !== entry.sig[i]) { same = false; break; }
        if (same) continue;
        entry.sig = sig;
        if (entry.r >= vr0 && entry.r <= vr1 && entry.c >= vc0 && entry.c <= vc1) {
          this.paintDataCell(entry);
        } else {
          this.pendingCellPaints.add(entry);
        }
      } catch (e) {
        // One corrupt DTO must not abort the scan mid-way and starve the
        // remaining nodes — count and report once. Queued so the flush
        // gets one retry (sig may already be updated — DOM lags).
        this.pendingCellPaints.add(entry);
        failed++;
      }
    }
    if (failed) console.debug(`[updateDataCells] ${failed} cell(s) failed to repaint`);
    this.armPendingPaintFlush();
  }

  /** DOM write for one registered cell — the shared body of the
   *  updateDataCells visible pass and the pending-paint rAF flush. */
  private paintDataCell(entry: { r: number; c: number; node: HTMLElement; sig: unknown[]; tri: HTMLElement | null }) {
    const spec = this.cellSpec(entry.r, entry.c);
    const node = entry.node;
    node.className = spec.cls;
    // Clear-then-assign — props absent from the new dict (cursor/flex/
    // justifyContent on real→hole) must not linger.
    node.style.cssText = "";
    Object.assign(node.style, spec.styles);
    node.textContent = spec.text;
    node.title = spec.title;
    if (entry.tri && !spec.markHard) { entry.tri.remove(); entry.tri = null; }
    else if (!entry.tri && spec.markHard) {
      entry.tri = el("div", { style: {
        position: "absolute", top: "0", right: "0", width: "0", height: "0",
        borderTop: `6px solid ${COLORS.hardnumberTri}`,
        borderLeft: "6px solid transparent",
      } }, []) as HTMLElement;
      node.appendChild(entry.tri);
    }
  }

  /** Changed cells whose DOM write was deferred because they're outside
   *  the viewport. entry.sig is already current — membership means the
   *  node's paint lags it. */
  private pendingCellPaints = new Set<{ r: number; c: number; node: HTMLElement; sig: unknown[]; tri: HTMLElement | null }>();
  private pendingPaintArmed = false;
  /** plan-34 B1: rAF gate on the scroll→demand-fill store callback — scroll
   *  events fire at display rate, one viewport report per frame is enough. */
  private demandScrollArmed = false;
  /** plan-34 B2: (scrollTop, timestamp) ring buffer recorded here at the
   *  scroll seam — the trajectory model's raw material. Reports carry the
   *  derived velocity so the store never re-derives it. */
  private scrollSamples: { top: number; t: number }[] = [];

  /** One viewport report: offsets + client size + trajectory signal.
   *  `jump` = the last sample's delta exceeded SCROLL_JUMP_SCREENS
   *  screenfuls (scrollbar drag, PageUp/Down, Ctrl+Arrow, scrollToActiveCell
   *  callers) → the model flushes and the store cancels now-wrong-direction
   *  prefetch; `vel` = displacement across the sample window in px/ms (+down),
   *  robust against a single jittered event. */
  private scrollSample(scroll: HTMLElement): { top: number; left: number; clientHeight: number; vel: number; jump: boolean } {
    const top = scroll.scrollTop;
    const t = performance.now();
    const last = this.scrollSamples[this.scrollSamples.length - 1];
    const jump = !!last && Math.abs(top - last.top) > SCROLL_JUMP_SCREENS * (scroll.clientHeight || 1);
    if (jump) this.scrollSamples.length = 0;
    this.scrollSamples.push({ top, t });
    if (this.scrollSamples.length > SCROLL_SAMPLE_MAX) this.scrollSamples.shift();
    const s = this.scrollSamples;
    const span = s.length >= 2 ? t - s[0].t : 0;
    return {
      top, left: scroll.scrollLeft, clientHeight: scroll.clientHeight,
      vel: span > 0 ? (top - s[0].top) / span : 0, jump,
    };
  }

  private armPendingPaintFlush() {
    if (this.pendingPaintArmed || this.pendingCellPaints.size === 0) return;
    this.pendingPaintArmed = true;
    requestAnimationFrame(() => {
      this.pendingPaintArmed = false;
      this.flushPendingCellPaints();
    });
  }

  // ---- plan-39 E8.5: header virtualization backfill ----
  private queueHeader(axis: "row" | "col", i: number) {
    const k = `${axis}:${i}`;
    if (this.headerQueued.has(k)) return;
    this.headerQueued.add(k);
    this.headerQueue.push({ axis, i });
  }
  private armHeaderFlush() {
    if (this.headerFlushArmed || !this.headerQueue.length) return;
    this.headerFlushArmed = true;
    requestAnimationFrame(() => this.flushHeaderQueue());
  }
  /** rAF pass over queued headers — viewport-intersecting entries first
   *  (a scroll must never leave a blank header strip while the backfill
   *  trails), then off-window headers under a small frame budget. */
  private flushHeaderQueue() {
    this.headerFlushArmed = false;
    if (!this.headerQueue.length) return;
    const [vr0, vr1, vc0, vc1] = this.visibleCellRange();
    const rest: { axis: "row" | "col"; i: number }[] = [];
    for (const q of this.headerQueue) {
      const inView = q.axis === "row" ? (q.i >= vr0 && q.i <= vr1) : (q.i >= vc0 && q.i <= vc1);
      if (inView) this.paintQueuedHeader(q.axis, q.i); else rest.push(q);
    }
    let budget = 400;
    while (budget-- > 0 && rest.length) {
      const q = rest.shift()!;
      this.paintQueuedHeader(q.axis, q.i);
    }
    this.headerQueue = rest;
    if (this.headerQueue.length) this.armHeaderFlush();
  }
  private paintQueuedHeader(axis: "row" | "col", i: number) {
    const layer = axis === "row" ? this.headerRowLayer : this.headerColLayer;
    if (!layer || !layer.isConnected) return;
    if (axis === "row") {
      if (this.isOutline()) this.appendRowOutlineLabel(layer, i, this.rowHeaderWTotal());
      else {
        const xLeaf = this.rowLevelOffsets[this.rowBandLevels] ?? this.rowBandLevels * METRICS.rowHeaderW;
        const leafIndent = Math.min(this.indentSumPx(this.rowBandLevels), Math.max(0, this.rowLevelW(this.rowBandLevels) - 28));
        this.appendRowLeafHeader(layer, i, xLeaf, leafIndent);
      }
    } else {
      this.appendColLeafHeader(layer, i, this.colBandLevels * METRICS.colHeaderH);
    }
  }

  /** rAF pass over deferred repaints: the viewport's pending cells first
   *  (always — a scroll must not leave stale paint), then off-screen
   *  cells within a small frame budget — the rest stay queued so the
   *  fill's main-thread cost stays off the band cadence. */
  private flushPendingCellPaints() {
    if (!this.selDataLayer || !this.selDataLayer.isConnected) {
      this.pendingCellPaints.clear();
      return;
    }
    const [vr0, vr1, vc0, vc1] = this.visibleCellRange();
    let failed = 0;
    for (const entry of this.pendingCellPaints) {
      if (entry.r < vr0 || entry.r > vr1 || entry.c < vc0 || entry.c > vc1) continue;
      // A throwing cell drops out of the queue — retrying it every frame
      // would burn the rAF loop on one corrupt DTO.
      try { this.paintDataCell(entry); } catch { failed++; }
      this.pendingCellPaints.delete(entry);
    }
    const deadline = performance.now() + 4;
    for (const entry of this.pendingCellPaints) {
      if (performance.now() > deadline) break;
      try { this.paintDataCell(entry); } catch { failed++; }
      this.pendingCellPaints.delete(entry);
    }
    if (failed) console.debug(`[flushPendingCellPaints] ${failed} cell(s) failed to repaint`);
    if (this.pendingCellPaints.size) this.armPendingPaintFlush();
  }

  private visibleCellRange(): [number, number, number, number] {
    const rows = this.rows.length, cols = this.cols.length;
    if (!rows || !cols) return [0, -1, 0, -1];
    // The grid DOM is being rebuilt — the *previous* scroll element still
    // carries the live scroll offsets and viewport size.
    const scroll = this.root.querySelector(".ml-grid-scroll") as HTMLElement | null;
    const rowH = METRICS.rowH;
    let top = 0, left = 0, h = 40 * rowH, w = 1600;
    if (scroll) {
      const rect = scroll.getBoundingClientRect();
      top = scroll.scrollTop; left = scroll.scrollLeft;
      if (rect.height > 0) h = rect.height;
      if (rect.width > 0) w = rect.width;
    }
    const PAD = 4;
    const r0 = Math.max(0, Math.floor(top / rowH) - PAD);
    const r1 = Math.min(rows - 1, Math.ceil((top + h) / rowH) + PAD);
    const offs = this.colOffsets;
    let c0 = 0, c1 = cols - 1;
    while (c0 < cols - 1 && (offs[c0 + 1] ?? Infinity) <= left) c0++;
    c0 = Math.max(0, c0 - PAD);
    while (c1 > c0 && (offs[c1] ?? Infinity) > left + w) c1--;
    c1 = Math.min(cols - 1, c1 + PAD);
    return [r0, r1, c0, c1];
  }

  private updateViewport(canvas: HTMLElement) {
    // Could implement virtual scrolling here for large grids
  }

  private cellTitle(cell: CellDTO | undefined): string {
    if (!cell) return "";
    const parts = [`addr: ${cell.addr.join("|")}`, `kind: ${cell.kind}`, `source: ${cell.explain?.source || "empty"}`];
    if (cell.explain?.rule_body) parts.push(`rule: ${cell.explain.rule_body}`);
    if (cell.explain?.error) parts.push(`error: ${cell.explain.error}`);
    const es = cell.explain?.error_source;
    if (es) {
      parts.push(es.component_name
        ? `cause: ${es.component_kind || "object"} "${es.component_name}" ${es.detail || "unavailable"}`
        : `cause: dead reference "${es.ref_text || "?"}"`);
    }
    return parts.join("\n");
  }

  // ---- Selection ----
  private cellKey(r: number, c: number): string { return `${r},${c}`; }
  /** Selection-only repaint: flip .selected styling on the elements that
   *  changed and move the current-cell indicator — no DOM rebuild. Runs on
   *  notify("selection") instead of refresh(); a click repaints ~2 nodes
   *  instead of recreating the whole grid (~500ms on large views). */
  /** "problems" notify → toggle tab badges only — the tabbar builds inside
   *  refresh(), so a soft reason alone would never repaint them, but a full
   *  refresh on every poll is a churn storm. */
  private syncProblemBadges() {
    for (const t of this.root.querySelectorAll<HTMLElement>(".tab[data-view-id]")) {
      t.classList.toggle("has-problems", !!this.store.problemsForView(t.dataset.viewId!));
    }
  }

  private updateSelectionPaint() {
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    // Rule-mark latch: a cell gesture suppresses coverage marks without a
    // rebuild — the CSS gate hides the ::before overlays instantly.
    this.root.classList.toggle("cell-active",
      this.store.group(this.effGid())?.ruleMarkSource === "cell");
    this.selRow = v.selectedRow;
    this.selCol = v.selectedCol;
    this.selMode = v.selMode;
    this.selIndices = v.selIndices;
    this.anchorRow = v.anchorRow;
    this.anchorCol = v.anchorCol;

    for (const { r, c, node } of this.dataCellEls.values()) {
      const want = this.isCellSelected(r, c);
      if (node.classList.contains("selected") === want) continue;
      node.classList.toggle("selected", want);
      if (want) {
        node.style.background = COLORS.selBg;
        node.style.color = COLORS.selFg;
      } else {
        const spec = this.cellSpec(r, c);
        node.className = spec.cls;
        node.style.background = spec.styles.background;
        node.style.color = spec.styles.color;
      }
    }
    for (const [r, node] of this.selPaintRowHeaders) {
      const want = this.isRowSelected(r);
      if (node.classList.contains("selected") === want) continue;
      node.classList.toggle("selected", want);
      node.style.background = want ? COLORS.selBg : COLORS.headerBg;
      node.style.color = want ? COLORS.selFg : COLORS.headerFg;
    }
    if (v.revealCell) { v.revealCell = false; this.scrollToSelection(); }
    for (const [c, node] of this.selPaintColHeaders) {
      const want = this.isColSelected(c);
      if (node.classList.contains("selected") === want) continue;
      node.classList.toggle("selected", want);
      node.style.background = want ? COLORS.selBg : COLORS.headerBg;
      node.style.color = want ? COLORS.selFg : COLORS.headerFg;
    }

    // Current-cell indicator: same geometry as renderDataCells, moved or
    // created/removed in place.
    const wantInd = this.selMode === "cell" && this.selRow >= 0 && this.selCol >= 0 && !!this.selDataLayer;
    if (this.selIndicatorEl && !wantInd) { this.selIndicatorEl.remove(); this.selIndicatorEl = null; }
    if (wantInd && this.selDataLayer) {
      if (!this.selIndicatorEl) {
        this.selIndicatorEl = el("div", { style: {
          position: "absolute", border: `2px solid ${COLORS.currentCell}`,
          pointerEvents: "none", zIndex: "1",
        } }, []) as HTMLElement;
        this.selDataLayer.appendChild(this.selIndicatorEl);
      }
      const x = this.colOffsets[this.selCol] ?? 0;
      this.selIndicatorEl.style.left = (x - 1) + "px";
      this.selIndicatorEl.style.top = (this.selRow * METRICS.rowH - 1) + "px";
      this.selIndicatorEl.style.width = (this.colW(this.selCol) + 1) + "px";
      this.selIndicatorEl.style.height = (METRICS.rowH + 1) + "px";
    }
  }

  private isCellSelected(r: number, c: number): boolean {
    if (this.selMode === "all") return true;
    if (this.selMode === "row") return (this.selIndices as Set<number>).has(r);
    if (this.selMode === "col") return (this.selIndices as Set<number>).has(c);
    if ((this.selIndices as Set<string>).size > 0) return (this.selIndices as Set<string>).has(this.cellKey(r, c));
    return r === this.selRow && c === this.selCol;
  }
  private isRowSelected(r: number): boolean {
    if (this.selMode === "all") return true;
    if (this.selMode === "row") return (this.selIndices as Set<number>).has(r);
    return r === this.selRow;
  }
  private isColSelected(c: number): boolean {
    if (this.selMode === "all") return true;
    if (this.selMode === "col") return (this.selIndices as Set<number>).has(c);
    return c === this.selCol;
  }

  private selectCell(r: number, c: number, shift: boolean, ctrl: boolean) {
    if (shift) {
      const r0 = Math.min(this.anchorRow, r), r1 = Math.max(this.anchorRow, r);
      const c0 = Math.min(this.anchorCol, c), c1 = Math.max(this.anchorCol, c);
      const idx = new Set<string>();
      for (let ri = r0; ri <= r1; ri++) for (let ci = c0; ci <= c1; ci++) idx.add(this.cellKey(ri, ci));
      this.setSelectionFull(r, c, "cell", idx);
    } else if (ctrl) {
      // Native: ctrl+click adds the clicked cell; also ensure prior active cell is in selection
      const idx = this.selMode === "cell" ? new Set(this.selIndices as Set<string>) : new Set<string>();
      idx.add(this.cellKey(r, c));
      if (0 <= this.selRow && 0 <= this.selCol) idx.add(this.cellKey(this.selRow, this.selCol));
      this.setSelectionFull(r, c, "cell", idx);
    } else {
      this.setSelectionFull(r, c, "cell", new Set<string>(), r, c);
    }
  }

  // Drag-select: extend rectangular range from anchor to current cell (native mouseMoveEvent)
  private dragSelectCell(r: number, c: number, ctrl: boolean) {
    const r0 = Math.min(this.anchorRow, r), r1 = Math.max(this.anchorRow, r);
    const c0 = Math.min(this.anchorCol, c), c1 = Math.max(this.anchorCol, c);
    const idx = ctrl && this.selMode === "cell" ? new Set(this.selIndices as Set<string>) : new Set<string>();
    for (let ri = r0; ri <= r1; ri++) for (let ci = c0; ci <= c1; ci++) idx.add(this.cellKey(ri, ci));
    // Preserve the original anchor — do NOT let setSelectionFull reset it to (r, c)
    this.setSelectionFull(r, c, "cell", idx, this.anchorRow, this.anchorCol);
  }

  private selectRow(r: number, shift: boolean, ctrl: boolean) {
    if (shift && this.selMode === "row") {
      // Native: extend from current selection bounds to clicked row
      const cur = [...(this.selIndices as Set<number>)];
      const r0 = cur.length ? Math.min(Math.min(...cur), r) : Math.min(this.anchorRow, r);
      const r1 = cur.length ? Math.max(Math.max(...cur), r) : Math.max(this.anchorRow, r);
      const idx = new Set<number>();
      for (let ri = r0; ri <= r1; ri++) idx.add(ri);
      this.setSelectionFull(r, this.selCol, "row", idx);
    } else if (ctrl) {
      if (this.selMode === "col") {
        // Cross-mode: convert col selection to cell selection at intersection with this row
        const idx = new Set<string>();
        for (const c of this.selIndices as Set<number>) idx.add(this.cellKey(r, c));
        this.setSelectionFull(r, 0, "cell", idx);
      } else if (this.selMode === "cell") {
        // Add all cells in this row to existing cell selection
        const idx = new Set(this.selIndices as Set<string>);
        for (let c = 0; c < this.cols.length; c++) if (this.cols[c].is_leaf) idx.add(this.cellKey(r, c));
        this.setSelectionFull(r, 0, "cell", idx);
      } else {
        // Same mode: toggle this row
        const idx = new Set(this.selIndices as Set<number>);
        if (idx.has(r)) idx.delete(r); else idx.add(r);
        this.setSelectionFull(r, this.selCol, "row", idx);
      }
    } else {
      // Native: if clicking on already-selected row in multi-selection, preserve for drag
      if (this.selMode === "row" && (this.selIndices as Set<number>).has(r) && (this.selIndices as Set<number>).size > 1) {
        this.setSelectionFull(r, this.selCol, "row", this.selIndices, this.anchorRow, this.anchorCol);
      } else {
        this.setSelectionFull(r, this.selCol, "row", new Set<number>([r]), r, this.selCol);
      }
    }
  }

  private selectCol(c: number, shift: boolean, ctrl: boolean) {
    if (shift && this.selMode === "col") {
      const cur = [...(this.selIndices as Set<number>)];
      const c0 = cur.length ? Math.min(Math.min(...cur), c) : Math.min(this.anchorCol, c);
      const c1 = cur.length ? Math.max(Math.max(...cur), c) : Math.max(this.anchorCol, c);
      const idx = new Set<number>();
      for (let ci = c0; ci <= c1; ci++) idx.add(ci);
      this.setSelectionFull(this.selRow, c, "col", idx);
    } else if (ctrl) {
      if (this.selMode === "row") {
        // Cross-mode: convert row selection to cell selection at intersection with this col
        const idx = new Set<string>();
        for (const r of this.selIndices as Set<number>) idx.add(this.cellKey(r, c));
        this.setSelectionFull(0, c, "cell", idx);
      } else if (this.selMode === "cell") {
        // Add all cells in this col to existing cell selection
        const idx = new Set(this.selIndices as Set<string>);
        for (let r = 0; r < this.rows.length; r++) if (this.rows[r].is_leaf) idx.add(this.cellKey(r, c));
        this.setSelectionFull(0, c, "cell", idx);
      } else {
        // Same mode: toggle this col
        const idx = new Set(this.selIndices as Set<number>);
        if (idx.has(c)) idx.delete(c); else idx.add(c);
        this.setSelectionFull(this.selRow, c, "col", idx);
      }
    } else {
      // Native: if clicking on already-selected col in multi-selection, preserve for drag
      if (this.selMode === "col" && (this.selIndices as Set<number>).has(c) && (this.selIndices as Set<number>).size > 1) {
        this.setSelectionFull(this.selRow, c, "col", this.selIndices, this.anchorRow, this.anchorCol);
      } else {
        this.setSelectionFull(this.selRow, c, "col", new Set<number>([c]), this.selRow, c);
      }
    }
  }

  private selectGroup(axis: "row" | "col", start: number, end: number, path: number[], ctrl = false) {
    // Include label rows (GG4): they paint selected with their block. All
    // selIndices→item collectors filter is_leaf (MM1); cell-space consumers
    // resolve them to cellRowMap -1 (i-review 32).
    const groupIndices = new Set<number>();
    for (let i = start; i <= end; i++) groupIndices.add(i);
    if (axis === "row") {
      if (ctrl && this.selMode === "row") {
        const idx = new Set(this.selIndices as Set<number>);
        let allIn = true;
        for (const gi of groupIndices) if (!idx.has(gi)) { allIn = false; break; }
        if (allIn) for (const gi of groupIndices) idx.delete(gi);
        else for (const gi of groupIndices) idx.add(gi);
        this.setSelectionFull(start, this.selCol, "row", idx);
      } else {
        this.setSelectionFull(start, this.selCol, "row", groupIndices, start, this.selCol);
      }
    } else {
      if (ctrl && this.selMode === "col") {
        const idx = new Set(this.selIndices as Set<number>);
        let allIn = true;
        for (const gi of groupIndices) if (!idx.has(gi)) { allIn = false; break; }
        if (allIn) for (const gi of groupIndices) idx.delete(gi);
        else for (const gi of groupIndices) idx.add(gi);
        this.setSelectionFull(this.selRow, start, "col", idx);
      } else {
        this.setSelectionFull(this.selRow, start, "col", groupIndices, this.selRow, start);
      }
    }
  }

  private selectAll() {
    this.setSelectionFull(0, 0, "all", new Set());
  }

  private setSelectionFull(row: number, col: number, mode: SelMode, indices: Set<any>, anchorRow?: number, anchorCol?: number) {
    // Selection paint is surgical via notify("selection") → updateSelectionPaint
    // — no rerenderGrid rebuild here.
    this.store.setSelectionFull(row, col, mode, indices, anchorRow ?? row, anchorCol ?? col, this.gid);
  }

  private rerenderGrid() {
    const mount = this.gridMount;
    if (!mount) return;
    // The scroll element is rebuilt on every render — carry scroll position
    // over so an unrequested jump back to the top-left never happens.
    const oldScroll = mount.querySelector(".ml-grid-scroll") as HTMLElement | null;
    const sl = oldScroll?.scrollLeft ?? 0, stp = oldScroll?.scrollTop ?? 0;
    clear(mount);
    const v = this.store.viewOf(this.gid);
    if (!v || !v.cells) return;
    this.buildGrid(v);
    this.renderGrid(mount);
    const ns = mount.querySelector(".ml-grid-scroll") as HTMLElement | null;
    if (ns) { const p = this.store.takePendingScroll(v?.viewId); ns.scrollLeft = p?.left ?? sl; ns.scrollTop = p?.top ?? stp; }
  }

  // ---- Collapse/Expand ----
  private toggleCollapse(axis: "row" | "col", pathKey: string) {
    const set = axis === "row" ? this.rowCollapsed : this.colCollapsed;
    if (set.has(pathKey)) set.delete(pathKey); else set.add(pathKey);
    this.rerenderGrid();
  }

  // ---- Drag-and-drop helpers ----
  private dropIsAfter(idx: number, e: DragEvent): boolean {
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    return (e.clientY - rect.top) > rect.height / 2;
  }

  private dropIsAfterCol(idx: number, e: DragEvent): boolean {
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    return (e.clientX - rect.left) > rect.width / 2;
  }

  private showRowDropIndicator(idx: number, e: DragEvent) {
    this.clearDropIndicator();
    const after = this.dropIsAfter(idx, e);
    const y = (after ? (idx + 1) : idx) * METRICS.rowH;
    const layer = this.gridMount?.querySelector(".ml-row-headers") as HTMLElement;
    if (!layer) return;
    const ind = el("div", { class: "ml-drop-indicator", style: {
      position: "absolute", left: "0px", top: (y - 1) + "px",
      width: "100%", height: "2px", background: "#2a76d2",
      zIndex: "20", pointerEvents: "none",
    } }, []) as HTMLElement;
    layer.appendChild(ind);
    this.dropIndicator = ind;
  }

  private showColDropIndicator(idx: number, e: DragEvent) {
    this.clearDropIndicator();
    const after = this.dropIsAfterCol(idx, e);
    const x = this.colOffsets[after ? (idx + 1) : idx] ?? 0;
    const layer = this.gridMount?.querySelector(".ml-col-headers") as HTMLElement;
    if (!layer) return;
    const ind = el("div", { class: "ml-drop-indicator", style: {
      position: "absolute", left: (x - 1) + "px", top: "0px",
      width: "2px", height: "100%", background: "#2a76d2",
      zIndex: "20", pointerEvents: "none",
    } }, []) as HTMLElement;
    layer.appendChild(ind);
    this.dropIndicator = ind;
  }

  private clearDropIndicator() {
    if (this.dropIndicator) { this.dropIndicator.remove(); this.dropIndicator = null; }
  }

  private clearDropHighlight() {
    if (this.dropHighlight) { this.dropHighlight.remove(); this.dropHighlight = null; }
  }

  // ---- Drop zone classification (mirrors native group_drag.py) ----

  private rowBandDropZone(band: Band, e: DragEvent): DropZone {
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const relY = (e.clientY - rect.top) / rect.height;
    if (band.is_group && band.path) {
      // Group band: top 25% = before, middle 50% = into, bottom 25% = after
      if (relY < 0.25) return { mode: "before", groupPath: band.path, dim: band.dim };
      if (relY > 0.75) return { mode: "after", groupPath: band.path, dim: band.dim };
      return { mode: "into", groupPath: band.path, dim: band.dim };
    }
    // Non-group band (stacked dim placeholder): top half = before first row, bottom half = after last row
    return { mode: "reorder", index: relY < 0.5 ? band.start : band.end, after: relY >= 0.5, dim: band.dim };
  }

  /** Outline label-row drop zone — whole-row (JJ2): group label row → into;
   *  stacked item label row → insert-before the block's first leaf. */
  private outlineLabelDropZone(band: Band): DropZone {
    if (band.is_group && band.path) return { mode: "into", groupPath: band.path, dim: band.dim };
    let i = band.start + 1;
    while (i <= band.end && !this.rows[i]?.is_leaf) i++;
    // -1 fails closed: executeDrop's dstEntry lookup yields undefined → bail
    return { mode: "reorder", index: i <= band.end ? i : -1, after: false, dim: band.dim };
  }

  private showOutlineLabelDropZone(rowIdx: number, band: Band) {
    const zone = this.outlineLabelDropZone(band);
    this.clearDropIndicator();
    this.clearDropHighlight();
    const layer = this.gridMount?.querySelector(".ml-row-headers") as HTMLElement;
    if (!layer) return;
    if (zone.mode === "into") {
      const hl = el("div", { class: "ml-drop-highlight", style: {
        position: "absolute", left: "0px", top: (rowIdx * METRICS.rowH) + "px",
        width: this.rowHeaderWTotal() + "px", height: METRICS.rowH + "px",
        background: "rgba(42,118,210,0.15)", outline: "2px solid rgba(42,118,210,0.5)",
        zIndex: "19", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(hl);
      this.dropHighlight = hl;
    } else {
      const ind = el("div", { class: "ml-drop-indicator", style: {
        position: "absolute", left: "0px", top: (rowIdx * METRICS.rowH - 1) + "px",
        width: "100%", height: "2px", background: "#2a76d2",
        zIndex: "19", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(ind);
      this.dropIndicator = ind;
    }
  }

  private colBandDropZone(band: Band, e: DragEvent): DropZone {
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    if (band.is_group && band.path) {
      // Group band: left 25% = before, middle 50% = into, right 25% = after
      if (relX < 0.25) return { mode: "before", groupPath: band.path, dim: band.dim };
      if (relX > 0.75) return { mode: "after", groupPath: band.path, dim: band.dim };
      return { mode: "into", groupPath: band.path, dim: band.dim };
    }
    // Non-group band
    return { mode: "reorder", index: relX < 0.5 ? band.start : band.end, after: relX >= 0.5, dim: band.dim };
  }

  private showRowBandDropZone(band: Band, e: DragEvent) {
    const zone = this.rowBandDropZone(band, e);
    this.clearDropIndicator();
    this.clearDropHighlight();
    const layer = this.gridMount?.querySelector(".ml-row-headers") as HTMLElement;
    if (!layer) return;
    if (zone.mode === "into" && band.is_group) {
      // Highlight the band for "into" drop
      const y = band.start * METRICS.rowH;
      const h = (band.end - band.start + 1) * METRICS.rowH;
      const x = this.rowLevelOffsets[band.level] ?? 0;
      const hl = el("div", { class: "ml-drop-highlight", style: {
        position: "absolute", left: x + "px", top: y + "px",
        width: this.rowLevelW(band.level) + "px", height: h + "px",
        background: "rgba(42,118,210,0.15)", outline: "2px solid rgba(42,118,210,0.5)",
        zIndex: "19", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(hl);
      this.dropHighlight = hl;
    } else if (zone.mode === "before" && band.is_group) {
      const y = band.start * METRICS.rowH;
      const ind = el("div", { class: "ml-drop-indicator", style: {
        position: "absolute", left: "0px", top: (y - 1) + "px",
        width: "100%", height: "2px", background: "#2a76d2",
        zIndex: "20", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(ind);
      this.dropIndicator = ind;
    } else if (zone.mode === "after" && band.is_group) {
      const y = (band.end + 1) * METRICS.rowH;
      const ind = el("div", { class: "ml-drop-indicator", style: {
        position: "absolute", left: "0px", top: (y - 1) + "px",
        width: "100%", height: "2px", background: "#2a76d2",
        zIndex: "20", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(ind);
      this.dropIndicator = ind;
    } else {
      // reorder zone
      this.showRowDropIndicator((zone as any).index, e);
    }
  }

  private showColBandDropZone(band: Band, e: DragEvent) {
    const zone = this.colBandDropZone(band, e);
    this.clearDropIndicator();
    this.clearDropHighlight();
    const layer = this.gridMount?.querySelector(".ml-col-headers") as HTMLElement;
    if (!layer) return;
    if (zone.mode === "into" && band.is_group) {
      const x = this.colOffsets[band.start] ?? 0;
      const w = (this.colOffsets[band.end + 1] ?? x) - x;
      const y = band.level * METRICS.colHeaderH;
      const hl = el("div", { class: "ml-drop-highlight", style: {
        position: "absolute", left: x + "px", top: y + "px",
        width: w + "px", height: METRICS.colHeaderH + "px",
        background: "rgba(42,118,210,0.15)", outline: "2px solid rgba(42,118,210,0.5)",
        zIndex: "19", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(hl);
      this.dropHighlight = hl;
    } else if (zone.mode === "before" && band.is_group) {
      const x = this.colOffsets[band.start] ?? 0;
      const ind = el("div", { class: "ml-drop-indicator", style: {
        position: "absolute", left: (x - 1) + "px", top: "0px",
        width: "2px", height: "100%", background: "#2a76d2",
        zIndex: "20", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(ind);
      this.dropIndicator = ind;
    } else if (zone.mode === "after" && band.is_group) {
      const x = this.colOffsets[band.end + 1] ?? 0;
      const ind = el("div", { class: "ml-drop-indicator", style: {
        position: "absolute", left: (x - 1) + "px", top: "0px",
        width: "2px", height: "100%", background: "#2a76d2",
        zIndex: "20", pointerEvents: "none",
      } }, []) as HTMLElement;
      layer.appendChild(ind);
      this.dropIndicator = ind;
    } else {
      this.showColDropIndicator((zone as any).index, e);
    }
  }

  // ---- Outline helpers ----

  private dimOutlineFor(axis: "row" | "col", dimIdx = 0): any[] {
    const v = this.store.viewOf(this.gid);
    if (!v) return [];
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return [];
    const dim = this.store.dimCache.get(dimIds[Math.min(dimIdx, dimIds.length - 1)]);
    return dim?.outline || [];
  }

  // Leaf items live on the LAST dim of a stacked axis; group bands carry band.dim.
  private dimIdFor(axis: "row" | "col", dimIdx?: number): string | null {
    const v = this.store.viewOf(this.gid);
    if (!v) return null;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return null;
    return dimIds[dimIdx ?? dimIds.length - 1] || null;
  }

  private entriesFor(axis: "row" | "col"): AxisEntry[] {
    return axis === "row" ? this.rows : this.cols;
  }

  // Find the outline node that contains an item_id
  private findItemNodeId(outline: any[], itemId: string): { nodeId: string | null; parentPath: number[]; indexInParent: number } {
    const result = { nodeId: null as string | null, parentPath: [] as number[], indexInParent: -1 };
    const search = (nodes: any[], path: number[]) => {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.item_id === itemId) {
          result.nodeId = n.node_id || null;
          result.parentPath = [...path];
          result.indexInParent = i;
          return;
        }
        if (n.children) search(n.children, [...path, i]);
      }
    };
    search(outline, []);
    return result;
  }

  // Get all descendant node_ids of a group node
  private getDescendantNodeIds(node: any): Set<string> {
    const ids = new Set<string>();
    const collect = (n: any) => {
      if (n.node_id) ids.add(n.node_id);
      if (n.children) for (const c of n.children) collect(c);
    };
    if (node.children) for (const c of node.children) collect(c);
    return ids;
  }

  // Check if groupPath is inside (or is) another groupPath
  private isDescendantPath(ancestorPath: number[], descendantPath: number[]): boolean {
    if (descendantPath.length < ancestorPath.length) return false;
    for (let i = 0; i < ancestorPath.length; i++) {
      if (ancestorPath[i] !== descendantPath[i]) return false;
    }
    return true;
  }

  // Parent path of a node path (drop last element)
  private parentPath(path: number[]): number[] {
    return path.slice(0, -1);
  }

  // Materialize an ungraphed leaf item into the outline graph at its displayed
  // position. Ungraphed items render as a root-level tail after all graphed
  // leaves, so the node is placed at root anchored on the nearest display
  // neighbour's root-level ancestor (recursively materializing ungraphed
  // siblings so tail order is preserved). Returns the new node_id or null.
  private async materializeUngraphedItem(dimId: string, outline: any[], entries: AxisEntry[], index: number): Promise<string | null> {
    const dst = entries[index];
    if (!dst?.item_id) return null;
    const extract = (res: any): string | null => {
      const ids = Array.isArray(res) ? res : (res?.node_ids ?? res?.data ?? null);
      return Array.isArray(ids) ? (ids[0] ?? null) : null;
    };
    const rootAncestorOf = (e: AxisEntry): any | null => {
      if (!e.item_id) return null;
      const info = this.findItemNodeId(outline, e.item_id);
      if (!info.nodeId) return null;
      const leafPath = [...info.parentPath, info.indexInParent];
      return outline[leafPath[0]] ?? null;
    };
    for (let i = index - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e.item_id) continue;
      const root = rootAncestorOf(e);
      let anchorId = root?.node_id ?? null;
      if (!anchorId) anchorId = await this.materializeUngraphedItem(dimId, outline, entries, i);
      if (anchorId) {
        const res = await this.store.api.placeItemNodes(dimId, [dst.item_id], null, anchorId, "after");
        return extract(res);
      }
    }
    for (let i = index + 1; i < entries.length; i++) {
      const root = rootAncestorOf(entries[i]);
      if (root?.node_id) {
        const res = await this.store.api.placeItemNodes(dimId, [dst.item_id], null, root.node_id, "before");
        return extract(res);
      }
    }
    const res = await this.store.api.placeItemNodes(dimId, [dst.item_id], null, null, "last");
    return extract(res);
  }

  // ---- Drop execution ----

  private async executeDrop(axis: "row" | "col", zone: DropZone) {
    const p = this.dragPayload;
    if (!p) return;
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    const leafDim = Math.max(0, dimIds.length - 1);
    const zoneDim = ("dim" in zone && zone.dim !== undefined) ? zone.dim : leafDim;
    const payloadDim = p.groupDim ?? leafDim;
    // Cross-dim drops are invalid: a group only moves within its own dim, and
    // items (always on the last dim) can't join another dim's group.
    if (zoneDim !== payloadDim) { console.warn("[executeDrop] cross-dim drop rejected", { zoneDim, payloadDim }); return; }
    const dimId = this.dimIdFor(axis, zoneDim);
    if (!dimId) return;

    const outline = this.dimOutlineFor(axis, zoneDim);
    const hasOutline = outline.length > 0;
    const entries = this.entriesFor(axis);
    console.log("[executeDrop]", { axis, zone, payload: p, hasOutline, dimId });

    // Save scroll position (selection follows items via buildGrid's
    // remapMovedSelection on the next repaint).
    const scrollEl = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    const savedScrollLeft = scrollEl?.scrollLeft ?? 0;
    const savedScrollTop = scrollEl?.scrollTop ?? 0;

    // Hold notify() through the whole drop AND its trailing engine echoes:
    // every op (place/move, prune rounds, loadView) emits bus echoes that
    // re-run refreshModel/reloadOpenViews → full grid rebuilds on
    // intermediate states = visible jitter. While suspended we repaint the
    // final state directly; the held notifies emit once when the tail goes
    // quiet (resumeWhenQuiet).
    this.store.suspendNotify();
    try {
      try {
        if (hasOutline) {
          await this.executeOutlineDrop(axis, dimId, zoneDim, outline, p, zone);
        } else {
          await this.executeFlatDrop(axis, dimId, entries, p, zone);
        }
      } catch (e: any) {
        await alertDialog("Move Failed", e?.message || String(e));
      }
      this.store.invalidateDimCache(dimId);
      await this.store.loadView(v.viewId);
    } finally {
      this.refresh(); // direct repaint of the final state — not via notify()
      // Restore scroll on the new DOM element
      const newScroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
      if (newScroll) { newScroll.scrollLeft = savedScrollLeft; newScroll.scrollTop = savedScrollTop; }
      this.store.resumeWhenQuiet();
    }
  }

  private async executeOutlineDrop(axis: "row" | "col", dimId: string, dimIdx: number, outline: any[], payload: NonNullable<typeof this.dragPayload>, zone: DropZone) {
    const entries = this.entriesFor(axis);

    if (payload.groupPath) {
      // === Group drag ===
      const srcNode = this.getNodeAtPath(outline, payload.groupPath);
      console.log("[groupDrag] srcPath:", payload.groupPath, "srcNode:", srcNode?.label, "node_id:", srcNode?.node_id);
      if (!srcNode || !srcNode.node_id) { console.warn("[groupDrag] no srcNode or node_id"); return; }
      const srcNodeId = srcNode.node_id;
      const srcDescendants = this.getDescendantNodeIds(srcNode);
      console.log("[groupDrag] srcNodeId:", srcNodeId, "descendants:", [...srcDescendants]);

      switch (zone.mode) {
        case "reorder": {
          // Group dropped on a leaf header — native keeps group at same depth
          const dstEntry = entries[zone.index];
          console.log("[groupDrag] reorder: dstEntry:", dstEntry?.labels, "item_id:", dstEntry?.item_id, "path:", dstEntry?.path);
          if (!dstEntry?.item_id || !dstEntry.path) { console.warn("[groupDrag] no dstEntry item_id/path"); return; }

          // Check if the destination leaf is actually in the outline (graphed).
          // Ungraphed items have path=[displayIndex] which is not a valid outline path.
          const dstInOutline = this.findItemNodeId(outline, dstEntry.item_id).nodeId !== null;
          console.log("[groupDrag] reorder: dstInOutline:", dstInOutline);

          if (!dstInOutline) {
            // Destination is not in the outline graph — materialize it at its
            // displayed root position, then anchor the group before/after it
            // (native: the group inherits the destination's parent = root).
            const dstNodeId = await this.materializeUngraphedItem(dimId, outline, entries, zone.index);
            if (!dstNodeId) { console.warn("[groupDrag] cannot materialize dst item"); return; }
            if (srcNodeId === dstNodeId || srcDescendants.has(dstNodeId)) { console.warn("[groupDrag] self/descendant"); return; }
            const pos = zone.after ? "after" : "before";
            console.log("[groupDrag] reorder moveNodes (materialized dst):", { nodeIds: [srcNodeId], parentNodeId: null, anchorNodeId: dstNodeId, position: pos });
            const mvMatResult = await this.store.api.moveNodes(dimId, [srcNodeId], null, dstNodeId, pos);
            console.log("[groupDrag] reorder result:", mvMatResult);
            break;
          }

          // Native: truncate anchor path to source group depth so the group
          // stays at its level (does not nest into the leaf's parent)
          const srcDepth = payload.groupPath.length;
          let anchorPath = dstEntry.path;
          if (anchorPath.length > srcDepth) {
            anchorPath = anchorPath.slice(0, srcDepth);
          }
          const anchorNode = this.getNodeAtPath(outline, anchorPath);
          console.log("[groupDrag] reorder: anchorPath:", anchorPath, "anchorNode:", anchorNode?.label, "node_id:", anchorNode?.node_id);
          if (!anchorNode?.node_id) { console.warn("[groupDrag] no anchorNode"); return; }

          // Reject self/descendant
          if (srcNodeId === anchorNode.node_id || srcDescendants.has(anchorNode.node_id)) { console.warn("[groupDrag] self/descendant"); return; }

          const anchorParentPath = this.parentPath(anchorPath);
          const anchorParentNode = anchorParentPath.length ? this.getNodeAtPath(outline, anchorParentPath) : null;
          const dstParentId = anchorParentNode?.node_id || null;
          const position = zone.after ? "after" : "before";

          // No-op: source is already immediately before/after target
          const srcParentPath = this.parentPath(payload.groupPath);
          if (JSON.stringify(srcParentPath) === JSON.stringify(anchorParentPath)) {
            const srcIdx = payload.groupPath[payload.groupPath.length - 1];
            const dstIdx = anchorPath[anchorPath.length - 1];
            if (position === "after" && srcIdx === dstIdx + 1) { console.warn("[groupDrag] no-op: already after"); return; }
            if (position === "before" && srcIdx === dstIdx - 1) { console.warn("[groupDrag] no-op: already before"); return; }
          }

          console.log("[groupDrag] reorder moveNodes:", { nodeIds: [srcNodeId], parentNodeId: dstParentId, anchorNodeId: anchorNode.node_id, position, anchorPath });
          const mvReorderResult = await this.store.api.moveNodes(dimId, [srcNodeId], dstParentId, anchorNode.node_id, position);
          console.log("[groupDrag] reorder result:", mvReorderResult);
          break;
        }
        case "into": {
          // Group into another group
          const dstGroup = this.getNodeAtPath(outline, zone.groupPath);
          console.log("[groupDrag] into:", zone.groupPath, "dstGroup:", dstGroup?.label, "node_id:", dstGroup?.node_id);
          if (!dstGroup || !dstGroup.node_id) { console.warn("[groupDrag] no dstGroup or node_id"); return; }
          // Reject self/descendant
          if (srcNodeId === dstGroup.node_id || srcDescendants.has(dstGroup.node_id)) { console.warn("[groupDrag] self/descendant drop"); return; }
          // No-op: source is already a direct child of the target group
          const srcParentPath = this.parentPath(payload.groupPath);
          if (JSON.stringify(srcParentPath) === JSON.stringify(zone.groupPath)) { console.warn("[groupDrag] no-op: already child"); return; }
          console.log("[groupDrag] moveNodes:", { nodeIds: [srcNodeId], parentNodeId: dstGroup.node_id, position: "last" });
          const mvIntoResult = await this.store.api.moveNodes(dimId, [srcNodeId], dstGroup.node_id, null, "last", false);
          console.log("[groupDrag] moveNodes into result:", mvIntoResult);
          break;
        }
        case "before":
        case "after": {
          // Group before/after another group → same parent, anchored on target group
          const dstGroup = this.getNodeAtPath(outline, zone.groupPath);
          console.log("[groupDrag]", zone.mode, ":", zone.groupPath, "dstGroup:", dstGroup?.label, "node_id:", dstGroup?.node_id);
          if (!dstGroup || !dstGroup.node_id) { console.warn("[groupDrag] no dstGroup or node_id"); return; }
          if (srcNodeId === dstGroup.node_id || srcDescendants.has(dstGroup.node_id)) { console.warn("[groupDrag] self/descendant drop"); return; }
          const dstParentPath = this.parentPath(zone.groupPath);
          const dstParentNode = dstParentPath.length ? this.getNodeAtPath(outline, dstParentPath) : null;
          const dstParentId = dstParentNode?.node_id || null;
          // No-op check: source is already immediately before/after target
          const srcParentPath = this.parentPath(payload.groupPath);
          if (JSON.stringify(srcParentPath) === JSON.stringify(dstParentPath)) {
            const srcIdx = payload.groupPath[payload.groupPath.length - 1];
            const dstIdx = zone.groupPath[zone.groupPath.length - 1];
            if (zone.mode === "after" && srcIdx === dstIdx + 1) { console.warn("[groupDrag] no-op: already after"); return; }
            if (zone.mode === "before" && srcIdx === dstIdx - 1) { console.warn("[groupDrag] no-op: already before"); return; }
          }
          console.log("[groupDrag] moveNodes:", { nodeIds: [srcNodeId], parentNodeId: dstParentId, anchorNodeId: dstGroup.node_id, position: zone.mode });
          const mvResult = await this.store.api.moveNodes(dimId, [srcNodeId], dstParentId, dstGroup.node_id, zone.mode === "after" ? "after" : "before");
          console.log("[groupDrag] moveNodes result:", mvResult);
          break;
        }
      }
    } else if (payload.itemId) {
      // === Item drag ===
      const itemIds = payload.selectedItems || [payload.itemId];

      switch (zone.mode) {
        case "reorder": {
          // Item dropped on a leaf header → reorder before/after
          const dstEntry = entries[zone.index];
          if (!dstEntry?.item_id) return;
          if (itemIds.includes(dstEntry.item_id)) return; // self-drop

          let dstParentId: string | null;
          let anchorNodeId: string | null;
          let position: "before" | "after" = zone.after ? "after" : "before";

          const dstInfo = this.findItemNodeId(outline, dstEntry.item_id);
          if (dstInfo.nodeId) {
            // Boundary behavior (native): dropping before first child of a group
            // → outside the group, before the group node. Same for after last child.
            let effectiveParentPath = dstInfo.parentPath;
            anchorNodeId = dstInfo.nodeId;

            if (dstInfo.parentPath.length > 0) {
              const parentNode = this.getNodeAtPath(outline, dstInfo.parentPath);
              const siblings = parentNode?.children || [];
              const isFirst = dstInfo.indexInParent === 0;
              const isLast = dstInfo.indexInParent === siblings.length - 1;

              if (isFirst && !zone.after && parentNode?.node_id) {
                // Before first child → move outside, before the parent group
                effectiveParentPath = this.parentPath(dstInfo.parentPath);
                anchorNodeId = parentNode.node_id;
                position = "before";
              } else if (isLast && zone.after && parentNode?.node_id) {
                // After last child → move outside, after the parent group
                effectiveParentPath = this.parentPath(dstInfo.parentPath);
                anchorNodeId = parentNode.node_id;
                position = "after";
              }
            }

            const dstParentNode = effectiveParentPath.length ? this.getNodeAtPath(outline, effectiveParentPath) : null;
            dstParentId = dstParentNode?.node_id || null;
          } else {
            // Destination item is not in the outline graph — materialize it at
            // its displayed position, then use the new node as the anchor.
            anchorNodeId = await this.materializeUngraphedItem(dimId, outline, entries, zone.index);
            if (!anchorNodeId) return;
            dstParentId = null;
          }

          // placeItemNodes resolves item_ids → graph nodes (materializing
          // ungraphed sources), then moves them — same as native.
          await this.store.api.placeItemNodes(dimId, itemIds, dstParentId, anchorNodeId, position);
          break;
        }
        case "into": {
          // Item(s) into a group → move_items_to_group
          const dstGroup = this.getNodeAtPath(outline, zone.groupPath);
          if (!dstGroup || !dstGroup.node_id) return;
          // No-op: all items already inside this group
          const allInside = itemIds.every((id) => {
            const info = this.findItemNodeId(outline, id);
            return JSON.stringify(info.parentPath) === JSON.stringify(zone.groupPath);
          });
          if (allInside) return;
          await this.store.api.moveItemsToGroup(dimId, itemIds, dstGroup.node_id);
          break;
        }
        case "before":
        case "after": {
          // Item before/after a group → move to group's parent, anchored on the group node
          const dstGroup = this.getNodeAtPath(outline, zone.groupPath);
          if (!dstGroup || !dstGroup.node_id) return;
          const dstParentPath = this.parentPath(zone.groupPath);
          const dstParentNode = dstParentPath.length ? this.getNodeAtPath(outline, dstParentPath) : null;
          const dstParentId = dstParentNode?.node_id || null;
          await this.store.api.placeItemNodes(dimId, itemIds, dstParentId, dstGroup.node_id, zone.mode === "after" ? "after" : "before");
          break;
        }
      }
    }

    // Prune empty groups (native: delete groups with no children after reorder)
    this.store.markDirty();
    await this.pruneEmptyGroups(axis, dimId, dimIdx);
  }

  private async pruneEmptyGroups(axis: "row" | "col", dimId: string, dimIdx = 0) {
    // Re-fetch the outline (it may have changed after the move)
    this.store.invalidateDimCache(dimId);
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    await this.store.ensureDimCache([dimId]);
    const outline = this.dimOutlineFor(axis, dimIdx);
    if (!outline.length) return;

    // Find all empty groups (no children, has node_id, item_id is null)
    const findEmpty = (nodes: any[]): string[] => {
      const ids: string[] = [];
      for (const n of nodes) {
        if (n.item_id === null && typeof n.node_id === "string" && (!n.children || n.children.length === 0)) {
          ids.push(n.node_id);
        }
        if (n.children) ids.push(...findEmpty(n.children));
      }
      return ids;
    };

    // Delete empty groups iteratively (deleting one may empty another)
    for (let round = 0; round < 10; round++) {
      const current = this.dimOutlineFor(axis, dimIdx);
      const empty = findEmpty(current);
      if (!empty.length) break;
      for (const gid of empty) {
        await this.store.api.deleteGroupNode(dimId, gid).catch(() => {});
      }
      this.store.invalidateDimCache(dimId);
      await this.store.ensureDimCache([dimId]);
    }
  }

  private async executeFlatDrop(axis: "row" | "col", dimId: string, entries: AxisEntry[], payload: NonNullable<typeof this.dragPayload>, zone: DropZone) {
    // No outline — flat reorder via set_dimension_item_order
    if (zone.mode !== "reorder") return; // groups don't exist in flat dims

    // Full item list of the target dim (not just displayed entries — stacked
    // mode entries mix dims and may omit items hidden inside collapsed groups)
    const itemIds = this.store.dimItems(dimId).map((it) => it.id);
    if (payload.groupPath) return; // can't drag groups without outline

    const srcIds = payload.selectedItems || (payload.itemId ? [payload.itemId] : []);
    const dstEntry = entries[zone.index];
    if (!dstEntry?.item_id) return;

    // Remove source IDs
    const remaining = itemIds.filter((id) => !srcIds.includes(id));
    // Find destination position
    let dstPos = remaining.indexOf(dstEntry.item_id);
    if (dstPos < 0) return;
    if (zone.after) dstPos++;
    // Insert all sources at destination
    remaining.splice(dstPos, 0, ...srcIds);

    await this.store.api.setDimensionItemOrder(dimId, remaining);
    this.store.markDirty();
  }

  private entryKey(e: AxisEntry): string {
    return JSON.stringify(e.key ?? (e.item_id ? [e.item_id] : null));
  }

  // Selection state is positional; after an axis rebuild whose entries moved
  // (drag reorder, regroup, remote/API reorder, undo), translate it onto the
  // same entries at their new positions — a dragged item stays selected where
  // it lands. Leaves match by axis key (stable across regrouping, unique on
  // stacked axes); group pseudo-entries by node_id — their path changes on
  // every move. Runs inside buildGrid: prev is last render's entry list.
  private remapMovedSelection(axis: "row" | "col", prev: AxisEntry[], v: any, prevDimIds: string[] | null = null) {
    if (!prev?.length) return;
    const next = this.entriesFor(axis);
    const nextDimIds = (axis === "row" ? v.rowDimIds : v.colDimIds) as string[] | undefined;
    // Entry identity must be dim-order independent: a chip reorder swaps the
    // axis dims (Scenario|PLAccount -> PLAccount|Scenario), which permutes
    // every key tuple — JSON.stringify(e.key) would match nothing and the
    // selection would clamp to the same visual index. Zip tuple items with
    // their dim ids and sort the pairs: the same logical entry gets the same
    // key regardless of dim order (unchanged dims resolve identically anyway).
    const keyOf = (e: AxisEntry, dimIds: string[] | null | undefined): string | null => {
      if (!e.item_id) return e.node_id ? "n" + e.node_id : null;
      const k = e.key ?? [e.item_id];
      if (dimIds && dimIds.length === k.length) {
        return "k" + JSON.stringify(k.map((iid, i) => dimIds[i] + "=" + iid).sort());
      }
      return "k" + JSON.stringify(k);
    };
    // Fast path: identical order — nothing to do.
    if (prev.length === next.length && prev.every((e, i) => keyOf(e, prevDimIds) === keyOf(next[i], nextDimIds))) return;
    const pos = new Map<string, number>();
    next.forEach((e, i) => { const k = keyOf(e, nextDimIds); if (k !== null && !pos.has(k)) pos.set(k, i); });
    const moved = (i: number): number => {
      const k = i >= 0 && i < prev.length ? keyOf(prev[i], prevDimIds) : null;
      return k !== null ? pos.get(k) ?? -1 : -1;
    };
    // Cursor/anchor follow their entry; if it vanished keep the position (clamped).
    const keep = (i: number): number => {
      const j = moved(i);
      return j >= 0 ? j : next.length ? Math.min(i, next.length - 1) : -1;
    };
    const cur = axis === "row" ? "selectedRow" : "selectedCol";
    const anch = axis === "row" ? "anchorRow" : "anchorCol";
    if (v[cur] >= 0) v[cur] = keep(v[cur]);
    if (v[anch] >= 0) v[anch] = keep(v[anch]);
    if (v.selMode === axis) {
      const idx2 = new Set<number>();
      for (const i of v.selIndices as Set<number>) { const j = moved(i); if (j >= 0) idx2.add(j); }
      if (idx2.size) v.selIndices = idx2;
      else { v.selMode = "cell"; v.selIndices = new Set(); }
    } else if (v.selMode === "cell" && (v.selIndices as Set<string>).size) {
      const ri = axis === "row" ? 0 : 1;
      const cells = new Set<string>();
      for (const k of v.selIndices as Set<string>) {
        const parts = k.split(",");
        const j = moved(+parts[ri]);
        if (j < 0) continue;
        parts[ri] = String(j);
        cells.add(parts.join(","));
      }
      v.selIndices = cells;
    }
    // Mirror back — buildGrid seeded the render fields from v before the remap.
    this.selRow = v.selectedRow; this.selCol = v.selectedCol;
    this.selMode = v.selMode; this.selIndices = v.selIndices;
    this.anchorRow = v.anchorRow; this.anchorCol = v.anchorCol;
  }

  // ---- Keyboard navigation ----
  private onKeyDown(e: KeyboardEvent) {
    const v = this.store.viewOf(this.gid);
    if (!v || !v.cells || v.loading) return;
    const key = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const shift = e.shiftKey;

    if (key === "Escape") { this.cancelEdit(); this.cancelHeaderEdit(); return; }
    if (["Control", "Shift", "Alt", "Meta"].includes(key)) return;

    if (ctrl && key === "a") { e.preventDefault(); this.selectAll(); return; }
    if (shift && !ctrl && key === " ") { e.preventDefault(); this.selectRow(this.selRow, false, false); return; }
    if (ctrl && !shift && key === " ") { e.preventDefault(); this.selectCol(this.selCol, false, false); return; }
    if (ctrl && (key === "c" || key === "Insert")) { e.preventDefault(); this.doCopy(); return; }
    if ((ctrl && key === "v") || (shift && key === "Insert")) { e.preventDefault(); this.doPaste(); return; }
    if (key === "Delete" || key === "Backspace") { e.preventDefault(); this.store.clearSelectedCells(this.gid); return; }
    if (key === "F2") {
      e.preventDefault();
      // Native: F2 on a row/col header selection edits the leaf label; else cell edit
      if (this.selMode === "row" && this.selIndices.size) {
        let idx = Math.min(...[...(this.selIndices as Set<number>)]);
        while (idx < this.rows.length && !this.rows[idx].is_leaf) idx++;
        if (idx < this.rows.length) { this.startHeaderLeafEdit("row", idx); return; }
      } else if (this.selMode === "col" && this.selIndices.size) {
        let idx = Math.min(...[...(this.selIndices as Set<number>)]);
        while (idx < this.cols.length && !this.cols[idx].is_leaf) idx++;
        if (idx < this.cols.length) { this.startHeaderLeafEdit("col", idx); return; }
      }
      this.startEdit(this.selRow, this.selCol);
      return;
    }

    if (key === "Enter" || key === "Return") {
      e.preventDefault();
      if (this.isEditing()) { this.commitEdit(); this.moveSel(1, 0); }
      else this.startEdit(this.selRow, this.selCol);
      return;
    }

    if (ctrl && (key === "Home" || key === "End")) {
      e.preventDefault();
      const nr = key === "Home" ? 0 : this.rows.length - 1;
      const nc = key === "Home" ? 0 : this.cols.length - 1;
      this.setSelectionFull(nr, nc, "cell", new Set<string>());
      return;
    }

    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
      e.preventDefault();
      let dr = 0, dc = 0;
      if (key === "ArrowLeft") dc = -1;
      else if (key === "ArrowRight") dc = 1;
      else if (key === "ArrowUp") dr = -1;
      else if (key === "ArrowDown") dr = 1;

      if (ctrl && shift) {
        const nr = dr < 0 ? (this.nearestLeaf("row", 0, 1) ?? 0) : dr > 0 ? (this.nearestLeaf("row", this.rows.length - 1, -1) ?? this.rows.length - 1) : this.selRow;
        const nc = dc < 0 ? 0 : dc > 0 ? this.cols.length - 1 : this.selCol;
        this.extendSelection(nr, nc);
      } else if (ctrl) {
        const nr = dr < 0 ? (this.nearestLeaf("row", 0, 1) ?? 0) : dr > 0 ? (this.nearestLeaf("row", this.rows.length - 1, -1) ?? this.rows.length - 1) : this.selRow;
        const nc = dc < 0 ? 0 : dc > 0 ? this.cols.length - 1 : this.selCol;
        this.setSelectionFull(nr, nc, "cell", new Set<string>());
      } else if (shift) {
        this.extendSelection(this.selRow + dr, this.selCol + dc);
      } else {
        this.moveSel(dr, dc);
      }
      this.scrollToSelection();
      return;
    }

    if (key.length === 1 && !ctrl && !shift && !e.altKey) {
      e.preventDefault();
      this.startEdit(this.selRow, this.selCol, key);
      return;
    }
  }

  private moveSel(dr: number, dc: number) {
    const raw = Math.max(0, Math.min(this.rows.length - 1, this.selRow + dr));
    const nr = this.nearestLeaf("row", raw, dr > 0 ? 1 : -1) ?? this.selRow;
    const nc = Math.max(0, Math.min(this.cols.length - 1, this.selCol + dc));
    this.setSelectionFull(nr, nc, "cell", new Set<string>());
  }

  private extendSelection(r: number, c: number) {
    const raw = Math.max(0, Math.min(this.rows.length - 1, r));
    const nr = this.nearestLeaf("row", raw, r >= this.selRow ? 1 : -1) ?? raw;
    const nc = Math.max(0, Math.min(this.cols.length - 1, c));
    const r0 = Math.min(this.anchorRow, nr), r1 = Math.max(this.anchorRow, nr);
    const c0 = Math.min(this.anchorCol, nc), c1 = Math.max(this.anchorCol, nc);
    const idx = new Set<string>();
    for (let ri = r0; ri <= r1; ri++) for (let ci = c0; ci <= c1; ci++) idx.add(this.cellKey(ri, ci));
    // Preserve the original anchor — do NOT let setSelectionFull reset it to (nr, nc)
    this.setSelectionFull(nr, nc, "cell", idx, this.anchorRow, this.anchorCol);
  }

  private scrollToSelection() {
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    if (!scroll) return;
    const rowHeaderW = this.rowHeaderWTotal();
    const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
    const cellX = rowHeaderW + (this.colOffsets[this.selCol] ?? 0);
    const cellY = colHeaderH + this.selRow * METRICS.rowH;
    if (cellX < scroll.scrollLeft + rowHeaderW) scroll.scrollLeft = cellX - rowHeaderW;
    if (cellX + this.colW(this.selCol) > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = cellX + this.colW(this.selCol) - scroll.clientWidth;
    if (cellY < scroll.scrollTop + colHeaderH) scroll.scrollTop = cellY - colHeaderH;
    if (cellY + METRICS.rowH > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = cellY + METRICS.rowH - scroll.clientHeight;
  }

  // ---- Cell editing ----
  private isEditing(): boolean { return this.editor !== null; }

  private startEdit(r: number, c: number, initialChar?: string) {
    if (this.editor) this.commitEdit();
    const v = this.store.viewOf(this.gid);
    if (!v || !v.cells || r < 0 || c < 0 || r >= this.rows.length || c >= this.cols.length) return;
    const cellR = this.cellRowMap[r];
    const cellC = this.cellColMap[c];
    if (cellR < 0 || cellC < 0) return;
    const cell = this.dtoAt(v, cellR, cellC);
    const curVal = cell?.display_value ?? (cell?.value != null ? String(cell.value) : "");
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    if (!scroll) return;
    const rowHeaderW = this.rowHeaderWTotal();
    const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
    const scrollRect = scroll.getBoundingClientRect();
    const x = rowHeaderW + (this.colOffsets[c] ?? 0) - scroll.scrollLeft + scrollRect.left;
    const y = colHeaderH + r * METRICS.rowH - scroll.scrollTop + scrollRect.top;

    const input = document.createElement("input") as HTMLInputElement;
    input.type = "text";
    input.value = initialChar !== undefined ? initialChar : curVal;
    input.className = "cell-editor";
    input.style.position = "fixed";
    input.style.left = x + "px";
    input.style.top = y + "px";
    input.style.width = this.colW(c) + "px";
    input.style.height = METRICS.rowH + "px";
    input.style.zIndex = "1000";
    document.body.appendChild(input);
    // Defer focus past the dblclick gesture so the browser's click-sequence
    // focus handling can't steal it back and trip the blur-commit.
    setTimeout(() => {
      if (!input.isConnected) return;
      input.focus();
      if (initialChar === undefined) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    }, 0);
    this.editor = input;
    this.editorCell = { r, c };
    this.editorTarget = cell ?? null;

    const cellRectAt = () => {
      const sc = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement | null;
      if (!sc) return null;
      const srr = sc.getBoundingClientRect();
      const rhw = this.rowHeaderWTotal(), chh = METRICS.colHeaderH * this.colHeaderLevels;
      return { x: rhw + (this.colOffsets[c] ?? 0) - sc.scrollLeft + srr.left, y: chh + r * METRICS.rowH - sc.scrollTop + srr.top, w: this.colW(c), h: METRICS.rowH };
    };
    this.trackEditorRect(input, cellRectAt, 0);
    this.ensureEditorVisible(cellRectAt, "xy");

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Return") { e.preventDefault(); this.commitEdit(); this.moveSel(1, 0); }
      else if (e.key === "Escape") { e.preventDefault(); this.cancelEdit(); }
      else if (e.key === "Tab") { e.preventDefault(); this.commitEdit(); this.moveSel(0, e.shiftKey ? -1 : 1); }
      else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key) && !e.shiftKey && !e.ctrlKey) {
        this.commitEdit();
        let dr = 0, dc = 0;
        if (e.key === "ArrowLeft") dc = -1;
        else if (e.key === "ArrowRight") dc = 1;
        else if (e.key === "ArrowUp") dr = -1;
        else if (e.key === "ArrowDown") dr = 1;
        this.moveSel(dr, dc);
      }
    });
    input.addEventListener("blur", () => { if (this.editor === input) this.commitEdit(); });
  }

  private commitEdit() {
    if (!this.editor || !this.editorCell) return;
    const input = this.editor;
    const { r, c } = this.editorCell;
    const target = this.editorTarget;
    this.editor = null;
    this.editorCell = null;
    this.editorTarget = null;
    const v = this.store.viewOf(this.gid);
    if (!v) { input.remove(); return; }
    const text = input.value;
    input.remove();
    if (text === "") return;
    this.store.applyInput(text, target ? { cell: target } : { row: r, col: c }, this.gid);
  }

  /** Give the keyboard to the grid, e.g. after Enter or Escape in the rule bar (as in Qt). */
  focusGrid() {
    (this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement | null)?.focus({ preventScroll: true });
  }

  private cancelEdit() {
    const input = this.editor;
    if (!input) return;
    // Clear state BEFORE remove(): removing a focused input fires 'blur'
    // synchronously, and the blur handler would otherwise commit the edit.
    this.editor = null;
    this.editorCell = null;
    this.editorTarget = null;
    input.remove();
    // Native _hide_editor(restore_grid_focus=True)
    (this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement | null)?.focus({ preventScroll: true });
  }

  // ---- Header editing (native: inline QLineEdit over header) ----

  private isHeaderEditing(): boolean { return this.headerEdit !== null; }

  private sanitizeLabelText(text: string): string {
    if (!text) return "";
    const extras = new Set(" _-.,:/\\'\"()+[]{}<>!?@#$%^&*|`~");
    let cleaned = "";
    for (const ch of text) {
      if (/[\p{L}\p{N}]/u.test(ch)) cleaned += ch;
      else if (/\s/.test(ch)) cleaned += " ";
      else if (extras.has(ch)) cleaned += ch;
    }
    return cleaned.replace(/\s+/g, " ").trim();
  }

  // Viewport rect of a header element, accounting for the pinned header layers
  // (col headers pinned vertically via position:sticky;top; row headers
  // pinned horizontally via position:sticky;left — see renderGrid).
  private headerCellRect(axis: "row" | "col", kind: "leaf" | "band", index: number, level: number, start: number, end: number): { x: number; y: number; w: number; h: number } | null {
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    if (!scroll) return null;
    const sr = scroll.getBoundingClientRect();
    const rowHeaderW = this.rowHeaderWTotal();
    const colHeaderH = this.colHeaderLevels * METRICS.colHeaderH;
    if (axis === "row") {
      const y0 = kind === "leaf" ? index : start;
      if (this.isOutline()) {
        // Outline: every header cell spans the single column; a "band" rect is
        // the label row itself — band.start is the label row under pre-order
        // emission (JJ1/JJ3).
        return { x: sr.left, y: sr.top + colHeaderH + y0 * METRICS.rowH - scroll.scrollTop, w: rowHeaderW, h: METRICS.rowH };
      }
      const lvl = kind === "leaf" ? this.rowBandLevels : level;
      const x = this.rowLevelOffsets[lvl] ?? lvl * METRICS.rowHeaderW;
      const h = kind === "leaf" ? METRICS.rowH : (end - start + 1) * METRICS.rowH;
      // Row header layer at canvas (0, colHeaderH), pinned horizontally
      return { x: sr.left + x, y: sr.top + colHeaderH + y0 * METRICS.rowH - scroll.scrollTop, w: this.rowLevelW(lvl), h };
    }
    const x0 = kind === "leaf" ? index : start;
    const w = kind === "leaf" ? this.colW(index) : (this.colOffsets[end + 1] ?? 0) - (this.colOffsets[start] ?? 0);
    const y = kind === "leaf" ? this.colBandLevels * METRICS.colHeaderH : level * METRICS.colHeaderH;
    // Col header layer at canvas (rowHeaderW, 0), pinned vertically
    return { x: sr.left + rowHeaderW + (this.colOffsets[x0] ?? 0) - scroll.scrollLeft, y: sr.top + y, w, h: METRICS.colHeaderH };
  }

  private headerEditInput(rect: { x: number; y: number; w: number; h: number }, value: string): HTMLInputElement {
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.className = "cell-editor header-editor";
    input.style.position = "fixed";
    input.style.left = rect.x + 1 + "px";
    input.style.top = rect.y + 1 + "px";
    input.style.width = Math.max(20, rect.w - 2) + "px";
    input.style.height = Math.max(10, rect.h - 2) + "px";
    input.style.zIndex = "1000";
    document.body.appendChild(input);
    // Defer focus past the dblclick gesture — the browser's click-sequence
    // focus handling can otherwise steal it back and trip the blur-commit.
    setTimeout(() => { if (input.isConnected) { input.focus(); input.select(); } }, 0);
    return input;
  }

  // Keep a fixed-position editor glued to its target rect while the grid
  // scrolls — smooth scroll-into-view, wheel scrolls, layout shifts.
  // Self-terminates once the input leaves the DOM.
  private trackEditorRect(input: HTMLInputElement, getRect: () => { x: number; y: number; w: number; h: number } | null, pad = 1) {
    const tick = () => {
      if (!input.isConnected) return;
      const r = getRect();
      if (r) {
        input.style.left = r.x + pad + "px";
        input.style.top = r.y + pad + "px";
        input.style.width = Math.max(20, r.w - 2 * pad) + "px";
        input.style.height = Math.max(10, r.h - 2 * pad) + "px";
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // Smooth-scroll the grid so an editor's target rect is fully visible —
  // e.g. when nav opens an editor on a header/cell outside the viewport.
  // `axes` limits the scroll direction: row headers only move vertically
  // (pinned horizontally), col headers only horizontally, cells both —
  // and clipping is measured against the scrollable viewport, i.e. the
  // scroll rect minus the pinned header zones.
  private ensureEditorVisible(getRect: () => { x: number; y: number; w: number; h: number } | null, axes: "x" | "y" | "xy") {
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement | null;
    const r = getRect();
    if (!scroll || !r) return;
    const sr = scroll.getBoundingClientRect();
    const vx0 = sr.left + this.rowHeaderWTotal(), vx1 = sr.right;
    const vy0 = sr.top + METRICS.colHeaderH * this.colHeaderLevels, vy1 = sr.bottom;
    const m = 8;
    let dx = 0, dy = 0;
    if (axes.includes("x")) {
      if (r.x < vx0 + m) dx = r.x - vx0 - m;
      else if (r.x + r.w > vx1 - m) dx = r.x + r.w - vx1 + m;
    }
    if (axes.includes("y")) {
      if (r.y < vy0 + m) dy = r.y - vy0 - m;
      else if (r.y + r.h > vy1 - m) dy = r.y + r.h - vy1 + m;
    }
    if (dx || dy) scroll.scrollBy({ left: dx, top: dy, behavior: "smooth" });
  }

  private bindHeaderEditorKeys(input: HTMLInputElement) {
    input.addEventListener("keydown", (e) => {
      const key = e.key;
      const mod = e.ctrlKey || e.shiftKey || e.altKey || e.metaKey;
      if (key === "Enter" || key === "Return") {
        e.preventDefault(); e.stopPropagation();
        this.commitHeaderEdit(true, false, true);
      } else if (key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        this.cancelHeaderEdit();
      } else if (key === "Tab") {
        e.preventDefault(); e.stopPropagation();
        this.commitHeaderEdit(!e.shiftKey, e.shiftKey);
      } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key) && !mod) {
        const he = this.headerEdit;
        if (!he) return;
        if (!this.shouldNavOnArrow(key, input)) return; // let text cursor move
        e.preventDefault(); e.stopPropagation();
        const axis = he.axis;
        if (axis === "row") {
          if (key === "ArrowUp") this.commitHeaderEdit(false, true, false, true);
          else if (key === "ArrowDown") this.commitHeaderEdit(true, false, false, true);
          else if (key === "ArrowLeft") this.headerNavTo("parent");
          else if (key === "ArrowRight") this.headerNavTo("child");
        } else {
          if (key === "ArrowLeft") this.commitHeaderEdit(false, true, false, true);
          else if (key === "ArrowRight") this.commitHeaderEdit(true, false, false, true);
          else if (key === "ArrowUp") this.headerNavTo("parent");
          else if (key === "ArrowDown") this.headerNavTo("child");
        }
      }
    });
    input.addEventListener("blur", () => {
      if (this.headerEdit?.input === input && !this.headerEdit.committing) this.commitHeaderEdit(false, false);
    });
  }

  // Native: arrows navigate only when Up/Down, all text selected, or cursor at edge
  private shouldNavOnArrow(key: string, input: HTMLInputElement): boolean {
    if (key === "ArrowUp" || key === "ArrowDown") return true;
    const text = input.value;
    const s = input.selectionStart ?? 0, en = input.selectionEnd ?? 0;
    if (s !== en && en - s === text.length) return true; // all selected
    if (s !== en) return false; // partial selection → editing
    if (key === "ArrowLeft" && s === 0) return true;
    if (key === "ArrowRight" && s >= text.length) return true;
    return false;
  }

  private startHeaderLeafEdit(axis: "row" | "col", index: number) {
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    const entries = axis === "row" ? this.rows : this.cols;
    const entry = entries[index];
    if (!entry?.is_leaf || !entry.item_id) return;
    // Already editing this leaf (e.g. real dblclick firing after manual detection)
    if (this.headerEdit?.type === "leaf" && this.headerEdit.axis === axis && this.headerEdit.index === index) return;

    if (!dimIds.length) return;
    // Leaf headers always carry the last (innermost) dim's item, so inline
    // edit works on stacked axes too — native only routes them to a dialog
    // because band-level hits are ambiguous there.
    const dimId = dimIds[dimIds.length - 1];
    const curName = entry.labels[entry.labels.length - 1] || "";

    if (this.editor) this.commitEdit();
    this.cancelHeaderEdit();
    const rect = this.headerCellRect(axis, "leaf", index, 0, 0, 0);
    if (!rect) return;
    const input = this.headerEditInput(rect, curName);
    this.headerEdit = { input, type: "leaf", axis, index, blockPrefix: this.entryBlockPrefix(entry), itemId: entry.item_id, dimId, origName: curName, committing: false };
    this.bindHeaderEditorKeys(input);
    const leafRect = () => this.headerCellRect(axis, "leaf", index, 0, 0, 0);
    this.trackEditorRect(input, leafRect);
    this.ensureEditorVisible(leafRect, axis === "row" ? "y" : "x");
  }

  private startGroupHeaderEdit(axis: "row" | "col", groupPath: number[], dimIdx = 0) {
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    const bands = axis === "row" ? this.rowBands : this.colBands;
    const band = bands.find((b) => b.is_group && JSON.stringify(b.path) === JSON.stringify(groupPath) && (b.dim ?? 0) === dimIdx);
    if (!band) return;
    if (this.headerEdit?.type === "group" && this.headerEdit.axis === axis && (this.headerEdit.dimIdx ?? 0) === dimIdx && JSON.stringify(this.headerEdit.groupPath) === JSON.stringify(groupPath)) return;

    // Stacked dims → popup dialog (native behavior)
    if (dimIds.length !== 1) { this.renameGroupDialog(axis, groupPath, dimIdx); return; }
    const dimId = dimIds[dimIdx];

    if (this.editor) this.commitEdit();
    this.cancelHeaderEdit();
    const rect = this.headerCellRect(axis, "band", 0, band.level, band.start, band.end);
    if (!rect) return;
    const input = this.headerEditInput(rect, band.label);
    this.headerEdit = { input, type: "group", axis, groupPath: [...groupPath], dimIdx, dimId, origName: band.label, committing: false };
    this.bindHeaderEditorKeys(input);
    const bandRect = () => this.headerCellRect(axis, "band", 0, band.level, band.start, band.end);
    this.trackEditorRect(input, bandRect);
    this.ensureEditorVisible(bandRect, axis === "row" ? "y" : "x");
  }

  // Inline edit of an outer-dim item band (e.g. y2024 on a stacked Year axis).
  // Same UX as leaf edit: rename hits every block (it's one item), Enter/Tab/
  // arrows step through the dim's item sequence at band level.
  private startBandItemEdit(axis: "row" | "col", band: Band) {
    const v = this.store.viewOf(this.gid);
    if (!v || band.is_group || !band.label) return;
    const dimIdx = band.dim ?? 0;
    const dimId = this.dimIdFor(axis, dimIdx);
    const entries = this.entriesFor(axis);
    const itemId = this.bandItemId(entries, band, dimIdx);
    if (!dimId || !itemId) return;
    if (this.headerEdit?.type === "band" && this.headerEdit.axis === axis && this.headerEdit.itemId === itemId) return;

    if (this.editor) this.commitEdit();
    this.cancelHeaderEdit();
    const rect = this.headerCellRect(axis, "band", 0, band.level, band.start, band.end);
    if (!rect) return;
    const input = this.headerEditInput(rect, band.label);
    this.headerEdit = { input, type: "band", axis, itemId, dimId, dimIdx, bandLevel: band.level, bandStart: band.start, origName: band.label, committing: false };
    this.bindHeaderEditorKeys(input);
    const bandRect = () => this.headerCellRect(axis, "band", 0, band.level, band.start, band.end);
    this.trackEditorRect(input, bandRect);
    this.ensureEditorVisible(bandRect, axis === "row" ? "y" : "x");
  }

  // Locate an item band by (level, dim, item id) on the current entries.
  private bandForItem(axis: "row" | "col", level: number, dimIdx: number, itemId: string): Band | null {
    const bands = axis === "row" ? this.rowBands : this.colBands;
    const entries = this.entriesFor(axis);
    return bands.find((b) => b.level === level && (b.dim ?? 0) === dimIdx && !b.is_group && this.bandItemId(entries, b, dimIdx) === itemId) ?? null;
  }

  // Next/prev item id in the dim's item sequence at band level — group and
  // empty placeholder bands don't belong to the sequence.
  private siblingBandItemId(axis: "row" | "col", he: NonNullable<MultilevelGrid["headerEdit"]>, dir: 1 | -1): string | null {
    const bands = axis === "row" ? this.rowBands : this.colBands;
    const entries = this.entriesFor(axis);
    const dimIdx = he.dimIdx ?? 0;
    const keyOf = (b: Band) => (b.is_group || !b.label ? null : this.bandItemId(entries, b, dimIdx));
    const peers = bands
      .filter((b) => b.level === he.bandLevel && (b.dim ?? 0) === dimIdx)
      .sort((a, b) => a.start - b.start);
    const cur = peers.findIndex((b) => keyOf(b) === he.itemId);
    for (let i = cur + dir; i >= 0 && i < peers.length; i += dir) {
      const iid = keyOf(peers[i]);
      if (iid) return iid;
    }
    return null;
  }

  private async commitHeaderEdit(moveNext: boolean, movePrev: boolean, extendAtEnd = false, crossBlock = false) {
    const he = this.headerEdit;
    if (!he || he.committing) return;
    he.committing = true;
    const input = he.input;
    const newName = this.sanitizeLabelText(input.value);

    const close = () => { input.remove(); this.headerEdit = null; };

    if (!newName) { close(); if (moveNext || movePrev) this.landCursorAfterHeaderEdit(he); return; }
    const renamed = newName !== he.origName;

    // Hold notify() through the rename + reload: every step's notify() —
    // and the engine's async command echoes — repaints a half-applied
    // state otherwise. On failure no repaint happens so the editor input
    // survives for refocus.
    let navTarget: { type: "leaf" | "group" | "band"; ref: number | number[] | string; dim?: number; level?: number } | null = null;
    this.store.suspendNotify();
    let failed: "no" | "closed" | "rejected" = "no";
    try {
      if (renamed) {
        try {
          if (he.type === "group") {
            const outline = this.dimOutlineFor(he.axis, he.dimIdx ?? 0);
            const node = he.groupPath ? this.getNodeAtPath(outline, he.groupPath) : null;
            if (node?.node_id) {
              await this.store.api.renameGroupNode(he.dimId, node.node_id, newName);
            } else { failed = "closed"; }
          } else if (he.itemId) {
            await this.store.api.renameDimensionItem(he.dimId, he.itemId, newName);
          } else { failed = "closed"; }
        } catch (e: any) { failed = "rejected"; }
        if (failed === "closed") { he.committing = false; close(); if (moveNext || movePrev) this.landCursorAfterHeaderEdit(he); return; }
        if (failed === "rejected") {
          // Native: warning dialog, editor stays open with text selected
          he.committing = false;
          await alertDialog("Duplicate Name", `'${newName}' already exists in this ${he.axis} dimension.`);
          if (input.isConnected && this.headerEdit === he) { input.focus(); input.select(); }
          return;
        }
        this.store.invalidateDimCache(he.dimId);
        this.store.markDirty();
        this.store.refreshModel();
      }

      // Resolve navigation target before reload (paths/indices are stable under rename)
      if (moveNext || movePrev) {
        if (he.type === "leaf" && he.index !== undefined) {
          const nextIdx = moveNext ? this.nextLeafIndex(he.axis, he.index, crossBlock) : this.prevLeafIndex(he.axis, he.index, crossBlock);
          if (nextIdx !== null) navTarget = { type: "leaf", ref: nextIdx };
        } else if (he.type === "group" && he.groupPath) {
          navTarget = this.groupSiblingTarget(he.axis, he.groupPath, moveNext ? 1 : -1, he.dimIdx ?? 0);
        } else if (he.type === "band" && he.itemId) {
          const sibId = this.siblingBandItemId(he.axis, he, moveNext ? 1 : -1);
          if (sibId) navTarget = { type: "band", ref: sibId, dim: he.dimIdx ?? 0, level: he.bandLevel ?? 0 };
        }
      }

      close();
      if (renamed) {
        const v = this.store.viewOf(this.gid);
        if (v) await this.store.loadView(v.viewId);
      }
    } finally {
      if (failed === "no" && renamed) this.refresh();
      this.store.resumeWhenQuiet();
    }

    if (navTarget) {
      if (navTarget.type === "leaf") this.startHeaderLeafEdit(he.axis, navTarget.ref as number);
      else if (navTarget.type === "group") this.startGroupHeaderEdit(he.axis, navTarget.ref as number[], navTarget.dim ?? 0);
      else if (navTarget.type === "band") {
        const b = this.bandForItem(he.axis, navTarget.level ?? 0, navTarget.dim ?? 0, navTarget.ref as string);
        if (b) this.startBandItemEdit(he.axis, b);
        else this.landCursorAfterHeaderEdit(he);
      }
    } else if (moveNext && ((he.type === "leaf" && he.index !== undefined) || he.type === "band")) {
      if (extendAtEnd) {
        // Enter on the last leaf/item band: append a new item and edit it — the
        // spreadsheet-style "keep typing the list" flow.
        void this.createItemAndEdit(he);
      } else {
        // Native: advancing past the last leaf enters cell edit mode there
        const anchor = he.type === "band" ? (he.bandStart ?? 0) : he.index!;
        if (he.axis === "row") this.startEdit(anchor, Math.max(0, this.selCol));
        else this.startEdit(Math.max(0, this.selRow), anchor);
      }
    } else if (moveNext || movePrev) {
      // Keyboard-driven close that opened nothing (e.g. Up on the first
      // leaf): land the cursor on the just-edited item and give the grid
      // focus back — removing the input left it on document.body, where
      // arrow keys no longer reach onKeyDown.
      this.landCursorAfterHeaderEdit(he);
    }
  }

  // After a header edit ends with no successor editor, put the grid cursor
  // on the just-edited item (its whole span for bands/groups) and hand
  // focus back to the grid, so arrow keys keep navigating from where the
  // user was. Positions are re-resolved by identity — a rename triggered a
  // rebuild that may have shifted indices.
  private landCursorAfterHeaderEdit(he: NonNullable<MultilevelGrid["headerEdit"]>) {
    const entries = this.entriesFor(he.axis);
    let start = -1, end = -1;
    if (he.type === "leaf") {
      const prefix = he.blockPrefix ?? null;
      start = he.itemId ? entries.findIndex((e) => e.item_id === he.itemId && this.entryBlockPrefix(e) === prefix) : -1;
      if (start < 0 && he.itemId) start = entries.findIndex((e) => e.item_id === he.itemId);
      if (start < 0 && he.index !== undefined && he.index < entries.length) start = he.index;
      end = start;
    } else if (he.type === "band" && he.itemId) {
      const b = this.bandForItem(he.axis, he.bandLevel ?? 0, he.dimIdx ?? 0, he.itemId);
      if (b) { start = b.start; end = b.end; }
      else if (he.bandStart !== undefined && he.bandStart < entries.length) { start = he.bandStart; end = he.bandStart; }
    } else if (he.type === "group" && he.groupPath) {
      const bands = he.axis === "row" ? this.rowBands : this.colBands;
      const b = bands.find((bb) => bb.is_group && (bb.dim ?? 0) === (he.dimIdx ?? 0) && JSON.stringify(bb.path) === JSON.stringify(he.groupPath));
      if (b) { start = b.start; end = b.end; }
    }
    this.focusGrid();
    if (start < 0 || start >= entries.length) return;
    const idx = new Set<number>();
    for (let i = start; i <= Math.min(end, entries.length - 1); i++) if (entries[i].is_leaf) idx.add(i);
    if (!idx.size) idx.add(start);
    if (he.axis === "row") this.setSelectionFull(start, this.selCol, "row", idx, start, this.selCol);
    else this.setSelectionFull(this.selRow, start, "col", idx, this.selRow, start);
    this.scrollEntryIntoView(he.axis, start);
  }

  // Like scrollToSelection but confined to one axis — landing the cursor
  // after a header edit must not drag the other axis to a stale position.
  private scrollEntryIntoView(axis: "row" | "col", index: number) {
    const scroll = this.gridMount?.querySelector(".ml-grid-scroll") as HTMLElement;
    if (!scroll) return;
    if (axis === "row") {
      const colHeaderH = METRICS.colHeaderH * this.colHeaderLevels;
      const y0 = colHeaderH + index * METRICS.rowH;
      if (y0 < scroll.scrollTop + colHeaderH) scroll.scrollTop = y0 - colHeaderH;
      else if (y0 + METRICS.rowH > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = y0 + METRICS.rowH - scroll.clientHeight;
    } else {
      const rowHeaderW = this.rowHeaderWTotal();
      const x0 = rowHeaderW + (this.colOffsets[index] ?? 0);
      const w = this.colW(index);
      if (x0 < scroll.scrollLeft + rowHeaderW) scroll.scrollLeft = x0 - rowHeaderW;
      else if (x0 + w > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = x0 + w - scroll.clientWidth;
    }
  }

  // Enter-on-last-leaf: create a following item (unique placeholder name,
  // same outline placement as Insert After) and open its header editor.
  private async createItemAndEdit(he: NonNullable<MultilevelGrid["headerEdit"]>) {
    const v = this.store.viewOf(this.gid);
    if (!v || !he.dimId || !he.itemId) { this.landCursorAfterHeaderEdit(he); return; }
    let newId: string | null = null;
    let err: any = null;
    this.store.suspendNotify();
    try {
      const existing = new Set(this.store.dimItems(he.dimId).map((it) => it.name));
      const name = this.uniqueItemName(existing, he.dimId);
      const r: any = await this.store.api.createDimensionItem(he.dimId, name);
      newId = typeof r === "string" ? r : (r?.data?.id ?? r?.data?.item_id ?? r?.id ?? r?.item_id ?? (typeof r?.data === "string" ? r.data : null));
      if (!newId) return;
      await this.placeCreatedAfter(he.axis, he.dimId, he.itemId, [newId]);
      this.store.markDirty();
      this.store.invalidateDimCache(he.dimId);
      await this.store.ensureDimCache([he.dimId]);
      await this.store.loadView(v.viewId);
      this.store.refreshModel();
    } catch (e: any) { err = e; }
    finally {
      this.refresh();
      this.store.resumeWhenQuiet();
    }
    if (err) { await alertDialog("Add Item", err?.message || String(err)); this.landCursorAfterHeaderEdit(he); return; }
    if (!newId) { this.landCursorAfterHeaderEdit(he); return; }
    if (he.type === "band") {
      const b = this.bandForItem(he.axis, he.bandLevel ?? 0, he.dimIdx ?? 0, newId);
      if (b) this.startBandItemEdit(he.axis, b);
      else this.landCursorAfterHeaderEdit(he);
      return;
    }
    // The new item appears in every block on stacked axes — prefer the
    // occurrence in the block the user was editing. Use the prefix
    // captured at edit start: he.index is stale after the rebuild
    // (appended items widen every block that precedes the edited one).
    const prefix = he.blockPrefix ?? this.leafBlockPrefix(he.axis, he.index!);
    const entries = this.entriesFor(he.axis);
    let idx = prefix === null ? -1
      : entries.findIndex((e) => e.item_id === newId && this.entryBlockPrefix(e) === prefix);
    if (idx < 0) idx = entries.findIndex((e) => e.item_id === newId);
    if (idx >= 0) this.startHeaderLeafEdit(he.axis, idx);
    else this.landCursorAfterHeaderEdit(he);
  }

  private cancelHeaderEdit() {
    const he = this.headerEdit;
    if (!he) return;
    this.headerEdit = null;
    he.input.remove();
    // Native _hide_editor(restore_grid_focus=True) — same as cancelEdit(),
    // plus the cursor lands on the item whose label was being edited.
    this.landCursorAfterHeaderEdit(he);
  }

  // Manual dblclick detection: selecting a header re-renders the grid, so the
  // second click lands on a rebuilt DOM node and a real 'dblclick' never fires.
  private lastHeaderClick: { axis: "row" | "col"; key: string; time: number } | null = null;
  private headerDblClick(axis: "row" | "col", key: string): boolean {
    const now = Date.now();
    const last = this.lastHeaderClick;
    this.lastHeaderClick = { axis, key, time: now };
    return !!(last && last.axis === axis && last.key === key && now - last.time < 500);
  }

  // The leaf dim's block prefix for an entry — all key elements except the
  // leaf item. Null on single-dim axes (key is [itemId]) — no block boundary.
  private leafBlockPrefix(axis: "row" | "col", index: number): string | null {
    const e = this.entriesFor(axis)[index];
    const key = e?.key ?? (e?.item_id ? [e.item_id] : null);
    return key && key.length > 1 ? JSON.stringify(key.slice(0, -1)) : null;
  }

  private entryBlockPrefix(e: AxisEntry): string | null {
    const key = e.key ?? (e.item_id ? [e.item_id] : null);
    return key && key.length > 1 ? JSON.stringify(key.slice(0, -1)) : null;
  }

  // Leaf nav: Enter/Tab step through the leaf dim's item list, so they stay
  // inside the same block on stacked axes (crossing to the next outer item's
  // first leaf jumps the editor to a different item). Arrow keys are spatial
  // cursor movement — crossBlock lets them move to the adjacent leaf across
  // block boundaries.
  private nextLeafIndex(axis: "row" | "col", index: number, crossBlock = false): number | null {
    const entries = axis === "row" ? this.rows : this.cols;
    const prefix = crossBlock ? null : this.leafBlockPrefix(axis, index);
    for (let i = index + 1; i < entries.length; i++) {
      if (!entries[i].is_leaf || !entries[i].item_id) continue;
      if (prefix !== null && this.entryBlockPrefix(entries[i]) !== prefix) return null;
      return i;
    }
    return null;
  }

  private prevLeafIndex(axis: "row" | "col", index: number, crossBlock = false): number | null {
    const entries = axis === "row" ? this.rows : this.cols;
    const prefix = crossBlock ? null : this.leafBlockPrefix(axis, index);
    for (let i = index - 1; i >= 0; i--) {
      if (!entries[i].is_leaf || !entries[i].item_id) continue;
      if (prefix !== null && this.entryBlockPrefix(entries[i]) !== prefix) return null;
      return i;
    }
    return null;
  }

  // Native group sibling nav: prefer group siblings at same level, fall back to leaf
  private groupSiblingTarget(axis: "row" | "col", groupPath: number[], dir: 1 | -1, dimIdx = 0): { type: "leaf" | "group"; ref: number | number[]; dim?: number } | null {
    const outline = this.dimOutlineFor(axis, dimIdx);
    const parentPath = groupPath.slice(0, -1);
    const curIdx = groupPath[groupPath.length - 1];
    const parentNode = parentPath.length ? this.getNodeAtPath(outline, parentPath) : null;
    const siblings: any[] = parentPath.length ? (parentNode?.children || []) : outline;
    for (let i = curIdx + dir; i >= 0 && i < siblings.length; i += dir) {
      if (siblings[i].item_id === null) return { type: "group", ref: [...parentPath, i], dim: dimIdx };
    }
    const entries = axis === "row" ? this.rows : this.cols;
    for (let i = curIdx + dir; i >= 0 && i < siblings.length; i += dir) {
      if (siblings[i].item_id !== null) {
        const sibPath = [...parentPath, i];
        const leafIdx = entries.findIndex((e) => JSON.stringify(e.path) === JSON.stringify(sibPath));
        if (leafIdx >= 0) return { type: "leaf", ref: leafIdx };
      }
    }
    return null;
  }

  // Native arrow nav: row Left=parent / Right=child, col Up=parent / Down=child
  private headerNavTo(dir: "parent" | "child") {
    const he = this.headerEdit;
    if (!he) return;
    const outline = this.dimOutlineFor(he.axis, he.dimIdx ?? 0);
    let target: { type: "leaf" | "group"; ref: number | number[]; dim?: number } | null = null;

    if (dir === "parent") {
      if (he.type === "band") {
        // Innermost group band of the same dim enclosing this item band
        const bands = he.axis === "row" ? this.rowBands : this.colBands;
        const parentBand = bands
          .filter((b) => b.is_group && (b.dim ?? 0) === (he.dimIdx ?? 0) && b.level < (he.bandLevel ?? 0) && b.start <= (he.bandStart ?? -1) && (he.bandStart ?? -1) <= b.end)
          .sort((a, b) => b.level - a.level)[0];
        if (parentBand?.path) target = { type: "group", ref: parentBand.path, dim: he.dimIdx ?? 0 };
      } else {
        const path = he.type === "group" ? he.groupPath : this.leafOutlinePath(he.axis, he.index!);
        if (path && path.length > 1) target = { type: "group", ref: path.slice(0, -1), dim: he.dimIdx ?? 0 };
      }
    } else {
      // child: bands step into their first leaf; only groups have outline children
      if (he.type === "band" && he.bandStart !== undefined) {
        target = { type: "leaf", ref: he.bandStart };
      } else if (he.type === "group" && he.groupPath) {
        const node = this.getNodeAtPath(outline, he.groupPath);
        const first = node?.children?.[0];
        if (first) {
          const childPath = [...he.groupPath, 0];
          if (first.item_id === null) target = { type: "group", ref: childPath, dim: he.dimIdx ?? 0 };
          else {
            const entries = he.axis === "row" ? this.rows : this.cols;
            const leafIdx = entries.findIndex((e) => JSON.stringify(e.path) === JSON.stringify(childPath));
            if (leafIdx >= 0) target = { type: "leaf", ref: leafIdx };
          }
        }
      }
    }
    if (!target) return;
    // Commit current edit, then open editor on target (native commit_and_navigate_to)
    const heRef = he;
    he.committing = true;
    const newName = this.sanitizeLabelText(he.input.value);
    const doRename = newName && newName !== he.origName;
    const finish = async () => {
      this.store.suspendNotify();
      let failed = false;
      try {
        if (doRename) {
          try {
            if (heRef.type === "group") {
              const node = this.getNodeAtPath(outline, heRef.groupPath!);
              if (node?.node_id) await this.store.api.renameGroupNode(heRef.dimId, node.node_id, newName);
            } else if (heRef.itemId) {
              await this.store.api.renameDimensionItem(heRef.dimId, heRef.itemId, newName);
            }
            this.store.invalidateDimCache(heRef.dimId);
            this.store.markDirty();
            this.store.refreshModel();
            const v = this.store.viewOf(this.gid);
            if (v) await this.store.loadView(v.viewId);
          } catch (e: any) { failed = true; }
        }
      } finally {
        // No repaint on failure — the editor input must survive for refocus.
        if (!failed && doRename) this.refresh();
        this.store.resumeWhenQuiet();
      }
      if (failed) {
        await alertDialog("Duplicate Name", `'${newName}' already exists in this ${heRef.axis} dimension.`);
        if (heRef.input.isConnected && this.headerEdit === heRef) { heRef.committing = false; heRef.input.focus(); heRef.input.select(); }
        return;
      }
      heRef.input.remove();
      if (this.headerEdit === heRef) this.headerEdit = null;
      if (target!.type === "leaf") this.startHeaderLeafEdit(heRef.axis, target!.ref as number);
      else this.startGroupHeaderEdit(heRef.axis, target!.ref as number[], target!.dim ?? 0);
    };
    finish();
  }

  private leafOutlinePath(axis: "row" | "col", index: number): number[] | null {
    const entries = axis === "row" ? this.rows : this.cols;
    const e = entries[index];
    if (!e?.item_id) return null;
    const info = this.findItemNodeId(this.dimOutlineFor(axis, e.dim ?? 0), e.item_id);
    if (!info.nodeId) return null;
    return [...info.parentPath, info.indexInParent];
  }

  // Stacked-mode fallback: popup rename dialog (native rename_header_hit)
  private async renameGroupDialog(axis: "row" | "col", groupPath: number[], dimIdx = 0) {
    const v = this.store.viewOf(this.gid);
    if (!v) return;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return;
    const outline = this.dimOutlineFor(axis, dimIdx);
    const node = this.getNodeAtPath(outline, groupPath);
    const cur = node?.label ?? "";
    const newName = await inputDialog(axis === "row" ? "Rename Row Group" : "Rename Column Group", cur, "Group name");
    if (!newName || !newName.trim() || newName.trim() === cur) return;
    if (!node?.node_id) return;
    try {
      await this.mutateAndReload(dimIds[dimIdx], () => this.store.api.renameGroupNode(dimIds[dimIdx], node.node_id, newName.trim()));
    } catch (e: any) { await alertDialog("Duplicate Group Label", e?.message || String(e)); }
  }

  // ---- Copy/Paste ----
  private async doCopy() {
    const text = await this.store.copySelectionToClipboard(this.gid);
    if (text) { try { await navigator.clipboard.writeText(text); } catch { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); } }
  }

  private async doPaste() {
    let text = "";
    try { text = await navigator.clipboard.readText(); } catch { text = (await inputDialog("Paste", "", "Paste TSV data")) || ""; }
    if (text) this.store.pasteFromClipboard(text, this.gid);
  }

  // ---- Context menu (matches native matrix_grid.py contextMenuEvent) ----
  private showContextMenu(e: MouseEvent, axis: "row" | "col" | "cell") {
    const existing = document.querySelector(".ctx-menu");
    if (existing) existing.remove();
    const menu = el("div", { class: "ctx-menu" });
    const v = this.store.viewOf(this.gid);
    if (!v) { return; }

    const close = (ev: MouseEvent) => { if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener("mousedown", close); } };

    const addItem = (label: string, fn: () => void, enabled = true, title = label) => {
      const item = el("div", { class: "ctx-item" + (enabled ? "" : " disabled"), title }, [label]);
      if (enabled) {
        item.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
        item.addEventListener("click", (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          menu.remove();
          document.removeEventListener("mousedown", close);
          fn();
        });
      }
      menu.appendChild(item);
    };
    const addSep = () => menu.appendChild(el("div", { class: "ctx-sep" }));

    // Count selected items for label suffixes — leaf rows only (NN2: a
    // selectGroup range under Outline includes label rows, which aren't items)
    const selCount = ((this.selMode === "row" || this.selMode === "col")
      ? [...(this.selIndices as Set<number>)].filter((i) => (this.selMode === "row" ? this.rows : this.cols)[i]?.is_leaf).length
      : this.selIndices.size) || 1;
    const selSuffix = selCount > 1 ? ` (${selCount} items)` : "";

    // Check if right-clicking on a group band — native shows only these items
    // Grouping is outside the MVP preview: its items are shown disabled, not hidden.
    const groupBand = this.findGroupBandAt(e.clientX, e.clientY);
    if (groupBand) {
      addItem("Add Aggregate Item…", () => this.addAggregateItem(groupBand.axis, groupBand.path));
      addItem("Ungroup This Group", () => this.ungroupGroup(groupBand.axis, groupBand.path));
      addSep();
    }

    // Axis-specific actions (native: row header → row actions, col header → col actions)
    // Submenu builder — shared by all branches. `checked` emits the existing
    // .ctx-checkmark span (status-bar pattern); items without it stay untouched.
    const addSubmenu = (label: string, items: { label: string; fn: () => void; enabled?: boolean; title?: string; checked?: boolean }[]) => {
      const sub = el("div", { class: "ctx-item ctx-submenu" }, [label + " ▸"]) as HTMLElement;
      const subMenu = el("div", { class: "ctx-menu", style: { display: "none", position: "absolute", left: "100%", top: "0" } });
      for (const it of items) {
        const parts: (string | HTMLElement)[] = [];
        if (typeof it.checked === "boolean") parts.push(el("span", { class: "ctx-checkmark" }, [it.checked ? "✓" : ""]) as HTMLElement);
        parts.push(it.label);
        const mi = el("div", { class: "ctx-item" + (it.enabled === false ? " disabled" : ""), title: it.title || it.label }, parts);
        if (it.enabled !== false) {
          mi.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
          mi.addEventListener("click", (ev) => {
            ev.preventDefault(); ev.stopPropagation();
            menu.remove();
            document.removeEventListener("mousedown", close);
            it.fn();
          });
        }
        subMenu.appendChild(mi);
      }
      sub.appendChild(subMenu);
      sub.addEventListener("mouseenter", () => { subMenu.style.display = "block"; });
      sub.addEventListener("mouseleave", () => { subMenu.style.display = "none"; });
      menu.appendChild(sub);
    };

    const addAxisActions = (ax: "row" | "col") => {
      const dimIds = ax === "row" ? v.rowDimIds : v.colDimIds;
      if (!dimIds.length) return;

      addItem(`Add Group…${selSuffix}`, () => this.addGroupForAxis(ax));
      addItem(`Move Selection To Group…${selSuffix}`, () => this.moveToGroup(ax));
      addItem(`Ungroup Selection${selSuffix}`, () => this.ungroupItems(ax));
      addSep();
      addItem("Insert Before", () => this.insertRelative(ax, false));
      addItem("Insert After", () => this.insertRelative(ax, true));
    };

    if (axis === "row") {
      addAxisActions("row");
      addSep();
      // Per-view header presentation (bundle pref, not model data).
      const curMode = v.presentation === "outline" ? "outline" : "normal";
      addSubmenu("Presentation", [
        { label: "Normal", checked: curMode === "normal", fn: () => this.store.setPresentation(v.viewId, "normal") },
        { label: "Outline", checked: curMode === "outline", fn: () => this.store.setPresentation(v.viewId, "outline") },
      ]);
    } else if (axis === "col") {
      addAxisActions("col");
    } else {
      // Cell context: native shows Row / Column / Mode submenus
      const rowDimIds = v.rowDimIds;
      const colDimIds = v.colDimIds;
      const hasRow = rowDimIds.length > 0;
      const hasCol = colDimIds.length > 0;

      if (hasRow) {
        addSubmenu("Row", [
          { label: `Add Group…${selSuffix}`, fn: () => this.addGroupForAxis("row") },
          { label: `Move Selection To Group…${selSuffix}`, fn: () => this.moveToGroup("row") },
          { label: `Ungroup Selection${selSuffix}`, fn: () => this.ungroupItems("row") },
          { label: "", fn: () => {}, enabled: false },
          { label: "Insert Before", fn: () => this.insertRelative("row", false) },
          { label: "Insert After", fn: () => this.insertRelative("row", true) },
        ]);
      }
      if (hasCol) {
        addSubmenu("Column", [
          { label: `Add Group…${selSuffix}`, fn: () => this.addGroupForAxis("col") },
          { label: `Move Selection To Group…${selSuffix}`, fn: () => this.moveToGroup("col") },
          { label: `Ungroup Selection${selSuffix}`, fn: () => this.ungroupItems("col") },
          { label: "", fn: () => {}, enabled: false },
          { label: "Insert Before", fn: () => this.insertRelative("col", false) },
          { label: "Insert After", fn: () => this.insertRelative("col", true) },
        ]);
      }
      if (hasRow || hasCol) addSep();
      addItem("Edit Cell", () => this.startEdit(this.selRow, this.selCol));
      addItem("Clear Override", () => this.store.clearActiveOverride(this.gid), this.store.activeCell(this.gid)?.explain?.source === "override");
      const errSrc = this.store.activeCell(this.gid)?.explain?.error_source;
      if (errSrc) {
        addItem("Go to Source Rule", () => this.store.goToErrorSource(errSrc.rule_id!, errSrc.span, this.gid),
          !!errSrc.rule_id, "Select the rule whose dead reference produced this error");
      }
      addItem("Set Rule…", async () => {
        const text = await inputDialog("Set Value or Rule", "", SET_RULE_PLACEHOLDER);
        if (text) this.store.applyInput(text, undefined, this.gid);
      });
      addSep();
      addItem("Copy", () => this.doCopy());
      addItem("Paste", () => this.doPaste());
    }

    menu.style.left = e.clientX + "px";
    menu.style.top = e.clientY + "px";
    document.body.appendChild(menu);
    setTimeout(() => document.addEventListener("mousedown", close), 0);
  }

  private findGroupBandAt(clientX: number, clientY: number): { axis: "row" | "col"; path: number[]; band: Band } | null {
    // Check if the click is within a group band element
    const target = document.elementFromPoint(clientX, clientY) as HTMLElement;
    if (!target) return null;
    // Outline mode: label rows aren't .ml-band — resolve deterministically
    // via dataset.rowIdx → entry → matching group band (KK1, no textContent).
    let oe: HTMLElement | null = target;
    while (oe) {
      if (oe.classList?.contains("ml-outline-label")) {
        const row = this.rows[Number(oe.dataset.rowIdx)];
        const band = row
          ? this.rowBands.find((b) => b.is_group && (b.dim ?? 0) === (row.dim ?? 0) && this.pathKey(b.path) === this.pathKey(row.path)) ?? null
          : null;
        return band ? { axis: "row", path: band.path!, band } : null;
      }
      oe = oe.parentElement;
    }
    // Walk up to find a band element
    let el: HTMLElement | null = target;
    while (el) {
      if (el.classList && el.classList.contains("ml-band")) {
        // Determine which axis by checking parent layer
        const parent = el.parentElement;
        if (parent?.classList.contains("ml-row-headers")) {
          // Find the matching row band
          for (const band of this.rowBands) {
            if (band.is_group && band.path && band.label === el.textContent?.replace(/[▼▶▸«»]/g, "").trim()) {
              return { axis: "row", path: band.path, band };
            }
          }
        } else if (parent?.classList.contains("ml-col-headers")) {
          for (const band of this.colBands) {
            if (band.is_group && band.path && band.label === el.textContent?.replace(/[▼▶▸«»]/g, "").trim()) {
              return { axis: "col", path: band.path, band };
            }
          }
        }
        return null;
      }
      el = el.parentElement;
    }
    return null;
  }

  private async addAggregateItem(axis: "row" | "col", groupPath: number[]) {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return;
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const dim = this.store.dimCache.get(dimId);
    if (!dim?.outline) { await alertDialog("No Outline", "No outline for this dimension."); return; }
    const groupNode = this.getNodeAtPath(dim.outline, groupPath);
    if (!groupNode || groupNode.item_id !== null) { await alertDialog("Not a Group", "The selected node is not a group."); return; }
    let groupNodeId = groupNode.node_id;
    if (!groupNodeId) {
      const children = (groupNode.children || []).map((c: any) => ({ label: c.label, item_id: c.item_id }));
      const r = await this.store.api.ensureGroupInGraph(dimId, groupNode.label, children);
      groupNodeId = r?.data?.group_node_id;
    }
    if (!groupNodeId) { await alertDialog("Error", "Could not resolve group node ID."); return; }
    const name = await inputDialog("Add Aggregate Item", "Total", "Aggregate item name");
    if (!name || !name.trim()) return;
    try {
      await this.mutateAndReload(dimId, () => this.store.api.createAggregateItem(dimId, groupNodeId, name.trim()));
    } catch (e: any) { await alertDialog("Add Aggregate Failed", e?.message || String(e)); }
  }

  private async ungroupGroup(axis: "row" | "col", groupPath: number[]) {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return;
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const dim = this.store.dimCache.get(dimId);
    if (!dim?.outline) return;
    const groupNode = this.getNodeAtPath(dim.outline, groupPath);
    if (!groupNode || groupNode.item_id !== null) return;
    const itemIds: string[] = [];
    const collect = (nodes: any[]) => {
      for (const n of nodes) {
        if (n.item_id) itemIds.push(n.item_id);
        if (n.children) collect(n.children);
      }
    };
    collect(groupNode.children || []);
    if (!itemIds.length) { await alertDialog("Empty Group", "No items in this group."); return; }
    const ok = await confirmDialog("Ungroup", `Ungroup "${groupNode.label}"? This will move ${itemIds.length} item(s) to root.`, "Ungroup", true);
    if (!ok) return;
    try {
      await this.mutateAndReload(dimId, () => this.store.api.ungroupItems(dimId, itemIds));
    } catch (e: any) { await alertDialog("Ungroup Failed", e?.message || String(e)); }
  }

  private async deleteGroup(axis: "row" | "col", groupPath: number[]) {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) return;
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const dim = this.store.dimCache.get(dimId);
    if (!dim?.outline) return;
    const groupNode = this.getNodeAtPath(dim.outline, groupPath);
    if (!groupNode || groupNode.item_id !== null || !groupNode.node_id) return;
    const ok = await confirmDialog("Delete Group", `Delete group "${groupNode.label}" and all its children?`, "Delete", true);
    if (!ok) return;
    try {
      await this.mutateAndReload(dimId, () => this.store.api.deleteGroup(dimId, groupNode.node_id));
    } catch (e: any) { await alertDialog("Delete Failed", e?.message || String(e)); }
  }

  // Contiguous leaf indices on an axis (native: sel_mode == axis, all leaf,
  // contiguous). Falls back to the current single row/col when the selection
  // mode does not match.
  private contiguousLeafIndices(axis: "row" | "col"): number[] | null {
    const entries = axis === "row" ? this.rows : this.cols;
    let indices: number[];
    if (this.selMode === axis && this.selIndices.size > 0) {
      indices = [...(this.selIndices as Set<number>)].sort((a, b) => a - b);
    } else {
      const cur = axis === "row" ? this.selRow : this.selCol;
      indices = cur >= 0 ? [cur] : [];
    }
    if (!indices.length) return null;
    for (const i of indices) {
      if (i < 0 || i >= entries.length || !entries[i].is_leaf) return null;
    }
    for (let i = 1; i < indices.length; i++) {
      if (indices[i] !== indices[i - 1] + 1) return null;
    }
    return indices;
  }

  /** Auto-name for a new dimension item — delegates to the shared
   *  UiOptions.newItemNaming schema generator (itemNames.ts). */
  private uniqueItemName(existing: Set<string>, dimId: string): string {
    return newItemName(this.store.state.options.newItemNaming, this.store.dimName(dimId), existing);
  }

  /** Run a dimension mutation under suspended notify(), then the standard
   *  markDirty → cache invalidate → view reload → model refresh tail: every
   *  step's notify() — and the async engine echoes it schedules — would
   *  otherwise repaint a half-applied intermediate state. Suspension paints
   *  the final state once; the echo tail coalesces until quiet (same
   *  contract as executeDrop). */
  private async mutateAndReload(dimId: string, op: () => Promise<unknown>) {
    this.store.suspendNotify();
    try {
      await op();
      this.store.markDirty();
      this.store.invalidateDimCache(dimId);
      const v = this.store.viewOf(this.gid);
      if (v) await this.store.loadView(v.viewId);
      void this.store.refreshModel();
    } finally {
      this.refresh();
      this.store.resumeWhenQuiet();
    }
  }

  private async insertRelative(axis: "row" | "col", after: boolean) {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (dimIds.length !== 1) { await alertDialog("Multiple Dimensions", "Insert requires exactly one dimension on this axis."); return; }
    const dimId = dimIds[0];
    const entries = axis === "row" ? this.rows : this.cols;

    // Native: one new item per selected contiguous leaf, no name prompt
    const indices = this.contiguousLeafIndices(axis);
    if (!indices) { await alertDialog("Insert", "Select contiguous leaf items first."); return; }
    const anchorIndex = after ? indices[indices.length - 1] : indices[0];
    const anchorEntry = entries[anchorIndex];
    if (!anchorEntry?.item_id) { await alertDialog("No Selection", "Select a leaf item first."); return; }

    try {
      await this.mutateAndReload(dimId, async () => {
        const existingNames = new Set(this.store.dimItems(dimId).map((it) => it.name));
        const createdIds: string[] = [];
        for (let i = 0; i < indices.length; i++) {
          const name = this.uniqueItemName(existingNames, dimId);
          existingNames.add(name);
          const r: any = await this.store.api.createDimensionItem(dimId, name);
          const id = typeof r === "string" ? r : (r?.data?.id ?? r?.data?.item_id ?? r?.id ?? r?.item_id ?? (typeof r?.data === "string" ? r.data : null));
          if (id) createdIds.push(id);
        }
        if (!createdIds.length) return;

        // Rebuild the flat item order: created items land right before/after the anchor
        this.store.invalidateDimCache(dimId);
        await this.store.ensureDimCache([dimId]);
        const items = this.store.dimItems(dimId);
        const remaining = items.filter((it) => !createdIds.includes(it.id));
        const anchorPos = remaining.findIndex((it) => it.id === anchorEntry.item_id);
        const insertPos = anchorPos >= 0 ? anchorPos + (after ? 1 : 0) : remaining.length;
        const newOrder = [...remaining.slice(0, insertPos).map((it) => it.id), ...createdIds, ...remaining.slice(insertPos).map((it) => it.id)];
        await this.store.api.setDimensionItemOrder(dimId, newOrder);

        // If the anchor is in the outline graph, place the new items there too
        await this.placeCreatedAfter(axis, dimId, anchorEntry.item_id!, createdIds, after);
      });
    } catch (e: any) { await alertDialog("Insert Failed", e?.message || String(e)); }
  }

  // Shared placement for freshly created items into the outline graph right
  // before/after the anchor item (native Insert rules — after an aggregate
  // inside a group lands outside it; before the first child lands before the
  // group). No-op when the anchor isn't graphed — ungraphed items display in
  // item order, where the create already appended them.
  private async placeCreatedAfter(axis: "row" | "col", dimId: string, anchorItemId: string, createdIds: string[], after = true) {
    const v = this.store.viewOf(this.gid);
    const dimIds = axis === "row" ? (v?.rowDimIds ?? []) : (v?.colDimIds ?? []);
    const outline = this.dimOutlineFor(axis, Math.max(0, dimIds.indexOf(dimId)));
    const anchorInfo = this.findItemNodeId(outline, anchorItemId);
    if (!anchorInfo.nodeId) return;
    const inGroup = anchorInfo.parentPath.length > 0;
    const anchorNode = this.getNodeAtPath(outline, [...anchorInfo.parentPath, anchorInfo.indexInParent]);
    const parentNode = inGroup ? this.getNodeAtPath(outline, anchorInfo.parentPath) : null;
    const grandPath = this.parentPath(anchorInfo.parentPath);
    const grandNode = grandPath.length ? this.getNodeAtPath(outline, grandPath) : null;
    let parentNodeId: string | null;
    let anchorNodeId: string | null;
    let position: string;
    if (after && anchorNode?.is_aggregate && inGroup) {
      // After an aggregate inside a group → outside, after the group
      parentNodeId = grandNode?.node_id ?? null;
      anchorNodeId = parentNode?.node_id ?? null;
      position = "after";
    } else if (!after && inGroup && anchorInfo.indexInParent === 0) {
      // Before the first child of a group → outside, before the group
      parentNodeId = grandNode?.node_id ?? null;
      anchorNodeId = parentNode?.node_id ?? null;
      position = "before";
    } else {
      parentNodeId = parentNode?.node_id ?? null;
      anchorNodeId = anchorInfo.nodeId;
      position = after ? "after" : "before";
    }
    if (!anchorNodeId) position = "last"; // before/after require an anchor
    await this.store.api.placeItemNodes(dimId, createdIds, parentNodeId, anchorNodeId, position);
  }

  private getNodeAtPath(nodes: any[], path: number[]): any {
    let current = nodes;
    for (const idx of path) {
      if (!current || idx >= current.length) return null;
      current = current[idx].children || [];
    }
    // Return the node at the path (not its children)
    let node = null;
    let children = nodes;
    for (const idx of path) {
      if (!children || idx >= children.length) return null;
      node = children[idx];
      children = node.children || [];
    }
    return node;
  }

  private async addGroupForAxis(axis: "row" | "col") {
    const v = this.store.viewOf(this.gid);
    if (!v) { await alertDialog("No Active View", "Open a view first."); return; }
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) { await alertDialog("No Dimensions", `No dimensions on the ${axis} axis.`); return; }
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension to group?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const label = await inputDialog("Add Group", "", "Group name");
    if (!label || !label.trim()) return;

    // Qt parity: validate against existing groups and item names.
    await this.store.ensureDimCache([dimId]);
    const dim = this.store.dimCache.get(dimId);
    const existingGroups = dim?.outline ? this.collectGroups(dim.outline) : [];
    const cleanName = label.trim().toLowerCase();
    for (const g of existingGroups) {
      if (g.label.toLowerCase() === cleanName) {
        await alertDialog("Duplicate Group Name", `A group named '${label.trim()}' already exists in this dimension.`);
        return;
      }
    }
    for (const it of dim?.items || []) {
      if (it.name.trim().toLowerCase() === cleanName) {
        await alertDialog("Name Conflict", `The name '${label.trim()}' is already used by an item in this dimension.`);
        return;
      }
    }

    // Qt parity: when groups exist, ask where to place the new group.
    let parentGroupId: string | undefined;
    if (existingGroups.length) {
      const chosen = await pickDialog("Add inside:", ["(root)", ...existingGroups.map((g) => g.label)]);
      if (!chosen) return;
      if (chosen !== "(root)") parentGroupId = existingGroups.find((g) => g.label === chosen)?.node_id;
    }

    // Collect selected item IDs — they are attached as children in the same
    // create_group call (the engine garbage-collects empty groups, so a
    // separate move_items_to_group would target a deleted node).
    const sel = axis === "row" ? this.selRow : this.selCol;
    const entries = axis === "row" ? this.rows : this.cols;
    const selEntry = entries[sel];
    const itemIds: string[] = [];
    if (selEntry?.is_leaf && selEntry.item_id) {
      if (this.selMode === axis) {
        const idxs = this.selIndices.size ? [...this.selIndices] : [sel];
        for (const i of idxs) {
          const e = entries[i];
          if (e?.is_leaf && e.item_id) itemIds.push(e.item_id);
        }
      } else {
        itemIds.push(selEntry.item_id);
      }
    }
    try {
      await this.mutateAndReload(dimId, () => this.store.api.createGroup(dimId, label.trim(), parentGroupId, itemIds.length ? itemIds : undefined));
    } catch (e: any) {
      await alertDialog("Create Group Failed", e?.message || String(e));
    }
  }

  private async moveToGroup(axis: "row" | "col") {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) { await alertDialog("No Dimensions", `No dimensions on the ${axis} axis.`); return; }
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const dim = this.store.dimCache.get(dimId);
    if (!dim?.outline) { await alertDialog("No Groups", "No groups defined. Create a group first."); return; }
    const groups = this.collectGroups(dim.outline);
    if (!groups.length) { await alertDialog("No Groups", "No groups available."); return; }
    const groupNames = groups.map((g) => g.label);
    const chosenName = await pickDialog("Move to Group", groupNames);
    if (!chosenName) return;
    const group = groups.find((g) => g.label === chosenName.trim());
    if (!group) return;
    const entries = axis === "row" ? this.rows : this.cols;
    const selectedItemIds: string[] = [];
    if (this.selMode === axis) {
      for (const idx of this.selIndices as Set<number>) {
        const entry = entries[idx];
        if (entry?.is_leaf && entry.item_id) selectedItemIds.push(entry.item_id);
      }
    } else if (this.selMode === "cell") {
      const entry = entries[axis === "row" ? this.selRow : this.selCol];
      if (entry?.is_leaf && entry.item_id) selectedItemIds.push(entry.item_id);
    }
    if (!selectedItemIds.length) { await alertDialog("No Selection", "No items selected."); return; }
    try {
      await this.mutateAndReload(dimId, () => this.store.api.moveItemsToGroup(dimId, selectedItemIds, group.node_id));
    } catch (e: any) { await alertDialog("Move Failed", e?.message || String(e)); }
  }

  private async ungroupItems(axis: "row" | "col") {
    const v = this.store.viewOf(this.gid)!;
    const dimIds = axis === "row" ? v.rowDimIds : v.colDimIds;
    if (!dimIds.length) { await alertDialog("No Dimensions", `No dimensions on the ${axis} axis.`); return; }
    let dimId = dimIds[0];
    if (dimIds.length > 1) {
      const dimNames = dimIds.map((id) => this.store.dimName(id));
      const chosen = await pickDialog("Which dimension?", dimNames);
      if (!chosen) return;
      const dim = this.store.state.dimensions.find((d) => d.name === chosen.trim());
      if (!dim) { await alertDialog("Not Found", "Dimension not found."); return; }
      dimId = dim.id;
    }
    const entries = axis === "row" ? this.rows : this.cols;
    const selectedItemIds: string[] = [];
    if (this.selMode === axis) {
      for (const idx of this.selIndices as Set<number>) {
        const entry = entries[idx];
        if (entry?.is_leaf && entry.item_id) selectedItemIds.push(entry.item_id);
      }
    } else if (this.selMode === "cell") {
      const entry = entries[axis === "row" ? this.selRow : this.selCol];
      if (entry?.is_leaf && entry.item_id) selectedItemIds.push(entry.item_id);
    }
    if (!selectedItemIds.length) { await alertDialog("No Selection", "No items selected."); return; }
    try {
      await this.mutateAndReload(dimId, () => this.store.api.ungroupItems(dimId, selectedItemIds));
    } catch (e: any) { await alertDialog("Ungroup Failed", e?.message || String(e)); }
  }

  private collectGroups(nodes: any[]): { node_id: string; label: string }[] {
    const groups: { node_id: string; label: string }[] = [];
    const walk = (ns: any[]) => {
      for (const n of ns) {
        if (n.item_id === null && n.children && n.children.length > 0) {
          groups.push({ node_id: n.node_id, label: n.label });
          walk(n.children);
        }
      }
    };
    walk(nodes);
    return groups;
  }

  /** Optional hook the host sets to make view tabs drag-out-able (aggregate panes). */
  onViewTab: ((tabEl: HTMLElement, viewId: string) => void) | null = null;
  /** The tab band's EMPTY area is the pane's drag surface — wired by ViewArea to
   *  drag the views unit (a solo views pane has no caption of its own). */
  onPaneHandle: ((tabbarEl: HTMLElement) => void) | null = null;

  private closeTab(viewId: string) {
    void this.store.closeViewTab(this.effGid(), viewId);
  }
}
