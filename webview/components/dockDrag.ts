import { el } from "../dom";
import { unitGid, type DockZoneId, type PaneUnit } from "../../shared/messages";
import type { AreaLeaf, AreaSide } from "../state";
import type { DockController } from "./dockZone";
import { DOCK_PANEL_TITLES } from "./dockZone";

/** Pointer movement below this stays a click, not a drag. */
const DRAG_SLOP = 4;
const ZONES: DockZoneId[] = ["left", "right", "bottom"];
const SIDES: AreaSide[] = ["left", "right", "top", "bottom", "center"];

type DropTarget = { zone: DockZoneId; side?: AreaSide } | { leaf: AreaLeaf; side: AreaSide };

/** Quantrix-style panel drag: pick up a panel's caption (solo panes) or a pane
 *  tab (multi panes) → a ghost follows the cursor → drop targets are the
 *  `.va-drop` compass overlay on every view-area leaf — the same five-cell
 *  guide view tabs use — plus the zone bodies themselves (merge as a tab).
 *  Centre on a leaf merges as a tab; any other cell splits/stacks the leaf
 *  with a fresh pane. Escape cancels.
 *
 *  Movement is tracked on `window` (capture phase) rather than relying solely on
 *  pointer capture: webviews and preview iframes can drop or refuse capture, and a
 *  dead tracking path shows up as "nothing drags". preventDefault is delayed until
 *  the drag actually starts — calling it on pointerdown suppresses the click that
 *  activates the tab. */
export class DockDrag {
  constructor(private ctl: DockController) {}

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
      // A press released inside the handle's bounds is a CLICK, no matter how
      // jittery — tab/caption activation must survive hand drift. The drag
      // begins only once the pointer leaves the rect (padded by DRAG_SLOP);
      // that also keeps a tiny slip from hitting a drop cell of the source
      // pane itself and tearing it off by accident.
      const handleBox = handle.getBoundingClientRect();
      const insideHandle = (ev: PointerEvent) =>
        ev.clientX >= handleBox.x - DRAG_SLOP && ev.clientX <= handleBox.right + DRAG_SLOP
        && ev.clientY >= handleBox.y - DRAG_SLOP && ev.clientY <= handleBox.bottom + DRAG_SLOP;
      const viewsUnit = !!unitGid(unit);   // views units never dock into zones
      let dragging = false;
      let ghost: HTMLElement | null = null;
      let overlays: HTMLElement[] = [];
      let hitAreas: { rect: DOMRect; tid?: string; zone?: DockZoneId }[] = [];
      let target: DropTarget | null = null;

      const begin = () => {
        dragging = true;
        const p = unitGid(unit) ? null : unit.slice(2) as keyof typeof DOCK_PANEL_TITLES;
        ghost = el("div", { class: "dock-ghost" }, [p ? (DOCK_PANEL_TITLES[p] ?? "Panel") : "Views"]);
        document.body.appendChild(ghost);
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
          hitAreas.push({ rect: pane.getBoundingClientRect(), tid: pane.dataset.tid! });
        }
        // Populated zones get the same compass — centre merges into the zone's
        // pane (Info+Assistant); an edge cell converts the zone's pane into a
        // workspace leaf and splits it with the dragged unit ("land on this
        // side of that pane"). Views units never dock into zones. The drag's
        // OWN zone is skipped when its pane is solo — the same rule as source
        // leafs: centre there is a no-op and its edge cells only un-dock the
        // unit back where it came from, so offering it reads as a self-drop.
        if (!viewsUnit) {
          for (const z of ZONES) {
            const zEl = this.ctl.zones[z].el;
            if (zEl.hidden || zEl.classList.contains("collapsed")) continue;
            if (home.kind === "zone" && z === home.zone && (this.ctl.store.pane(home.tid)?.members.length ?? 0) < 2) continue;
            const ov = el("div", { class: "va-drop" });
            for (const s of SIDES) {
              ov.appendChild(el("div", {
                class: `va-target va-t-${s}`,
                "data-zone": z, "data-side": s,
              }));
            }
            zEl.appendChild(ov);
            overlays.push(ov);
            hitAreas.push({ rect: zEl.getBoundingClientRect(), zone: z });
          }
        }
        document.body.classList.add("dock-dragging");
        try { handle.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
      };

      /** Which compass cell a point inside a target rect falls in. The four
       *  corner quads are divided by their diagonal — nearer edge wins — so no
       *  point inside a pane is a dead drop. */
      const sideOf = (r: DOMRect, x: number, y: number): AreaSide => {
        const fx = (x - r.x) / r.width, fy = (y - r.y) / r.height;
        const L = fx < 0.25, R = fx > 0.75, T = fy < 0.25, B = fy > 0.75;
        if (L && T) return fx < fy ? "left" : "top";
        if (R && T) return (1 - fx) < fy ? "right" : "top";
        if (L && B) return fx < (1 - fy) ? "left" : "bottom";
        if (R && B) return (1 - fx) < (1 - fy) ? "right" : "bottom";
        if (L) return "left";
        if (R) return "right";
        if (T) return "top";
        if (B) return "bottom";
        return "center";
      };

      const hit = (ev: PointerEvent): DropTarget | null => {
        for (const h of hitAreas) {
          const r = h.rect;
          if (ev.clientX < r.x || ev.clientX > r.right || ev.clientY < r.y || ev.clientY > r.bottom) continue;
          const side = sideOf(r, ev.clientX, ev.clientY);
          return h.tid ? { leaf: { kind: "pane", tid: h.tid }, side } : { zone: h.zone!, side };
        }
        return null;
      };

      const setTarget = (n: DropTarget | null) => {
        target = n;
        const zone = n && "zone" in n && !n.side ? n.zone : null;
        const leafCell = n && "leaf" in n ? n : null;
        const zoneCell = n && "zone" in n && n.side ? n : null;
        for (const zz of ZONES) this.ctl.zones[zz].el.classList.toggle("dock-target", zz === zone);
        for (const ov of overlays) {
          ov.querySelectorAll<HTMLElement>(".va-target").forEach((c) => {
            c.classList.toggle("hover",
              (!!leafCell && c.dataset.tid === leafCell.leaf.tid && c.dataset.side === leafCell.side)
              || (!!zoneCell && c.dataset.zone === zoneCell.zone && c.dataset.side === zoneCell.side));
          });
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= DRAG_SLOP && !insideHandle(ev)) begin();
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
        for (const ov of overlays) ov.remove();
        overlays = [];
        hitAreas = [];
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
          if (!t.side || t.side === "center") this.ctl.move(unit, t.zone);
          else { this.ctl.store.moveUnitToZoneEdge(unit, t.zone, t.side); this.ctl.reconcile(); }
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
