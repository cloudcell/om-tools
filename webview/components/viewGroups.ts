import { el } from "../dom";
import type { Store, AreaNode } from "../state";
import { MultilevelGrid } from "./multilevelGrid";
import { RulePanel } from "./rulePanel";
import { Splitter } from "./splitter";
import { ViewTabDrag } from "./viewTabDrag";
import { PaneView, type DockController } from "./dockZone";
import { unitGid, unitOfViews } from "../../shared/messages";

/** The workspace area: a split tree of panes. EVERY leaf is a pane — a tab
 *  group of member units (`p:<panel>` / `v:<gid>`) resolved through
 *  `layout.dock.panes[tid]` — rendered identically to an edge zone: solo
 *  member → its own chrome (a panel caption, or the views band itself);
 *  multi → a unit tab strip. A "view pane" is just a pane holding a views
 *  unit; dragging a view tab onto a pane edge splits it (viewTabDrag →
 *  store.moveTab rewrites state.viewArea).
 *
 *  The tree is rebuilt ONLY when the leaf structure changes (signature
 *  compare) — grids and rule panels keep living DOM/subscriptions across
 *  ordinary notifies. */
export class ViewArea {
  private root = el("div", { class: "view-area", "data-tour": "view-area" });
  private grids = new Map<string, MultilevelGrid>();
  /** gid → the views unit's content element (band + grid + rules) — built
   *  every rebuild for each live group, slotted into whichever pane shows it. */
  readonly groupViews = new Map<string, { el: HTMLElement; grid: MultilevelGrid }>();
  private drag: ViewTabDrag;
  private sig = "";
  private subsDispose: (() => void) | null = null;

  constructor(private store: Store, private ctl?: DockController) {
    this.drag = new ViewTabDrag(store);
    if (ctl) ctl.resolveGroupEl = (gid) => this.groupViews.get(gid)?.el ?? null;
  }

  render(): HTMLElement {
    this.rebuild();
    this.store.subscribe(() => this.onNotify());
    return this.root;
  }

  /** Menu/toolbar/keyboard actions act on the focused pane's grid. */
  focusedGrid(): MultilevelGrid | null {
    return this.grids.get(this.store.state.focusedGroup) ?? null;
  }

  gridFor(gid: string): MultilevelGrid | null { return this.grids.get(gid) ?? null; }

  /** What requires a pane rebuild: leaf tids + each views member's rulesOpen
   *  flag (rules live inside the unit's content). Member ORDER/ACTIVE do not —
   *  the strip reconciles cheap DOM. Sizes and view data do NOT (self-refresh). */
  private treeSig(n: AreaNode): string {
    if (n.kind === "pane") {
      const pane = this.store.pane(n.tid);
      const rules = (pane?.members ?? []).map((m) => {
        const g = unitGid(m);
        return g ? `${m}:${this.store.group(g)?.rulesOpen ? 1 : 0}` : "";
      }).join("|");
      return `p:${n.tid}[${rules}]`;
    }
    return `s:${n.dir}(${n.children.map((c) => this.treeSig(c)).join(",")})`;
  }

  private onNotify() {
    // Membership sync BEFORE the tree diff: a hidden panel's emptied leaf must
    // die before the signature is taken, or the stale leaf survives a notify.
    this.store.syncDockMembership();
    const s = this.treeSig(this.store.state.viewArea);
    if (s !== this.sig) { this.rebuild(); return; }
    this.markFocused();
    // Strips refresh on membership/active changes that don't touch the sig —
    // a unit dragged out of a surviving pane must lose its tab row promptly.
    this.ctl?.reconcile();
  }

  private rebuild() {
    this.sig = this.treeSig(this.store.state.viewArea);
    this.subsDispose?.();
    this.grids.clear();
    this.groupViews.clear();
    this.ctl?.leafViews.clear();          // leaf views belong to the build about to be replaced
    const { result, dispose } = this.store.captureSubscriptions(() => {
      // Group content BEFORE the tree: leaves slot these elements by gid.
      for (const g of this.store.state.viewGroups) this.groupViews.set(g.id, this.buildGroupContent(g.id));
      return this.build(this.store.state.viewArea);
    });
    this.subsDispose = dispose;
    this.root.replaceChildren(result);
    this.markFocused();
  }

  private markFocused() {
    const d = this.store.state.layout.dock;
    const focusedTid = this.store.paneTidOfUnit(unitOfViews(this.store.state.focusedGroup));
    this.root.querySelectorAll<HTMLElement>(".va-group").forEach((e) => {
      const was = e.classList.contains("focused");
      const now = e.dataset.tid === focusedTid;
      e.classList.toggle("focused", now);
      // Chromium's damage tracking drops part of the border repaint when the
      // accent->grey flip lands mid-resize — a stale accent edge fragment
      // survives clipped at a composited child's boundary. Re-rendering the
      // card through a layer promotion forces a clean repaint.
      if (was !== now) this.repaint(e);
    });
    void d;
  }

  /** Force a stale-paint-cleared repaint: promote to a composited layer for a
   *  frame, then drop back. Used where border/edge paint has been observed to
   *  desync from the DOM (focus flips and sash drags). */
  private repaint(el_: HTMLElement) {
    el_.style.transform = "translateZ(0)";
    requestAnimationFrame(() => { el_.style.transform = ""; });
  }

  private build(node: AreaNode): HTMLElement {
    if (node.kind === "pane") return this.buildPane(node.tid);
    const wrap = el("div", { class: `va-split va-split-${node.dir}` });
    node.children.forEach((child, i) => {
      const cel = this.build(child);
      const w = node.sizes[i];
      cel.style.flex = `${Number.isFinite(w) && w > 0 ? w : 1} 1 0`;
      wrap.appendChild(cel);
      if (i < node.children.length - 1) wrap.appendChild(this.divider(node, i));
    });
    return wrap;
  }

  /** Sash between split siblings: drags shift flex-grow weight between neighbours
   *  (runtime-only state — no notify, no persistence; splits are session state). */
  private divider(node: Extract<AreaNode, { kind: "split" }>, i: number): HTMLElement {
    const d = el("div", { class: `va-divider va-divider-${node.dir}` });
    const horizontal = node.dir === "x";
    /** The 2px hover band paints centred on the sash — at a fractional sash
     *  position it smears across three device pixels (looks thinner/softer
     *  than a crisp 2px). Offset the gradient so the band lands on integer
     *  bounds and always renders the same. */
    const snapBand = () => {
      const r = d.getBoundingClientRect();
      const c = (horizontal ? r.x : r.y) + (horizontal ? r.width : r.height) / 2;
      const s = Math.round(c) - c;
      d.style.backgroundPosition = horizontal ? `${s}px 0` : `0 ${s}px`;
    };
    /** A hovered sash must read as ONE crisp line — a focused card's accent
     *  border running 1px parallel paints a second line. Suppress only the
     *  card edge that shares the seam (nested splits mean the touching card
     *  is not always a sibling — find it by geometry). */
    let suppressed: HTMLElement[] = [];
    const suppressEdges = (on: boolean) => {
      if (!on) {
        for (const g of suppressed) { g.classList.remove("edge-off-l", "edge-off-r", "edge-off-t", "edge-off-b"); this.repaint(g); }
        suppressed = [];
        return;
      }
      const rc = d.getBoundingClientRect();
      for (const g of this.root.querySelectorAll<HTMLElement>(".va-group")) {
        const gr = g.getBoundingClientRect();
        const spanX = gr.left < rc.right && gr.right > rc.left;
        const spanY = gr.top < rc.bottom && gr.bottom > rc.top;
        const cls = horizontal
          ? (Math.abs(gr.right - rc.left) < 1.5 && spanY ? "edge-off-r" : Math.abs(gr.left - rc.right) < 1.5 && spanY ? "edge-off-l" : null)
          : (Math.abs(gr.bottom - rc.top) < 1.5 && spanX ? "edge-off-b" : Math.abs(gr.top - rc.bottom) < 1.5 && spanX ? "edge-off-t" : null);
        if (cls) { g.classList.add(cls); suppressed.push(g); }
      }
    };
    d.addEventListener("pointerenter", () => { snapBand(); suppressEdges(true); });
    d.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const parent = d.parentElement!;
      const total = (horizontal ? parent.clientWidth : parent.clientHeight) - (node.children.length - 1) * (horizontal ? d.offsetWidth : d.offsetHeight);
      const start = horizontal ? e.clientX : e.clientY;
      // Heal sizes a previously-broken gesture may have left non-finite (a NaN/±Infinity
      // weight renders the pane collapsed and freezes every later drag).
      if (!Number.isFinite(node.sizes[i]) || node.sizes[i] <= 0) node.sizes[i] = 1;
      if (!Number.isFinite(node.sizes[i + 1]) || node.sizes[i + 1] <= 0) node.sizes[i + 1] = 1;
      const w0 = node.sizes[i], w1 = node.sizes[i + 1];
      const pxPerGrow = total / (w0 + w1);
      if (!Number.isFinite(pxPerGrow) || pxPerGrow <= 0) return;
      const min = Math.min(80 / pxPerGrow, (w0 + w1) / 2);
      const kids = [...parent.querySelectorAll<HTMLElement>(":scope > :not(.va-divider)")];
      kids[i].style.flexGrow = String(w0);
      kids[i + 1].style.flexGrow = String(w1);
      const onMove = (ev: PointerEvent) => {
        // Capture below makes this unreachable in practice — but when capture
        // is unavailable a release outside the window never fires pointerup,
        // which would leak this listener and let the sash chase the cursor.
        if (ev.buttons === 0) { done(); return; }
        const delta = ((horizontal ? ev.clientX : ev.clientY) - start) / pxPerGrow;
        const a = Math.min(Math.max(min, w0 + delta), w0 + w1 - min);
        if (!Number.isFinite(a)) return;
        node.sizes[i] = a;
        node.sizes[i + 1] = w0 + w1 - a;
        kids[i].style.flexGrow = String(node.sizes[i]);
        kids[i + 1].style.flexGrow = String(node.sizes[i + 1]);
        snapBand();
      };
      const done = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", done, true);
        window.removeEventListener("pointercancel", done, true);
        snapBand();   // pointer usually still hovers after release — keep the band snapped
        // Same stale-edge-paint workaround as markFocused: continuous flex
        // resizes can leave a neighbour's border fragment on the seam.
        this.repaint(kids[i]);
        this.repaint(kids[i + 1]);
      };
      // Pointer capture is best-effort (it can throw in webviews); without it a
      // release outside the window never fires pointerup here — the listeners
      // leak and the sash keeps chasing the cursor (seen as a ~100px "jump").
      try { d.setPointerCapture(e.pointerId); } catch { /* capture unavailable — window listeners still track */ }
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", done, true);
      window.addEventListener("pointercancel", done, true);
    });
    d.addEventListener("pointerleave", () => { suppressEdges(false); d.style.backgroundPosition = ""; this.repaint(d); });
    return d;
  }

  /** One views unit's content: MultilevelGrid (renders this group's tab strip
   *  + matrix) over its own rules subpane behind a pane separator. The element
   *  is owned by the group and slotted into whichever pane shows the unit —
   *  solo views pane = band + grid + rules, today's chrome exactly. */
  private buildGroupContent(gid: string): { el: HTMLElement; grid: MultilevelGrid } {
    const content = el("div", { class: "group-body" });
    const g = this.store.group(gid);
    const grid = new MultilevelGrid(this.store, gid);
    grid.onViewTab = (t, viewId) => this.drag.attach(t, viewId);
    grid.onPaneHandle = (tabbar) => this.ctl?.drag?.attachHandle(tabbar, unitOfViews(gid));
    this.grids.set(gid, grid);
    content.appendChild(grid.render());
    if (!g) return { el: content, grid };

    if (g.rulesOpen) {
      const rp = new RulePanel(this.store, gid);
      const rules = rp.render();
      rules.classList.add("va-rules");
      rules.dataset.tour = "rules";
      const layout = this.store.state.layout;
      const sep = new Splitter({
        axis: "y", grow: -1, min: 60, collapsedSize: 28,
        max: () => Math.max(60, (content.closest(".va-group")?.clientHeight ?? 400) - 160),
        defaultSize: 200, label: "the rules pane",
        // Rendered height while expanded: the stored value can disagree with what is on
        // screen (CSS max-height cap, a stale share) and a wrong start size makes the
        // sash jump on the first move — the "leads/lags the pointer" symptom.
        get: () => ({
          size: g.rulesCollapsed ? (g.rulesH ?? layout.rulePanelHeight) : (rules.offsetHeight || g.rulesH || layout.rulePanelHeight),
          collapsed: g.rulesCollapsed,
        }),
        apply: (size, collapsed) => {
          const changed = collapsed !== g.rulesCollapsed;
          g.rulesH = size;
          g.rulesCollapsed = collapsed;
          rules.style.height = collapsed ? "28px" : `${size}px`;
          rules.classList.toggle("collapsed", collapsed);
          if (changed) this.store.notify();
        },
        commit: () => this.store.saveLayout(),
      });
      rp.onExpand = () => sep.setCollapsed(false);
      // Like the legacy bottom panel: the collapsed strip itself is the drag handle —
      // dragging it up re-opens the subpane under the mouse (the 5px sash also works).
      const tabRow = rules.querySelector(".lower-tabs") as HTMLElement | null;
      tabRow?.addEventListener("pointerdown", (e) => {
        if (g.rulesCollapsed && !(e.target as HTMLElement).closest(".lower-tab")) sep.beginDrag(e, tabRow);
      });
      rules.style.height = g.rulesCollapsed ? "28px" : `${g.rulesH ?? layout.rulePanelHeight}px`;
      rules.classList.toggle("collapsed", g.rulesCollapsed);
      content.appendChild(sep.el);
      content.appendChild(rules);
    }
    return { el: content, grid };
  }

  /** One pane leaf: identical chrome to an edge zone (solo → the member's own
   *  chrome; multi → a unit tab strip) inside a `.va-group.pane` card. The leaf
   *  registers itself so the DockController's reconcile() covers it. A pane
   *  holding a views unit takes the group's focus on pointerdown. */
  private buildPane(tid: string): HTMLElement {
    const view = new PaneView(tid, this.ctl!);
    this.ctl?.leafViews.set(tid, view);
    view.reconcile();
    const gid = (this.store.pane(tid)?.members ?? []).map(unitGid).find((g): g is string => !!g);
    if (gid) view.el.addEventListener("pointerdown", () => this.store.focusGroup(gid), true);
    return view.el;
  }
}
