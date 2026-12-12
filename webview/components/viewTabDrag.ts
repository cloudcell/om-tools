import { el } from "../dom";
import type { Store, AreaLeaf, AreaSide } from "../state";

const DRAG_SLOP = 4;
const SIDES: AreaSide[] = ["left", "right", "top", "bottom", "center"];

type DropTarget =
  | { kind: "reorder"; gid: string; index: number; caretX: number; stripRect: DOMRect }
  | { kind: "compass"; leaf: AreaLeaf; side: AreaSide };

interface StripCache { gid: string; el: HTMLElement; rect: DOMRect; tabs: { viewId: string; rect: DOMRect }[] }

/** Drag a view tab: over a tab strip the drop reorders (own strip) or inserts at
 *  the cursor position (another pane's strip); over a pane body the five-cell
 *  compass splits/merges as before (the S3 pane-split gesture). Escape cancels.
 *
 *  Strip hits resolve against getBoundingClientRect snapshots cached at drag
 *  start — never elementFromPoint: the .va-drop overlay (z-80) occludes the
 *  strip's centre band once it exists, and rect math is deterministic. The
 *  compass overlays are deferred until the cursor first leaves all strips so a
 *  pure reorder gesture never flashes split guides. The insertion caret is a
 *  body-fixed element (the .dock-ghost pattern): inside .tabbar it would need
 *  scrollLeft math and would paint UNDER the overlay's stacking context.
 *
 *  Same tracking discipline as DockDrag: window capture-phase move/up listeners
 *  (webviews can drop pointer capture), preventDefault only once the drag starts. */
export class ViewTabDrag {
  constructor(private store: Store) {}

  attach(tab: HTMLElement, viewId: string) {
    tab.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // A press on the × close affordance is a close gesture, not a drag —
      // parity with DockDrag.attachHandle's interactive-child guard.
      if ((e.target as HTMLElement).closest(".tab-close")) return;
      const start = { x: e.clientX, y: e.clientY };
      let dragging = false;
      let ghost: HTMLElement | null = null;
      let caret: HTMLElement | null = null;
      let overlays: HTMLElement[] = [];
      let strips: StripCache[] = [];
      let target: DropTarget | null = null;
      const name = (tab.textContent || "").replace(/×/g, "").trim() || "View";

      const cacheStrips = () => {
        strips = [...document.querySelectorAll<HTMLElement>(".tabbar[data-gid]")]
          .filter((s) => s.offsetParent !== null)
          .map((s) => ({
            gid: s.dataset.gid!,
            el: s,
            rect: s.getBoundingClientRect(),
            tabs: [...s.querySelectorAll<HTMLElement>(".tab[data-view-id]")]
              .map((t) => ({ viewId: t.dataset.viewId!, rect: t.getBoundingClientRect() })),
          }))
          .filter((s) => s.rect.width > 0);
      };

      const ensureOverlays = () => {
        if (overlays.length) return;
        for (const pane of document.querySelectorAll<HTMLElement>(".va-group")) {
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
      };

      const begin = () => {
        dragging = true;
        ghost = el("div", { class: "dock-ghost" }, [name]);
        document.body.appendChild(ghost);
        caret = el("div", { class: "tab-insert", style: "display:none" });
        document.body.appendChild(caret);
        tab.classList.add("drag-source");
        cacheStrips();
        document.body.classList.add("dock-dragging");
        try { tab.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
      };

      /** Strip hit → insertion index (count of tab midpoints left of the
       *  cursor); caret x snaps to the gap centre. */
      const stripHit = (ev: PointerEvent): { strip: StripCache; index: number; caretX: number } | null => {
        for (const s of strips) {
          const r = s.rect;
          if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) continue;
          let index = 0;
          for (const t of s.tabs) if (t.rect.left + t.rect.width / 2 < ev.clientX) index++;
          // Gap between adjacent tabs (flex gap, default 14px) — the tail
          // caret sits a half-gap after the LAST tab, not mid-strip.
          const gap = s.tabs.length > 1 ? s.tabs[1].rect.left - s.tabs[0].rect.right : 14;
          const caretX = index === 0
            ? (s.tabs.length ? (r.left + s.tabs[0].rect.left) / 2 : r.left)
            : index >= s.tabs.length
              ? s.tabs[s.tabs.length - 1].rect.right + gap / 2
              : (s.tabs[index - 1].rect.right + s.tabs[index].rect.left) / 2;
          return { strip: s, index, caretX };
        }
        return null;
      };

      const compassHit = (ev: PointerEvent): { leaf: AreaLeaf; side: AreaSide } | null => {
        const t = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        const cell = t?.closest(".va-target") as HTMLElement | null;
        return cell ? { leaf: { kind: "pane", tid: cell.dataset.tid! }, side: cell.dataset.side as AreaSide } : null;
      };

      const paintTarget = () => {
        for (const ov of overlays) {
          ov.querySelectorAll<HTMLElement>(".va-target").forEach((c) => {
            c.classList.toggle("hover",
              !!target && target.kind === "compass" && c.dataset.tid === target.leaf.tid && c.dataset.side === target.side);
          });
        }
        if (caret) {
          if (target?.kind === "reorder") {
            caret.style.display = "block";
            caret.style.left = `${target.caretX}px`;
            caret.style.top = `${target.stripRect.top}px`;
            caret.style.height = `${target.stripRect.height}px`;
          } else caret.style.display = "none";
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= DRAG_SLOP) begin();
        if (!dragging || !ghost) return;
        ev.preventDefault();
        ghost.style.left = `${ev.clientX + 12}px`;
        ghost.style.top = `${ev.clientY + 12}px`;
        // A mid-drag refresh rebuilds the grid DOM — re-cache whenever a cached
        // strip element has detached (every trip, not once per drag).
        if (strips.some((s) => !document.contains(s.el))) cacheStrips();
        const sh = stripHit(ev);
        if (sh) {
          target = { kind: "reorder", gid: sh.strip.gid, index: sh.index, caretX: sh.caretX, stripRect: sh.strip.rect };
        } else {
          ensureOverlays();
          const ch = compassHit(ev);
          target = ch ? { kind: "compass", leaf: ch.leaf, side: ch.side } : null;
        }
        paintTarget();
      };

      const finish = (drop: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onEsc, true);
        ghost?.remove();
        caret?.remove();
        tab.classList.remove("drag-source");
        for (const ov of overlays) ov.remove();
        overlays = [];
        strips = [];
        document.body.classList.remove("dock-dragging");
        const t = target;
        target = null;
        if (drop && dragging) {
          const swallow = (ev: MouseEvent) => {
            ev.stopPropagation();
            ev.preventDefault();
            window.removeEventListener("click", swallow, true);
          };
          window.addEventListener("click", swallow, true);
        }
        if (!drop || !dragging || !t) return;
        if (t.kind === "reorder") this.store.reorderTab(viewId, t.gid, t.index);
        else this.store.moveTab(viewId, t.leaf, t.side);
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
