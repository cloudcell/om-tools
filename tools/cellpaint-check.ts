/* plan-28 S5 — headless Store check of the incremental-cell-repaint
 * notify-path semantics (bandcache-check precedent):
 *
 *   pendingHeavy merge matrix (suspendNotify/notify/resumeNotify):
 *     while notifyDepth>0 a non-soft reason is held as pendingHeavy;
 *     a second held reason that DIFFERS escalates to generic
 *     (reason undefined). Soft reasons "selection"/"focus"/"stats"
 *     pass through the hold immediately without touching pendingHeavy.
 *       {undefined,"cells"}            → one generic emit
 *       {"cells",undefined}            → one generic emit
 *       {"problems","cells"}           → one generic emit
 *       {"cells","problems","cells"}   → one generic emit (any mismatch)
 *       {"cells","cells"}              → one "cells"
 *       {undefined,undefined}          → one generic
 *       {"selection","cells"}          → "selection" DURING the hold,
 *                                        "cells" on resume
 *       {"focus","stats"}              → both pass through, resume emits none
 *       {"cells"} alone                → one "cells" on resume
 *
 *   refreshUndoState no-change guard:
 *     identical {can_undo,can_redo,undo_description,redo_description}
 *     twice → the second call emits ZERO notifies.
 *
 *   backward compat:
 *     a subscriber that ignores notifyReason still fires on
 *     notify("cells").
 *
 * DOM shims land before `new Store` (state.ts touches DOM only in dialogs +
 * applyMarkColors — bandcache-check precedent).
 * Run: esbuild --bundle --platform=node + node (npm run test:cellpaint).
 */
import { Store } from "../webview/state";

(globalThis as any).document ??= {
  documentElement: { style: { setProperty() {}, removeProperty() {} } },
  body: { appendChild() {}, removeChild() {} },
  dispatchEvent() { return true; },
  createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
};
(globalThis as any).window ??= {};
(globalThis as any).CustomEvent ??= class CustomEvent { constructor(public type: string, public init?: any) {} };

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };

let undoPayload: any = { can_undo: true, can_redo: true, undo_description: "u", redo_description: "r" };
const api: any = {
  loadUiState: () => null,
  updateUiState: () => {},
  undoState: async () => undoPayload,
};

const store = new Store(api);
const emitted: (string | null)[] = [];
store.subscribe(() => emitted.push(store.notifyReason));

/** Run a notify sequence under one suspend/resume; returns the reasons the
 *  spy observed DURING the hold and in TOTAL after resume. null = generic. */
const runSeq = (reasons: (string | undefined)[]) => {
  emitted.length = 0;
  store.suspendNotify();
  for (const r of reasons) store.notify(r);
  const during = emitted.slice();
  store.resumeNotify();
  return { during, after: emitted.slice() };
};
const same = (a: (string | null)[], b: (string | null)[]) => a.length === b.length && a.every((v, i) => v === b[i]);

async function main() {
  // ── pendingHeavy merge matrix ─────────────────────────────────────────
  const cases: { seq: (string | undefined)[]; during: (string | null)[]; after: (string | null)[]; name: string }[] = [
    { seq: [undefined, "cells"],           during: [],                    after: [null],               name: "{∅,cells} → one generic" },
    { seq: ["cells", undefined],           during: [],                    after: [null],               name: "{cells,∅} → one generic" },
    { seq: ["problems", "cells"],          during: [],                    after: [null],               name: "{problems,cells} → one generic" },
    { seq: ["cells", "problems", "cells"], during: [],                    after: [null],               name: "{cells,problems,cells} → one generic (any mismatch escalates)" },
    { seq: ["cells", "cells"],             during: [],                    after: ["cells"],            name: "{cells,cells} → one cells" },
    { seq: [undefined, undefined],         during: [],                    after: [null],               name: "{∅,∅} → one generic" },
    { seq: ["selection", "cells"],         during: ["selection"],         after: ["selection", "cells"], name: "{selection,cells} → selection during hold, cells on resume" },
    { seq: ["focus", "stats"],             during: ["focus", "stats"],    after: ["focus", "stats"],   name: "{focus,stats} → both pass through, resume emits none" },
    { seq: ["cells"],                      during: [],                    after: ["cells"],            name: "{cells} alone → one cells on resume" },
  ];
  for (const c of cases) {
    const r = runSeq(c.seq);
    ok(same(r.during, c.during) && same(r.after, c.after),
      `${c.name} [during ${JSON.stringify(r.during)}, after ${JSON.stringify(r.after)}]`);
  }

  // ── refreshUndoState no-change guard ──────────────────────────────────
  emitted.length = 0;
  await store.refreshUndoState();
  ok(emitted.length === 1, "refreshUndoState: first call notifies");
  await store.refreshUndoState();
  ok(emitted.length === 1, "refreshUndoState: identical payload → ZERO notifies");
  undoPayload = { can_undo: false, can_redo: true, undo_description: "u2", redo_description: "r" };
  await store.refreshUndoState();
  ok(emitted.length === 2, "refreshUndoState: changed payload notifies again");
  await store.refreshUndoState();
  ok(emitted.length === 2, "refreshUndoState: re-identical payload → ZERO notifies again");

  // ── backward compat: reason-ignoring subscriber still fires ───────────
  let plain = 0;
  const unsub = store.subscribe(() => { plain++; });
  store.notify("cells");
  ok(plain === 1, "compat: notifyReason-ignoring subscriber fires on notify(\"cells\")");
  store.notify();
  ok(plain === 2, "compat: reason-ignoring subscriber fires on generic notify()");
  unsub();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
