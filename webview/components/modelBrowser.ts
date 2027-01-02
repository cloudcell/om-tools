import { Store } from "../state";
import { el, clear } from "../dom";
import { seqLinkIcon, kindIcon } from "../menuIcons";
import { inputDialog, alertDialog, confirmDialog, formDialog } from "./dialogs";
import { ModelActions } from "./modelActions";

/** ModelBrowser — left dock with tree: Dimensions, Cubes, Views.
 *  Mirrors lib_gui/model_browser.py with context menus and drag-to-view. */
export class ModelBrowser {
  private actions: ModelActions;
  /** Cubes whose `cube_detail` is loading for the dim children (fetched once per cube). */
  private loadingCubeDims = new Set<string>();
  /** Cube expansion survives refresh() rebuilds — collapsed is the default. */
  private expandedCubes = new Set<string>();
  /** Root branches (dims/cubes/views) default expanded; collapse survives rebuilds. */
  private collapsedRoots = new Set<string>();
  /** Where the last right click happened; the context menu opens there (issue #4). */
  private menuPos = { x: 0, y: 0 };
  constructor(private store: Store) { this.actions = new ModelActions(store); }

  render(): HTMLElement {
    const panel = el("div", { class: "dock" });
    panel.appendChild(el("div", { class: "dock-header" }, ["Model Browser"]));
    const content = el("div", { class: "dock-content" });
    const tree = el("div", { class: "tree" });
    content.appendChild(tree);
    panel.appendChild(content);

    this.store.subscribe(() => {
      const r = this.store.notifyReason;
      // Cell navigation must not rebuild the tree: it re-opens collapsed branches
      // and resets scroll. "selection"/"stats" don't render here; "focus" only
      // moves the active-view highlight, done surgically.
      if (r === "selection" || r === "stats" || r === "cells") return;
      if (r === "focus") { this.syncActiveRow(tree); return; }
      if (r === "problems") { this.syncProblemBadges(tree); return; }
      this.refresh(tree);
    });
    this.refresh(tree);
    return panel;
  }

  /** Problem badges on cube + view rows — surgical like syncActiveRow: a
   *  "problems" notify toggles `.has-problems` + tooltips without a tree
   *  rebuild (rebuild loses scroll and collapse state). */
  private syncProblemBadges(tree: HTMLElement) {
    const label = (n: number) => `${n} problem${n === 1 ? "" : "s"}`;
    for (const row of tree.querySelectorAll<HTMLElement>(".tree-row[data-cubeid]")) {
      const cc = this.store.problemsForCube(row.dataset.cubeid!);
      row.classList.toggle("has-problems", !!cc);
      if (cc) row.title = label(cc.roots_count + cc.unknown_count);
      else row.removeAttribute("title");
    }
    for (const row of tree.querySelectorAll<HTMLElement>(".tree-row[data-viewid]")) {
      const cc = this.store.problemsForView(row.dataset.viewid!);
      row.classList.toggle("has-problems", !!cc);
      if (cc) {
        const cubeId = this.store.state.views.find((v) => v.id === row.dataset.viewid)?.cube_id
          ?? this.store.state.viewStates[row.dataset.viewid!]?.cubeId;
        const name = this.store.state.cubes.find((c) => c.id === cubeId)?.name ?? cubeId ?? "";
        row.title = `${label(cc.roots_count + cc.unknown_count)} in cube '${name}'`;
      } else row.removeAttribute("title");
    }
  }

  /** The view shown in the active tab gets a soft highlight — update it without
   *  a tree rebuild (a rebuild would lose scroll and collapse state). */
  private syncActiveRow(tree: HTMLElement) {
    const active = this.store.state.activeView?.viewId ?? null;
    for (const row of tree.querySelectorAll<HTMLElement>(".tree-row[data-viewid]")) {
      row.classList.toggle("active", row.dataset.viewid === active);
    }
  }

  /** Alphabetical within each group; `@` (technical channel dim) pinned first.
   *  numeric: "Col 2" < "Col 10"; base: case-insensitive. */
  private static byName = (a: { name: string }, b: { name: string }) =>
    a.name === "@" ? -1 : b.name === "@" ? 1 :
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

  private refresh(tree: HTMLElement) {
    clear(tree);
    // Dimensions root — data-tour anchors the guided tour's concept step.
    const dimRoot = this.makeTreeNode("Dimensions", kindIcon("dimension"), true, () => this.dimRootMenu());
    (dimRoot.querySelector(".tree-row") as HTMLElement).dataset.tour = "dims";
    this.applyRootCollapse(dimRoot, "dims");
    const dimChildren = (dimRoot as any)._children as HTMLElement;
    for (const dim of [...this.store.visibleDims()].sort(ModelBrowser.byName)) {
      const node = this.makeTreeNode(`${dim.name} (${dim.items})`, kindIcon("dimension"), false, () => this.dimMenu(dim));
      // Sequential dimension: the same link mark as its pivot chip (issue #2; was "→").
      if (this.store.dimIsSeq(dim.id)) node.querySelector(".tree-label .tree-count")?.before(seqLinkIcon());
      // data-tour anchors the guided tour's set-vs-sequence steps; "@" is covered by its own.
      if (dim.name !== "@") (node.querySelector(".tree-row") as HTMLElement).dataset.tour =
        this.store.dimIsSeq(dim.id) ? "dim-seq" : "dim-set";
      dimChildren.appendChild(node);
    }
    tree.appendChild(dimRoot);

    // Cubes root
    const cubeRoot = this.makeTreeNode("Cubes", kindIcon("cube"), true, () => this.cubeRootMenu());
    (cubeRoot.querySelector(".tree-row") as HTMLElement).dataset.tour = "cubes";
    this.applyRootCollapse(cubeRoot, "cubes");
    const cubeChildren = (cubeRoot as any)._children as HTMLElement;
    for (const cube of [...this.store.visibleCubes()].sort(ModelBrowser.byName)) {
      // Qt model_browser: cube nodes expand to their dimensions (cube_dim rows, in cube order).
      // Label-click navigates: open the cube's first view — creating one when
      // it has none. Twisty keeps sole ownership of the dims expand. When the
      // view→cube mapping is unknowable (engine without view_list.cube_id and
      // no opened views) the label falls back to the old expand behavior.
      const cubeNode = this.makeTreeNode(`${cube.name} (${cube.dimensions})`, kindIcon("cube"), true, () => this.cubeMenu(cube),
        (toggle) => {
          if (this.store.viewsForCube(cube.id).kind === "unknown") { toggle(); return; }
          void this.store.openOrCreateViewForCube(cube.id);
        });
      (cubeNode.querySelector(":scope > .tree-row") as HTMLElement).dataset.cubeid = cube.id;
      const cubeNodeChildren = (cubeNode as any)._children as HTMLElement;
      // Collapsed by default; expansion is remembered across refresh() rebuilds.
      const cubeTwisty = cubeNode.querySelector(":scope > .tree-row .tree-twisty") as HTMLElement;
      const applyExpanded = (on: boolean) => {
        cubeNodeChildren.style.display = on ? "block" : "none";
        cubeTwisty.textContent = on ? "▾" : "▸";
      };
      applyExpanded(this.expandedCubes.has(cube.id));
      const syncExpanded = () => {
        if (cubeNodeChildren.style.display !== "none") this.expandedCubes.add(cube.id);
        else this.expandedCubes.delete(cube.id);
      };
      cubeTwisty.addEventListener("click", syncExpanded);
      const dimIds = this.store.cubeDimensionIds(cube.id);
      if (dimIds) {
        for (const dimId of dimIds) {
          const dim = this.store.state.dimensions.find((d) => d.id === dimId);
          cubeNodeChildren.appendChild(this.makeTreeNode(
            dim ? dim.name : this.store.dimName(dimId), kindIcon("dimension"), false,
            dim && dimId !== "@" ? () => this.cubeDimMenu(cube, dim) : undefined));
        }
      } else if (!this.loadingCubeDims.has(cube.id)) {
        // cube_detail loads once per cube; refresh re-renders the children when it lands.
        this.loadingCubeDims.add(cube.id);
        this.store.ensureCubeDetail(cube.id).then(() => {
          this.loadingCubeDims.delete(cube.id);
          if (tree.isConnected) this.refresh(tree);
        });
      }
      cubeChildren.appendChild(cubeNode);
    }
    tree.appendChild(cubeRoot);

    // Views root
    const viewRoot = this.makeTreeNode("Views", kindIcon("view"), true, () => this.viewRootMenu());
    (viewRoot.querySelector(".tree-row") as HTMLElement).dataset.tour = "views";
    this.applyRootCollapse(viewRoot, "views");
    const viewChildren = (viewRoot as any)._children as HTMLElement;
    for (const view of [...this.store.visibleViews()].sort(ModelBrowser.byName)) {
      const viewNode = this.makeTreeNode(view.name, kindIcon("view"), false, () => this.viewMenu(view));
      // The view shown in the active tab gets a soft highlight (T-039 stage 3).
      const viewRow = viewNode.querySelector(".tree-row") as HTMLElement;
      viewRow.dataset.viewid = view.id;
      if (this.store.state.activeView?.viewId === view.id) viewRow.classList.add("active");
      viewNode.addEventListener("click", () => this.store.openView(view.id, view.name));
      viewChildren.appendChild(viewNode);
    }
    tree.appendChild(viewRoot);
    this.syncProblemBadges(tree);
  }

  /** Root branches default expanded; a collapsed root stays collapsed across
   *  refresh() rebuilds (same pattern as expandedCubes for cube nodes). */
  private applyRootCollapse(node: HTMLElement, key: string) {
    const children = (node as any)._children as HTMLElement;
    const twisty = node.querySelector(":scope > .tree-row .tree-twisty") as HTMLElement;
    if (this.collapsedRoots.has(key)) { children.style.display = "none"; twisty.textContent = "▸"; }
    const sync = () => {
      if (children.style.display === "none") this.collapsedRoots.add(key);
      else this.collapsedRoots.delete(key);
    };
    twisty.addEventListener("click", sync);
    (node.querySelector(":scope > .tree-row .tree-label") as HTMLElement).addEventListener("click", sync);
  }

  private makeTreeNode(label: string, icon: string | HTMLElement, expandable: boolean, onContext?: () => void, onLabel?: (toggle: () => void) => void): HTMLElement {
    const node = el("div", { class: "tree-node" });
    const row = el("div", { class: "tree-row" });
    const toggle = expandable ? el("span", { class: "tree-twisty" }, ["▸"]) : el("span", { class: "tree-twisty" }, [""]);
    const iconEl = el("span", { class: "tree-icon" }, [icon]);
    const text = el("span", { class: "tree-label" }, [label]);
    // "Month (3)" → the count is its own muted, right-aligned element; the label's textContent stays "Month (3)".
    const counted = /^(.*\S) (\(\d+\))$/.exec(label);
    if (counted) { clear(text); text.append(counted[1], " ", el("span", { class: "tree-count" }, [counted[2]])); }
    row.appendChild(toggle);
    row.appendChild(iconEl);
    row.appendChild(text);
    node.appendChild(row);
    if (expandable) {
      const children = el("div", { class: "tree-children", style: { display: "block" } });
      node.appendChild(children);
      const toggleFn = () => {
        const expanded = (children as HTMLElement).style.display !== "none";
        (children as HTMLElement).style.display = expanded ? "none" : "block";
        toggle.textContent = expanded ? "▸" : "▾";
      };
      toggle.textContent = "▾";
      toggle.addEventListener("click", (e) => { e.stopPropagation(); toggleFn(); });
      text.addEventListener("click", () => { if (onLabel) onLabel(toggleFn); else toggleFn(); });
      (node as any)._children = children;
    }
    if (onContext) row.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      this.menuPos = { x: e.clientX, y: e.clientY };
      onContext();
    });
    return node;
  }

  // ---- Context menus ----
  // Create / delete go through ModelActions (same dialogs as the Model menu); rename stays here.
  private async rename(title: string, current: string, run: (n: string) => Promise<unknown>) {
    const n = await inputDialog(title, current, "New name");
    if (!n || !n.trim() || n.trim() === current) return;
    try { await run(n.trim()); } catch (e: any) { await alertDialog(title, e?.message || String(e)); return; }
    await this.store.afterStructureChange();
  }

  private dimRootMenu() {
    this.popup([{ label: "New Dimension…", fn: () => this.actions.newDimension() }]);
  }

  private dimMenu(dim: any) {
    if (dim.name === "@" || this.store.isSystem(dim.name)) {
      // System dims refuse every op (delete is engine-blocked; rename/add-item
      // would corrupt channel/technical semantics) — a single disabled row
      // says why nothing is offered, instead of a dead menu or silence.
      this.popup([{ label: `'${dim.name}' is a system dimension`, disabled: true, title: "System dimensions cannot be renamed, deleted, or edited" }]);
      return;
    }
    this.popup([
      { label: `Add item to '${dim.name}'…`, fn: () => this.actions.newDimensionItem(dim.id) },
      { label: `Rename dimension '${dim.name}'…`, fn: () => this.rename("Rename Dimension", dim.name, (n) => this.store.api.renameDimension(dim.id, n)) },
      { label: `Delete dimension '${dim.name}'…`, fn: () => this.actions.deleteDimension(dim.id) },
    ]);
  }

  private cubeRootMenu() {
    this.popup([{ label: "New Cube…", fn: () => this.actions.newCube() }]);
  }

  private cubeMenu(cube: any) {
    this.popup([
      { label: `New view of '${cube.name}'…`, fn: () => this.actions.newView(cube.id) },
      { label: `Attach dimension to '${cube.name}'…`, fn: () => this.attachDimToCube(cube) },
      { label: `Rename cube '${cube.name}'…`, fn: () => this.rename("Rename Cube", cube.name, (n) => this.store.api.renameCube(cube.id, n)) },
      { label: `Delete cube '${cube.name}'…`, fn: () => this.actions.deleteCube(cube.id) },
    ]);
  }

  // Qt `_on_attach_dimension_to_cube`: pick an unattached dim (or create one),
  // choose the default item — existing cells land on it; the engine pages the
  // dim into every view of the cube.
  private async attachDimToCube(cube: any) {
    const NEW = "__new__";
    try {
      await this.store.ensureCubeDetail(cube.id);
      const attached = new Set(this.store.cubeDimensionIds(cube.id));
      const available = this.store.state.dimensions
        .filter((d) => !attached.has(d.id))
        .sort(ModelBrowser.byName);
      if (!available.length) { await alertDialog("Attach Dimension", "All dimensions are already attached to this cube."); return; }
      const itemLists: Record<string, { id: string; name: string }[]> = {};
      await Promise.all(available.map(async (d) => {
        itemLists[d.id] = d.item_list ?? (await this.store.api.dimensionDetail(d.id).catch(() => null))?.items ?? [];
      }));
      const v = await formDialog(`Add Dimension to ${cube.name}`, [
        { kind: "select", key: "dim", label: "Dimension", options: [{ value: NEW, label: "— create new dimension —" }, ...available.map((d) => ({ value: d.id, label: d.name }))] },
        { kind: "text", key: "new_name", label: "New name", placeholder: "Dimension name", visibleIf: (v) => v.dim === NEW },
        { kind: "select", key: "new_type", label: "Type", value: "set", options: [{ value: "set", label: "Set (unordered)" }, { value: "seq", label: "Sequence (ordered)" }], visibleIf: (v) => v.dim === NEW },
        { kind: "text", key: "new_items", label: "Items", placeholder: "Item names, comma-separated (e.g. Jan,Feb,Mar)", visibleIf: (v) => v.dim === NEW },
        { kind: "select", key: "default_item", label: "Default item", options: (v) => (itemLists[v.dim] ?? []).map((i) => ({ value: i.id, label: i.name })), visibleIf: (v) => v.dim !== NEW },
      ], { validate: (v) => {
        if (v.dim === NEW) return v.new_name.trim() ? null : "Dimension name is required.";
        return (itemLists[v.dim] ?? []).length ? null : "The selected dimension has no items. Please add items to the dimension before attaching it to a cube.";
      } });
      if (!v) return;
      let dimId = v.dim, itemId = v.default_item;
      if (dimId === NEW) {
        const d = await this.store.api.createDimension(v.new_name.trim(), v.new_type);
        dimId = d?.id;
        if (!dimId) throw new Error("create_dimension returned no dimension id");
        const names = v.new_items.split(",").map((s: string) => s.trim()).filter(Boolean);
        if (!names.length) names.push("Item 1");
        itemId = undefined;
        for (const n of names) { const r = await this.store.api.createDimensionItem(dimId, n); itemId = itemId ?? r?.id; }
        if (!itemId) throw new Error("No items were created");
      }
      await this.store.api.attachDimensionToCube(cube.id, dimId, itemId);
    } catch (e: any) {
      await alertDialog("Attach Dimension", e?.message || String(e));
      return;
    }
    await this.store.afterStructureChange();
  }

  private cubeDimMenu(cube: any, dim: any) {
    this.popup([{ label: `Detach '${dim.name}' from '${cube.name}'…`, fn: () => this.detachDimFromCube(cube, dim) }]);
  }

  // Qt parity (model_browser.py cube_dim branch): query the blast radius first;
  // zero-impact detaches immediately, otherwise a warning lists the casualties.
  private async detachDimFromCube(cube: any, dim: any) {
    try {
      const impact = (await this.store.api.cubeDetachImpact(cube.id, dim.id)) ?? {};
      const cells = impact.data_cells ?? 0, anchored = impact.anchored_rules ?? 0, rules = impact.rules ?? 0;
      if (cells > 0 || anchored > 0 || rules > 0) {
        const msg =
          `Detach dimension '${dim.name}' from cube '${cube.name}'?\n\n` +
          `This will permanently delete:\n` +
          `• ${cells} data cell(s) (hard numbers)\n` +
          `• ${anchored} anchored rule(s)\n` +
          `• ${rules} rule(s)\n\n` +
          `This action cannot be undone.`;
        if (!(await confirmDialog("Confirm Detach Dimension", msg, "Detach", true))) return;
      }
      await this.store.api.detachDimensionFromCube(cube.id, dim.id);
    } catch (e: any) {
      await alertDialog("Detach Dimension", e?.message || String(e));
      return;
    }
    await this.store.afterStructureChange();
  }

  private viewRootMenu() {
    this.popup([{ label: "New View…", fn: () => this.actions.newView() }]);
  }

  private viewMenu(view: any) {
    this.popup([
      { label: `Rename view '${view.name}'…`, fn: () => this.rename("Rename View", view.name, (n) => this.store.api.renameView(view.id, n)) },
      { label: `Delete view '${view.name}'…`, fn: () => this.actions.deleteView(view.id) },
    ]);
  }

  private popup(items: { label: string; fn?: () => void; disabled?: boolean; title?: string }[]) {
    const existing = document.querySelector(".ctx-menu");
    if (existing) existing.remove();
    const menu = el("div", { class: "ctx-menu" });
    for (const it of items) {
      const item = el("div", { class: "ctx-item" + (it.disabled ? " disabled" : ""), title: it.title }, [it.label]);
      if (!it.disabled && it.fn) item.addEventListener("click", () => { menu.remove(); it.fn!(); });
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    menu.style.left = this.menuPos.x + "px";
    menu.style.top = this.menuPos.y + "px";
    const close = (e: MouseEvent) => { if (!menu.contains(e.target as Node)) { menu.remove(); document.removeEventListener("click", close, true); } };
    setTimeout(() => document.addEventListener("click", close, true), 0);
  }
}
