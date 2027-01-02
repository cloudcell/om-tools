import { Store, AppState, SET_RULE_PLACEHOLDER, ruleBarText, DEFAULT_LAYOUT } from "../state";
import { DEFAULT_DOCK, FEEDBACK_URL, LINKS, unitGid, unitOfPanel, unitOfViews, unitPanel, type DockLayout, type DockPanelId, type DockZoneId, type PaneUnit, type ToolPaneState, type UiLayout, type UiTheme, type WorkspaceAreaNode } from "../../shared/messages";
import { parseSession, type SessionDescriptor } from "../../shared/session";
import { makeBundle, makeBundleStream, BUNDLE_MODEL_MEMBER, BUNDLE_EXT } from "../../shared/omz";
import { applyTheme, currentTheme } from "../theme";
import { el, clear, ICONS, NOT_IN_MVP_TITLE } from "../dom";
import { materialIconSvg as msym, brandIconSvg, type MaterialIcon } from "../menuIcons";
import { tipsEnabled, setTipsEnabled, resetTips } from "../tips";
import { startTour } from "../tour";
import { guiVersion, guiVersionShort } from "../version";
import logoPng from "../assets/om-core-logo.png";
import { ModelBrowser } from "./modelBrowser";
import { MultilevelGrid } from "./multilevelGrid";
import { RulePanel } from "./rulePanel";
import { StatusBar } from "./statusBar";
import { InfoToolbox } from "./infoToolbox";
import { FormatToolbox } from "./formatToolbox";
import { PerformanceWatch } from "./performanceWatch";
import { inputDialog, confirmDialog, alertDialog, pickDialog, choiceDialog, optionsDialog, browseDialog, examplePickerDialog, shareSessionDialog, textExportDialog, type ExampleEntry } from "./dialogs";
import catalogData from "../../shared/catalog.json";
import { Timeline } from "./timeline";
import { CalcFlowPanel } from "./calcFlowPanel";
import { FunctionsPanel } from "./functionsPanel";
import { ModelActions } from "./modelActions";
import { Splitter } from "./splitter";
import { DockController, DOCK_PANEL_TITLES, DOCK_ZONES, type DockPanelRef } from "./dockZone";
import { ViewArea } from "./viewGroups";
import { DockDrag } from "./dockDrag";

/** `icon` is inline SVG markup; a `checked` item shows a check mark in the icon column instead. */
type DockName = keyof AppState["dockVisible"];

interface MenuItem { label?: string; icon?: string; sep?: boolean; disabled?: boolean; fn?: () => void; submenu?: MenuItem[]; checked?: boolean; title?: string;
  /** Opt-in autocapture label — set ONLY on items whose id is a compile-time
   *  static string. Never set it where a label carries view/model names. */
  analyticsId?: string }

/** `YYYYMMDD_HHMMSS`, local time — Qt's default save name is `New_Model_<this>.json`. */
function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** buildBundleBytes result: `stream` (chunked path — a FACTORY so the
 *  retained-handle retry can re-iterate) or materialized `bytes` (fallback).
 *  `epoch` is the serialize's capture-time workspace_epoch (null on engines
 *  without it). */
interface BuiltBundle {
  suggested: string;
  epoch: number | null;
  bytes?: Uint8Array;
  stream?: () => AsyncGenerator<Uint8Array>;
}

/** {cube_id: base64} wire shape → {cube_id: bytes} for makeBundle —
 *  binary members can't ride the JSON message boundary. */
function b64ChunkMap(b64map: Record<string, string> | null | undefined): Record<string, Uint8Array> | null {
  if (!b64map) return null;
  const out: Record<string, Uint8Array> = {};
  for (const [cube, b64] of Object.entries(b64map)) {
    if (!b64) continue;
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    out[cube] = u8;
  }
  return Object.keys(out).length ? out : null;
}

/** Panel limits, px (T-045). The grid keeps at least GRID_MIN_HEIGHT under a tall bottom panel
 *  (styles.css repeats it in `.rule-panel { max-height }` for when the window shrinks). */
const LEFT_MIN = 160;
const BOTTOM_MIN = 60;
const GRID_MIN_HEIGHT = 120;

const DOCK_PANEL_IDS: DockPanelId[] = ["browser", "info", "format", "perf", "timeline", "rules", "assistant", "flow", "functions"];
const DOCK_ZONE_IDS: DockZoneId[] = ["left", "right", "bottom"];

declare global {
  /** Host-provided Assistant dock panel (om-tools-web's chat-panel.js sets it
   *  before mount); absent in the VS Code webview. */
  interface Window { omAssistantPanel?: HTMLElement }
}

/** Bundled example catalog (shared/catalog.json — same file the web host fetches and the
 *  extension's fileParams allowlist is built from). */
const CATALOG: ExampleEntry[] = (catalogData as { examples: ExampleEntry[] }).examples;

/** Saved layout from storage: keep only sane values, the rest falls back to DEFAULT_LAYOUT. */
function sanitizeLayout(raw: unknown): Partial<Required<UiLayout>> {
  const out: Partial<Required<UiLayout>> = {};
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  const px = (v: unknown, min: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v < 10000 ? Math.round(v) : undefined;
  const w = px(r.leftDockWidth, LEFT_MIN), rw = px(r.rightDockWidth, LEFT_MIN), h = px(r.rulePanelHeight, BOTTOM_MIN), flw = px(r.fnListWidth, FunctionsPanel.LIST_MIN);
  if (w !== undefined) out.leftDockWidth = w;
  if (rw !== undefined) out.rightDockWidth = rw;
  if (h !== undefined) out.rulePanelHeight = h;
  if (flw !== undefined) out.fnListWidth = flw;
  if (typeof r.leftCollapsed === "boolean") out.leftCollapsed = r.leftCollapsed;
  if (typeof r.rightCollapsed === "boolean") out.rightCollapsed = r.rightCollapsed;
  if (typeof r.rulePanelCollapsed === "boolean") out.rulePanelCollapsed = r.rulePanelCollapsed;
  if (typeof r.fnListCollapsed === "boolean") out.fnListCollapsed = r.fnListCollapsed;
  // Live view gids at boot: only the fresh g0 — persisted "group" leaves migrate
  // to solo views panes; v: members with other gids are dropped as dead.
  const liveGids = new Set(["g0"]);
  const liveGidCheck = (g: string) => liveGids.has(g);
  const dock = sanitizeDock(r.dock, liveGids);
  if (dock) out.dock = dock;
  const area = dock ? sanitizeArea(r.area, dock, liveGids) : null;
  if (area) out.area = area;
  if (dock) {
    // Registry hygiene: panes referenced nowhere (no zone slot, no tree leaf)
    // die — their members re-home (panels to lastZone, views units to leaves).
    const placed = new Set<string>([...dock.left.panes, ...dock.right.panes, ...dock.bottom.panes]);
    const walk = (n: WorkspaceAreaNode | undefined) => {
      if (!n) return;
      if (n.kind === "pane") placed.add(n.tid);
      else if (n.kind === "split") n.children.forEach(walk);
    };
    walk(area ?? undefined);
    for (const tid of Object.keys(dock.panes)) {
      if (placed.has(tid)) continue;
      const members = [...dock.panes[tid].members];
      delete dock.panes[tid];
      for (const m of members) {
        const p = unitPanel(m);
        const g = unitGid(m);
        if (g && liveGidCheck(g)) {
          // Orphaned views member gets a fresh leaf so the anchor is never lost.
          const fresh = `t_orphan_${tid}_${g}`;
          dock.panes[fresh] = { id: fresh, members: [m], active: m };
          if (!out.area) out.area = { kind: "pane", tid: fresh };
          else out.area = { kind: "split", dir: "x", sizes: [2, 1], children: [out.area, { kind: "pane", tid: fresh }] };
          continue;
        }
        if (!p) continue;
        const target = dock.lastZone[p] ?? "left";
        const ztid = dock[target].panes[0];
        if (ztid && dock.panes[ztid]) {
          if (!dock.panes[ztid].members.includes(m)) dock.panes[ztid].members.push(m);
        } else {
          const fresh = `t_orphan_${p}`;
          dock.panes[fresh] = { id: fresh, members: [m], active: m };
          dock[target].panes.push(fresh);
        }
      }
    }
  }
  return out;
}

/** Stored `layout.dock` is user-corruptible: validate field-by-field, drop what is
 *  broken, dedupe panels that ended up in two places. Reads BOTH shapes — the
 *  registry (`panes` record + per-zone `panes` tid lists) and the legacy
 *  per-zone `{panels, active}` (each legacy zone migrates to a `t_<zone>` pane).
 *  Returns null when nothing usable remains. */
function sanitizeDock(raw: unknown, liveGids: Set<string>): DockLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const panes: Record<string, ToolPaneState> = {};
  const seen = new Set<DockPanelId>();
  const seenUnits = new Set<string>();
  const memberFilter = (x: unknown): x is DockPanelId =>
    x !== "rules" && DOCK_PANEL_IDS.includes(x as DockPanelId) && !seen.has(x as DockPanelId);
  const makePane = (tid: string, members: PaneUnit[], active: unknown) => {
    panes[tid] = {
      id: tid, members,
      active: members.includes(active as PaneUnit) ? (active as PaneUnit) : members[0],
    };
    members.forEach((u) => seenUnits.add(u));
    members.forEach((u) => { const p = unitPanel(u); if (p) seen.add(p); });
  };
  // Unit lists: accept `members` (current — `p:`/`v:` units) and legacy
  // `panels` (bare DockPanelIds → `p:` units). Views units dedupe on their own.
  const unitFilter = (x: unknown): x is PaneUnit =>
    typeof x === "string" && (
      (unitPanel(x) !== null && memberFilter(unitPanel(x))) ||
      (unitGid(x) !== null && !seenUnits.has(x))
    );
  // Zones first: legacy {panels, active} migrates to a zone-named pane; the
  // registry shape lists tids resolved after the panes record loads.
  const zones: Record<DockZoneId, string[]> = { left: [], right: [], bottom: [] };
  for (const zid of DOCK_ZONE_IDS) {
    const z = d[zid];
    if (!z || typeof z !== "object") return null;
    const zp = (z as Record<string, unknown>).panels;
    if (Array.isArray(zp)) {   // legacy {panels, active}
      const panels = zp.filter(memberFilter);
      if (panels.length) {
        makePane(`t_${zid}`, panels.map(unitOfPanel), unitOfPanel((z as Record<string, unknown>).active as DockPanelId));
        zones[zid].push(`t_${zid}`);
      }
    }
  }
  const rec = d.panes;
  if (rec && typeof rec === "object") {
    for (const [tid, p] of Object.entries(rec as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9_-]+$/.test(tid) || panes[tid] || !p || typeof p !== "object") continue;
      const po = p as Record<string, unknown>;
      const rawMembers = Array.isArray(po.members) ? po.members
        : Array.isArray(po.panels) ? (po.panels as unknown[]).map((x) => typeof x === "string" ? unitOfPanel(x as DockPanelId) : x)
        : [];
      const members = rawMembers.filter(unitFilter).filter((u) => !unitGid(u) || liveGids.has(unitGid(u)!));
      if (!members.length) continue;
      makePane(tid, members, po.active);
    }
  }
  const claimed = new Set<string>();
  for (const zid of DOCK_ZONE_IDS) {
    const z = d[zid] as Record<string, unknown>;
    const tids = z.panes;
    if (zones[zid].length === 0 && Array.isArray(tids)) {
      for (const t of tids) if (typeof t === "string" && panes[t] && !claimed.has(t)) { zones[zid].push(t); claimed.add(t); }
    }
    zones[zid].forEach((t) => claimed.add(t));
  }
  const lastZone = { ...DEFAULT_DOCK.lastZone };
  if (d.lastZone && typeof d.lastZone === "object") {
    for (const p of DOCK_PANEL_IDS) {
      const z = (d.lastZone as Record<string, unknown>)[p];
      if (DOCK_ZONE_IDS.includes(z as DockZoneId)) lastZone[p] = z as DockZoneId;
    }
  }
  return {
    left: { panes: zones.left }, right: { panes: zones.right }, bottom: { panes: zones.bottom },
    panes, lastZone,
  };
}

/** Validate a persisted workspace tree: keep only `tools` leaves whose tid lives
 *  in the dock registry and `group` leaves whose gid is live; dead splits
 *  collapse. Unknown shapes drop to null (default tree). */
function sanitizeArea(raw: unknown, dock: DockLayout, liveGids: Set<string>): WorkspaceAreaNode | null {
  const seen = new Set<string>();
  const claim = (tid: string): WorkspaceAreaNode | null =>
    dock.panes[tid] && !seen.has(tid) ? (seen.add(tid), { kind: "pane", tid }) : null;
  const ok = (n: unknown): WorkspaceAreaNode | null => {
    if (!n || typeof n !== "object") return null;
    const o = n as Record<string, unknown>;
    if (o.kind === "group") {
      // Legacy view leaf → a solo views pane (registry entry created here).
      if (typeof o.gid !== "string" || !liveGids.has(o.gid)) return null;
      const tid = `t_v_${o.gid}`;
      if (!dock.panes[tid]) {
        dock.panes[tid] = { id: tid, members: [unitOfViews(o.gid)], active: unitOfViews(o.gid) };
      }
      return claim(tid);
    }
    if (o.kind === "tools" || o.kind === "pane") {
      return typeof o.tid === "string" ? claim(o.tid) : null;
    }
    if (o.kind === "split") {
      const dir = o.dir === "y" ? "y" : "x";
      const kids = (Array.isArray(o.children) ? o.children : []).map(ok).filter((c): c is WorkspaceAreaNode => !!c);
      if (!kids.length) return null;
      if (kids.length === 1) return kids[0];
      const raw = Array.isArray(o.sizes) ? o.sizes.filter((x): x is number => typeof x === "number" && x > 0) : [];
      const sizes = raw.length === kids.length ? raw : kids.map(() => 100 / kids.length);
      return { kind: "split", dir, sizes, children: kids };
    }
    return null;
  };
  return ok(raw);
}

/** Menu items for features outside the MVP preview: greyed out, not hidden. */
const NOT_IN_MVP: Pick<MenuItem, "disabled" | "title"> = { disabled: true, title: NOT_IN_MVP_TITLE };

/** App shell — assembles the full OM Core GUI layout per om-gui.conf:
 *  menu bar + toolbar (top); left docks (Model Browser, Info, Format);
 *  center view workspace with rule bar; right docks (Performance, Timeline);
 *  bottom rule panel; status bar. Mirrors lib_gui/app.py MainWindow. */
/** Replace `Dim.Old`/`Dim:Old`/bare `Old` occurrences of the deleted item
 *  names with the chosen substitute — mirrors the engine's rename rewrite
 *  (Phase-1c: `.`/`:`/`[`-preceded tokens are not bare hits). */
function substituteDeletedItems(expression: string, dimName: string, oldNames: string[], newName: string): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = expression;
  for (const old of oldNames) {
    if (!old || old === newName) continue;
    // Qualified: Dim.Old / Dim:Old
    const qual = new RegExp(`(${esc(dimName)}[.:])${esc(old)}(?![\\w%])`, "g");
    out = out.replace(qual, `$1${newName}`);
    // Bare Old — not when qualified already handled above: the qualifier
    // prefix is consumed by the first pass, so what remains preceded by
    // `.`, `:` or `[` is a different dim's same-named item (skip those).
    const bare = new RegExp(`(?<![.:\\[])(?<![\\w%])${esc(old)}(?![\\w%])`, "g");
    out = out.replace(bare, newName);
  }
  return out;
}

export class AppShell {
  constructor(private store: Store, private opts: { preserveDocumentTitle?: boolean } = {}) {
    this.actions = new ModelActions(store);
    const showDebugDump = (event: Event) => {
      event.preventDefault();
      const loadingOverlay = document.querySelector<HTMLElement>(".om-loading-overlay");
      loadingOverlay?.classList.add("is-debug-dump-open");
      void this.showDebugDump().finally(() => {
        loadingOverlay?.classList.remove("is-debug-dump-open");
        loadingOverlay?.querySelector<HTMLButtonElement>(".om-loading-debug")?.focus();
      });
    };
    window.addEventListener("om-show-debug-dump", showDebugDump);
    store.onDispose(() => window.removeEventListener("om-show-debug-dump", showDebugDump));
    // captureSession reads live scroll only for views that are a group's rendered tab.
    store.scrollProbe = (viewId) => {
      const s = store.state;
      if (s.options.docking) {
        const g = s.viewGroups.find((g) => g.activeTab === viewId);
        return g ? this.viewArea?.gridFor(g.id)?.scrollOffsets() ?? null : null;
      }
      return s.activeView?.viewId === viewId ? this.matrixGrid.scrollOffsets() : null;
    };
    // plan-26: engine/capability state is per-workspace — a load or runtime
    // swap re-probes slice serialization and drops the retained bundle
    // destination (a different workspace must not silently reuse it).
    store.onUiEvent((name) => {
      if (name !== "workspace-reset") return;
      this.slicesCapable = true;
      this.bundleTarget = null;
    });
  }
  private perf: PerformanceWatch | null = null;
  private matrixGrid = new MultilevelGrid(this.store);
  private viewArea: ViewArea | null = null;
  private ruleBarInput: HTMLInputElement | null = null;
  private actions: ModelActions;
  private bodyEl: HTMLElement | null = null;
  private bodyDispose: (() => void) | null = null;
  /** plan-26 S1: false once the engine has failed serializeWorkspaceSlices —
   *  bundle saves then take the monolithic serialize path for the session.
   *  Re-probed on workspace-reset (a different engine may have it). */
  private slicesCapable = true;
  /** plan-26 S3: the .omz destination of the last successful bundle save —
   *  client mirror of the host's saveKey retention. Repeat saves reuse it
   *  silently; the S2 no-op gate's "same target" half keys off it; cleared
   *  on workspace-reset so a different workspace never inherits the path. */
  private bundleTarget: string | null = null;

  render(): HTMLElement {
    const app = el("div", { id: "app" });
    // One top row (T-039, stage 2): the toolbar sits inside the menu bar between the menus and the right-hand
    // status / theme controls. Both keep their classes (`.menubar`, `.toolbar`).
    const mb = this.menuBar();
    mb.insertBefore(this.toolbar(), mb.querySelector(".spacer"));
    app.appendChild(mb);
    app.appendChild(this.ruleBar());
    this.bodyEl = el("div", { class: "body" });
    app.appendChild(this.bodyEl);
    app.appendChild(new StatusBar(this.store, () => this.openOptions()).render());

    // Saved layout first: panel renders already check whether it is collapsed.
    const layout = this.store.state.layout;
    Object.assign(layout, sanitizeLayout(this.store.api.loadUiState()?.layout));
    // ensureViewLeaf prunes dead/dup leaves, re-anchors the views member — the
    // persisted or default tree alike.
    this.store.state.viewArea = this.store.ensureViewLeaf(layout.area ?? this.store.state.viewArea);

    this.buildBody();
    // Tools → Options → "Dockable panels" swaps the body between zone and legacy layout.
    // The subscriber is shell-scoped (not captured): it outlives body rebuilds.
    let docked = this.store.state.options.docking;
    this.store.subscribe(() => {
      if (this.store.state.options.docking !== docked) { docked = this.store.state.options.docking; this.buildBody(); }
    });

    this.store.subscribe(() => this.updateTitle());
    this.updateTitle();
    return app;
  }

  /** Build the .body children for the current layout mode. Components subscribe inside render(),
   *  so the whole body is built inside captureSubscriptions() — tearing it down releases every
   *  listener it registered instead of leaking them onto detached DOM. */
  private buildBody() {
    this.bodyDispose?.();
    this.perf?.dispose();
    this.perf = null;
    const docked = this.store.state.options.docking;
    this.bodyEl!.classList.toggle("body-docked", docked);
    const { result, dispose } = this.store.captureSubscriptions(() =>
      docked ? this.buildDockedBody() : this.buildLegacyBody());
    this.bodyDispose = dispose;
    this.bodyEl!.replaceChildren(...result);
    window.dispatchEvent(new Event("om-assistant-sync"));
  }

  /** Not connected: say what to do about it, in the host's words (VS Code: a button in the side panel). Hidden while connected. */
  private buildEngineHint(): HTMLElement {
    const hint = el("div", { class: "engine-hint", role: "status" });
    const syncHint = () => {
      const s = this.store.state;
      hint.textContent = s.statusHint;
      hint.hidden = s.connected || !s.statusHint;
    };
    this.store.subscribe(syncHint);
    syncHint();
    return hint;
  }

  // ---- Legacy fixed layout (option off): left docks | center | right docks, bottom rule panel ----
  private buildLegacyBody(): HTMLElement[] {
    const layout = this.store.state.layout;
    const saveLayout = () => this.store.saveLayout();

    const docks: Record<Exclude<DockName, "rules" | "assistant" | "flow">, HTMLElement> & { assistant?: HTMLElement } = {
      browser: new ModelBrowser(this.store).render(),
      info: new InfoToolbox(this.store).render(),
      format: new FormatToolbox(this.store).render(),
      perf: (this.perf = new PerformanceWatch(this.store)).render(),
      timeline: new Timeline(this.store).render(),
      functions: new FunctionsPanel(this.store).render(),
    };

    const left = el("div", { class: "left-docks" });
    left.append(docks.browser, docks.info, docks.format, docks.functions);

    const center = el("div", { class: "center" });
    const rulePanel = new RulePanel(this.store);
    const rulePanelEl = rulePanel.render();

    const right = el("div", { class: "right-docks" });
    right.append(docks.perf, docks.timeline);
    if (window.omAssistantPanel) { docks.assistant = window.omAssistantPanel; right.append(docks.assistant); }

    // ---- Resizable, collapsible left column and bottom panel (T-045) ----
    // Sizes change without notify(): the grid would rebuild on every mouse move. Only the bottom
    // panel's collapse/expand notifies, so RulePanel stops / resumes rendering.
    const bodyEl = this.bodyEl!;
    const applyLeft = (size: number, collapsed: boolean) => {
      layout.leftDockWidth = size;
      layout.leftCollapsed = collapsed;
      bodyEl.style.setProperty("--left-dock-width", `${size}px`);
      left.classList.toggle("collapsed", collapsed);
    };
    const applyBottom = (size: number, collapsed: boolean) => {
      const changed = collapsed !== layout.rulePanelCollapsed;
      layout.rulePanelHeight = size;
      layout.rulePanelCollapsed = collapsed;
      bodyEl.style.setProperty("--rule-panel-height", `${size}px`);
      rulePanelEl.classList.toggle("collapsed", collapsed);
      if (changed) this.store.notify();
    };
    const leftMax = () => Math.max(LEFT_MIN, bodyEl.clientWidth * 0.5);
    // The splitter is now a 6px gap between two cards (T-039 stage 3), so its height comes off the room for the grid too.
    let bottomSplitEl: HTMLElement | null = null;   // set below: the Splitter constructor already calls get() (and so bottomMax)
    const bottomMax = (): number => Math.max(BOTTOM_MIN, center.clientHeight - GRID_MIN_HEIGHT - (bottomSplitEl ? bottomSplitEl.offsetHeight : 0));
    const leftSplit = new Splitter({
      axis: "x", grow: 1, min: LEFT_MIN, max: leftMax, defaultSize: DEFAULT_LAYOUT.leftDockWidth,
      collapsedSize: 8, label: "the left panel",
      // Rendered width while expanded — a stored value that outlived a window resize
      // (the CSS 50% clamp shrinks the column) would snap the sash on the first move.
      // Collapsed reads the DOM class, not the flag — a session merge can set the
      // flag without re-rendering, and a stale flag would slam the pane on first move.
      get: () => {
        const collapsed = left.classList.contains("collapsed");
        return { size: collapsed ? layout.leftDockWidth : (left.offsetWidth || layout.leftDockWidth), collapsed };
      },
      apply: applyLeft, commit: saveLayout,
    });
    const bottomSplit = new Splitter({
      axis: "y", grow: -1, min: BOTTOM_MIN, max: bottomMax, defaultSize: DEFAULT_LAYOUT.rulePanelHeight,
      collapsedSize: 0, grip: true, label: "the bottom panel",   // collapsed reserves nothing — the sash grabber is the handle
      get: () => {
        const collapsed = rulePanelEl.classList.contains("collapsed");
        return { size: collapsed ? layout.rulePanelHeight : (rulePanelEl.offsetHeight || layout.rulePanelHeight), collapsed };
      },
      apply: applyBottom, commit: saveLayout,
    });
    applyLeft(layout.leftDockWidth, layout.leftCollapsed);
    bottomSplitEl = bottomSplit.el;
    applyBottom(layout.rulePanelHeight, layout.rulePanelCollapsed);
    rulePanel.onCollapse = () => bottomSplit.setCollapsed(true);

    center.appendChild(this.buildEngineHint());
    this.matrixGrid = new MultilevelGrid(this.store);
    center.appendChild(this.matrixGrid.render());
    center.appendChild(bottomSplit.el);
    center.appendChild(rulePanelEl);

    // View menu toggles flip store.state.dockVisible; show/hide panels to match.
    // A side column with no visible panels is hidden too (with its splitter), so the grid takes the space.
    // Turning a left dock on while the column is collapsed expands the column.
    const prevVis = { ...this.store.state.dockVisible };
    const applyDockVisibility = () => {
      const vis = this.store.state.dockVisible;
      const adv = this.store.state.options.advancedPanels;
      for (const name of Object.keys(docks) as (keyof typeof docks)[]) {
        if (name === "assistant") continue;
        docks[name].hidden = !vis[name] || ((name === "perf" || name === "timeline") && !adv);
      }
      rulePanelEl.hidden = bottomSplit.el.hidden = !vis.rules;
      left.hidden = !(vis.browser || vis.info || vis.format || vis.functions);
      leftSplit.el.hidden = left.hidden;
      if (docks.assistant) docks.assistant.hidden = !vis.assistant;
      right.hidden = !(vis.perf || vis.timeline || (docks.assistant && !docks.assistant.hidden));
      window.dispatchEvent(new Event("om-assistant-sync"));
      const turnedOn = (["browser", "info", "format", "functions"] as const).some((n) => vis[n] && !prevVis[n]);
      Object.assign(prevVis, vis);
      if (turnedOn && layout.leftCollapsed) leftSplit.setCollapsed(false);
    };
    this.store.subscribe(applyDockVisibility);
    applyDockVisibility();
    const assistantVisibility = (e: Event) => { this.store.state.dockVisible.assistant = !!(e as CustomEvent).detail; applyDockVisibility(); };
    window.addEventListener("om-assistant-visibility", assistantVisibility);
    this.store.onDispose(() => window.removeEventListener("om-assistant-visibility", assistantVisibility));

    return [left, leftSplit.el, center, right];
  }

  // ---- Quantrix-style docked layout (option on, default): edge zones of tabbed panels ----
  private buildDockedBody(): HTMLElement[] {
    const layout = this.store.state.layout;
    const dock = layout.dock;
    const saveLayout = () => this.store.saveLayout();
    const bodyEl = this.bodyEl!;

    // Visibility derives from zone membership: the dock layout is persisted, dockVisible
    // mirrors it (transient — View menu checkmarks) so an arrangement survives a reload.
    // "rules" is excepted — it is a subpane of each view group, not a dock-zone member.
    const members = new Set<DockPanelId>();
    for (const [tid, pane] of Object.entries(dock.panes)) {
      const placed = dock.left.panes.includes(tid) || dock.right.panes.includes(tid) || dock.bottom.panes.includes(tid)
        || this.store.treeHasTid(tid);
      if (placed) pane.members.forEach((m) => { const p = unitPanel(m); if (p) members.add(p); });
    }
    const dv = this.store.state.dockVisible;
    for (const n of Object.keys(dv) as DockName[]) { if (n !== "rules") dv[n] = members.has(n); }
    if (window.omAssistantPanel) dv.assistant = members.has("assistant");

    this.perf = new PerformanceWatch(this.store);
    const toolRef = (el: HTMLElement, title: string): DockPanelRef =>
      ({ el, title, handle: el.querySelector(".dock-header") as HTMLElement });
    const panels: Partial<Record<DockPanelId, DockPanelRef>> = {
      browser: toolRef(new ModelBrowser(this.store).render(), DOCK_PANEL_TITLES.browser),
      info: toolRef(new InfoToolbox(this.store).render(), DOCK_PANEL_TITLES.info),
      format: toolRef(new FormatToolbox(this.store).render(), DOCK_PANEL_TITLES.format),
      perf: toolRef(this.perf.render(), DOCK_PANEL_TITLES.perf),
      timeline: toolRef(new Timeline(this.store).render(), DOCK_PANEL_TITLES.timeline),
      flow: toolRef(new CalcFlowPanel(this.store).render(), DOCK_PANEL_TITLES.flow),
      functions: toolRef(new FunctionsPanel(this.store).render(), DOCK_PANEL_TITLES.functions),
    };
    if (window.omAssistantPanel) panels.assistant = toolRef(window.omAssistantPanel, "Assistant");
    const ctl = new DockController(this.store, panels);
    const zones = ctl.zones;
    // The drag controller must exist before ViewArea renders — tool-pane leaf
    // strips wire `attachHandle` as they build; panel captions are wired once here.
    ctl.drag = new DockDrag(ctl);
    ctl.attachHandles();

    const center = el("div", { class: "center" });
    center.appendChild(this.buildEngineHint());
    // The workspace: a split tree of panes — view panes (tab strip + grid + rules
    // subpane) and tool panes (the same chrome as an edge zone) side by side.
    this.viewArea = new ViewArea(this.store, ctl);
    center.appendChild(this.viewArea.render());

    // ---- Zone splitters: same mechanics as the legacy columns; the right one is new ----
    const applyLeft = (size: number, collapsed: boolean) => {
      layout.leftDockWidth = size;
      layout.leftCollapsed = collapsed;
      bodyEl.style.setProperty("--left-dock-width", `${size}px`);
      zones.left.el.classList.toggle("collapsed", collapsed);
    };
    const applyRight = (size: number, collapsed: boolean) => {
      layout.rightDockWidth = size;
      layout.rightCollapsed = collapsed;
      bodyEl.style.setProperty("--right-dock-width", `${size}px`);
      zones.right.el.classList.toggle("collapsed", collapsed);
    };
    const applyBottom = (size: number, collapsed: boolean) => {
      const changed = collapsed !== layout.rulePanelCollapsed;
      layout.rulePanelHeight = size;
      layout.rulePanelCollapsed = collapsed;
      bodyEl.style.setProperty("--rule-panel-height", `${size}px`);
      zones.bottom.el.classList.toggle("collapsed", collapsed);
      if (changed) this.store.notify();
    };
    const sideMax = () => Math.max(LEFT_MIN, bodyEl.clientWidth * 0.5);
    const row = el("div", { class: "body-row" });
    let bottomSplitEl: HTMLElement | null = null;
    // The zone is a flex child INSIDE .center: the view area (the flex:1 sibling)
    // shrinks as the zone grows and .center's height — set by .body-row — is
    // constant during the gesture. (Was: + zones.bottom height, written for a
    // sibling layout — it overshot by the whole zone size, so size could grow a
    // screenful past what renders and the sash froze while the dock overflowed
    // off-screen: the reported dead zone on upward drags.)
    const bottomMax = (): number => Math.max(BOTTOM_MIN, center.clientHeight - GRID_MIN_HEIGHT - (bottomSplitEl ? bottomSplitEl.offsetHeight : 0));
    const leftSplit = new Splitter({
      axis: "x", grow: 1, min: LEFT_MIN, max: sideMax, defaultSize: DEFAULT_LAYOUT.leftDockWidth,
      collapsedSize: 8, label: "the left panel",
      // Rendered width while expanded — a stored value that outlived a window resize
      // (the CSS 50% clamp shrinks the zone) would snap the sash on the first move.
      get: () => {
        const collapsed = zones.left.el.classList.contains("collapsed");
        return { size: collapsed ? layout.leftDockWidth : (zones.left.el.offsetWidth || layout.leftDockWidth), collapsed };
      },
      apply: applyLeft, commit: saveLayout,
    });
    const rightSplit = new Splitter({
      axis: "x", grow: -1, min: LEFT_MIN, max: sideMax, defaultSize: DEFAULT_LAYOUT.rightDockWidth,
      collapsedSize: 8, label: "the right panel",
      get: () => {
        const collapsed = zones.right.el.classList.contains("collapsed");
        return { size: collapsed ? layout.rightDockWidth : (zones.right.el.offsetWidth || layout.rightDockWidth), collapsed };
      },
      apply: applyRight, commit: saveLayout,
    });
    // Collapsed strip needs its gap on the view side — margin-LEFT here, where the
    // left splitter's margin-right is already correct (see .splitter-x.collapsed).
    rightSplit.el.classList.add("splitter-right");
    const bottomSplit = new Splitter({
      axis: "y", grow: -1, min: BOTTOM_MIN, max: bottomMax, defaultSize: DEFAULT_LAYOUT.rulePanelHeight,
      collapsedSize: 28, label: "the bottom panel",   // collapsed = the zone's own tab strip
      // Rendered height while expanded — a stored value that outlived a window resize
      // would otherwise give a wrong drag baseline and snap the sash on the first move.
      // Collapsed reads the DOM class, not the flag — a session merge can set the
      // flag without re-rendering, and a stale flag would slam the pane to the
      // collapsed strip on the first move ("drag up → jumps down, then up").
      get: () => {
        const collapsed = zones.bottom.el.classList.contains("collapsed");
        return { size: collapsed ? layout.rulePanelHeight : (zones.bottom.el.offsetHeight || layout.rulePanelHeight), collapsed };
      },
      apply: applyBottom, commit: saveLayout,
    });
    applyLeft(layout.leftDockWidth, layout.leftCollapsed);
    applyRight(layout.rightDockWidth, layout.rightCollapsed);
    bottomSplitEl = bottomSplit.el;
    applyBottom(layout.rulePanelHeight, layout.rulePanelCollapsed);
    // Re-clamp the stored height to what can render: a value persisted while the
    // window was taller leaves the dock overflowing below the fold, sash
    // unreachable. center has no clientHeight until mount — skip then (rAF retry).
    const clampBottomToFit = () => {
      if (layout.rulePanelCollapsed || !center.clientHeight) return;
      const fit = bottomMax();
      if (layout.rulePanelHeight > fit) applyBottom(fit, false);
    };
    requestAnimationFrame(clampBottomToFit);
    window.addEventListener("resize", clampBottomToFit);

    // Collapsed bottom zone shows only its tab strip: a tab click re-opens the zone on that
    // tab (the activate hook), and the strip's empty part drags like the splitter.
    ctl.onActivate = (zone) => {
      if (zone === "bottom" && layout.rulePanelCollapsed) bottomSplit.setCollapsed(false);
      if (zone === "left" && layout.leftCollapsed) leftSplit.setCollapsed(false);
      if (zone === "right" && layout.rightCollapsed) rightSplit.setCollapsed(false);
    };
    zones.bottom.tabsEl.addEventListener("pointerdown", (e) => {
      if (layout.rulePanelCollapsed && !(e.target as HTMLElement).closest(".lower-tab")) bottomSplit.beginDrag(e, zones.bottom.tabsEl);
    });
    // Zone visibility: empty zones (and their splitters) hide so the grid takes the space;
    // a zone that gains members while collapsed expands. Membership changes reach this
    // through ctl.reconcile() — drops, menus and store notifies alike.
    const syncZoneChrome = () => {
      leftSplit.el.hidden = dock.left.panes.length === 0;
      rightSplit.el.hidden = dock.right.panes.length === 0;
      bottomSplit.el.hidden = dock.bottom.panes.length === 0;
    };
    ctl.onZoneChrome = syncZoneChrome;

    // Mask experimental panels before the first reconcile — a persisted dock that lists
    // them must not flash them for a frame while the option is off.
    if (!this.store.state.options.advancedPanels) { dv.perf = false; dv.timeline = false; }
    this.store.syncDockMembership();

    ctl.reconcile();
    syncZoneChrome();

    // View-menu toggles flip dockVisible; membership follows (hide → lastZone, show → re-dock).
    // Reconcile only when membership actually changed — a rebuild during a tab drag would
    // detach the tab and kill its pointer capture.
    const applyDockVisibility = () => {
      // Experimental panels have no enabled View-menu path while the option is off —
      // masking the flag makes membership drop them (they re-dock from lastZone on re-show).
      if (!this.store.state.options.advancedPanels) { dv.perf = false; dv.timeline = false; }
      const before = DOCK_ZONE_IDS.map((z) => dock[z].panes.length);
      // Reconcile when membership changed OR a zone's DOM lags state occupancy —
      // a leaf-sourced move can populate a zone while syncDockMembership reports
      // no change (e.g. dragging a leaf pane into a hidden zone), and skipping
      // reconcile would leave the zone hidden with a zero-size drop rect.
      const chromeDirty = DOCK_ZONE_IDS.some((z) => zones[z].el.hidden !== (dock[z].panes.length === 0));
      if (!this.store.syncDockMembership() && !chromeDirty) return;
      ctl.reconcile();
      syncZoneChrome();
      DOCK_ZONE_IDS.forEach((z, i) => {
        if (before[i] === 0 && dock[z].panes.length > 0) {
          if (z === "left" && layout.leftCollapsed) leftSplit.setCollapsed(false);
          if (z === "right" && layout.rightCollapsed) rightSplit.setCollapsed(false);
          if (z === "bottom" && layout.rulePanelCollapsed) bottomSplit.setCollapsed(false);
        }
      });
    };
    this.store.subscribe(applyDockVisibility);
    const assistantVisibility = (e: Event) => {
      if (!panels.assistant) return;
      dv.assistant = !!(e as CustomEvent).detail;
      applyDockVisibility();
      if (dv.assistant) {
        const loc = this.store.unitLocation(unitOfPanel("assistant"));
        if (loc) ctl.activate(loc.kind === "zone" ? loc.zone : loc.tid, unitOfPanel("assistant"));
      }
      window.dispatchEvent(new Event("om-assistant-sync"));
    };
    window.addEventListener("om-assistant-visibility", assistantVisibility);
    this.store.onDispose(() => window.removeEventListener("om-assistant-visibility", assistantVisibility));

    // The bottom zone lives inside the center column under the aggregate panes —
    // tool panels docked at the bottom do not underlap the side zones (Qt-style).
    center.appendChild(bottomSplit.el);
    center.appendChild(zones.bottom.el);
    row.append(zones.left.el, leftSplit.el, center, rightSplit.el, zones.right.el);
    return [row];
  }

  dispose() { this.bodyDispose?.(); this.perf?.dispose(); this.perf = null; }

  /** The grid menus/toolbar/keyboard act on: the focused aggregate pane's grid in
   *  docked mode, the single grid in the legacy fixed layout. */
  private focusedGrid(): MultilevelGrid | null {
    return this.store.state.options.docking ? this.viewArea?.focusedGrid() ?? null : this.matrixGrid;
  }

  private lastTitle = "";
  /** Qt `_update_window_title`: `OM Core: *<file>`. In VS Code `document.title` does not reach the editor tab,
   *  so the host sets `panel.title` (`setTitle`; a no-op in the bridge). Sent only when the text changes.
   *  preserveDocumentTitle (web): keep index.html's SEO title — on the web host `setTitle` ALSO lands on
   *  document.title (om-web-backend honors the request that way), so both writes must be skipped here. */
  private updateTitle() {
    const title = `OM Core: ${this.store.dirtyNow ? "*" : ""}${this.store.fileName()}`;
    if (title === this.lastTitle) return;
    this.lastTitle = title;
    if (this.opts.preserveDocumentTitle) return;
    document.title = title;
    this.store.api.setTitle(title).catch(() => {});
  }

  // ---- Menu bar ----
  private menuBar(): HTMLElement {
    const mb = el("div", { class: "menubar", "data-tour": "menubar" });
    // Item lists are produced on each open so checked/disabled states reflect current store state.
    const menus: [string, () => MenuItem[]][] = [
      ["File", () => this.fileMenuItems()],
      ["Edit", () => this.editMenuItems()],
      ["Model", () => this.modelMenuItems()],
      ["View", () => this.viewMenuItems()],
      ["Tools", () => this.toolsMenuItems()],
      ["Window", () => this.windowMenuItems()],
      ["Developer", () => this.devMenuItems()],
      ["Help", () => this.helpMenuItems()],
    ];
    for (const [label, getItems] of menus) {
      const mi = el("div", { class: "menu-item", "data-om-analytics": `menu:${label}`, ...(label === "Help" ? { "data-tour": "help-menu" } : {}) }, [label]);
      let dd = this.buildMenuList(getItems(), "menu-dropdown");
      mi.appendChild(dd);
      const open = () => {
        this.closeAllMenus();
        const fresh = this.buildMenuList(getItems(), "menu-dropdown");
        dd.replaceWith(fresh);
        dd = fresh;
        mi.classList.add("open");
      };
      mi.addEventListener("click", (e) => {
        e.stopPropagation();
        // Clicks inside the dropdown are handled by the entries themselves.
        if (dd.contains(e.target as Node)) return;
        if (mi.classList.contains("open")) this.closeAllMenus();
        else open();
      });
      // Once a menu is open, hovering another top-level item switches to it.
      mi.addEventListener("mouseenter", () => {
        if (mi.classList.contains("open")) return;
        if (!mb.querySelector(".menu-item.open")) return;
        open();
      });
      mb.appendChild(mi);
    }
    // Close open menus on any press outside a top-level item or its dropdown.
    // Capture phase so handlers that stop propagation (grid, tree) can't block it.
    document.addEventListener("mousedown", (e) => {
      const target = e.target as Element | null;
      if (!target?.closest?.(".menubar .menu-item")) this.closeAllMenus();
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.closeAllMenus();
    });
    // Capture phase, so the grid's own key handler never sees these combinations.
    document.addEventListener("keydown", (e) => this.onShortcut(e), true);
    window.addEventListener("blur", () => this.closeAllMenus());
    mb.appendChild(el("div", { class: "spacer" }));
    const indicator = el("div", { class: "engine-indicator", "data-tour": "engine-status" }, [
      el("span", { class: "engine-dot" }, []),
      el("span", { class: "engine-text" }, ["disconnected"]),
    ]);
    this.store.subscribe(() => {
      const s = this.store.state;
      const dot = indicator.querySelector(".engine-dot") as HTMLElement;
      const txt = indicator.querySelector(".engine-text") as HTMLElement;
      dot.className = "engine-dot " + (s.connected ? "connected" : s.statusMessage.includes("connect") ? "connecting" : s.statusMessage.includes("error") ? "error" : "");
      // Compact: just "engine" while connected, the address is in the tooltip; other states show their message.
      const full = s.connected ? `engine: ${s.endpoint || "auto"}` : s.statusMessage;
      txt.textContent = s.connected ? "engine" : s.statusMessage;
      indicator.title = full;
    });
    mb.appendChild(this.buildFeedbackControl());
    mb.appendChild(this.buildLinkButtons());
    mb.appendChild(indicator);
    mb.appendChild(this.buildThemeSwitch());
    return mb;
  }

  /** Permanent one-click feedback entry point (speech-bubble icon + "Feedback"), immediately
   *  left of the engine indicator. A real anchor in a browser host — native navigation is the
   *  most reliable way to open a new tab (`window.open` is governed by popup blockers); a
   *  button in the VS Code webview, where the host opens the link via `vscode.env.openExternal`.
   *  No anchor in VS Code on purpose: the webview's own link interception plus our click would
   *  risk opening the page twice. At narrow widths CSS hides the label; the icon stays. */
  private buildFeedbackControl(): HTMLElement {
    const children = [
      el("span", { class: "feedback-icon", html: msym("comment") }),
      el("span", { class: "feedback-label" }, ["Feedback"]),
    ];
    const attrs = {
      class: "feedback-btn",
      title: "Share feedback or suggest an improvement",
      "aria-label": "Feedback — opens GitHub Discussions in your browser",
    };
    return this.store.api.supportsNativeExternalLinks
      ? el("a", { ...attrs, href: FEEDBACK_URL, target: "_blank", rel: "noopener noreferrer" }, children)
      : el("button", { ...attrs, type: "button", onclick: () => { void this.store.api.openFeedback(); } }, children);
  }

  /** Icon-only external links (GitHub repo, Discord, documentation), grouped between Feedback
   *  and the engine indicator. Same host split as Feedback: real anchors in a browser host
   *  (native new-tab navigation, keyboard-focusable, no popup-blocker involvement); buttons
   *  in the VS Code webview that ask the host to open the URL — which it only does when the
   *  URL is one of the fixed `LINKS` destinations. */
  /** One external-URL open path for menu items: native new-tab in a browser
   *  host, the LINKS-allowlisted openExternal bridge in the VS Code webview. */
  private openExternalLink(url: string): void {
    if (this.store.api.supportsNativeExternalLinks) window.open(url, "_blank", "noopener");
    else void this.store.api.openExternal(url);
  }

  private buildLinkButtons(): HTMLElement {
    const defs: { icon: string; title: string; label: string; url: string; tour?: string }[] = [
      { icon: brandIconSvg("github"), title: "Open Modeling on GitHub", label: "GitHub repository", url: LINKS.github },
      { icon: brandIconSvg("discord"), title: "Open Modeling Discord", label: "Discord community", url: LINKS.discord, tour: "link-discord" },
      { icon: msym("menu_book"), title: "Open Modeling documentation", label: "Documentation", url: LINKS.docs, tour: "link-docs" },
    ];
    const group = el("div", { class: "link-btns", role: "group", "aria-label": "External links" });
    for (const d of defs) {
      const attrs = {
        class: "link-btn",
        title: d.title,
        "aria-label": `${d.title} — opens in your browser`,
        ...(d.tour ? { "data-tour": d.tour } : {}),
      };
      const children = [el("span", { class: "link-icon", html: d.icon })];
      group.appendChild(
        this.store.api.supportsNativeExternalLinks
          ? el("a", { ...attrs, href: d.url, target: "_blank", rel: "noopener noreferrer" }, children)
          : el("button", { ...attrs, type: "button", onclick: () => { void this.store.api.openExternal(d.url); } }, children));
    }
    return group;
  }

  /** Light / dark switch at the right end of the menu bar (T-039). The choice is saved with the panel sizes. */
  private buildThemeSwitch(): HTMLElement {
    const options: { theme: UiTheme; title: string; icon: MaterialIcon }[] = [
      { theme: "light", title: "Light theme", icon: "light_mode" },
      { theme: "dark", title: "Dark theme", icon: "dark_mode" },
    ];
    const group = el("div", { class: "theme-switch", role: "group", "aria-label": "Theme" });
    const buttons = options.map((o) => el("button", {
      class: "theme-btn", type: "button", title: o.title, "aria-label": o.title, html: msym(o.icon),
      onclick: () => {
        applyTheme(o.theme);
        sync();
        this.store.api.updateUiState({ theme: o.theme });
      },
    }) as HTMLButtonElement);
    const sync = () => {
      const cur = currentTheme();
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(options[i].theme === cur)));
    };
    group.append(...buttons);
    sync();
    return group;
  }

  /** Builds a dropdown (or nested submenu) list; submenus open on hover via CSS. */
  private buildMenuList(items: MenuItem[], cls: string): HTMLElement {
    const list = el("div", { class: cls });
    for (const item of items) {
      if (item.sep) { list.appendChild(el("div", { class: "ctx-sep" })); continue; }
      const entryCls = "ctx-item" + (item.disabled ? " disabled" : "") + (item.submenu ? " has-sub" : "");
      const iconCol = el("span", { class: "ctx-icon" });
      if (item.checked) iconCol.appendChild(el("span", { class: "ctx-checkmark" }, ["✓"]));
      else if (item.icon) iconCol.innerHTML = item.icon;
      const entry = el("div", { class: entryCls, title: item.title || item.label || "", ...(item.analyticsId ? { "data-om-analytics": item.analyticsId } : {}) }, [
        iconCol,
        el("span", { class: "ctx-label" }, [item.label || ""]),
      ]);
      if (item.submenu) entry.appendChild(this.buildMenuList(item.submenu, "menu-submenu"));
      if (!item.disabled && item.fn) {
        entry.addEventListener("click", (e) => { e.stopPropagation(); item.fn!(); this.closeAllMenus(); });
      }
      list.appendChild(entry);
    }
    return list;
  }

  private closeAllMenus() {
    document.querySelectorAll(".menu-item.open").forEach((m) => m.classList.remove("open"));
  }

  private fileMenuItems(): MenuItem[] {
    return [
      { icon: msym("note_add"), label: "New", analyticsId: "file:new", fn: () => this.confirmDirty(() => this.store.newWorkspace()) },
      { icon: msym("folder_open"), label: "Open…", analyticsId: "file:open", fn: () => this.openAny() },
      { icon: msym("grid_on"), label: "Open Example…", analyticsId: "file:open-example", fn: () => this.openExample() },
      { sep: true },
      { icon: msym("save"), label: "Save Model (json)…", analyticsId: "file:save-json", fn: () => this.saveFile() },
      { icon: msym("save"), label: "Save Workspace (omz)…", analyticsId: "file:save-omz", fn: () => this.saveWorkspaceBundle() },
      ...(this.store.api.supportsNativeExternalLinks
        ? [{ icon: msym("open_in_new"), label: "Share…", fn: () => this.shareSession() }]
        : []),
      { sep: true },
      { icon: msym("logout"), label: "Quit", fn: () => alertDialog("Quit", "Quit is handled by closing the browser tab or VS Code window.") },
    ];
  }

  /** Window-wide shortcuts, as in Qt (lib_gui/actions.py): Ctrl+Z undo, Ctrl+Y / Ctrl+Shift+Z redo,
   *  F9 recalculate view, Shift+F9 recalculate full model, Ctrl+= Set Rule…, Ctrl+L focus rule bar.
   *  Letters are matched by e.code (physical key), so they also work with a non-Latin layout.
   *  Skipped while a dialog is open or a text field has focus: there the field keeps native
   *  editing (its own Ctrl+Z), and a recalc would rebuild the grid under an open cell editor. */
  private onShortcut(e: KeyboardEvent) {
    if (e.repeat || e.altKey) return;
    if (document.querySelector(".dlg-overlay")) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
    const s = this.store.state;
    const ctrl = e.ctrlKey || e.metaKey;
    let action: (() => void) | null = null;
    if (ctrl && !e.shiftKey && e.code === "KeyZ") action = () => { if (s.canUndo) this.store.undo(); };
    else if (ctrl && ((!e.shiftKey && e.code === "KeyY") || (e.shiftKey && e.code === "KeyZ"))) action = () => { if (s.canRedo) this.store.redo(); };
    else if (!ctrl && !e.shiftKey && e.key === "F9") action = () => this.store.recalc("dirty");
    else if (!ctrl && e.shiftKey && e.key === "F9") action = () => this.store.recalc("all");
    else if (ctrl && !e.shiftKey && (e.code === "Equal" || e.key === "=")) action = () => { if (s.activeView) this.openSetRuleDialog(); };
    else if (ctrl && !e.shiftKey && e.code === "KeyL") action = () => { this.ruleBarInput?.focus(); this.ruleBarInput?.select(); };
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    this.closeAllMenus();
    action();
  }

  private async openSetRuleDialog() {
    const text = await inputDialog("Set Value or Rule", "", SET_RULE_PLACEHOLDER);
    if (text) this.store.applyInput(text);
  }

  private editMenuItems(): MenuItem[] {
    const s = this.store.state;
    return [
      { icon: msym("undo"), label: "Undo" + (s.undoDesc ? ` (${s.undoDesc})` : ""), fn: () => this.store.undo(), disabled: !s.canUndo },
      { icon: msym("redo"), label: "Redo" + (s.redoDesc ? ` (${s.redoDesc})` : ""), fn: () => this.store.redo(), disabled: !s.canRedo },
      { sep: true },
      { icon: msym("content_copy"), label: "Copy", fn: () => this.focusedGrid()?.copyToClipboard(), disabled: !s.activeView },
      { icon: msym("content_paste"), label: "Paste", fn: () => this.focusedGrid()?.pasteFromClipboard(), disabled: !s.activeView },
      { icon: msym("content_paste_go"), label: "Paste as New Cube…", fn: () => this.pasteAsNewCube(), ...NOT_IN_MVP },
      { sep: true },
      { icon: msym("label"), label: "Convert Selection to Dimension Labels…", fn: () => this.convertSelectionToDimLabels(), ...NOT_IN_MVP },
      { icon: msym("new_label"), label: "Assign Item Labels from Selection…", fn: () => this.assignItemLabels(), ...NOT_IN_MVP },
      { icon: msym("delete"), label: "Delete Selected Dimension Items…", fn: () => this.deleteSelectedDimItems() },
      { sep: true },
      // As in Qt: enabled only when the active cell holds an override; clears that cell only.
      { icon: msym("format_clear"), label: "Clear Override", fn: () => this.store.clearActiveOverride(), disabled: this.store.activeCell()?.explain?.source !== "override" },
      { sep: true },
      { icon: msym("function"), label: "Set Rule…", fn: () => this.openSetRuleDialog(), disabled: !s.activeView },
      { label: "Focus Rule Bar", fn: () => this.ruleBarInput?.focus() },
    ];
  }

  private modelMenuItems(): MenuItem[] {
    return [
      { icon: ICONS.dim, label: "New Dimension…", fn: () => this.actions.newDimension() },
      { icon: msym("add"), label: "Create Dimension Item…", fn: () => this.actions.newDimensionItem() },
      { icon: msym("delete"), label: "Delete Dimension…", fn: () => this.actions.deleteDimension() },
      { sep: true },
      { icon: msym("table_rows"), label: "Add Group to Row Dim…", fn: () => this.addGroupToAxis("row"), ...NOT_IN_MVP },
      { icon: msym("view_column"), label: "Add Group to Col Dim…", fn: () => this.addGroupToAxis("col"), ...NOT_IN_MVP },
      { sep: true },
      { icon: ICONS.cube, label: "New Cube…", fn: () => this.actions.newCube() },
      { icon: msym("delete"), label: "Delete Cube…", fn: () => this.actions.deleteCube() },
      { sep: true },
      { icon: msym("link"), label: "Attach Dimension to Cube…", fn: () => this.actions.attachDimension("row"), disabled: !this.store.state.activeView },
      { sep: true },
      { icon: msym("pivot_table_chart"), label: "Edit View Axes…", fn: () => this.editViewAxes() },
      { sep: true },
      { icon: ICONS.view, label: "New View…", fn: () => this.actions.newView() },
    ];
  }

  private viewMenuItems(): MenuItem[] {
    const s = this.store.state;
    const adv = s.options.advancedPanels;
    const gated = (item: MenuItem): MenuItem => adv ? item : { ...item, disabled: true, title: "Enable via Tools → Options → Performance & Timeline panels" };
    return [
      { label: "Model Browser", checked: s.dockVisible.browser, fn: () => this.store.toggleDock("browser") },
      { label: "Functions", checked: s.dockVisible.functions, fn: () => this.store.toggleDock("functions") },
      { label: "Info Toolbox", checked: s.dockVisible.info, fn: () => this.store.toggleDock("info") },
      { label: "Format Toolbox", checked: s.dockVisible.format, fn: () => this.store.toggleDock("format"), ...NOT_IN_MVP },
      gated({ label: "Performance Watch", checked: s.dockVisible.perf && adv, fn: () => this.store.toggleDock("perf") }),
      gated({ label: "Timeline", checked: s.dockVisible.timeline && adv, fn: () => this.store.toggleDock("timeline") }),
      // Docked layout only — in the legacy fixed layout Calculation Flow lives
      // inside the bottom rule panel's tabs, so no menu toggle exists.
      ...(s.options.docking ? [{ label: "Calculation Flow", checked: s.dockVisible.flow, fn: () => this.store.toggleDock("flow") } as MenuItem] : []),
      // Host-supplied tool pane (om-tools-web only) — absent hosts get no item.
      // Tools → Options gates the floating Assistant button, NOT this item.
      ...(window.omAssistantPanel ? [{ label: "Assistant", checked: s.dockVisible.assistant, fn: () => this.store.toggleDock("assistant") } as MenuItem] : []),
      // Docked: toggles the focused pane's rules subpane. Legacy: hides the fixed panel.
      { label: "Rule Panel", checked: s.options.docking ? this.store.groupRulesOpen() : s.dockVisible.rules,
        fn: () => { if (s.options.docking) this.store.toggleGroupRules(); else this.store.toggleDock("rules"); } },
      { sep: true },
      { label: "Show System Elements", checked: s.showSystemElements, fn: () => { this.store.state.showSystemElements = !this.store.state.showSystemElements; this.store.notify(); this.store.refreshModel(); } },
      { sep: true },
      { icon: msym("refresh"), label: "Recalculate View (F9)", fn: () => this.store.recalc("dirty") },
      { icon: msym("sync"), label: "Recalculate Full Model (Shift+F9)", fn: () => this.store.recalc("all") },
    ];
  }

  private toolsMenuItems(): MenuItem[] {
    const s = this.store.state;
    return [
      { icon: msym("memory"), label: "Calculation Engine", submenu: [
        { label: "Python (embedded in the runtime)", checked: s.engineType === "python", fn: () => this.store.api.setEngine("python").then(() => { this.store.set({ engineType: "python", isRemote: false }); }) },
        { label: `Remote — ${s.endpoint || "in-browser"}`, checked: s.engineType === "remote", fn: () => this.store.api.setEngine("remote").then(() => { this.store.set({ engineType: "remote", isRemote: true }); }) },
      ], ...NOT_IN_MVP },
      { sep: true },
      { icon: msym("settings"), label: "Options…", fn: () => this.openOptions() },
    ];
  }

  private async openOptions() {
    const result = await optionsDialog(this.store.state.options, () => resetTips(),
      this.store.state.calcModeAvailable ? this.store.state.calculationMode : "unavailable");
    if (!result) return;
    this.store.setOptions(result.options);
    if (this.store.state.calcModeAvailable && result.calculationMode !== this.store.state.calculationMode) {
      // Mark before sending so the flag's own echo-refetch doesn't flash the pill.
      this.store.noteLocalCalcModeToggle();
      try { await this.store.api.setCalculationMode(result.calculationMode); }
      catch (e: any) { await alertDialog("Calculation mode change failed", e?.message || String(e)); return; }
      // Refetch directly — the pill shows truth immediately rather than
      // waiting on the command echo (which in socket mode rides poll_events).
      // The engine already ran the catch-up publish/recompute as part of
      // the mode transition — no separate recalc needed here.
      await this.store.refreshCalcMode();
    }
  }

  private windowMenuItems(): MenuItem[] {
    return [
      { icon: msym("open_in_new"), label: "New Window", fn: () => window.open(window.location.href), ...NOT_IN_MVP },
      // window.close() does nothing in a VS Code webview or a tab the user opened, so it is gated too.
      { icon: msym("close"), label: "Close Window", fn: () => window.close(), ...NOT_IN_MVP },
    ];
  }

  private devMenuItems(): MenuItem[] {
    return [
      { icon: msym("note_add"), label: "Save Diagnostics Report…", fn: () => void this.saveDiagnosticsReport() },
      { icon: msym("bug_report"), label: "GUI Debug Tooltips", fn: () => alertDialog("Debug Tooltips", "Debug tooltips toggle pending."), ...NOT_IN_MVP },
    ];
  }

  /** Developer → Save Diagnostics Report… — the host assembles a scrubbed
   *  report (names hashed, paths masked); the save dialog picks the file.
   *  Always enabled: a partial report while disconnected is when it matters. */
  private async saveDiagnosticsReport() {
    const rep = await this.store.api.getDiagnosticsReport(guiVersion).catch(() => null);
    if (!rep?.text) {
      await alertDialog("Diagnostics Report", "This host does not offer diagnostics reports.");
      return;
    }
    const name = rep.suggestedName || `OM_Diagnostics_${timestamp()}.log`;
    const res = await this.store.api.saveTextFile(
      name, rep.text,
      { "Diagnostics log": ["log", "txt"] }).catch(() => null);
    if (res?.downloaded)
      // An embedder can swallow anchor downloads silently — land the user in
      // the export dialog so a guaranteed path (copy/download) is on screen.
      await textExportDialog("Diagnostics Report", rep.text, name,
        "The report was sent to your browser's Downloads — if it didn't appear, copy it or Download it below.");
    else if (res == null)
      // The host can't save at all (embedded browser without file writes, or a
      // transport with no saveTextFile) — the textarea export always works.
      await textExportDialog("Diagnostics Report", rep.text, name);
    // res?.path → host saved it; res?.path === null → the user cancelled.
  }

  private async showDebugDump() {
    try {
      const rep = await this.store.api.getDiagnosticsReport(guiVersion);
      if (!rep?.text) throw new Error("The host returned an empty diagnostics report.");
      const name = rep.suggestedName || `OM_Diagnostics_${timestamp()}.log`;
      await textExportDialog(
        "Diagnostics Report",
        rep.text,
        name,
        "This is the in-memory diagnostics backup. Review it, then Copy or Download the report.",
      );
    } catch (e: any) {
      await alertDialog("Diagnostics dump unavailable", e?.message || String(e));
    }
  }

  private helpMenuItems(): MenuItem[] {
    return [
      // Web host only: the standalone app's welcome.js listens for this event on
      // the same window and reopens the welcome screen (informational, non-gating).
      ...(this.store.api.supportsNativeExternalLinks
        ? [{ icon: msym("water_drop"), label: "Welcome Screen…", fn: () => window.dispatchEvent(new CustomEvent("om-show-welcome")) } as MenuItem]
        : []),
      ...(document.documentElement.dataset.omFeedbackAvailable === "true"
        ? [{ icon: msym("comment"), label: "Send Feedback…", fn: () => window.dispatchEvent(new CustomEvent("om-show-feedback")) } as MenuItem]
        : []),
      // Web host only: privacy.js sets the flag + listens for the event
      // (om-tools-web a06c930 — the item used to be a hand-patch inside the
      // vendored bundle, which every sync.sh run overwrote).
      ...(document.documentElement.dataset.omPrivacyAvailable === "true"
        ? [{ icon: msym("settings"), label: "Privacy Settings…", fn: () => window.dispatchEvent(new CustomEvent("om-show-privacy-settings")) } as MenuItem]
        : []),
      { icon: msym("menu_book"), label: "Take the Tour…", fn: () => startTour() },
      { icon: msym("info"), label: "Show Tips", checked: tipsEnabled(), fn: () => setTipsEnabled(!tipsEnabled()) },
      { icon: msym("refresh"), label: "Reset Tips…", fn: () => resetTips() },
      { icon: msym("open_in_new"), label: "Get the VS Code Extension…", fn: () => this.openExternalLink(LINKS.vscodeExt) },
      { sep: true },
      { icon: msym("info"), label: "About OM Core", fn: () => alertDialog("About OM Core",
        `OM Core — multidimensional modeling engine\nfor structured financial, operational, and analytical models.\n\nPublished by Cloudcell Limited.\n\nLicensed under the GNU Affero General Public License v3.0.\nCommercial licensing may be available separately.\n\nVersion: gui ${guiVersionShort}`, logoPng,
        { label: "cloudcell.github.io/om-docs", url: LINKS.docs, open: (u) => this.openExternalLink(u) }) },
    ];
  }

  // ---- Toolbar ----
  private toolbar(): HTMLElement {
    const tb = el("div", { class: "toolbar" });
    // Icon-only buttons: aria-label gives them an accessible name (title alone is not reliable).
    const ibtn = (name: MaterialIcon, fn: () => void, title: string) =>
      el("button", { class: "tb-btn", title, "aria-label": title, onclick: fn, html: msym(name) }) as HTMLButtonElement;

    // Recalc cluster hidden for now — inactive in the current engine. Flip
    // SHOW_RECALC to restore (handlers kept); same for the format cluster below.
    const SHOW_RECALC = false;
    if (SHOW_RECALC) {
      tb.appendChild(ibtn("database", () => this.store.refreshModel().catch(() => {}), "Refresh model"));
      tb.appendChild(ibtn("sync", () => this.store.recalc("all"), "Recalculate (Shift+F9)"));
      tb.appendChild(ibtn("refresh", () => this.store.recalc("dirty"), "Recalculate View (F9)"));
      tb.appendChild(el("span", { class: "tb-sep" }));
    }
    const undoBtn = ibtn("undo", () => this.store.undo(), "Undo");
    const redoBtn = ibtn("redo", () => this.store.redo(), "Redo");
    tb.appendChild(undoBtn);
    tb.appendChild(redoBtn);
    tb.appendChild(el("span", { class: "tb-sep" }));
    const copyBtn = ibtn("content_copy", () => this.focusedGrid()?.copyToClipboard(), "Copy");
    const pasteBtn = ibtn("content_paste", () => this.focusedGrid()?.pasteFromClipboard(), "Paste");
    tb.appendChild(copyBtn);
    tb.appendChild(pasteBtn);

    // Same enable rules as the Edit menu.
    const syncEnabled = () => {
      const s = this.store.state;
      undoBtn.disabled = !s.canUndo;
      redoBtn.disabled = !s.canRedo;
      copyBtn.disabled = pasteBtn.disabled = !s.activeView;
    };
    syncEnabled();
    this.store.subscribe(syncEnabled);

    // Formatting is outside the MVP preview: the cluster is hidden entirely for
    // now (was disabled controls); flip SHOW_FORMAT to restore — handlers kept.
    const SHOW_FORMAT = false;
    const off = (label: string) => ({ disabled: true, title: `${label} — ${NOT_IN_MVP_TITLE}` });
    if (SHOW_FORMAT) {
      tb.appendChild(el("span", { class: "tb-sep" }));
      // No text labels in the compact row ("Fill", "Font", "Format"): the title of each control names it.

      // Format buttons: one segmented block
      const seg = el("div", { class: "tb-seg" });
      const boldBtn = el("button", { class: "tb-btn", ...off("Bold"), style: { fontWeight: "700" } }, ["B"]);
      boldBtn.addEventListener("click", () => this.store.api.formatBold("selection", true).catch(() => {}));
      seg.appendChild(boldBtn);
      const italicBtn = el("button", { class: "tb-btn", ...off("Italic"), style: { fontStyle: "italic" } }, ["I"]);
      italicBtn.addEventListener("click", () => this.store.api.formatItalic("selection", true).catch(() => {}));
      seg.appendChild(italicBtn);
      const underlineBtn = el("button", { class: "tb-btn", ...off("Underline"), style: { textDecoration: "underline" } }, ["U"]);
      underlineBtn.addEventListener("click", () => this.store.api.formatUnderline("selection", true).catch(() => {}));
      seg.appendChild(underlineBtn);
      tb.appendChild(seg);
      tb.appendChild(el("span", { class: "tb-sep" }));

      // Fill color
      const fillInput = el("input", { class: "tb-color", type: "color", value: "#ffffff", ...off("Fill color") }) as HTMLInputElement;
      fillInput.addEventListener("change", () => this.store.api.formatBgColor("selection", fillInput.value).catch(() => {}));
      tb.appendChild(fillInput);

      // Font color
      const fontInput = el("input", { class: "tb-color", type: "color", value: "#000000", ...off("Font color") }) as HTMLInputElement;
      fontInput.addEventListener("change", () => this.store.api.formatColor("selection", fontInput.value).catch(() => {}));
      tb.appendChild(fontInput);
      tb.appendChild(el("span", { class: "tb-sep" }));

      // Number format
      const fmt = el("select", { class: "tb-select", ...off("Number format") }) as HTMLSelectElement;
      [["general", "General"], ["number", "Number"], ["currency", "Currency"], ["percent", "Percent"], ["scientific", "Scientific"]].forEach(([v, l]) => fmt.appendChild(el("option", { value: v }, [l])));
      fmt.addEventListener("change", () => this.store.api.formatNumberFormat("selection", fmt.value).catch(() => {}));
      tb.appendChild(fmt);
    }

    return tb;
  }

  // ---- Rule bar ----
  private ruleBar(): HTMLElement {
    const bar = el("div", { class: "rule-bar" });
    const nameBox = el("div", { class: "name-box" }, ["—"]);
    const input = el("input", { type: "text", placeholder: "Rule: Dim.Item = expr  •  Cell: =expr or value" }) as HTMLInputElement;
    this.ruleBarInput = input;
    // Insert seam for the functions pane: splice at the caret when the bar is
    // focused; unfocused inputs report selectionStart 0 (not null), so append
    // at end instead — else "ACOS(" would prepend to dead mirrored text. The
    // focus() also keeps the mirror sync() from overwriting the insert.
    this.store.insertIntoRuleBar = (text) => {
      const focused = document.activeElement === input;
      const [s, e] = focused
        ? [input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length]
        : [input.value.length, input.value.length];
      input.value = input.value.slice(0, s) + text + input.value.slice(e);
      input.focus();
      input.setSelectionRange(s + text.length, s + text.length);
    };
    // The bar mirrors the active cell (ruleBarText) whenever the user is not typing in it.
    let shown = "";
    const sync = () => {
      const v = this.store.state.activeView;
      const cell = v && v.selectedRow >= 0 && v.selectedCol >= 0 && v.cells
        ? this.store.cellAtVisual(v, v.selectedRow, v.selectedCol) : undefined;
      const hr = v ? this.store.dataRowIndex(v, v.selectedRow) : -1;
      const hc = v ? this.store.dataColIndex(v, v.selectedCol) : -1;
      nameBox.textContent = v && cell ? `${v.rowHeaders.get(hr) || ""} / ${v.colHeaders.get(hc) || ""}` : "—";
      shown = ruleBarText(cell);
      if (document.activeElement !== input) input.value = shown;
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const text = input.value.trim();
        // As in Qt, Enter and Escape hand the keyboard back to the grid. Enter on unchanged text
        // does nothing: re-applying "=expr" shown for a cube rule would turn it into a cell rule.
        if (text && text !== shown.trim()) this.store.applyInput(text);
        this.focusedGrid()?.focusGrid();
      } else if (e.key === "Escape") {
        e.preventDefault();
        input.value = shown;
        this.focusedGrid()?.focusGrid();
      }
    });
    input.addEventListener("blur", sync);
    // `fx` marker inside the field (T-039 stage 2): the wrapper only positions it, the input is unchanged.
    const field = el("div", { class: "rule-field" }, [el("span", { class: "rule-fx", "aria-hidden": "true" }, ["fx"]), input]);
    bar.appendChild(nameBox);
    bar.appendChild(field);
    this.store.subscribe(sync);
    return bar;
  }

  // ---- Menu action implementations ----
  /** Qt `_check_unsaved_changes`: Save / Discard / Cancel, Save is the default. After Save the action goes on
   *  only if the file was actually saved (the dialog was not cancelled and the save did not fail). */
  private async confirmDirty(fn: () => void | Promise<void>) {
    if (this.store.dirtyNow) {
      const choice = await choiceDialog("Unsaved Changes", "The current workspace has unsaved changes. Do you want to save them?", [
        { label: "Discard", value: "discard", kind: "destructive" },
        { label: "Cancel", value: "cancel" },
        { label: "Save", value: "save", kind: "primary" },
      ], "save");
      if (choice === null || choice === "cancel") return;
      if (choice === "save" && !(await this.saveFile())) return;
    }
    await fn();
  }

  /** File → Open Example…: pick a bundled example, then load it through the normal
   *  workspace path (`om-example:<id>` is resolved to bytes by each host at its
   *  file-reading boundary). confirmDirty protects unsaved work, loadWorkspaceFile
   *  surfaces failures and resets the UI — same as File → Open. */
  private async openExample() {
    const ex = await examplePickerDialog("Open Example", CATALOG);
    if (!ex) return;
    await this.openExampleById(ex.id);
  }

  /** Open a catalog example by id — used by Open Example… and the guided tour
   *  (which loads a real model to tour against). Same flow as the picker:
   *  .omz session first, plain model load otherwise, confirmDirty protects
   *  unsaved work. */
  async openExampleById(id: string): Promise<void> {
    const ex = CATALOG.find((e) => e.id === id);
    if (!ex) return;
    const ref = `om-example:${ex.id}`;
    // .omz examples carry a saved session — apply it the way File → Open does
    // for a picked bundle; anything unreadable falls back to the model load.
    if (/\.omz$/i.test(ex.file ?? "") && await this.applyBundleSession(ref)) return;
    await this.confirmDirty(() => this.store.loadWorkspaceFile(ref));
  }

  /** Serve an .omz's session member and apply it, as File → Open does for a
   *  picked bundle. Returns true when a session was applied — false means the
   *  caller should fall back to a plain model load (unreadable member, not a
   *  session, unreadable file — never a hard error for an otherwise valid bundle). */
  private async applyBundleSession(path: string): Promise<boolean> {
    const r = await this.store.api.readTextFile(path).catch(() => null);
    if (!r?.text) return false;
    const parsed = parseSession(r.text);
    if (!parsed.ok) return false;
    await this.applySessionDescriptor(parsed.session, path);
    return true;
  }

  /** File → Open…: one dialog for every openable file — a model `.json`/`.msgpack`,
   *  a session `.omsession.json`, or a `.omz` bundle. The file's extension picks the
   *  route; a session route that fails on `.omz` falls back to opening it as a model
   *  (a missing/corrupt session member never blocks a valid bundle). */
  private async openAny() {
    const path = await this.pickWorkspacePath("open");
    if (!path) return;
    if (/\.(omz|omsession\.json)$/i.test(path)) {
      const r = await this.store.api.readTextFile(path).catch(() => null);
      if (r?.text) {
        const parsed = parseSession(r.text);
        if (parsed.ok) { await this.applySessionDescriptor(parsed.session, path); return; }
        if (!/\.omz$/i.test(path)) { await alertDialog("Open Session", parsed.error); return; }
      }
      if (!/\.omz$/i.test(path)) { await alertDialog("Open Session", "Could not read the session file."); return; }
      await this.confirmDirty(() => this.store.loadWorkspaceFile(path));
      return;
    }
    // load_workspace reads only JSON; an .openm script is run by om-core's REPL or `main.py --batch` (T-012, finding 1)
    if (/\.openm$/i.test(path)) {
      await alertDialog("Open Workspace", `"${path.split(/[\\/]/).pop()}" is an OpenM script, not a saved workspace. Open a workspace file (.json) instead. Scripts run in om-core with main.py --batch <file>.`);
      return;
    }
    await this.confirmDirty(() => this.store.loadWorkspaceFile(path));
  }

  /** Load a parsed descriptor's model and overlay its UI state. Public so the web
   *  build's `?session=`/`#session=` bootstrap can drive the same path — a fresh page
   *  is never dirty, so confirmDirty just falls through there. */
  async applySessionDescriptor(session: SessionDescriptor, sessionPath: string | null) {
    await this.confirmDirty(async () => {
      let skips: string[] = [];
      try { skips = await this.store.applySession(session, sessionPath); }
      catch (e: any) { await alertDialog("Open Session", e?.message || String(e)); return; }
      // example-opened fires only on real apply success — errors are swallowed above (F4).
      if (sessionPath?.startsWith("om-example:")) this.store.emitUiEvent("example-opened");
      if (session.theme && session.theme !== currentTheme()) {
        applyTheme(session.theme);
        this.store.api.updateUiState({ theme: session.theme });
      }
      if (skips.length)
        await alertDialog("Session partly applied", skips.slice(0, 8).join("\n") + (skips.length > 8 ? `\n…and ${skips.length - 8} more` : ""));
    });
  }

  /** Write a session descriptor through the host's save dialog (File System Access
   *  on web, native dialog in VS Code; the download fallback announces itself like
   *  Save does). Used by the share dialog's "session file only" action. */
  private async writeSessionJson(json: string) {
    const suggested = this.store.fileName().replace(/\.(json|msgpack|omz)$/i, "") + ".omsession.json";
    const res = await this.store.api.saveTextFile(suggested, json).catch(() => null);
    if (res?.downloaded)
      await alertDialog("Saved to Downloads", "Your browser doesn't support choosing a save location — the session was downloaded to your default Downloads folder.");
  }

  /** One bundle pipeline for File → Save (.omz) and the Share download
   *  (plan-26 r11-F1 — both used to run the full serialize→zip→write chain
   *  separately): serialize the model live (unsaved edits ride along), then
   *  session + viewprefs + tombstones + derived chunks → zip. `sessionOverride`
   *  (Share's regenerated descriptor) replaces the captured session; its
   *  model source always becomes the bundle's own member.
   *
   *  Returns the suggested file name, the capture-time `workspace_epoch`
   *  (null on engines without it — the S2 gate stays off), and EITHER a
   *  `stream` factory for the chunked write path or materialized `bytes` for
   *  the fallback. The stream path exists when the engine answers
   *  serializeWorkspaceSlices — the model member then never materializes
   *  as one string/buffer on this thread. */
  private async buildBundleBytes(sessionOverride?: SessionDescriptor): Promise<BuiltBundle | null> {
    const includeDerived = this.store.state.options.omzIncludeDerivedValues;
    let slices: Uint8Array[] | null = null;
    let modelText: string | null = null;
    let epoch: number | null = null;
    let chunkRefs: any = null;
    if (this.slicesCapable) {
      const s = await this.store.api.serializeWorkspaceSlices(includeDerived).catch(() => null);
      // An empty slice list can't be a model (model.json is never 0 bytes)
      // — a contract violation takes the monolithic path, not a bad bundle.
      if (s && s.slices.length) { slices = s.slices; epoch = s.epoch; chunkRefs = s.chunk_refs ?? null; }
      else this.slicesCapable = false;
    }
    if (!slices) {
      const snap = await this.store.api.serializeWorkspace(includeDerived).catch(() => null);
      if (!snap?.json) {
        await alertDialog("Save Bundle", "This engine cannot serialize the workspace — bundles need an engine that supports it.");
        return null;
      }
      modelText = snap.json;
      epoch = typeof (snap as any)?.epoch === "number" ? (snap as any).epoch
        : typeof (snap as any)?.workspace_epoch === "number" ? (snap as any).workspace_epoch : null;
      chunkRefs = (snap as any)?.chunk_refs ?? null;
    }
    const session = sessionOverride ?? this.store.captureSession(currentTheme());
    session.model = { bundle: BUNDLE_MODEL_MEMBER };
    const sessionJson = JSON.stringify(session, null, 2);
    const vp = this.store.captureViewPrefs();
    const vpJson = vp ? JSON.stringify(vp) : null;
    const tmb = await this.store.api.serializeTombstones();
    const tmbJson = tmb?.tombstones?.length ? JSON.stringify({ tombstones: tmb.tombstones }) : null;
    // plan-20: derived_values/<cube>.bin members carry the persisted
    // computed values — absent on old engines (load stays cold) or
    // when the user opts out in Tools → Options.
    // r8-F1: pin the pull to the manifest/epoch captured with the model
    // member — a chunk pulled from a newer epoch aborts, never mixes.
    const dc = includeDerived ? await this.store.api.serializeDerivedChunks({ chunk_refs: chunkRefs, epoch }) : null;
    const derivedChunks = b64ChunkMap(dc?.derived_chunks);
    // Workspace bundles always default to OM_Workspace_<ts>.omz — a fixed
    // name collides on every save and a model-derived name misdescribes
    // the bundle (model + session, not the model file).
    const suggested = `OM_Workspace_${timestamp()}${BUNDLE_EXT}`;
    if (slices) {
      const s = slices;
      return { suggested, epoch, stream: () => makeBundleStream(s, sessionJson, vpJson, tmbJson, derivedChunks) };
    }
    const bytes = await makeBundle(new TextEncoder().encode(modelText!), sessionJson, vpJson, tmbJson, derivedChunks);
    return { suggested, epoch, bytes };
  }

  /** Shared bundle write leg: chunked openWrite/writeChunk/closeWrite when
   *  the host has it (the stream factory keeps the bundle out of memory),
   *  else the one-shot base64 save. `saveKey` drives host-side handle
   *  retention; `repick` forces the picker (no remembered destination). */
  private async writeBundle(b: BuiltBundle, suggestedName: string, saveKey?: string, repick = false) {
    return b.stream
      ? this.store.api.saveBinaryFileStream(suggestedName, b.stream, { filters: { "OM Bundle": ["omz"] }, saveKey, repick }).catch(() => null)
      : this.store.api.saveBinaryFile(suggestedName, b.bytes!).catch(() => null);
  }

  private async saveWorkspaceBundle() {
    // S5: pending saves coalesce — a second File → Save while one streams
    // collapses instead of interleaving two writes at the same temp path.
    if (this.store.saveBusy) return;
    void this.store.enqueueSave(async () => {
      // S2 no-op gate: same engine epoch as the last successful save AND a
      // retained destination — the file already holds these exact bytes, so
      // re-serializing is pure cost (SolidWorks: no-op saves must be free).
      if (this.store.epochGateHit(this.bundleTarget != null)) { this.store.noteSaved(); return; }
      // "Saving…" must light BEFORE the serialize — the encode + chunk
      // pulls are the long pole, not the write.
      this.store.set({ saving: true });
      try {
        const b = await this.buildBundleBytes();
        if (!b) return;
        // Retention: reuse the host's remembered target only while the
        // client also remembers one — after a workspace load a stale
        // retention must not silently redirect the write, so no client-side
        // target means a fresh pick.
        const res = await this.writeBundle(b, b.suggested, "workspace-bundle", this.bundleTarget == null);
        if (!res) return;                        // silent failure
        // Download fallback persisted the bytes too — mark saved, but a
        // Downloads copy is not a retained destination for the next save.
        if (res.downloaded) {
          await alertDialog("Saved to Downloads", "Your browser doesn't support choosing a save location — the bundle was downloaded to your default Downloads folder.");
          this.store.noteSaved(b.epoch);
          this.store.emitUiEvent("bundle-saved");
          return;
        }
        if (res.path === null) return;           // picker cancelled
        this.bundleTarget = res.path;
        // The ● bug fix (plan-26 r9-F3): bundle saves never cleared the
        // dirty marker — noteSaved records the epoch AND clears it.
        this.store.noteSaved(b.epoch);
        this.store.emitUiEvent("bundle-saved");
      } finally {
        this.store.set({ saving: false });
      }
    }).catch(() => {});
  }

  /** File → Share Session… (web build only — the menu item is gated on
   *  supportsNativeExternalLinks): capture the live session and hand it to the
   *  share dialog, which regenerates links/files when the user supplies a public
   *  model URL for an otherwise-local model path. */
  private async shareSession() {
    const session = this.store.captureSession(currentTheme());
    const localModel = session.model.path && !/^https?:\/\//.test(session.model.path)
      ? session.model.path : null;
    const suggested = this.store.fileName().replace(/\.(json|msgpack)$/i, "") + ".omsession.json";
    await shareSessionDialog({
      localModel,
      build: (modelUrl) => {
        if (modelUrl) session.model = { url: modelUrl };
        const json = JSON.stringify(session);
        // b64 must survive a URL hash and JSON can carry unicode names — encode bytes.
        const selfLink = json.length <= 1800
          ? `${location.origin}${location.pathname}#session=${encodeURIComponent(btoa(String.fromCharCode(...new TextEncoder().encode(json))))}`
          : null;
        return { json, selfLink };
      },
      makeLink: (url) => `${location.origin}${location.pathname}?session=${encodeURIComponent(url)}`,
      onDownload: async (json) => {
        // The self-host artifact is an .omz — the session's model pointer becomes
        // the bundle's own member, so the uploaded file needs nothing beside it.
        // Shares the save pipeline's buildBundleBytes (plan-26 r11-F1) — the
        // dialog's regenerated descriptor carries the public model URL.
        const s = JSON.parse(json) as SessionDescriptor;
        this.store.set({ saving: true });
        try {
          const b = await this.buildBundleBytes(s);
          if (!b) return;
          const res = await this.writeBundle(b, suggested.replace(/\.omsession\.json$/i, "") + BUNDLE_EXT);
          if (res?.downloaded)
            await alertDialog("Saved to Downloads", "Your browser doesn't support choosing a save location — the bundle was downloaded to your default Downloads folder.");
        } finally {
          this.store.set({ saving: false });
        }
      },
      onDownloadSession: (json) => this.writeSessionJson(json),
    });
  }



  /** Qt `_on_save`: always asks for the path (prefilled), appends `.json` when missing. Returns true when saved. */
  private async saveFile(): Promise<boolean> {
    const path = await this.pickWorkspacePath("save");
    return path ? this.store.saveWorkspace(path) : false;
  }

  /** A workspace file path from the user, or null when cancelled. The runtime reads and writes the file
   *  itself, so only the path is needed. VS Code: the native dialog, shown by the extension host.
   *  Browser: no API returns a file path, so a text field prefilled with an absolute path. */
  private async pickWorkspacePath(mode: "open" | "save"): Promise<string | null> {
    const s = this.store.state;
    const defaultName = `New_Model_${timestamp()}.json`;
    let path: string | null;
    if (s.nativeFileDialogs) {
      try { path = (await this.store.api.pickFile({ mode, current: s.filePath, defaultName })).path; }
      catch (e: any) { await alertDialog(mode === "save" ? "Save failed" : "Load failed", e?.message || String(e)); return null; }
    } else if (s.serverFileBrowse) {
      const fileDir = s.filePath ? s.filePath.replace(/[\\/][^\\/]*$/, "") : "";
      try {
        path = await browseDialog({
          title: mode === "save" ? "Save Workspace" : "Open Workspace",
          api: this.store.api, mode,
          startDir: fileDir || s.defaultDir || "/",
          defaultName: mode === "save" ? defaultName : undefined,
        });
      } catch (e: any) { await alertDialog(mode === "save" ? "Save failed" : "Load failed", e?.message || String(e)); return null; }
    } else {
      const dir = s.defaultDir.replace(/[\\/]+$/, "");
      const sep = dir.includes("\\") ? "\\" : "/";
      const prefill = s.filePath || (dir ? dir + sep + (mode === "save" ? defaultName : "") : mode === "save" ? defaultName : "");
      path = await inputDialog(mode === "save" ? "Save Workspace" : "Open Workspace", prefill, "File path");
    }
    path = path?.trim() || null;
    if (path && mode === "save" && !/\.json$/i.test(path)) path += ".json";
    return path;
  }

  private async addGroupToAxis(axis: "row" | "col") {
    const v = this.store.state.activeView;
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
    console.log("[addGroupToAxis] creating group", { dimId, label: label.trim() });
    try {
      await this.store.mutationWindow(async () => {
        const r = await this.store.api.createGroup(dimId, label.trim());
        console.log("[addGroupToAxis] group created:", r);
        this.store.markDirty();
        this.store.invalidateDimCache(dimId);
        await this.store.loadView(v.viewId);
        void this.store.refreshModel();
      });
    } catch (e: any) { await alertDialog("Create Group Failed", e?.message || String(e)); }
  }

  private async editViewAxes() {
    const v = this.store.state.activeView;
    if (!v) { await alertDialog("No Active View", "Open a view first."); return; }
    // Qt `_on_edit_view_axes`: only the view's cube dimensions, current row / column preselected
    let cubeDimIds: string[] = [];
    try { cubeDimIds = ((await this.store.api.cubeDetail(v.cubeId))?.dimension_ids || []).filter((d: string) => d !== "@"); }
    catch (e: any) { await alertDialog("Edit View Axes", e?.message || String(e)); return; }
    const dims = cubeDimIds.map((id) => this.store.state.dimensions.find((d) => d.id === id)).filter(Boolean) as { id: string; name: string }[];
    if (dims.length < 2) { await alertDialog("Edit View Axes", "Cube needs at least 2 dimensions."); return; }
    const dimNames = dims.map((d) => d.name);
    const at = (id: string | undefined) => Math.max(0, dims.findIndex((d) => d.id === id));
    const rowName = await pickDialog("Row Dimension", dimNames, at(v.rowDimIds[0]));
    if (!rowName) return;
    const rowDim = dims.find((d) => d.name === rowName.trim());
    if (!rowDim) return;
    const colName = await pickDialog("Column Dimension", dimNames, at(v.colDimIds[0]));
    if (!colName) return;
    const colDim = dims.find((d) => d.name === colName.trim());
    if (!colDim) return;
    try {
      await this.store.mutationWindow(async () => {
        await this.store.api.setViewAxes(v.viewId, rowDim.id, colDim.id);
        this.store.markDirty();
        await this.store.loadView(v.viewId);
      });
    } catch (e: any) { await alertDialog("Failed", e?.message || String(e)); }
  }

  private async pasteAsNewCube() { await alertDialog("Paste as New Cube", "Requires clipboard data with row/col dimension structure."); }
  private async convertSelectionToDimLabels() { await alertDialog("Convert Selection", "Select cells first, then use this."); }
  private async assignItemLabels() { await alertDialog("Assign Item Labels", "Select rows/columns first."); }

  /** Qt `_on_delete_selected_dimension_items`: a whole row-header or
   *  column-header selection resolves to leaf items of that axis' leaf
   *  dimension (item_id = the key's last element — the leaf dim is the LAST
   *  dim on stacked axes; Qt's `dim_ids[0]` only works for single-dim axes).
   *  Anything else — cell selection, non-leaf rows — refuses with the Qt
   *  warning text. Then the Qt `_confirm_and_delete_dimension_items` flow:
   *  impact query → item/cube/rule counts → confirm → delete. */
  private async deleteSelectedDimItems() {
    const v = this.store.state.activeView;
    let dimId: string | null = null;
    const itemIds: string[] = [];
    if (v && v.selMode === "row" && v.rowDimIds.length) {
      dimId = v.rowDimIds[v.rowDimIds.length - 1];
      for (const i of [...(v.selIndices as Set<number>)].sort((a, b) => a - b)) {
        const dr = this.store.dataRowIndex(v, i);
        if (dr < 0 || dr >= v.rowTotal) { dimId = null; break; }
        const key = this.store.rowKeyAt(v, dr);
        if (!key?.length) { dimId = null; break; }
        itemIds.push(key[key.length - 1]);
      }
    } else if (v && v.selMode === "col" && v.colDimIds.length) {
      dimId = v.colDimIds[v.colDimIds.length - 1];
      for (const i of [...(v.selIndices as Set<number>)].sort((a, b) => a - b)) {
        const dc = this.store.dataColIndex(v, i);
        if (dc < 0 || dc >= v.colTotal) { dimId = null; break; }
        const key = this.store.colKeyAt(v, dc);
        if (!key?.length) { dimId = null; break; }
        itemIds.push(key[key.length - 1]);
      }
    }
    if (!dimId || !itemIds.length) {
      await alertDialog("Delete Dimension Items", "Select row headers or column headers in the active view to delete their dimension items.");
      return;
    }

    let impact;
    try { impact = await this.store.api.dimensionItemDeletionImpact(dimId, itemIds); }
    catch (e: any) { await alertDialog("Delete Dimension Items", e?.message || String(e)); return; }
    const deleteIds = impact.item_ids ?? [];
    if (!deleteIds.length) {
      await alertDialog("Delete Dimension Items", "No dimension items are selected for deletion.");
      return;
    }

    const names = impact.item_names ?? [];
    let itemLines = names.slice(0, 12).map((n) => `- ${n}`).join("\n");
    if (names.length > 12) itemLines += `\n- … and ${names.length - 12} more`;
    const cubeLines = (impact.impacted_cubes ?? []).map((c) => `- ${c.cube_name}: ${c.data_cell_count} data cells`).join("\n") || "- No stored data cells found";
    const ruleLines = (impact.total_affected_rules ?? 0) > 0
      ? `- Anchored rules: ${impact.affected_anchored_rules}\n- Rules: ${impact.affected_rules}`
      : "- No rules will be affected";
    const message =
      `Delete ${deleteIds.length} item(s) from dimension '${impact.dim_name}'?\n\n` +
      `Items:\n${itemLines}\n\n` +
      `Affected cubes (${impact.cube_count}) and data cells to be deleted (${impact.total_data_cell_count} total):\n${cubeLines}\n\n` +
      `Rules to be affected (${impact.total_affected_rules} total):\n${ruleLines}\n\n` +
      `Note: Rules referencing deleted items will show #REF! errors.`;

    // M1 consequence dialog (error-tracking MVP): when rules reference the
    // deleted items the confirm gains View-references / Replace-with… paths;
    // a clean delete keeps the plain confirm.
    const ruleCount = impact.total_affected_rules ?? 0;
    if (ruleCount > 0) {
      const details = impact.affected_rule_details ?? [];
      for (;;) {
        const choice = await choiceDialog("Delete Dimension Items", message, [
          { label: "Delete anyway", value: "delete", kind: "destructive" },
          { label: "View references…", value: "refs" },
          { label: "Replace with…", value: "replace" },
          { label: "Cancel", value: "cancel" },
        ], "cancel");
        if (choice === "refs") {
          const lines = details.slice(0, 24).map((d) =>
            `- ${d.rule_id} [${d.via ?? "mask"}]: ${d.expression}`).join("\n");
          const more = details.length > 24 ? `\n- … and ${ruleCount - 24} more` : (impact.rule_details_truncated ? `\n- … (${ruleCount} total)` : "");
          await alertDialog("Rules referencing deleted items",
            (lines || "- no rule details reported") + more);
          continue;
        }
        if (choice === "replace") {
          // Substitute a surviving item for the deleted ones in every affected
          // rule (expression-only update_cell_rule), then delete. Substituting
          // one item for many is the "keep rules alive" answer — the user
          // picked the replacement, so nothing changes silently.
          const dd = await this.store.api.dimensionDetail(dimId).catch(() => null);
          const survivors = (dd?.items ?? []).filter((it) => !deleteIds.includes(it.id));
          if (!survivors.length) { await alertDialog("Replace with…", "No other items in this dimension to substitute."); continue; }
          const picked = await pickDialog("Replace references with", survivors.map((it) => it.name));
          if (picked == null) continue;
          const newName = picked;
          let edited = 0;
          for (const d of details) {
            const expr = d.expression;
            if (!expr) continue;
            const sub = substituteDeletedItems(expr, impact.dim_name, names, newName);
            if (sub === expr) continue;
            try { await this.store.api.updateCellRule(d.rule_id, sub); edited += 1; }
            catch (e: any) {
              await alertDialog("Replace with…", `Rule ${d.rule_id}: ${e?.message || e}`);
              continue;
            }
          }
          if (!edited) { await alertDialog("Replace with…", "No rule expressions could be rewritten."); continue; }
          // Substituted rules survive — delete proceeds with the remaining
          // (mask-only or unreported) references still breaking.
          break;
        }
        if (choice !== "delete") return; // cancel / escape
        break;
      }
    } else {
      if (!(await confirmDialog("Delete Dimension Items", message, "Delete", true))) return;
    }

    try {
      await this.store.mutationWindow(async () => {
        await this.store.api.deleteDimensionItems(dimId, deleteIds);
        // Qt refreshes every view whose cube uses the dim — the deleted items
        // may appear on any loaded view, so reload all of them.
        await this.store.afterStructureChange();
        for (const vid of Object.keys(this.store.state.viewStates)) {
          if (vid !== this.store.state.activeView?.viewId) await this.store.loadView(vid);
        }
      });
    } catch (e: any) { await alertDialog("Delete Dimension Items", e?.message || String(e)); return; }
  }
}
