import { Store } from "../state";
import { el, clear } from "../dom";
import { seqLinkIcon } from "../menuIcons";
import { ModelActions } from "./modelActions";

/** PivotBar — 3-zone pivot-table layout with draggable dimension chips.
 *  Mirrors lib_gui/pivot_bar.py + lib_gui/_view_tab.py:
 *    top-left  = page dims (PageChip with item dropdown)
 *    top-right = col dims (HeaderChip, vertical stack)
 *    bottom    = row dims (AxisChip, horizontal)
 *  Chips drag between zones; drop calls move_view_dimension.
 *  Page chip dropdown calls set_page_item_id. */

type Zone = "row" | "col" | "page";

/** The chip being dragged (any PivotBar — chips cross panes). Null outside a drag. */
function draggedChip(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".dim-chip.dragging");
}

/** One dashed "shadow chip" per document previews the drop slot; the real chips'
 *  rects already include it, so insertion must exclude it (`.dim-chip-ghost`). */
function showShadowChip(zoneEl: HTMLElement, index: number): void {
  let ghost = document.querySelector<HTMLElement>(".dim-chip-ghost");
  if (!ghost) {
    const src = draggedChip();
    ghost = (src ? src.cloneNode(true) : el("div", { class: "dim-chip" })) as HTMLElement;
    ghost.classList.remove("dragging");
    ghost.classList.add("dim-chip-ghost");
    ghost.removeAttribute("draggable");
    ghost.removeAttribute("title");
  }
  const chips = Array.from(zoneEl.querySelectorAll<HTMLElement>(":scope > .dim-chip:not(.dim-chip-ghost)"));
  const ref = chips[index] ?? zoneEl.querySelector(".dim-chip-plus");
  if (ghost.parentElement !== zoneEl || ghost.nextElementSibling !== ref) {
    ref ? zoneEl.insertBefore(ghost, ref) : zoneEl.appendChild(ghost);
  }
}

function hideShadowChips(): void {
  document.querySelectorAll(".dim-chip-ghost").forEach((n) => n.remove());
}

export class PivotBar {
  private actions: ModelActions;
  /** Latest zone elements — render() replaces them on every call, so the single
   *  subscription must refresh whatever is current (never close over them). */
  private zones: { topLeft: HTMLElement; pageRight: HTMLElement; bottom: HTMLElement } | null = null;
  private subscribed = false;
  constructor(private store: Store, private gid?: string) { this.actions = new ModelActions(store); }

  /** Render the full pivot canvas (3 zones + grid slot). Returns the container
   *  and a ref to the grid mount point so MatrixGrid can fill it. */
  render(): { container: HTMLElement; gridMount: HTMLElement } {
    const container = el("div", { class: "pivot-canvas" });
    const frame = el("div", { class: "pc-frame" });

    const topLeft = el("div", { class: "pc-topleft drop-zone", "data-zone": "page", "data-tour": "pivot" });
    const gridMount = el("div", { class: "pc-grid", "data-tour": "grid" });
    const pageRight = el("div", { class: "pc-pageright drop-zone", "data-zone": "col" });
    const bottom = el("div", { class: "pc-bottom drop-zone", "data-zone": "row" });

    frame.appendChild(topLeft);
    frame.appendChild(gridMount);
    frame.appendChild(pageRight);
    frame.appendChild(bottom);
    container.appendChild(frame);

    this.setupDropZone(topLeft, "page");
    this.setupDropZone(pageRight, "col");
    this.setupDropZone(bottom, "row");

    this.zones = { topLeft, pageRight, bottom };
    if (!this.subscribed) {
      this.subscribed = true;
      this.store.subscribe(() => { const r = this.store.notifyReason; if (this.zones && r !== "focus" && r !== "cells") this.refresh(this.zones.topLeft, this.zones.pageRight, this.zones.bottom); });
    }
    this.refresh(topLeft, pageRight, bottom);

    return { container, gridMount };
  }

  private refresh(topLeft: HTMLElement, pageRight: HTMLElement, bottom: HTMLElement) {
    const v = this.store.viewOf(this.gid);
    if (!v) { clear(topLeft); clear(pageRight); clear(bottom); return; }
    this.renderZone(topLeft, "page", v.pageDimIds);
    this.renderZone(pageRight, "col", v.colDimIds);
    this.renderZone(bottom, "row", v.rowDimIds);
  }

  private renderZone(zoneEl: HTMLElement, zone: Zone, dimIds: string[]) {
    clear(zoneEl);
    for (let i = 0; i < dimIds.length; i++) {
      zoneEl.appendChild(this.makeChip(dimIds[i], zone, i));
    }
    // + button
    const plus = el("button", { class: "dim-chip-plus", title: `Add a dimension to the ${zone === "row" ? "rows" : zone === "col" ? "columns" : "page"}`, "aria-label": "Add dimension" }, ["+"]);
    plus.addEventListener("click", () => this.addDimPrompt(zone));
    zoneEl.appendChild(plus);
    // placeholder for empty page zone
    if (zone === "page" && dimIds.length === 0) {
      zoneEl.appendChild(el("span", { class: "drop-placeholder" }, ["drag dims here"]));
    }
  }

  private makeChip(dimId: string, zone: Zone, index: number): HTMLElement {
    const name = this.store.dimName(dimId);
    const isSeq = this.store.dimIsSeq(dimId);
    const grip = el("span", { class: "chip-grip" }, ["\u28FF"]); // braille grip
    const seqMark = isSeq ? el("span", { class: "chip-seq" }, [seqLinkIcon()]) : null;
    const cls = "dim-chip" + (zone === "page" ? " dim-chip-page" : "");

    if (zone === "page") {
      // PageChip: grip + "DimName: ItemName" + dropdown arrow
      const items = this.store.dimItems(dimId);
      const curId = this.store.viewOf(this.gid)?.pageSelections[dimId];
      const curName = items.find((it) => it.id === curId)?.name || (items[0]?.name || "\u2014");
      const label = el("span", {}, [`${name}: ${curName}`]);
      const arrow = el("span", { class: "chip-arrow" });
      const chip = el("div", { class: cls, draggable: "true", title: `Drag to move; click to pick ${name} item`, "data-tour": dimId === "@" ? "at-dim" : "chip" },
        [grip, label, seqMark, arrow].filter(Boolean) as HTMLElement[]);
      chip.addEventListener("click", (e) => { e.stopPropagation(); this.showPageDropdown(chip, dimId, items); });
      this.setupChipDrag(chip, dimId, zone);
      return chip;
    }

    // AxisChip / HeaderChip: grip + name
    const chip = el("div", { class: cls, draggable: "true", title: `Drag to move ${name}`, "data-tour": dimId === "@" ? "at-dim" : "chip" },
      [grip, el("span", {}, [name]), seqMark].filter(Boolean) as HTMLElement[]);
    this.setupChipDrag(chip, dimId, zone);
    return chip;
  }

  private setupChipDrag(chip: HTMLElement, dimId: string, zone: Zone) {
    chip.addEventListener("dragstart", (e) => {
      e.dataTransfer!.setData("application/x-openm-dim", JSON.stringify({ dim_id: dimId, source_zone: zone }));
      e.dataTransfer!.effectAllowed = "move";
      chip.classList.add("dragging");
    });
    chip.addEventListener("dragend", () => { chip.classList.remove("dragging"); hideShadowChips(); });
  }

  private setupDropZone(zoneEl: HTMLElement, zone: Zone) {
    zoneEl.addEventListener("dragover", (e) => {
      const data = e.dataTransfer!.types.includes("application/x-openm-dim");
      if (!data) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "move";
      zoneEl.classList.add("drag-over");
      showShadowChip(zoneEl, this.computeInsertIndex(zoneEl, e.clientX, e.clientY, zone));
    });
    zoneEl.addEventListener("dragleave", (e) => {
      if (e.target === zoneEl) { zoneEl.classList.remove("drag-over"); hideShadowChips(); }
    });
    zoneEl.addEventListener("drop", (e) => {
      e.preventDefault();
      zoneEl.classList.remove("drag-over");
      hideShadowChips();
      const raw = e.dataTransfer!.getData("application/x-openm-dim");
      if (!raw) return;
      try {
        const data = JSON.parse(raw);
        const dimId = data.dim_id;
        if (!dimId) return;
        const insertIndex = this.computeInsertIndex(zoneEl, e.clientX, e.clientY, zone);
        this.store.moveDimension(dimId, zone, insertIndex, this.gid);
      } catch {}
    });
  }

  private computeInsertIndex(zoneEl: HTMLElement, x: number, y: number, zone: Zone): number {
    const chips = Array.from(zoneEl.querySelectorAll(".dim-chip:not(.dim-chip-ghost)")) as HTMLElement[];
    if (!chips.length) return 0;
    const vertical = zone === "col";
    for (let i = 0; i < chips.length; i++) {
      const r = chips[i].getBoundingClientRect();
      if (vertical) {
        if (y < r.top + r.height / 2) return i;
      } else {
        if (x < r.left + r.width / 2) return i;
      }
    }
    return chips.length;
  }

  private showPageDropdown(chip: HTMLElement, dimId: string, items: { id: string; name: string }[]) {
    const existing = document.querySelector(".chip-dropdown");
    if (existing) existing.remove();
    if (!items.length) return;
    const curId = this.store.viewOf(this.gid)?.pageSelections[dimId];
    const dd = el("div", { class: "chip-dropdown" });
    const close = (e: MouseEvent) => {
      if (dd.contains(e.target as Node)) return;
      teardown();
      dd.remove();
      // A second click on the owning chip toggles the menu closed: swallow the
      // event in capture so the chip's own click can't reopen the dropdown it
      // just dismissed.
      if (chip.contains(e.target as Node)) e.stopPropagation();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); teardown(); dd.remove(); }
    };
    const teardown = () => {
      document.removeEventListener("click", close, true);
      document.removeEventListener("keydown", onKey, true);
    };
    for (const it of items) {
      const item = el("div", { class: "cd-item" + (it.id === curId ? " checked" : "") }, [it.name]);
      item.addEventListener("click", () => { teardown(); dd.remove(); this.store.setPageItem(dimId, it.id, this.gid); });
      dd.appendChild(item);
    }
    const r = chip.getBoundingClientRect();
    dd.style.left = r.left + "px";
    dd.style.top = (r.bottom + 2) + "px";
    document.body.appendChild(dd);
    // Capture phase: grid cells stopPropagation on click — a bubble-phase
    // listener would never see the click-away and the menu would stay open.
    setTimeout(() => {
      document.addEventListener("click", close, true);
      document.addEventListener("keydown", onKey, true);
    }, 0);
  }

  /** Qt pivot "+" → `_on_attach_dimension_to_cube(axis)`: attach a dimension (existing or new) to the
   *  view's cube and put it on this zone's axis. Every cube dimension is already on some axis. */
  private addDimPrompt(zone: Zone) {
    return this.actions.attachDimension(zone);
  }
}
