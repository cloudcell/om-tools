import { el } from "../dom";

/** plan-39 E4 — hydration progress ("Pigment loader" chip).
 *
 *  The session drain pump emits `cells.hydrated` envelopes
 *  `{cube_id, cells_done, cells_total, cause}` per bounded slice. This
 *  module keeps the live per-cube remainder and renders it as a small
 *  chip on the pane edge — blue when the work traces to a user gesture,
 *  gray for a background storm. It is a status indicator, never a modal:
 *  edits, selection and scroll keep working while it shows.
 *
 *  Split into two halves so app.ts (event source) and multilevelGrid
 *  (renderer) never call into each other:
 *    - the bus: noteHydrate / hydrateProgressFor / onHydrateProgress
 *    - the chip: HydrateChip.sync(mount, progress) */

export interface HydrateProgress {
  /** Cells the engine has published so far. */
  done: number;
  /** Cells the storm will publish (0 when the envelope didn't carry it). */
  total: number;
  /** cause traced to a user gesture (blue) vs background drain (gray). */
  user: boolean;
}

const progress = new Map<string, HydrateProgress>();
const listeners = new Set<() => void>();
let emitQueued = false;

function emit() {
  // Event bursts arrive per bounded slice — coalesce to one notification.
  if (emitQueued) return;
  emitQueued = true;
  queueMicrotask(() => {
    emitQueued = false;
    for (const cb of listeners) cb();
  });
}

/** Record one `cells.hydrated` envelope. done >= total drops the entry
 *  (the storm drained — nothing left to show). */
export function noteHydrate(cubeId: string, done: number, total: number, user: boolean) {
  if (!cubeId) return;
  if (total > 0 && done >= total) progress.delete(cubeId);
  else progress.set(cubeId, { done, total, user });
  emit();
}

/** The cube's live progress, or null when it isn't hydrating. */
export function hydrateProgressFor(cubeId: string | undefined | null): HydrateProgress | null {
  return cubeId ? progress.get(cubeId) ?? null : null;
}

/** Pigment's own-edit axis: the drain attributes `cause` on the envelope —
 *  a user-launched burst (tx open / within ~2s of a user mutation) is blue;
 *  `prewarmViews` and other background drains are gray. */
export function hydrateCauseIsUser(cause: unknown): boolean {
  return typeof cause === "string" && /user|edit|mutat|tx|interactive/i.test(cause);
}

/** Subscribe to progress changes (returns unsubscribe). */
export function onHydrateProgress(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** The pane-edge chip element. `sync` diff-writes so event-rate updates
 *  cost one class/text/title change, not a node rebuild. */
export class HydrateChip {
  private node: HTMLElement | null = null;
  private sig = "";

  /** Show/update the chip inside `mount` (the pane-edge grid mount —
   *  bottom-left; the fill-error chip owns bottom-right), or hide it when
   *  `p` is null. */
  sync(mount: HTMLElement | null | undefined, p: HydrateProgress | null) {
    if (!mount || !p) {
      this.node?.remove();
      this.node = null;
      this.sig = "";
      return;
    }
    const remaining = p.total > 0 ? Math.max(0, p.total - p.done) : -1;
    const text = remaining >= 0 ? `hydrating ${remaining.toLocaleString()} cells` : "hydrating cells…";
    const cls = "grid-hydrate-chip" + (p.user ? " user" : "");
    const title = p.total > 0
      ? `${p.done.toLocaleString()} of ${p.total.toLocaleString()} cells computed — ${p.user ? "triggered by your edit" : "background hydration"}`
      : p.user ? "cells computing — triggered by your edit" : "cells computing in the background";
    const sig = `${cls}|${text}|${title}`;
    if (!this.node) {
      this.node = el("div", { class: cls, role: "status", title }, [text]) as HTMLElement;
      this.sig = sig;
    } else if (sig !== this.sig) {
      this.node.className = cls;
      this.node.textContent = text;
      this.node.title = title;
      this.sig = sig;
    }
    if (this.node.parentElement !== mount) mount.appendChild(this.node);
  }
}
