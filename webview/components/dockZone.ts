import { el, clear } from "../dom";
import type { Store } from "../state";
import { unitGid, unitPanel, type DockPanelId, type DockZoneId, type PaneUnit } from "../../shared/messages";
import type { DockDrag } from "./dockDrag";

/** Panel ids → captions shown on pane tabs and in the Move-to context menu.
 *  "Rule Panel", not "Rules": the docked panel keeps its own internal
 *  Rules / Calculation Flow / Circular References tabs, and a second bare
 *  "Rules" right next to them reads as a bug, not a hierarchy. */
export const DOCK_PANEL_TITLES: Record<DockPanelId, string> = {
  browser: "Model Browser", info: "Info", format: "Format",
  perf: "Performance", timeline: "Timeline", rules: "Rule Panel", assistant: "Assistant", flow: "Flow",
  functions: "Functions",
};

/** A views unit's tab caption — the pane-level identity the conditional "Views"
 *  caption was: it exists only while combined with other units. */
const VIEWS_TAB_TITLE = "Views";

const ZONE_LABEL: Record<DockZoneId, string> = { left: "Left", right: "Right", bottom: "Bottom" };
export const DOCK_ZONES: DockZoneId[] = ["left", "right", "bottom"];

/** `handle` is the unit's own caption the user grabs to drag it: `.dock-header`
 *  for tool panels, the views band's empty area for a solo views pane. It is a
 *  stable element inside `el` — attach drag/menu listeners once, not per reconcile. */
export interface DockPanelRef { el: HTMLElement; handle: HTMLElement; title: string }

/** Render a pane's chrome into a container. Solo member → NO tab strip (the
 *  member's own chrome is the drag surface — a panel's caption, or the views
 *  band itself); 2+ members → the strip appears — Info+Assistant style, for any
 *  unit kinds. Membership lives in `layout.dock.panes[tid].members`.
 *  Shared by edge zones (DockZone) and view-area leaves (PaneView).
 *  Pure DOM — nothing notifiable happens. */
function reconcilePaneStrip(
  ctl: DockController, tid: string | null,
  tabsEl: HTMLElement, bodyEl: HTMLElement, wrapper: HTMLElement,
) {
  const pane = tid ? ctl.store.state.layout.dock.panes[tid] : undefined;
  const members = pane?.members.filter((u) => {
    const p = unitPanel(u);
    if (p) return !!ctl.panels[p];
    const g = unitGid(u);
    return !!g && !!ctl.resolveGroupEl(g);
  }) ?? [];
  if (pane && (!pane.active || !members.includes(pane.active))) pane.active = members[0] ?? null;
  const solo = members.length === 1;
  wrapper.classList.toggle("solo", solo);
  wrapper.classList.toggle("multi", members.length > 1);
  tabsEl.hidden = solo || members.length === 0;
  clear(tabsEl);
  if (!solo) for (const u of members) {
    const p = unitPanel(u);
    const title = p ? ctl.panels[p]!.title : VIEWS_TAB_TITLE;
    const active = u === pane?.active;
    const tab = el("div", {
      class: "lower-tab dock-tab" + (active ? " active" : ""),
      role: "tab",
      tabindex: "0",
      "aria-selected": String(active),
      title: `${title} — drag to move, right-click for options`,
    }, [title]);
    tab.dataset.unit = u;
    tab.addEventListener("click", () => ctl.activate(tid ?? "", u));
    tab.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ctl.activate(tid ?? "", u); }
    });
    tab.addEventListener("contextmenu", (e) => { e.preventDefault(); ctl.panelMenu(e, ctl.zoneOfTid(tid), u); });
    ctl.drag?.attachHandle(tab, u);
    tabsEl.appendChild(tab);
  }
  const memberEls = new Set<HTMLElement>();
  const ordered: HTMLElement[] = [];
  for (const u of members) {
    const p = unitPanel(u);
    const elForUnit = p ? ctl.panels[p]!.el : ctl.resolveGroupEl(unitGid(u)!);
    if (!elForUnit) continue;
    elForUnit.hidden = u !== pane?.active;
    elForUnit.dataset.dockUnit = u;
    memberEls.add(elForUnit);
    ordered.push(elForUnit);
  }
  // Re-append only when the DOM order actually differs — appendChild detaches
  // even an already-placed node, which resets descendant scroll offsets (the
  // grid jumped to the top on every notify).
  const kids = Array.from(bodyEl.children) as HTMLElement[];
  if (!(kids.length === ordered.length && kids.every((k, i) => k === ordered[i])))
    for (const elForUnit of ordered) bodyEl.appendChild(elForUnit);
  // Detach elements dropped from membership — leaving them inside the (hidden)
  // pane keeps them connected, which fooled host-side visibility checks.
  for (const child of Array.from(bodyEl.children)) {
    if (!memberEls.has(child as HTMLElement)) child.remove();
  }
  wrapper.classList.toggle("empty", members.length === 0);
}

/** One edge zone: a slot holding (for now) a single pane — the tid is
 *  `layout.dock[id].panes[0]`. Chrome comes from the shared pane-strip render;
 *  the zone's own chrome is just "hidden when it holds nothing". */
export class DockZone {
  readonly el: HTMLElement;
  readonly tabsEl: HTMLElement;
  private bodyEl: HTMLElement;

  constructor(readonly id: DockZoneId, private ctl: DockController) {
    this.el = el("div", { class: `dock-zone dock-${id}` });
    this.tabsEl = el("div", { class: "lower-tabs dock-tabs", "data-tour": "dock-tabs" });
    this.bodyEl = el("div", { class: "dock-body" });
    this.el.append(this.tabsEl, this.bodyEl);
  }

  private tid(): string | null {
    return this.ctl.store.state.layout.dock[this.id].panes[0] ?? null;
  }

  reconcile() {
    reconcilePaneStrip(this.ctl, this.tid(), this.tabsEl, this.bodyEl, this.el);
    this.el.hidden = this.tid() === null;
  }
}

/** A pane living as a leaf of the workspace split tree — identical chrome to an
 *  edge zone (solo → the member's own chrome; multi → a unit tab strip) inside
 *  a `.va-group.pane` card so the compass overlay and pane styling apply. */
export class PaneView {
  readonly el: HTMLElement;
  readonly tabsEl: HTMLElement;
  private bodyEl: HTMLElement;

  constructor(readonly tid: string, private ctl: DockController) {
    this.el = el("div", { class: "va-group pane", "data-kind": "pane", "data-tid": tid });
    this.tabsEl = el("div", { class: "lower-tabs dock-tabs" });
    this.bodyEl = el("div", { class: "dock-body" });
    this.el.append(this.tabsEl, this.bodyEl);
  }

  reconcile() {
    reconcilePaneStrip(this.ctl, this.tid, this.tabsEl, this.bodyEl, this.el);
  }
}

/** Owns the three edge zones, the pane leaf views (one per leaf in the
 *  workspace tree), and the unit-element registries for one .body build.
 *  Visibility changes and drops funnel through reconcile() — a pure DOM op. */
export class DockController {
  readonly zones: Record<DockZoneId, DockZone>;
  /** tid → leaf view, populated by ViewArea as it builds `pane` leaves. */
  readonly leafViews = new Map<string, PaneView>();
  /** Resolve a views member's content element (the view group's band + grid +
   *  rules) — supplied by the shell once ViewArea exists. */
  resolveGroupEl: (gid: string) => HTMLElement | null = () => null;
  drag: DockDrag | null = null;
  /** Shell hook — e.g. expanding the collapsed bottom zone when its tab is clicked. */
  onActivate: ((home: DockZoneId | string, panel: DockPanelId) => void) | null = null;
  /** Shell hook run at the end of every reconcile — membership can change via
   *  drags, menus and store notifies alike; the shell's zone chrome (splitter
   *  visibility) must follow all of them, not just the View-menu path. */
  onZoneChrome: (() => void) | null = null;

  constructor(readonly store: Store, readonly panels: Partial<Record<DockPanelId, DockPanelRef>>) {
    this.zones = {
      left: new DockZone("left", this),
      right: new DockZone("right", this),
      bottom: new DockZone("bottom", this),
    };
  }

  /** The edge zone a tid sits in (null = a view-area leaf or unplaced). */
  zoneOfTid(tid: string | null): DockZoneId | null {
    if (!tid) return null;
    for (const z of DOCK_ZONES) if (this.store.state.layout.dock[z].panes.includes(tid)) return z;
    return null;
  }

  reconcile() {
    for (const z of DOCK_ZONES) this.zones[z].reconcile();
    for (const v of this.leafViews.values()) v.reconcile();
    this.onZoneChrome?.();
    window.dispatchEvent(new Event("om-assistant-sync"));
  }

  /** Wire each panel's own caption (`.dock-header` / rules `.lower-tabs`) as a drag
   *  handle + context-menu source. Call once after `drag` is set — the elements are
   *  stable for the life of the body build, unlike pane tabs which reconcile() rebuilds. */
  attachHandles() {
    for (const p of Object.keys(this.panels) as DockPanelId[]) {
      const ref = this.panels[p];
      if (!ref?.handle) continue;
      const unit = `p:${p}`;
      ref.handle.classList.add("dock-handle");
      ref.handle.title = `${ref.title} — drag to move, right-click for options`;
      this.drag?.attachHandle(ref.handle, unit);
      ref.handle.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const loc = this.store.unitLocation(unit);
        if (loc) this.panelMenu(e, loc.kind === "zone" ? loc.zone : null, unit);
      });
    }
  }

  /** Show a member's tab (and run the shell's activate hook — collapsed-zone
   *  expansion). `home` is a zone id or a leaf's tid. */
  activate(home: DockZoneId | string, unit: PaneUnit) {
    const tid = (DOCK_ZONES as string[]).includes(home)
      ? this.store.state.layout.dock[home as DockZoneId].panes[0]
      : home;
    if (tid) this.store.activateToolTab(tid, unit);
    this.onActivate?.(home, unitPanel(unit) ?? "browser");
    this.reconcile();
  }

  /** Drop / menu target: append the unit as the active tab of `zone`'s pane
   *  (same-zone = activate). */
  move(unit: PaneUnit, zone: DockZoneId) {
    const loc = this.store.unitLocation(unit);
    if (loc?.kind === "zone" && loc.zone === zone) { this.activate(zone, unit); return; }
    this.store.moveUnitToZone(unit, zone);
    this.onActivate?.(zone, unitPanel(unit) ?? "browser");
    this.reconcile();
  }

  /** The keyboard / non-pointer path for the same move: a "Move to … Zone" menu
   *  on each tab and caption. `fromZone` null = the pane lives in the tree.
   *  Views units get no menu — they never leave the workspace tree. */
  panelMenu(e: MouseEvent, fromZone: DockZoneId | null, unit: PaneUnit) {
    if (unitGid(unit)) return;
    document.querySelector(".ctx-menu")?.remove();
    const menu = el("div", { class: "ctx-menu" });
    for (const z of DOCK_ZONES) {
      const item = el("div", { class: "ctx-item" + (z === fromZone ? " disabled" : "") }, [`Move to ${ZONE_LABEL[z]} Zone`]);
      if (z !== fromZone) item.addEventListener("click", () => { menu.remove(); this.move(unit, z); });
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    menu.style.left = e.clientX + "px";
    menu.style.top = e.clientY + "px";
    const close = (ev: MouseEvent) => {
      if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener("click", close, true); }
    };
    setTimeout(() => document.addEventListener("click", close, true), 0);
  }
}
