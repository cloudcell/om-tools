import { el } from "../dom";
import { unitGid, type DockZoneId, type PaneUnit } from "../../shared/messages";
import type { AreaLeaf, AreaSide } from "../state";
import type { DockController } from "./dockZone";
import { DOCK_PANEL_TITLES } from "./dockZone";

/** Pointer movement below this stays a click, not a drag. */
const DRAG_SLOP = 4;
const ZONES: DockZoneId[] = ["left", "right", "bottom"];
const SIDES: AreaSide[] = ["left", "right", "top", "bottom", "center"];

type DropTarget = { zone: DockZoneId } | { leaf: AreaLeaf; side: AreaSide };

/** Quantrix-style panel drag: pick up a panel's caption (solo panes) or a pane
 *  tab (multi panes) → a ghost follows the cursor → drop targets are the zone
 *  edge strips AND a `.va-drop` compass overlay on every view-area leaf — the
 *  same five-cell guide view tabs use. Centre on a tools leaf merges as a tab;
 *  any other cell splits/stacks the leaf with a fresh tool pane. Escape cancels.
 *
 *  Movement is tracked on `window` (capture phase) rather than relying solely on
 *  pointer capture: webviews and preview iframes can drop or refuse capture, and a
 *  dead tracking path shows up as "nothing drags". preventDefault is delayed until
 *  the drag actually starts — calling it on pointerdown suppresses the click that
 *  activates the tab. */
export class DockDrag {
  /** `host` is the .body element — edge strips are absolutely positioned inside it. */
  constructor(private ctl: DockController, private host: HTMLElement) {}

  /** The source pane is resolved at pointerdown (`unitLocation`) — a caption or
   *  band keeps working no matter where its pane currently lives (zone or leaf).
   *  `unit` is the member being dragged: `p:<panel>` or `v:<gid>`. */
  attachHandle(handle: HTMLElement, unit: PaneUnit) {
    handle.addEventListener("pointerdown", (e) => {
      // A press on a nested interactive element — or on a view TAB inside the
      // band (that is the view's own drag-out, not a pane move) — is not ours.
      if (e.button !== 0 || (e.target as HTMLElement).closest("button,input,select,textarea,.tab")) return;
      const home = this.ctl.store.unitLocation(unit);
      if (!home) return;
      // A collapsed zone's strip is the splitter's resize handle, not a drag source.
      if (home.kind === "zone" && this.ctl.zones[home.zone].el.classList.contains("collapsed")) return;
      const start = { x: e.clientX, y: e.clientY };
      let dragging = false;
      let ghost: HTMLElement | null = null;
      let edges: HTMLElement[] = [];
      let overlays: HTMLElement[] = [];
      let target: DropTarget | null = null;

      const begin = () => {
        dragging = true;
        const p = unitGid(unit) ? null : unit.slice(2) as keyof typeof DOCK_PANEL_TITLES;
        ghost = el("div", { class: "dock-ghost" }, [p ? (DOCK_PANEL_TITLES[p] ?? "Panel") : "Views"]);
        document.body.appendChild(ghost);
        // Zone edge strips: the empty zones' only drop affordance (they are hidden
        // and cannot be hit-tested); on occupied zones the strip reinforces the edge.
        for (const z of ZONES) {
          const edge = el("div", { class: `dock-edge dock-edge-${z}`, "data-zone": z });
          this.host.appendChild(edge);
          edges.push(edge);
        }
        // The compass on every view-area leaf — the placement guides panes and
        // view tabs share. The source pane's own leaf is skipped ONLY when it is
        // solo: no cell there would produce a real move (a lit cell that does
        // nothing is worse than no cell). With 2+ members its edges are a real
        // target — they tear the dragged unit off into a sibling pane.
        const srcCount = home.kind === "leaf" ? this.ctl.store.pane(home.tid)?.members.length ?? 0 : 0;
        for (const pane of document.querySelectorAll<HTMLElement>(".va-group")) {
          if (home.kind === "leaf" && pane.dataset.tid === home.tid && srcCount < 2) continue;
          const ov = el("div", { class: "va-drop" });
          for (const s of SIDES) {
            ov.appendChild(el("div", {
              class: `va-target va-t-${s}`,
              "data-tid": pane.dataset.tid!, "data-side": s,
            }));
          }
          pane.appendChild(ov);
          overlays.push(ov);
        }
        document.body.classList.add("dock-dragging");
        try { handle.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
      };

      const hit = (ev: PointerEvent): DropTarget | null => {
        const t = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        if (!t) return null;
        const cell = t.closest(".va-target") as HTMLElement | null;
        if (cell) {
          return { leaf: { kind: "pane", tid: cell.dataset.tid! }, side: cell.dataset.side as AreaSide };
        }
        const edge = t.closest(".dock-edge") as HTMLElement | null;
        if (edge) return { zone: edge.dataset.zone as DockZoneId };
        const zone = t.closest(".dock-zone");
        if (zone && zone instanceof HTMLElement) {
          const z = ZONES.find((z) => zone.classList.contains(`dock-${z}`));
          if (z) return { zone: z };
        }
        return null;
      };

      const setTarget = (n: DropTarget | null) => {
        target = n;
        const zone = n && "zone" in n ? n.zone : null;
        const leafCell = n && "leaf" in n ? n : null;
        for (const zz of ZONES) this.ctl.zones[zz].el.classList.toggle("dock-target", zz === zone);
        for (const ed of edges) ed.classList.toggle("hover", ed.dataset.zone === zone);
        for (const ov of overlays) {
          ov.querySelectorAll<HTMLElement>(".va-target").forEach((c) => {
            c.classList.toggle("hover",
              !!leafCell && c.dataset.tid === leafCell.leaf.tid && c.dataset.side === leafCell.side);
          });
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= DRAG_SLOP) begin();
        if (!dragging || !ghost) return;
        ev.preventDefault();
        ghost.style.left = `${ev.clientX + 12}px`;
        ghost.style.top = `${ev.clientY + 12}px`;
        setTarget(hit(ev));
      };

      const finish = (drop: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onEsc, true);
        ghost?.remove();
        for (const ed of edges) ed.remove();
        for (const ov of overlays) ov.remove();
        edges = [];
        overlays = [];
        document.body.classList.remove("dock-dragging");
        const t = target;
        setTarget(null);
        if (drop && dragging) {
          // Swallow the click that follows a real drag — it would land on whatever is
          // under the cursor (e.g. activate a tab in the target pane).
          const swallow = (ev: MouseEvent) => {
            ev.stopPropagation();
            ev.preventDefault();
            window.removeEventListener("click", swallow, true);
          };
          window.addEventListener("click", swallow, true);
        }
        if (!drop || !dragging || !t) return;
        if ("zone" in t) {
          this.ctl.move(unit, t.zone);
        } else {
          this.ctl.store.moveUnitToLeaf(unit, t.leaf, t.side);
          this.ctl.reconcile();
        }
      };
      const onUp = (ev: PointerEvent) => {
        if (dragging) { ev.preventDefault(); ev.stopPropagation(); }
        finish(true);
      };
      const onCancel = () => finish(false);
      const onEsc = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape" || !dragging) return;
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
}
