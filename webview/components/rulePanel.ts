import { Store } from "../state";
import { el, clear, attachTooltip } from "../dom";
import { RuleDTO } from "../api";
import { confirmDialog, alertDialog } from "./dialogs";
import { materialIconSvg } from "../menuIcons";
import { RULE_CHANNELS, computeRuleInfos, toggleChannel, type RuleInfo } from "../ruleInfo";
import { aggregateClassifier, computingRuleForCell, dormantClaimantsForCell } from "../ruleMarks";
import { CalcFlowView } from "./calcFlowView";

/** Ghost label for a dragged rule row: its first line ("lhs = expr"). */
function ruleTextOf(row: HTMLElement): string {
  return row.querySelector(".rule-text")?.textContent?.trim() || "rule";
}

/** RulePanel — bottom panel with 3 tabs: Rules, Calculation Flow, Circular References.
 *  Mirrors lib_gui/rule_panel.py + lib_gui/calculation_flow_panel.py + lib_gui/circular_refs_panel.py. */
export class RulePanel {
  constructor(private store: Store, private gid?: string) {}
  /** Set by the hosts: collapse the panel from its expanded state (the ⌄ in the rules header). */
  onCollapse?: () => void;

  /** Collapse state is per-pane in aggregate groups, the shared layout field in the
   *  legacy fixed layout (unscoped use). */
  private isCollapsed(): boolean {
    return this.gid !== undefined
      ? this.store.group(this.gid)?.rulesCollapsed ?? false
      : this.store.state.layout.rulePanelCollapsed;
  }
  /** The lower-panel tab is per-pane (gid-scoped) so one pane's clicks or cell
   *  selection never flip another pane's subpane; the shared AppState field is
   *  the fallback/default and the unscoped legacy layout's store. */
  private get activeTab(): string {
    return this.gid !== undefined
      ? this.store.group(this.gid)?.rulesTab ?? this.store.state.rulesTab
      : this.store.state.rulesTab;
  }
  private set activeTab(id: string) {
    if (this.gid !== undefined) {
      const g = this.store.group(this.gid);
      if (g) { g.rulesTab = id; return; }
    }
    this.store.state.rulesTab = id;
  }
  private activeCubeId: string | null = null;
  /** Channel pills in use (Qt `ChannelFilterBar.selected_channels`); empty = all channels. */
  private selectedChannels = new Set<string>();
  /** Cubes whose `cube_detail` is being loaded (the mask and the `@` slot need the dimension order). */
  private loadingCubes = new Set<string>();
  private editingRuleId: string | null = null;
  /** Root el of the latest render — CalcFlowView's requestRender re-runs refresh on it. */
  private panelEl: HTMLElement | null = null;
  private flowView = new CalcFlowView(this.store, {
    gidFor: () => this.gid,
    isActive: () => this.activeTab === "calcflow" && !this.isCollapsed(),
    requestRender: () => { if (this.panelEl?.isConnected) this.refresh(this.panelEl); },
  });

  render(): HTMLElement {
    const panel = el("div", { class: "rule-panel" });
    this.panelEl = panel;
    const content = el("div", { class: "lower-content" });
    panel.appendChild(content);

    this.store.subscribe(() => {
      const reason = this.store.notifyReason;
      if (reason === "focus" || reason === "cells") return;
      // Rule-row click: repaint .selected on the existing rows — a full
      // rebuild resets the list's scroll position and destroys the editing
      // input (and its typed text) when a click lands mid-edit.
      if (reason === "rule-selection") { this.applyRuleSelectionPaint(panel); return; }
      this.refresh(panel);
    });
    this.refresh(panel);
    return panel;
  }

  private refresh(panel: HTMLElement) {
    const content = panel.querySelector(".lower-content") as HTMLElement;
    if (!content) return;
    // Scroll carry: the list (and the lower-content scroller) are rebuilt
    // below — remember offsets so a refresh never jumps back to the top.
    const prevList = content.querySelector(".rule-list") as HTMLElement | null;
    const listTop = prevList?.scrollTop ?? 0;
    const contentTop = content.scrollTop;
    clear(content);
    // A session may restore a tab this build doesn't render (e.g. circrefs) → Rules.
    const shownTab = tabNames.some(([id]) => id === this.activeTab) ? this.activeTab : tabNames[0][0];
    // Collapsed to nothing (T-045, grabber): render nothing so no work happens unseen.
    if (this.isCollapsed()) return;

    if (shownTab === "rules") {
      this.renderRules(content);
      const nl = content.querySelector(".rule-list") as HTMLElement | null;
      if (nl) nl.scrollTop = listTop;
      content.scrollTop = contentTop;
    }
    else if (shownTab === "circrefs") this.renderCircRefs(content);
  }

  /** Surgical .selected repaint for "rule-selection" notifies — equivalent to
   *  what a rebuild would produce (ruleMarkSource flips to "rule", so the
   *  cell-winner/claimant marks clear) without touching DOM, scroll or focus. */
  private applyRuleSelectionPaint(panel: HTMLElement) {
    const list = panel.querySelector(".rule-list") as HTMLElement | null;
    if (!list) return;
    const g = this.store.group(this.gid ?? this.store.state.focusedGroup);
    const selId = g?.selectedRuleId ?? null;
    for (const row of list.querySelectorAll<HTMLElement>(".rule-row[data-rule-id]")) {
      row.classList.toggle("selected", row.dataset.ruleId === selId);
      row.classList.remove("cell-winner", "cell-claimant");
      // Flatten any previous source-mark back to plain text (the surgical
      // paint doesn't rebuild rule rows, so stale marks must be undone here).
      const textEl = row.querySelector(".rule-text") as HTMLElement | null;
      if (textEl && textEl.querySelector(".rule-src-mark")) textEl.textContent = textEl.textContent ?? "";
    }
    this.applySourceJump(list);
  }

  /** Consume a pending "Go to Source Rule" jump when its row exists in the
   *  list: scroll to it and mark the dead ref's span. Left pending when the
   *  row isn't rendered yet (rules pane collapsed, different cube) so a later
   *  refresh can still land it. */
  private applySourceJump(list: HTMLElement) {
    const g = this.store.group(this.gid ?? this.store.state.focusedGroup);
    const jump = g?.ruleSourceJump;
    if (!g || !jump) return;
    const row = list.querySelector<HTMLElement>(`.rule-row[data-rule-id="${CSS.escape(jump.ruleId)}"]`);
    const textEl = row?.querySelector(".rule-text") as HTMLElement | null;
    if (!row || !textEl) return;
    g.ruleSourceJump = undefined;
    row.scrollIntoView({ block: "nearest" });
    if (jump.span) this.markRuleTextSpan(jump.ruleId, textEl, jump.span);
  }

  /** Wrap the dead ref's byte span (UTF-8 offsets into rule.expression) in a
   *  .rule-src-mark inside the rendered "LHS = expr" text. */
  private markRuleTextSpan(ruleId: string, textEl: HTMLElement, span: [number, number]) {
    const rule = this.store.state.rules.find((r) => r.id === ruleId);
    if (!rule) return;
    const prefix = `${this.ruleLhs(rule)} = `;
    const exprBytes = new TextEncoder().encode(rule.expression);
    const toChar = (byteOff: number) => new TextDecoder().decode(exprBytes.subarray(0, Math.max(0, Math.min(byteOff, exprBytes.length)))).length;
    const start = prefix.length + toChar(span[0]);
    const end = prefix.length + toChar(span[1]);
    const text = textEl.textContent ?? "";
    if (end <= start || end > text.length) return;
    const before = document.createTextNode(text.slice(0, start));
    const mark = el("span", { class: "rule-src-mark" }, [text.slice(start, end)]) as HTMLElement;
    const after = document.createTextNode(text.slice(end));
    textEl.textContent = "";
    textEl.append(before, mark, after);
    mark.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // ---- Rules tab ----
  private renderRules(content: HTMLElement) {
    const v = this.store.viewOf(this.gid);
    this.activeCubeId = v?.cubeId || null;
    // No view open in this pane: show the empty state rather than falling back
    // to all cubes' rules — an inspector next to an empty canvas reads as a leak.
    if (!v) {
      content.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["Open a view to see its rules."]));
      return;
    }
    // Qt rule_panel.rebuild: rules in rule_order (evaluation order), then any the order does not list
    const order = this.store.state.ruleOrder;
    const pos = (id: string) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
    const rules = this.store.state.rules
      .filter((r) => !this.activeCubeId || r.cube_id === this.activeCubeId)
      .map((r, i) => ({ r, i })).sort((a, b) => pos(a.r.id) - pos(b.r.id) || a.i - b.i).map((x) => x.r);
    const cubeName = v ? this.store.state.cubes.find((c) => c.id === v.cubeId)?.name : "";

    // Mask, specificity and precedence need the dimension order of the cube: load it once, then redraw.
    const dimIds = this.activeCubeId ? this.store.cubeDimensionIds(this.activeCubeId) : null;
    const panel = content.parentElement as HTMLElement;
    if (this.activeCubeId && !this.store.cubeCache.has(this.activeCubeId) && !this.loadingCubes.has(this.activeCubeId)) {
      const cubeId = this.activeCubeId;
      this.loadingCubes.add(cubeId);
      this.store.ensureCubeDetail(cubeId).then(() => {
        this.loadingCubes.delete(cubeId);
        if (panel.isConnected && this.activeCubeId === cubeId) this.refresh(panel);
      });
    }
    const infos = computeRuleInfos(rules, { dimIds, hasCube: !!this.activeCubeId, dimName: (id) => (id === "@" ? "@" : this.store.dimName(id)) });
    const counts = new Map<string, number>();
    for (const info of infos) counts.set(info.channel, (counts.get(info.channel) || 0) + 1);

    // header (Qt: "Rules: <cube>" — the list is the cube's rules, not the view's; the middle label names the filter)
    const filterLabel = this.selectedChannels.size ? [...this.selectedChannels].sort().join(", ") : "all channels";
    // ⌄ collapse affordance on the header's right — the pane-header convention
    // (the chip [⌃ Rules] brings it back; View → Rule Panel hides it entirely).
    const collapseBtn = el("button", { class: "tb-btn rules-collapse", title: "Collapse Rules" });
    collapseBtn.innerHTML = materialIconSvg("keyboard_arrow_down", 14);
    collapseBtn.addEventListener("click", () => this.onCollapse?.());
    collapseBtn.addEventListener("mouseleave", () => collapseBtn.blur());
    const header = el("div", { class: "rule-header" }, [
      el("span", { class: "rule-title" }, ["Rules" + (cubeName ? `: ${cubeName}` : "")]),
      el("span", { class: "rule-filter" }, [filterLabel]),
      el("span", { class: "rule-count" }, [`${rules.length} total`]),
      collapseBtn,
    ]);
    content.appendChild(header);

    // Channel pills (Qt `ChannelFilterBar`): a filter on the `@` system dimension, not on cubes (issue #3).
    // Click selects one channel (click again clears), Ctrl/Cmd+click adds or removes; none selected = all rules.
    // Qt disables the bar while a rule is edited.
    const filterBar = el("div", { class: "channel-filter", role: "group", "aria-label": "Filter rules by channel", "data-tour": "channel-filter" });
    for (const ch of RULE_CHANNELS) {
      const n = counts.get(ch.id) || 0, on = this.selectedChannels.has(ch.id);
      const short = ch.id.replace("@.", "");
      const pill = el("button", {
        class: "channel-pill" + (on ? " active" : "") + (n === 0 ? " empty" : ""), type: "button",
        "aria-label": `${short}: ${n} rules`, "aria-pressed": on ? "true" : "false",
        html: materialIconSvg(ch.icon, 14),
      }) as HTMLButtonElement;
      attachTooltip(pill, `${short}: ${n} rule${n === 1 ? "" : "s"}`);   // themed, not the native title tooltip
      pill.appendChild(el("span", { class: "pill-count" }, [n < 100 ? String(n) : "99+"]));
      pill.disabled = this.editingRuleId !== null;
      pill.addEventListener("click", (e) => { this.selectedChannels = toggleChannel(this.selectedChannels, ch.id, e.ctrlKey || e.metaKey); this.refresh(panel); });
      filterBar.appendChild(pill);
    }
    content.appendChild(filterBar);

    // Rule-shading (Phase E): while the last selection gesture was a cell, the
    // computing rule takes the solid .selected wash (cellWinnerId) and every
    // rule whose mask covers the cell's addr but doesn't compute it hatches —
    // dormant claimants only (dormantClaimantsForCell subtracts the winner).
    const grp = this.store.group(this.gid ?? this.store.state.focusedGroup);
    if (grp?.selectedRuleId && !rules.some((r) => r.id === grp.selectedRuleId)) grp.selectedRuleId = null;
    let claimants: Set<string> | null = null;
    let cellWinnerId: string | null = null;
    if (this.store.state.options.shadeSelectedRule && grp?.ruleMarkSource === "cell"
        && v.selectedRow >= 0 && v.selectedCol >= 0 && v.cells) {
      const cell = this.store.cellAtVisual(v, v.selectedRow, v.selectedCol);
      if (cell?.addr) {
        const atSlot = dimIds && dimIds.indexOf("@") >= 0 ? dimIds.indexOf("@") : 0;
        const isAgg = aggregateClassifier(dimIds, (id) => this.store.dimCache.get(id)?.outline);
        cellWinnerId = computingRuleForCell(rules, cell, atSlot, isAgg);
        claimants = new Set(dormantClaimantsForCell(rules, cell, atSlot, isAgg));
      }
    }

    const shown = rules.map((rule, i) => ({ rule, info: infos[i] })).filter((x) => !this.selectedChannels.size || this.selectedChannels.has(x.info.channel));
    const list = el("div", { class: "rule-list" });
    for (const x of shown) list.appendChild(this.renderRuleRow(x.rule, x.info, grp?.selectedRuleId ?? null, claimants, cellWinnerId));
    if (!shown.length) list.appendChild(el("div", { class: "muted", style: { padding: "8px" } }, [rules.length ? "No rules in the selected channels." : "No rules. Use the rule bar above to create one."]));
    content.appendChild(list);
    this.applySourceJump(list);
  }

  private renderRuleRow(rule: RuleDTO, info: RuleInfo, selectedRuleId: string | null = null, claimants: Set<string> | null = null, cellWinnerId: string | null = null): HTMLElement {
    if (this.editingRuleId === rule.id) {
      const row = el("div", { class: "rule-row selected" });
      const input = el("input", { class: "rule-edit", type: "text", value: this.ruleToText(rule) }) as HTMLInputElement;
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); if (this.editingRuleId === rule.id) this.commitRuleEdit(rule, input.value); }
        else if (e.key === "Escape") { this.editingRuleId = null; this.panelEl && this.refresh(this.panelEl); }
      });
      input.addEventListener("blur", () => { if (this.editingRuleId === rule.id) this.commitRuleEdit(rule, input.value); });
      row.appendChild(input);
      setTimeout(() => input.focus(), 0);
      return row;
    }

    // Two lines as in Qt: the rule, then its precedence status; the tooltip has mask, specificity and the precedence rules.
    // Classes: .selected = pane focus (rule-highlight wash) OR the selected
    // cell's computing rule (+ .cell-winner → cell-highlight wash; both win
    // over the claimant hatch via the ::before gate). .cell-claimant = the
    // rule covers but doesn't compute the cell (hatch).
    const cls = "rule-row"
      + (selectedRuleId === rule.id || cellWinnerId === rule.id ? " selected" : "")
      + (cellWinnerId === rule.id ? " cell-winner" : "")
      + (claimants?.has(rule.id) ? " cell-claimant" : "");
    const row = el("div", { class: cls, tabindex: "0", "data-rule-id": rule.id });
    attachTooltip(row, info.tooltip);   // themed tooltip: a native title is dark inside a dark VS Code even in the light theme
    const grip = el("span", { class: "rule-grip", role: "button", "aria-label": `Drag to reorder rule ${info.number}`, title: "Drag to reorder" }, ["⣿"]);
    this.attachRuleDrag(grip, row, rule);
    row.appendChild(grip);

    row.appendChild(el("span", { class: "rule-num" }, [`${info.number}.`]));

    const body = el("div", { class: "rule-body" });
    const line = el("div", { class: "rule-line" }, [el("span", { class: "rule-text" }, [this.ruleToText(rule)])]);
    if (rule.is_anchored) line.appendChild(el("span", { class: "rule-anchored" }, ["⚓"]));
    body.appendChild(line);
    body.appendChild(el("div", { class: "rule-status" }, [info.status]));
    row.appendChild(body);

    // Select = pane focus + grid coverage marks (re-click clears). Quantrix:
    // clicking a formula line highlights "the cells that are affected by this
    // formula"; the latch flips to "rule" so cell-gesture suppression ends.
    // detail>1 = the second click of a double-click — don't toggle the
    // selection off underneath the edit the dblclick is about to open.
    const select = () => this.store.setRuleSelection(rule.id, this.gid);
    row.addEventListener("click", (e) => { if (e.detail <= 1) select(); });
    row.addEventListener("dblclick", (e) => { e.preventDefault(); this.startRuleEdit(rule); });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(); }
    });
    row.addEventListener("contextmenu", (e) => { e.preventDefault(); this.showRuleContextMenu(e, rule); });

    return row;
  }

  /** Drag a rule by its grip — pointer-event drag (like DockDrag/ViewTabDrag),
   *  not HTML5 DnD: VS Code's sandboxed webview iframe swallows native
   *  dragover/drop, which is exactly "nothing drags". A ghost follows the
   *  cursor; a drop-line marks the insert slot between rows, including the
   *  slot after the last rule. Escape cancels; a drop outside the list is a
   *  no-op. Movement is tracked on window (capture phase) — webview iframes
   *  can drop pointer capture. */
  private attachRuleDrag(grip: HTMLElement, row: HTMLElement, rule: RuleDTO) {
    const DRAG_SLOP = 4;
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // Suppress the click that would otherwise bubble to the row's select —
      // the grip is a drag affordance, not a select target.
      e.preventDefault();
      const list = row.parentElement as HTMLElement;
      const start = { x: e.clientX, y: e.clientY };
      let dragging = false;
      let ghost: HTMLElement | null = null;
      let line: HTMLElement | null = null;
      let insertIdx: number | null = null;

      const rowsOf = () =>
        [...list.querySelectorAll<HTMLElement>(".rule-row")].filter((r) => r.dataset.ruleId);

      const computeInsert = (y: number): number => {
        const rows = rowsOf();
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i].getBoundingClientRect();
          if (y < r.top + r.height / 2) return i;
        }
        return rows.length;
      };

      const overList = (x: number, y: number): boolean =>
        !!(document.elementFromPoint(x, y) as HTMLElement | null)?.closest(".rule-list");

      const paint = () => {
        line?.remove();
        line = null;
        if (insertIdx === null) return;
        const rows = rowsOf();
        line = el("div", { class: "rule-drop-line" });
        if (insertIdx < rows.length) list.insertBefore(line, rows[insertIdx]);
        else list.appendChild(line);
      };

      const clearDrag = () => {
        ghost?.remove(); ghost = null;
        line?.remove(); line = null;
        row.classList.remove("dragging");
        document.body.classList.remove("rule-dragging");
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= DRAG_SLOP) {
          dragging = true;
          ghost = el("div", { class: "dock-ghost rule-ghost" }, [ruleTextOf(row)]);
          document.body.appendChild(ghost);
          row.classList.add("dragging");
          document.body.classList.add("rule-dragging");
          try { grip.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
        }
        if (!dragging || !ghost) return;
        ev.preventDefault();
        ghost.style.left = `${ev.clientX + 12}px`;
        ghost.style.top = `${ev.clientY + 12}px`;
        // Edge-scroll so long lists stay reachable mid-drag.
        const lr = list.getBoundingClientRect();
        if (ev.clientY < lr.top + 20) list.scrollTop -= 12;
        else if (ev.clientY > lr.bottom - 20) list.scrollTop += 12;
        const idx = overList(ev.clientX, ev.clientY) ? computeInsert(ev.clientY) : null;
        if (idx !== insertIdx) { insertIdx = idx; paint(); }
      };

      const finish = (drop: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onEsc, true);
        const idx = insertIdx;
        const was = dragging;
        clearDrag();
        insertIdx = null;
        if (!was) return;
        if (drop) {
          // Swallow the click that follows a real drag — it would select
          // whatever row/element lands under the cursor.
          const swallow = (ev: MouseEvent) => {
            ev.stopPropagation();
            ev.preventDefault();
            window.removeEventListener("click", swallow, true);
          };
          window.addEventListener("click", swallow, true);
        }
        if (drop && idx !== null) {
          const ids = rowsOf().map((r) => r.dataset.ruleId!);
          this.moveRuleToIndex(rule.id, ids, idx);
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      const onEsc = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("keydown", onEsc, true);
    });
  }

  private ruleToText(rule: RuleDTO): string {
    return `${this.ruleLhs(rule)} = ${rule.expression}`;
  }

  /** Qt `RulePanel._format_rule_lhs`: `targets` when the rule carries names,
   *  the `addr_mask` branch otherwise — see `ruleLhsFromMask`. */
  private ruleLhs(rule: RuleDTO): string {
    const cubeName = this.store.state.cubes.find((c) => c.id === rule.cube_id)?.name || "";
    const wholeCube = cubeName ? `${cubeName}::*.*` : "*.*";
    const targets: [string, string][] = (rule.targets || []).filter((t: any) => Array.isArray(t) && t.length === 2);
    if (!targets.length) return this.ruleLhsFromMask(rule, wholeCube);
    let allWild = true;
    const dimsByName = new Map(this.store.state.dimensions.map((d) => [d.name.toLowerCase(), d]));
    const parts = targets.map(([dim, item]) => {
      if (item === "*") return `${dim}.*`;
      allWild = false;
      if (["THIS", "PREV", "NEXT", "FIRST", "LAST"].includes(String(item).toUpperCase())) return `${dim}[${item}]`;
      // A stored target name that no longer resolves to a live item renders
      // as Dim.#REF! — never the raw dead name. Only when the dim's items are
      // loaded; otherwise we can't tell dead from live and keep the text.
      const d = dimsByName.get(dim.toLowerCase());
      if (item !== "#REF!" && !item.startsWith("%") && (!d || (this.store.dimItems(d.id).length && !this.store.dimItems(d.id).some((it) => it.name.toLowerCase() === item.toLowerCase()))))
        return `${dim}.#REF!`;
      return `${dim}.${item}`;
    });
    if (allWild) return wholeCube;
    const lhs = parts.length === 1 ? parts[0] : `[${parts.join(", ")}]`;
    return (rule.is_anchored ? "$" : "") + lhs;
  }

  /** Qt `RulePanel._format_rule_lhs`, addr_mask branch: rules stored without
   *  `targets` (anchored, imported or converted models) still carry the
   *  engine mask — one slot per cube `dimension_ids` ("@" first), `null` =
   *  any item. Render only the pinned slots as `Dim.Item`, so a mask of
   *  `[null, "item_Cash", null, null]` reads `BSLine.Cash`, not `*.*`. */
  private ruleLhsFromMask(rule: RuleDTO, wholeCube: string): string {
    const dimIds = this.store.cubeDimensionIds(rule.cube_id);
    const mask = (rule.addr_mask || []) as (string | null)[];
    const itemName = (dimId: string, itemId: string): string | null =>
      this.store.dimItems(dimId).find((it) => it.id === itemId)?.name
      ?? this.store.state.dimensions.find((d) => d.id === dimId)?.item_list?.find((it) => it.id === itemId)?.name
      ?? null;
    if (!dimIds?.length || mask.length !== dimIds.length) {
      // Qt degenerate path: name the first resolvable item so a corrupt or
      // misaligned mask is never mistaken for a wildcard rule.
      if (dimIds) {
        for (let i = 0; i < mask.length && i < dimIds.length; i++) {
          const m = mask[i];
          if (m != null && m !== "#REF!") {
            const n = itemName(dimIds[i], m);
            if (n) return `#REF!.${n}`;
          }
        }
      }
      return "#REF!";
    }
    const parts: string[] = [];
    for (let i = 0; i < dimIds.length; i++) {
      const itemId = mask[i];
      if (itemId == null) continue;
      const dimId = dimIds[i];
      if (dimId === "@") {
        const ch = this.store.dimItems("@").find((it) => it.id === itemId)?.name
          ?? (String(itemId).startsWith("at_") ? String(itemId).slice(3) : null);
        parts.push(ch ? `@.${ch}` : "@.#REF!");
        continue;
      }
      const dim = this.store.state.dimensions.find((d) => d.id === dimId);
      if (!dim) { parts.push(String(itemId)); continue; }
      const tok = String(itemId).trim().toUpperCase();
      if (tok === "%DET" || tok === "%AGG") { parts.push(`${dim.name}.${tok}`); continue; }
      const n = itemName(dimId, itemId);
      parts.push(`${dim.name}.${n ?? "#REF!"}`);
    }
    const result = !parts.length ? wholeCube : parts.length === 1 ? parts[0] : `[${parts.join(", ")}]`;
    return (rule.is_anchored ? "$" : "") + result;
  }

  /** Enter inline edit on a rule row — context-menu "Edit…" and row dblclick. */
  private startRuleEdit(rule: RuleDTO) {
    this.editingRuleId = rule.id;
    this.panelEl && this.refresh(this.panelEl);
  }

  /** Qt `_on_rule_edited`: split at the first "=", "$" marks an anchored rule, resolve the LHS, update_rule.
   *  Unchanged text sends nothing. The editor closes on the fast target-resolve reply — the
   *  update_rule reply itself is held behind the post-mutation recompute (tens of seconds on
   *  big models), so awaiting it before repainting reads as "can't submit" and invites a
   *  duplicate Enter. The row shows the submitted text optimistically; refreshRules at the
   *  end of afterRuleChange lands the authoritative row. */
  private async commitRuleEdit(rule: RuleDTO, text: string) {
    this.editingRuleId = null;
    const m = text.trim().match(/^=?\s*(.*?)\s*=\s*(.+)$/);
    if (!m || text.trim() === this.ruleToText(rule)) { this.panelEl && this.refresh(this.panelEl); return; }
    let lhs = m[1].trim();
    const rhs = m[2].trim();
    const anchored = lhs.startsWith("$");
    if (anchored) lhs = lhs.slice(1).trim();
    let resolved: any;
    try {
      resolved = await this.store.api.ruleTargetResolve(rule.cube_id, lhs);
      if (resolved?.error || !resolved?.targets?.length) throw new Error(resolved?.error || `Cannot resolve rule target "${lhs}"`);
    } catch (e: any) {
      await alertDialog("Rule error", e?.message || String(e));
      this.panelEl && this.refresh(this.panelEl);
      return;
    }
    const prev = { expression: rule.expression, targets: rule.targets, is_anchored: rule.is_anchored };
    rule.expression = rhs;
    rule.targets = resolved.targets;
    rule.is_anchored = anchored;
    this.panelEl && this.refresh(this.panelEl);
    try {
      await this.store.api.updateRule(rule.id, resolved.targets, rhs, anchored);
    } catch (e: any) {
      Object.assign(rule, prev);
      await alertDialog("Rule error", e?.message || String(e));
      try { await this.store.refreshRules(); } catch {}
      this.panelEl && this.refresh(this.panelEl);
      return;
    }
    await this.store.afterRuleChange();
  }

  private async deleteRule(rule: RuleDTO) {
    if (!(await confirmDialog("Delete Rule", `Delete rule "${this.ruleToText(rule)}"?`, "Delete", true))) return;
    try { await this.store.api.deleteRule(rule.id); }
    catch (e: any) { await alertDialog("Delete rule failed", e?.message || String(e)); await this.store.refreshRules(); return; }
    await this.store.afterRuleChange("all");
  }

  private showRuleContextMenu(e: MouseEvent, rule: RuleDTO) {
    const existing = document.querySelector(".ctx-menu");
    if (existing) existing.remove();
    const menu = el("div", { class: "ctx-menu" });
    const addItem = (label: string, fn: () => void) => {
      const item = el("div", { class: "ctx-item" }, [label]);
      item.addEventListener("click", () => { menu.remove(); fn(); });
      menu.appendChild(item);
    };
    addItem("Edit…", () => this.startRuleEdit(rule));
    addItem("Delete", () => this.deleteRule(rule));
    addItem("Copy Rule", () => { try { navigator.clipboard.writeText(this.ruleToText(rule)); } catch {} });
    menu.style.left = e.clientX + "px";
    menu.style.top = e.clientY + "px";
    document.body.appendChild(menu);
    const close = (ev: MouseEvent) => { if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener("click", close, true); } };
    setTimeout(() => document.addEventListener("click", close, true), 0);
  }

  /** Move `draggedId` to the drop slot `insertIdx` among the *visible* rows
   *  (`visIds`, in display order). The slot anchors on the visible row that
   *  sits at it — the dragged rule lands directly above it in the global
   *  `ruleOrder`; the end slot (past the last row) appends to the order.
   *  Rules hidden by the channel filter keep their relative positions. */
  private async moveRuleToIndex(draggedId: string, visIds: string[], insertIdx: number) {
    const anchorId = insertIdx < visIds.length ? visIds[insertIdx] : null;
    if (anchorId === draggedId) return;
    const order = this.store.state.ruleOrder.length ? [...this.store.state.ruleOrder] : this.store.state.rules.map((r) => r.id);
    const rest = order.filter((id) => id !== draggedId);
    const at = anchorId ? rest.indexOf(anchorId) : -1;
    if (at >= 0) rest.splice(at, 0, draggedId);
    else rest.push(draggedId);
    if (rest.length === order.length && rest.every((id, i) => id === order[i])) return;
    // Order is precedence: a reorder can change values, so recalc like any other rule change
    try { await this.store.api.setRuleOrder(rest); }
    catch (e: any) { await alertDialog("Reorder rules failed", e?.message || String(e)); await this.store.refreshRules(); return; }
    await this.store.afterRuleChange("all");
  }

  // ---- Circular References tab ----
  private circRefsDepth = 12;

  private renderCircRefs(content: HTMLElement) {
    const v = this.store.viewOf(this.gid);
    const header = el("div", { class: "calc-flow-header" }, ["Circular References"]);
    content.appendChild(header);

    const controls = el("div", { class: "perf-section" });
    controls.appendChild(el("label", {}, ["Depth: "]));
    const depthInput = el("input", { type: "number", value: String(this.circRefsDepth), min: "2", max: "100", style: { width: "40px" } }) as HTMLInputElement;
    depthInput.addEventListener("change", () => { this.circRefsDepth = parseInt(depthInput.value) || 12; this.refresh(content.parentElement as HTMLElement); });
    controls.appendChild(depthInput);
    const refreshBtn = el("button", { class: "tb-btn" }, ["Refresh"]);
    refreshBtn.addEventListener("click", () => this.refresh(content.parentElement as HTMLElement));
    controls.appendChild(refreshBtn);
    content.appendChild(controls);

    if (!v || v.selectedRow < 0 || v.selectedCol < 0 || !v.cells) {
      content.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["Select a data cell to check for circular references."]));
      return;
    }
    const cell = this.store.cellAtVisual(v, v.selectedRow, v.selectedCol);
    if (!cell?.addr) { content.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["No cell address available."])); return; }

    const result = el("div", {});
    result.appendChild(el("div", { class: "grid-loading" }, ["Loading…"]));
    content.appendChild(result);

    this.store.api.diagnosticsCircularReferences(v.cubeId, cell.addr, this.circRefsDepth).then((circ) => {
      clear(result);
      if (!circ || !circ.cycles || !circ.cycles.length) { result.appendChild(el("div", { class: "muted", style: { padding: "12px" } }, ["No circular references detected."])); return; }
      const severity = circ.severity || "warning";
      result.appendChild(el("div", { class: "circ-refs-summary" }, [`Circular reference detected (${severity}) | cycles: ${circ.cycles.length}`]));

      // cycle picker
      const picker = el("div", { class: "circ-refs-cycle-picker" });
      const select = el("select") as HTMLSelectElement;
      circ.cycles.forEach((_: any, i: number) => select.appendChild(el("option", { value: String(i) }, [`Cycle ${i + 1} of ${circ.cycles.length}`])));
      picker.appendChild(el("label", {}, ["Cycle: "]));
      picker.appendChild(select);
      result.appendChild(picker);

      const nodesContainer = el("div", { class: "circ-refs-nodes" });
      result.appendChild(nodesContainer);

      const loadCycle = (idx: number) => {
        clear(nodesContainer);
        const cycle = circ.cycles[idx];
        if (!cycle) return;
        const nodes = cycle.nodes || cycle.path || cycle || [];
        const path = el("div", { class: "circ-refs-path" }, [(cycle.path_text || nodes.map((n: any, i: number) => `${i + 1}. ${n.addr_label || n.label || n.addr?.join("|") || "?"} [${n.source || ""}]`).join("\n"))]);
        nodesContainer.appendChild(path);
        for (const [i, node] of nodes.entries()) {
          const entry = el("div", { class: "circ-refs-node" }, [`${i + 1}. ${node.addr_label || node.label || node.addr?.join("|") || "?"} [${node.source || ""}]`]);
          if (node.cube_id && node.addr) entry.addEventListener("click", () => void this.flowView.navigateToCell(node.cube_id, node.addr));
          nodesContainer.appendChild(entry);
        }
      };
      select.addEventListener("change", () => loadCycle(parseInt(select.value)));
      loadCycle(0);
    }).catch((e) => { clear(result); result.appendChild(el("div", { class: "muted" }, [`Trace unavailable: ${e?.message || e}`])); });
  }
}

// "calcflow" moved to the standalone p:flow dock panel; "circrefs" (Circular
// References) is intentionally absent — the subpane code stays, hidden for now.
const tabNames = [["rules", "Rules"]];
