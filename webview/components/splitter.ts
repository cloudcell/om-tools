import { el } from "../dom";

/** Draggable border between a panel and the grid (T-045), like the sashes in VS Code.
 *
 *  - Drag: resize within [min, max()]. Below the minimum the panel collapses at once (before the
 *    mouse is released); dragging back past min + REOPEN_SNAP opens it again. Escape during a drag
 *    restores size and state.
 *  - Collapsed: `collapsed` class on the element (the left column turns it into a strip with a grip).
 *    Click opens the panel at its previous size, drag opens it under the mouse.
 *  - Double-click on an open splitter: default size.
 *  - Keyboard: arrows ±10 px (Shift ±50), the arrow towards the edge at the minimum collapses,
 *    Enter collapses / expands.
 *
 *  The owner keeps the size and applies it (CSS variable, classes) in `apply`; `size` is always the
 *  expanded size, also while collapsed. `commit` runs once per finished gesture, to persist. */
export interface SplitterOptions {
  /** "x": vertical line, sizes a width; "y": horizontal line, sizes a height. */
  axis: "x" | "y";
  /** +1: moving right / down makes the panel bigger (left column); -1: moving left / up (bottom panel). */
  grow: 1 | -1;
  min: number;
  max: () => number;
  defaultSize: number;
  /** Room the collapsed panel still takes (strip or tab row) — where a drag from collapsed starts. */
  collapsedSize: number;
  /** For tooltips: "the left panel", "the bottom panel". */
  label: string;
  /** Centered grabber pill on the sash (macOS sheet/panel handle): the same handle
   *  in both states — click toggles, drag resizes. Lets a collapsed panel reserve
   *  zero pixels (collapsedSize: 0) while keeping a discoverable handle. */
  grip?: boolean;
  get: () => { size: number; collapsed: boolean };
  apply: (size: number, collapsed: boolean) => void;
  commit: () => void;
}

/** Pointer movement below this counts as a click, not a drag. */
const CLICK_SLOP = 3;
/** How far above the dismiss point the pull must reach to re-open a collapsed
 *  panel — the deadband between the two thresholds. Without it, any position
 *  that satisfies both "expanded collapses" and "collapsed re-opens" flips the
 *  panel on every frame (the jitter seen near the collapsed size). */
const REOPEN_SNAP = 24;

export class Splitter {
  readonly el: HTMLElement;
  /** A click that just opened the panel: the dblclick that follows it must not reset the size. */
  private openedByClickAt = 0;
  /** The centered grabber (option `grip`) — its click toggles in either direction. */
  private gripEl?: HTMLElement;

  constructor(private o: SplitterOptions) {
    this.el = el("div", {
      class: `splitter splitter-${o.axis}`,
      role: "separator",
      tabindex: "0",
      "aria-orientation": o.axis === "x" ? "vertical" : "horizontal",
    });
    this.el.addEventListener("pointerdown", (e) => this.beginDrag(e, this.el));
    if (o.grip) {
      // The grip is a wider invisible hit area carrying the visible pill; its own
      // pointerdown forwards to the same drag machinery (a no-move click toggles).
      this.gripEl = el("div", { class: "splitter-grip" });
      this.el.classList.add("has-grip");
      this.gripEl.addEventListener("pointerdown", (e) => {
        e.stopPropagation();   // the sash's own pointerdown must not start a second drag
        this.beginDrag(e, this.gripEl!);
      });
      this.el.appendChild(this.gripEl);
    }
    this.el.addEventListener("dblclick", () => this.onDoubleClick());
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    this.el.addEventListener("pointerenter", () => { this.snapBand(); });
    this.el.addEventListener("pointerleave", () => { this.snapBand(); });
    // The hairline paints at rest too — snap it to device pixels once mounted.
    requestAnimationFrame(() => this.snapBand());
    this.sync();
  }

  /** The 1px separator hairline (and the 2px hover band) is gradient-centred on
   *  the sash — at a fractional sash
   *  position it smears (looks thinner than a crisp 2px). Offset the gradient
   *  so the band lands on integer bounds; re-snap on every move since the sash
   *  travels with its own drag. */
  private snapBand() {
    const r = this.el.getBoundingClientRect();
    const c = (this.o.axis === "x" ? r.x : r.y) + (this.o.axis === "x" ? r.width : r.height) / 2;
    const s = Math.round(c) - c;
    this.el.style.backgroundPosition = this.o.axis === "x" ? `${s}px 0` : `0 ${s}px`;
  }

  /** Refresh class, tooltip and ARIA from the owner's state. */
  sync() {
    const { size, collapsed } = this.o.get();
    this.el.classList.toggle("collapsed", collapsed);
    this.el.title = collapsed
      ? `Drag or click to show ${this.o.label}`
      : `Drag to resize ${this.o.label}, drag to the edge to hide. Double-click: default size`;
    this.el.setAttribute("aria-label", `Resize ${this.o.label}`);
    // APG splitter: role=separator can't take aria-expanded — collapse is valuenow 0,
    // so the range starts at 0 and max is floored at the live size (max() under-reads
    // before the first layout, which would otherwise leave now > max).
    const vmax = Math.max(this.o.min, Math.round(this.o.max()), Math.round(size));
    this.el.setAttribute("aria-valuemin", "0");
    this.el.setAttribute("aria-valuemax", String(vmax));
    this.el.setAttribute("aria-valuenow", String(collapsed ? 0 : Math.round(size)));
    if (this.gripEl) this.gripEl.title = collapsed ? `Show ${this.o.label}` : `Hide ${this.o.label}`;
  }

  /** Expand or collapse from code (a tab click on the collapsed bottom panel, View menu). */
  setCollapsed(collapsed: boolean) {
    const { size, collapsed: was } = this.o.get();
    if (was === collapsed) return;
    this.set(this.clampSize(size), collapsed);
    this.o.commit();
  }

  /** Start a drag from this splitter or from another handle (the tab row of the collapsed bottom panel). */
  beginDrag(e: PointerEvent, handle: HTMLElement) {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = { ...this.o.get() };
    // get() reports rendered truth; the owner's flag can lag a session merge —
    // apply() once up front re-syncs it (a same-value write when consistent).
    this.o.apply(start.size, start.collapsed);
    const startPos = this.pos(e);
    const visibleStart = start.collapsed ? this.o.collapsedSize : start.size;
    // Read the bounds once up front: max() reads layout (pane.clientHeight), and calling
    // it per frame right after the height write forces a synchronous reflow of the whole
    // view area — on a heavy grid that makes the sash trail the pointer.
    const minPx = this.o.min;
    const maxPx = Math.max(minPx, this.o.max());
    let moved = false;
    let last: PointerEvent = e;
    let frame = 0;
    let lastSize = start.size, lastCollapsed = start.collapsed;
    this.snapBand();

    const update = (ev: PointerEvent) => {
      const delta = (this.pos(ev) - startPos) * this.o.grow;
      if (Math.abs(delta) >= CLICK_SLOP && !moved) {
        // The press just became a drag — only now does the accent hairline and
        // the global resize cursor appear. A bare click must paint neither.
        moved = true;
        this.el.classList.add("dragging");
        document.body.classList.add(`splitter-dragging-${this.o.axis}`);
      }
      if (!moved) return;
      const raw = visibleStart + delta;
      // Push-to-dismiss: dragging below the minimum collapses — requiring a deeper
      // pull than min/2 left the panel visibly "stuck" near the window edge with no
      // pointer room left. The re-open threshold must sit strictly ABOVE the dismiss
      // point (minPx + REOPEN_SNAP): a threshold below it makes every raw in the gap
      // satisfy both "expanded collapses" and "collapsed re-opens", toggling the
      // panel on every frame — the jitter seen near the collapsed size.
      const collapsed = lastCollapsed ? raw < minPx + REOPEN_SNAP : raw < minPx;
      const size = Math.round(collapsed ? start.size : Math.max(minPx, Math.min(maxPx, raw)));
      if (size === lastSize && collapsed === lastCollapsed) return;   // pinned — nothing to write
      const wasCollapsed = lastCollapsed;
      lastSize = size; lastCollapsed = collapsed;
      this.o.apply(size, collapsed);                                  // keep the size to reopen with
      if (collapsed !== wasCollapsed) this.sync();                    // ARIA/class refresh on transitions only
      // No snapBand() here: its getBoundingClientRect() right after the height write
      // forces a synchronous reflow of the view area every frame — on a heavy grid the
      // sash trails the pointer. The band is ≤0.5px off mid-gesture; finish() re-snaps.
    };
    const onMove = (ev: PointerEvent) => {
      last = ev;
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; update(last); });
    };
    const finish = (cancel: boolean) => {
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onEsc, true);
      try { handle.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      this.el.classList.remove("dragging");
      document.body.classList.remove(`splitter-dragging-${this.o.axis}`);
      this.snapBand();   // pointer usually still hovers after release — keep the band snapped
      this.sync();   // update() skipped sync() per frame — refresh ARIA/tooltip once at the end
      if (cancel) this.set(start.size, start.collapsed);
      else if (!moved && (start.collapsed || handle === this.gripEl)) {
        // Click: the sash opens a collapsed panel; the grip toggles either way.
        this.set(this.clampSize(start.size), !start.collapsed);
        if (start.collapsed) this.openedByClickAt = Date.now();
      }
      const now = this.o.get();
      if (now.size !== start.size || now.collapsed !== start.collapsed) this.o.commit();
    };
    const onUp = (ev: PointerEvent) => { update(ev); finish(false); };
    const onCancel = () => finish(true);
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(true);
    };

    // Pointer capture is best-effort (it can throw in webviews); tracking on window
    // keeps the drag alive even when capture fails or the pointer leaves the handle.
    try { handle.setPointerCapture(e.pointerId); } catch { /* capture unavailable */ }
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onEsc, true);
  }

  private onDoubleClick() {
    const { collapsed } = this.o.get();
    if (collapsed || Date.now() - this.openedByClickAt < 600) return;
    this.set(this.clampSize(this.o.defaultSize), false);
    this.o.commit();
  }

  private onKey(e: KeyboardEvent) {
    const { size, collapsed } = this.o.get();
    const bigger = this.o.axis === "x" ? (this.o.grow === 1 ? "ArrowRight" : "ArrowLeft") : (this.o.grow === 1 ? "ArrowDown" : "ArrowUp");
    const smaller = this.o.axis === "x" ? (this.o.grow === 1 ? "ArrowLeft" : "ArrowRight") : (this.o.grow === 1 ? "ArrowUp" : "ArrowDown");
    if (e.key === "Enter") {
      this.set(this.clampSize(size), !collapsed);
    } else if (e.key === bigger || e.key === smaller) {
      const step = e.shiftKey ? 50 : 10;
      if (collapsed) {
        if (e.key !== bigger) return;
        this.set(this.clampSize(size), false);
      } else if (e.key === smaller && size <= this.o.min) {
        this.set(size, true);
      } else {
        this.set(this.clampSize(size + (e.key === bigger ? step : -step)), false);
      }
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    this.o.commit();
  }

  private set(size: number, collapsed: boolean) {
    this.o.apply(Math.round(size), collapsed);
    this.sync();
  }

  private clampSize(px: number): number {
    return Math.max(this.o.min, Math.min(Math.max(this.o.min, this.o.max()), px));
  }

  private pos(e: PointerEvent): number {
    return this.o.axis === "x" ? e.clientX : e.clientY;
  }
}
