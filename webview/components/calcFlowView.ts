import { Store, iterStoreCells, CellStore } from "../state";
import { el } from "../dom";
import { alertDialog } from "./dialogs";
import { materialIconSvg } from "../menuIcons";

/** CalcFlowView — the whole calculation-flow subtree (controls, List/Graph
 *  renderers, trace cache, cell navigation), host-agnostic. Extracted from
 *  RulePanel so it can be mounted by the per-pane subpane tab, the standalone
 *  `p:flow` dock panel and the legacy bottom panel. Mirrors
 *  lib_gui/calculation_flow_panel.py. */
export class CalcFlowView {
  constructor(private store: Store, private ctx: CalcFlowCtx) {}

  private calcFlowDepth = 1;
  /** Last trace. Store notifies on every change (selection stats, status, …);
   *  re-query only when the cell, depth, rules or cell data change. */
  private calcFlowCache: CalcFlowCache | null = null;
  private calcFlowMode: "list" | "graph" = "graph";
  /** Graph canvas of the latest render: a pan that started before a re-render keeps moving the new one. */
  private cfCanvas: HTMLElement | null = null;

  /** `controlsHost` mounts the control strip into a host-provided slot (the
   *  standalone panel's dock-header, Assistant-style); without it a `.cf-head`
   *  strip is rendered inside `content` (the subpane tab). */
  render(content: HTMLElement, controlsHost?: HTMLElement) {
    const gid = this.ctx.gidFor();
    const v = this.store.viewOf(gid);
    const header = controlsHost ?? el("div", { class: "calc-flow-header cf-head" });
    if (!controlsHost) content.appendChild(header);

    const controls = el("div", { class: "toolbar cf-controls" });
    const seg = el("div", { class: "seg" });
    for (const [val, label] of [["graph", "Graph"], ["list", "List"]] as const) {
      const b = el("button", { class: this.calcFlowMode === val ? "on" : "", title: `Show the trace as a ${label.toLowerCase()}` }, [label]);
      b.addEventListener("click", () => { if (this.calcFlowMode !== val) { this.calcFlowMode = val; this.ctx.requestRender(); } });
      seg.appendChild(b);
    }
    controls.appendChild(seg);
    const setDepth = (d: number) => {
      const val = Math.min(10, Math.max(1, d));
      if (val === this.calcFlowDepth) return;
      this.calcFlowDepth = val;
      this.ctx.requestRender();
    };
    const decBtn = el("button", { class: "tb-btn", title: "Shallower trace (min 1)" });
    decBtn.innerHTML = materialIconSvg("chevron_left", 15);
    const depVal = el("span", { class: "cf-depth-val" }, [String(this.calcFlowDepth)]);
    const incBtn = el("button", { class: "tb-btn", title: "Deeper trace (max 10)" });
    incBtn.innerHTML = materialIconSvg("chevron_right", 15);
    decBtn.disabled = this.calcFlowDepth <= 1;
    incBtn.disabled = this.calcFlowDepth >= 10;
    decBtn.addEventListener("click", () => setDepth(this.calcFlowDepth - 1));
    incBtn.addEventListener("click", () => setDepth(this.calcFlowDepth + 1));
    const depthCap = el("div", { class: "cf-depth", title: "Trace depth — how many dependency levels to expand (1–10)" });
    depthCap.innerHTML = materialIconSvg("layers", 14);
    depthCap.append(decBtn, depVal, incBtn);
    controls.appendChild(depthCap);
    // Mouse-only interaction shouldn't leave a focus ring parked on the strip:
    // once the pointer leaves a control it blurs (keyboard focus unaffected).
    for (const c of [decBtn, incBtn, ...seg.querySelectorAll<HTMLElement>("button")]) c.addEventListener("mouseleave", () => c.blur());
    header.appendChild(controls);

    if (!v || v.selectedRow < 0 || v.selectedCol < 0 || !v.cells) {
      content.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["Select a data cell to inspect calculation flow."]));
      return;
    }
    const cell = this.store.cellAtVisual(v, v.selectedRow, v.selectedCol);
    if (!cell?.addr) { content.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["No cell address available."])); return; }

    const graph = this.calcFlowMode === "graph";
    const body = el("div", { class: graph ? "cf-graph" : "calc-flow-list" });
    content.appendChild(body);

    const traceLimit = this.store.state.options.flowTraceLimit;
    const key = `${v.cubeId}|${cell.addr.join("|")}|${this.calcFlowDepth}|${traceLimit}`;
    const rules = this.store.state.rules;
    const cached = this.calcFlowCache;
    if (cached && cached.key === key && cached.rules === rules && cached.cells === v.cells) {
      if (cached.error !== undefined) body.appendChild(el("div", { class: "muted" }, [`Trace unavailable: ${cached.error}`]));
      else if (!cached.flow) body.appendChild(el("div", { class: "grid-loading" }, ["Loading…"]));
      else if (!cached.flow.length) body.appendChild(el("div", { class: "muted" }, ["No flow information available."]));
      else {
        // Display-cap drops are loud — a row the user asked for was omitted.
        // Internal scan-bound trips are a subdued note: coverage may be
        // partial but nothing displayed was lost.
        const dep = cached.flow.some((n) => n.dependents_truncated);
        const prec = cached.flow.some((n) => n.precedents_truncated);
        if (dep || prec) {
          const which = dep && prec ? "PRECEDENT AND DEPENDENT TRACES" : dep ? "DEPENDENT TRACE" : "PRECEDENT TRACE";
          header.appendChild(el("span", { class: "cf-warning" }, [` — WARNING: ${which} MAY BE INCOMPLETE`]));
        }
        if (cached.flow.some((n) => n.dependents_scan_incomplete || n.precedents_scan_incomplete))
          header.appendChild(el("span", { class: "muted" }, [" — trace scan reached an internal bound; results may be partial"]));
        if (graph) this.renderFlowGraph(body, cached);
        else this.renderFlowList(body, cached.flow);
      }
      return;
    }

    // Session restore repaints this panel per eager view load — each render
    // would fire a ~200ms engine trace for a selection that's about to be
    // superseded. Show the placeholder without caching; the post-restore
    // notify issues one trace for the final selection.
    if (this.store.isRestoring()) { body.appendChild(el("div", { class: "grid-loading" }, ["Loading…"])); return; }
    const entry: CalcFlowCache = { key, rules, cells: v.cells };
    this.calcFlowCache = entry;
    body.appendChild(el("div", { class: "grid-loading" }, ["Loading…"]));
    this.requestTrace(entry, v.cubeId, cell.addr, this.calcFlowDepth, traceLimit);
  }

  // Traces run on the single engine thread (~1s each on real models) — a view
  // switch fires several renders for the same selection, so coalesce: one
  // in-flight, and while busy only the newest request is kept.
  private flowInFlight = false;
  private flowQueued: { entry: CalcFlowCache; cubeId: string; addr: string[]; depth: number; limit: number } | null = null;

  private requestTrace(entry: CalcFlowCache, cubeId: string, addr: string[], depth: number, limit: number) {
    if (this.flowInFlight) { this.flowQueued = { entry, cubeId, addr, depth, limit }; return; }
    this.flowInFlight = true;
    this.store.api.diagnosticsCalculationFlow(cubeId, addr, depth, limit)
      .then((flow) => { entry.flow = Array.isArray(flow) ? flow : []; })
      .catch((e) => { entry.error = String(e?.message || e); })
      .then(() => {
        this.flowInFlight = false;
        if (this.calcFlowCache === entry && this.ctx.isActive()) this.ctx.requestRender();
        const q = this.flowQueued; this.flowQueued = null;
        if (q) this.requestTrace(q.entry, q.cubeId, q.addr, q.depth, q.limit);
      });
  }

  private renderFlowList(list: HTMLElement, flow: FlowNode[]) {
    for (const node of flow) {
      const pad = 8 + 16 * (node.depth || 0);
      const head = this.flowLine(`• ${node.addr_label || "?"}${node.source ? `  [${node.source}]` : ""}`,
        "cf-node" + ((node.depth || 0) === 0 ? " cf-root" : ""), pad, node.cube_id, node.addr);
      list.appendChild(head);
      // Quantrix convention: a hard value cell is an input cell — it has no
      // formula. The dormant rule expression (still emitted by the engine for
      // other consumers) is hidden so the node can't read as participating
      // in a calculation.
      if (node.expression && node.source !== "override") list.appendChild(this.flowLine(`= ${node.expression}`, "cf-expr", pad + 16));

      const section = (title: string, labels: string[] | undefined, targets: FlowTarget[] | undefined, dir: string, bullet: string) => {
        if (!labels?.length) return;
        list.appendChild(this.flowLine(title, `cf-section cf-${dir}`, pad + 16));
        labels.forEach((label, i) => {
          const t = targets?.[i];
          list.appendChild(this.flowLine(`${bullet} ${label}`, `cf-${dir}`, pad + 32, t?.cube_id, t?.addr));
        });
      };
      section("Upstream (precedents)", node.precedents, node.precedent_targets, "upstream", "↳");
      section("Downstream (dependents)", node.dependents, node.dependent_targets, "downstream", "↰");
    }
  }

  /** Graph mode, as `_render_graph` in lib_gui/calculation_flow_panel.py: cards in columns
   *  (precedents to the left of the traced cell, dependents to the right), curved arrows,
   *  hover highlights a node with its neighbours, click selects the cell,
   *  drag pans, wheel scrolls, Ctrl+wheel zooms. Pan/zoom survive re-renders (kept in the cache entry). */
  private renderFlowGraph(box: HTMLElement, entry: CalcFlowCache) {
    const { nodes, edges } = layoutFlowGraph(entry.flow || []);
    if (!nodes.length) { box.appendChild(el("div", { class: "muted" }, ["No flow information available."])); return; }

    const canvas = el("div", { class: "cf-graph-canvas" });
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "cf-graph-edges");
    canvas.appendChild(svg);
    box.appendChild(canvas);

    const adjacent = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adjacent.has(e.from)) adjacent.set(e.from, new Set());
      if (!adjacent.has(e.to)) adjacent.set(e.to, new Set());
      adjacent.get(e.from)!.add(e.to);
      adjacent.get(e.to)!.add(e.from);
    }
    const nodeEls = new Map<string, HTMLElement>();
    const edgeEls: { from: string; to: string; g: SVGGElement }[] = [];
    const highlight = (key: string | null) => {
      const near = (key && adjacent.get(key)) || new Set<string>();
      box.classList.toggle("hovering", key !== null);
      nodeEls.forEach((d, k) => { d.classList.toggle("primary", k === key); d.classList.toggle("secondary", near.has(k)); });
      for (const { from, to, g } of edgeEls) {
        const primary = key !== null && (from === key || to === key);
        g.classList.toggle("primary", primary);
        g.classList.toggle("secondary", !primary && (near.has(from) || near.has(to)));
      }
    };

    // 1. Cards. The box is in the document, so their heights can be measured right away.
    for (const n of nodes) {
      const r = n.row;
      const navigable = !!(r.cube_id && r.addr?.length);
      const card = el("div", {
        class: "cf-gnode" + (n.root ? " root" : "") + (navigable ? " link" : ""),
        tabindex: "0",
        style: { width: `${GRAPH_NODE_W}px` },
        title: `${r.addr_label}  [${r.source}]${navigable ? "\nClick or press Enter to open this cell" : ""}`,
      }, [
        el("div", { class: "cf-gnode-title" }, [r.addr_label || "?"]),
        el("div", { class: "cf-gnode-source" }, [`[${r.source}]`]),
      ]);
      if (r.expression && r.source !== "override") card.appendChild(el("div", { class: "cf-gnode-expr" }, [`= ${r.expression}`]));
      if (navigable) {
        card.addEventListener("click", () => void this.navigateToCell(r.cube_id, r.addr));
        card.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void this.navigateToCell(r.cube_id, r.addr); }
        });
      }
      card.addEventListener("mouseenter", () => highlight(n.key));
      card.addEventListener("mouseleave", () => highlight(null));
      card.addEventListener("focus", () => highlight(n.key));
      card.addEventListener("blur", () => highlight(null));
      canvas.appendChild(card);
      nodeEls.set(n.key, card);
    }

    // 2. Positions: columns left to right, cards stacked top-down (nodes come sorted by column, label).
    const M = 16, GAP_X = 56, GAP_Y = 14;
    const rects = new Map<string, { x: number; y: number; w: number; h: number }>();
    const colBottom = new Map<number, number>();
    let width = 0, height = 0;
    for (const n of nodes) {
      const card = nodeEls.get(n.key)!;
      const h = card.offsetHeight || 56;
      const x = M + n.col * (GRAPH_NODE_W + GAP_X);
      const y = colBottom.get(n.col) ?? M;
      card.style.left = `${x}px`;
      card.style.top = `${y}px`;
      rects.set(n.key, { x, y, w: GRAPH_NODE_W, h });
      colBottom.set(n.col, y + h + GAP_Y);
      width = Math.max(width, x + GRAPH_NODE_W + M);
      height = Math.max(height, y + h + M);
    }
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));

    // 3. Arrows: right side of the source → left side of the target. A target in the same or an
    //    earlier column (cycles, diamonds) is entered from its right side.
    for (const e of edges) {
      const a = rects.get(e.from)!, b = rects.get(e.to)!;
      const sy = a.y + a.h / 2, ey = b.y + b.h / 2;
      let sx: number, ex: number, c1x: number, c2x: number;
      if (a.x + a.w < b.x) {
        sx = a.x + a.w; ex = b.x;
        const off = Math.max(40, (ex - sx) * 0.4);
        c1x = sx + off; c2x = ex - off;
      } else if (a.x === b.x) {
        sx = a.x + a.w; ex = b.x + b.w; c1x = sx + 40; c2x = ex + 40;
      } else {
        sx = a.x; ex = b.x + b.w;
        const off = Math.max(40, (sx - ex) * 0.4);
        c1x = sx - off; c2x = ex + off;
      }
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", `cf-edge ${e.dir}`);
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M${sx},${sy} C${c1x},${sy} ${c2x},${ey} ${ex},${ey}`);
      const ang = Math.atan2(0, ex - c2x);   // the last control point is level with the end
      const s = 8;
      const head = document.createElementNS(SVG_NS, "polygon");
      head.setAttribute("points", [
        [ex, ey],
        [ex - s * Math.cos(ang - Math.PI / 6), ey - s * Math.sin(ang - Math.PI / 6)],
        [ex - s * Math.cos(ang + Math.PI / 6), ey - s * Math.sin(ang + Math.PI / 6)],
      ].map((p) => p.join(",")).join(" "));
      g.appendChild(path);
      g.appendChild(head);
      svg.appendChild(g);
      edgeEls.push({ from: e.from, to: e.to, g });
    }

    // 4. Pan / zoom. Start with the whole graph fitted and centred in the pane;
    //    Fit and 100% buttons in the corner (100% re-centres on the traced cell).
    const root = rects.get(nodes.find((n) => n.root)!.key)!;
    const fit = (): GraphView => {
      const bw = box.clientWidth, bh = box.clientHeight;
      const s = Math.max(GRAPH_MIN_ZOOM, Math.min(1, (bw - 8) / width, (bh - 8) / height));
      return { x: Math.max(0, (bw - width * s) / 2), y: Math.max(0, (bh - height * s) / 2), s };
    };
    const initial = (): GraphView => {
      const bw = box.clientWidth, bh = box.clientHeight;
      const pos = (rootC: number, size: number, avail: number) =>
        size <= avail ? (avail - size) / 2 : Math.min(0, Math.max(avail - size, avail / 2 - rootC));
      return { x: pos(root.x + root.w / 2, width, bw), y: pos(root.y + root.h / 2, height, bh), s: 1 };
    };
    const view = entry.view ?? (entry.view = fit());
    this.cfCanvas = canvas;
    const tools = el("div", { class: "cf-graph-tools" });
    // ±10% steps around the viewport centre — same pivot math as ctrl+wheel.
    const stepZoom = (f: number) => {
      const s = Math.min(GRAPH_MAX_ZOOM, Math.max(GRAPH_MIN_ZOOM, view.s * f));
      const px = box.clientWidth / 2, py = box.clientHeight / 2;
      view.x = px - (px - view.x) * (s / view.s);
      view.y = py - (py - view.y) * (s / view.s);
      view.s = s;
      apply();
    };
    const zoomOutBtn = el("button", { class: "tb-btn cf-step", title: "Zoom out" }, ["−"]);
    zoomOutBtn.addEventListener("click", () => stepZoom(1 / 1.1));
    const resetBtn = el("button", { class: "tb-btn cf-zoom", title: "Actual size, centred on the selected cell" });
    resetBtn.addEventListener("click", () => { Object.assign(view, initial()); apply(); });
    const zoomInBtn = el("button", { class: "tb-btn cf-step", title: "Zoom in" }, ["+"]);
    zoomInBtn.addEventListener("click", () => stepZoom(1.1));
    const fitBtn = el("button", { class: "tb-btn", title: "Fit the whole graph into the panel" });
    fitBtn.innerHTML = materialIconSvg("fit_screen", 20);
    fitBtn.addEventListener("click", () => { Object.assign(view, fit()); apply(); });
    for (const b of [zoomOutBtn, resetBtn, zoomInBtn, fitBtn]) { tools.appendChild(b); b.addEventListener("mouseleave", () => b.blur()); }
    box.appendChild(tools);

    const apply = () => {
      if (this.calcFlowCache !== entry || !this.cfCanvas) return;
      this.cfCanvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
      resetBtn.textContent = `${Math.round(view.s * 100)}%`;
    };
    apply();

    box.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest(".cf-gnode, .cf-graph-tools")) return;
      e.preventDefault();
      const sx = e.clientX, sy = e.clientY, ox = view.x, oy = view.y;
      box.classList.add("panning");
      const move = (ev: MouseEvent) => { view.x = ox + ev.clientX - sx; view.y = oy + ev.clientY - sy; apply(); };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        document.querySelector(".cf-graph")?.classList.remove("panning");
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
    box.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.shiftKey) {
        view.x -= e.deltaY || e.deltaX;
      } else if (e.deltaY !== 0) {
        // Zoom at the cursor (plain wheel + trackpad pinch via ctrlKey). The exp
        // factor scales with delta so trackpad scroll stays smooth, not notchy.
        const r = box.getBoundingClientRect();
        const px = e.clientX - r.left, py = e.clientY - r.top;
        const s = Math.min(GRAPH_MAX_ZOOM, Math.max(GRAPH_MIN_ZOOM, view.s * Math.exp(-e.deltaY * 0.002)));
        view.x = px - (px - view.x) * (s / view.s);
        view.y = py - (py - view.y) * (s / view.s);
        view.s = s;
      } else {
        view.x -= e.deltaX; // horizontal-only scroll (trackpad/wheel tilt) still pans
      }
      apply();
    }, { passive: false });
  }

  /** One list line. Clickable (opens the cell's view and slice) when it carries an address. */
  private flowLine(text: string, cls: string, pad: number, cubeId?: string, addr?: string[]): HTMLElement {
    const line = el("div", { class: `calc-flow-entry ${cls}`, style: { paddingLeft: `${pad}px` } }, [text]);
    if (cubeId && addr?.length) {
      line.classList.add("link");
      line.title = "Open this cell";
      line.addEventListener("click", () => void this.navigateToCell(cubeId, addr));
    }
    return line;
  }

  /** addr ("a|b|c") → flat index into a view's cell space (r×colTotal+c —
   *  the dense-space index the band store's iterStoreCells yields). */
  private cellIndexFor(v: { cells?: CellStore | null } | null): Map<string, number> {
    const idx = new Map<string, number>();
    if (v?.cells) for (const [i, c] of iterStoreCells(v.cells)) { if (c?.addr) idx.set(c.addr.join("|"), i); }
    return idx;
  }

  /** Open the cell wherever it lives: the active view, another view of the cube
   *  (re-slicing its page dims to the node's coords), or a freshly created
   *  default view. Extends Qt `_on_flow_navigate_requested` — Python stops at
   *  "no view"/"not on page"; we slice and create instead. */
  async navigateToCell(cubeId: string, addr: string[]) {
    if (!cubeId || !addr?.length) return;
    // Dead-address diagnosis first: a deleted cube/dimension/item can never be
    // navigated to — name the cause instead of hunting a view for a ghost.
    if (!this.store.state.cubes.some((c) => c.id === cubeId)) {
      await alertDialog("Calculation Flow", "This cell can't be shown — its cube was deleted.");
      return;
    }
    // Cube dimension order maps addr positions to dims (needed to slice pages).
    let dimIds: string[] = [];
    try { dimIds = (await this.store.api.cubeDetail(cubeId))?.dimension_ids ?? []; } catch {}
    const dimIdx = new Map(dimIds.map((d, i) => [d, i]));
    await this.store.ensureDimCache(dimIds);
    for (let i = 0; i < addr.length && i < dimIds.length; i++) {
      const dimId = dimIds[i];
      if (!dimId || dimId === "@") continue;
      const dim = this.store.state.dimensions.find((d) => d.id === dimId);
      if (!dim) {
        await alertDialog("Calculation Flow", "This cell can't be shown — a dimension in its address was deleted.");
        return;
      }
      const items = this.store.dimItems(dimId);
      if (items.length && !items.some((it) => it.id === addr[i])) {
        await alertDialog("Calculation Flow", `This cell can't be shown — its ${dim.name} item was deleted.`);
        return;
      }
    }
    // 1. Target a view: active same-cube → a tab already open on the cube →
    //    the first view of the cube → create a default one.
    const cur = this.store.viewOf(this.ctx.gidFor());
    let viewId: string | null = cur?.cubeId === cubeId ? cur.viewId : null;
    let viewName = cur?.viewName ?? "";
    if (!viewId) {
      for (const g of this.store.state.viewGroups) {
        const t = g.tabs.find((t) => this.store.state.viewStates[t.viewId]?.cubeId === cubeId);
        if (t) { viewId = t.viewId; viewName = t.viewName; break; }
      }
    }
    if (!viewId) {
      for (const vs of this.store.state.views) {
        try {
          const d = await this.store.api.viewDetail(vs.id);
          if (d?.cube_id === cubeId) { viewId = vs.id; viewName = d?.name || vs.name || vs.id; break; }
        } catch {}
      }
    }
    if (!viewId) {
      const user = dimIds.filter((d) => d !== "@");
      const cubeName = this.store.state.cubes.find((c) => c.id === cubeId)?.name ?? cubeId;
      if (!user.length) { await alertDialog("Calculation Flow", `No view could be opened for cube '${cubeName}'.`); return; }
      viewName = `View of ${cubeName}`;
      try {
        const r = await this.store.api.createView(viewName, cubeId, [user[0]], user[1] ? [user[1]] : [], ["@", ...user.slice(2)]);
        if (!r?.id) throw new Error("the engine returned no view");
        viewId = String(r.id);
        await this.store.afterStructureChange({ viewId: String(r.id), viewName });
      } catch (e: any) {
        await alertDialog("Calculation Flow", `Could not open a view for '${cubeName}' — ${e?.message || e}`);
        return;
      }
    } else if (cur?.viewId !== viewId) {
      await this.store.openView(viewId, viewName);
    }
    if (!viewId) return;   // every fall-through path above either assigns or returns

    // 2. Slice the view's page dims to the node's coords so the cell is on the
    //    visible page — one reload for all page changes, not one per dim.
    let v = this.store.state.viewStates[viewId];
    if (v) {
      let changed = false;
      for (const dimId of v.pageDimIds ?? []) {
        const i = dimIdx.get(dimId);
        const itemId = i !== undefined ? addr[i] : undefined;
        if (itemId && v.pageSelections?.[dimId] !== itemId) {
          try { await this.store.api.setPageItemId(viewId, dimId, itemId); changed = true; } catch {}
        }
      }
      if (changed) await this.store.loadView(viewId);
      v = this.store.state.viewStates[viewId];
    }
    if (!v?.cells || !v.colTotal) { await alertDialog("Calculation Flow", "The cell's view could not be loaded."); return; }

    // 3. Select: i is a cell-DATA index; selection takes VISUAL grid coordinates.
    const i = this.cellIndexFor(v).get(addr.join("|"));
    const vr = i === undefined ? -1 : this.store.visualRowIndex(v, Math.floor(i / v.colTotal));
    const vc = i === undefined ? -1 : this.store.visualColIndex(v, i % v.colTotal);
    if (i === undefined || vr < 0 || vc < 0) {
      await alertDialog("Calculation Flow", `The cell is not visible in '${v.viewName || "the view"}' — the item may be filtered or hidden by the view's page selections.`);
      return;
    }
    const tgid = this.store.groupForView(viewId) ?? this.store.state.focusedGroup;
    this.store.setSelectionFull(vr, vc, "cell", new Set<string>(), undefined, undefined, tgid);
  }
}

/** Binding between a CalcFlowView and its host. `gidFor` resolves which view
 *  pane the trace follows (fixed per subpane, `focusedGroup` in the standalone
 *  panel); `isActive` keeps the "no trace while collapsed" rule (an async trace
 *  landing while hidden must not re-render); `requestRender` re-runs the host's
 *  tab content draw. */
export interface CalcFlowCtx {
  gidFor(): string | undefined;
  isActive(): boolean;
  requestRender(): void;
}

/** Target of a precedent/dependent link; unresolved references have only a label. */
interface FlowTarget { label: string; cube_id?: string; addr?: string[] }
/** One node of `diagnostics_calculation_flow` (lib_openm/_engine_core.py: trace_calculation_flow). */
interface FlowNode {
  cube_id: string; cube_name?: string; addr: string[]; addr_label: string;
  depth: number; source: string; expression: string | null;
  precedents?: string[]; precedent_targets?: FlowTarget[];
  dependents?: string[]; dependent_targets?: FlowTarget[];
  dependents_truncated?: boolean; dependents_limit?: number | null;
  precedents_truncated?: boolean;
  dependents_scan_incomplete?: boolean; precedents_scan_incomplete?: boolean;
}
interface GraphView { x: number; y: number; s: number }
interface CalcFlowCache { key: string; rules: unknown; cells: unknown; flow?: FlowNode[]; error?: string; view?: GraphView }

// ---- Calculation Flow graph layout ----
const SVG_NS = "http://www.w3.org/2000/svg";
const GRAPH_NODE_W = 260;
const GRAPH_MIN_ZOOM = 0.25;
const GRAPH_MAX_ZOOM = 3;

interface GraphNode { key: string; row: FlowNode; col: number; root: boolean }
/** `from` feeds `to`. `up` comes from precedent_targets, `down` from dependent_targets. */
interface GraphEdge { from: string; to: string; dir: "up" | "down" }

const flowKey = (cubeId: string, addr: readonly string[]) => `${cubeId}|${addr.join("|")}`;

/** Columns as in Qt `_render_graph`: the traced cell in column 0, what it is computed from to the
 *  left, what depends on it to the right. Unlike Qt, an edge that appears both as a precedent of B
 *  and as a dependent of A is drawn once. Targets missing from the trace (unresolved references)
 *  are not drawn; Qt fetches them with extra queries, but the engine already returns every
 *  resolved target as a node. */
function layoutFlowGraph(flow: FlowNode[]): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const rows = new Map<string, FlowNode>();
  for (const r of flow) {
    if (!r.cube_id || !r.addr?.length) continue;
    const k = flowKey(r.cube_id, r.addr);
    if (!rows.has(k)) rows.set(k, r);
  }
  if (!rows.size) return { nodes: [], edges: [] };
  const rootRow = flow.find((r) => (r.depth || 0) === 0 && r.cube_id && r.addr?.length) || rows.values().next().value!;
  const rootKey = flowKey(rootRow.cube_id, rootRow.addr);

  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const add = (from: string, to: string, dir: GraphEdge["dir"]) => {
    if (from === to || !rows.has(from) || !rows.has(to) || seen.has(`${from}>${to}`)) return;
    seen.add(`${from}>${to}`);
    edges.push({ from, to, dir });
  };
  for (const [k, r] of rows) {
    for (const t of r.precedent_targets || []) if (t.cube_id && t.addr) add(flowKey(t.cube_id, t.addr), k, "up");
    for (const t of r.dependent_targets || []) if (t.cube_id && t.addr) add(k, flowKey(t.cube_id, t.addr), "down");
  }

  // Layers: BFS from the root (from feeds to ⇒ layer(to) = layer(from) + 1) …
  const layer = new Map<string, number>([[rootKey, 0]]);
  const links = new Map<string, { k: string; d: number }[]>();
  for (const e of edges) {
    if (!links.has(e.from)) links.set(e.from, []);
    if (!links.has(e.to)) links.set(e.to, []);
    links.get(e.from)!.push({ k: e.to, d: 1 });
    links.get(e.to)!.push({ k: e.from, d: -1 });
  }
  const queue = [rootKey];
  while (queue.length) {
    const k = queue.shift()!;
    for (const { k: nk, d } of links.get(k) || []) {
      if (layer.has(nk)) continue;
      layer.set(nk, layer.get(k)! + d);
      queue.push(nk);
    }
  }
  for (const [k, r] of rows) if (!layer.has(k)) layer.set(k, -(r.depth || 0));
  // … then push nodes apart until every edge points right: on the precedent side move the source
  // left, on the dependent side move the target right; the root stays put. Cycles stop at the pass limit.
  for (let pass = 0; pass < rows.size; pass++) {
    let moved = false;
    for (const e of edges) {
      const la = layer.get(e.from)!, lb = layer.get(e.to)!;
      if (la < lb) continue;
      const canFrom = e.from !== rootKey, canTo = e.to !== rootKey;
      if (canFrom && (lb <= 0 || !canTo)) layer.set(e.from, lb - 1);
      else if (canTo) layer.set(e.to, la + 1);
      else continue;
      moved = true;
    }
    if (!moved) break;
  }

  const cols = [...new Set(layer.values())].sort((a, b) => a - b);
  const nodes: GraphNode[] = [...rows].map(([k, row]) => ({ key: k, row, col: cols.indexOf(layer.get(k)!), root: k === rootKey }));
  nodes.sort((a, b) => a.col - b.col || (a.row.addr_label || "").localeCompare(b.row.addr_label || ""));
  return { nodes, edges };
}
