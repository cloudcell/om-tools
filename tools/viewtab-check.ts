/* reorderTab store-level check (plan-20261212-1258--02 view-tab-reorder).
 * Headless: `new Store(api)` calls applyMarkColors → document.documentElement
 * .style at construction, so a minimal document shim lands BEFORE the state
 * module is imported (dynamic import below). reorderTab exercises the pure
 * state layer — groups, mirrors, notify — no DOM.
 * Run: esbuild --bundle --platform=node + node (npm run test:viewtab).
 */

// Shim before ANY webview import evaluates.
(globalThis as any).document = {
  documentElement: { style: { setProperty() {}, removeProperty() {} } },
  dispatchEvent() { return true; },
};
(globalThis as any).window = (globalThis as any).window ?? {};

const { Store } = await import("../webview/state");
const { unitOfViews } = await import("../shared/messages");

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };

const mkApi = () => ({
  loadUiState: () => null,
  updateUiState: () => {},
  setSelection: () => {},
});

const tab = (viewId: string) => ({ viewId, viewName: `View ${viewId}` });
const mkStore = () => {
  const store = new Store(mkApi() as any);
  const loads: string[] = [];
  (store as any).loadView = async (id: string) => { loads.push(id); };
  let notifies = 0;
  store.subscribe(() => { notifies++; });
  const g0 = { id: "g0", tabs: [tab("v1"), tab("v2"), tab("v3")], activeTab: "v1", rulesOpen: true, rulesCollapsed: false };
  const g1 = { id: "g1", tabs: [tab("v4")], activeTab: "v4", rulesOpen: true, rulesCollapsed: false };
  store.state.viewGroups = [g0, g1];
  store.state.focusedGroup = "g0";
  store.state.views = ["v1", "v2", "v3", "v4"].map((id) => ({ id, name: `View ${id}` } as any));
  return { store, g0, g1, loads, notifies: () => notifies };
};

// ---- same-group reorder -------------------------------------------------
{
  const { store, g0 } = mkStore();
  store.reorderTab("v1", "g0", 3);            // drag v1 past v3's midpoint → to end
  ok(g0.tabs.map((t) => t.viewId).join() === "v2,v3,v1", "same-group: dragged to end");
  ok(g0.activeTab === "v1", "same-group: activeTab untouched (VSCode semantics)");
  ok(store.state.openTabs.map((t) => t.viewId).join() === "v2,v3,v1,v4", "openTabs mirror follows (B1)");
}
{
  const { store, g0, notifies } = mkStore();
  store.reorderTab("v1", "g0", 1);            // index 1 with from=0 → identity
  ok(g0.tabs.map((t) => t.viewId).join() === "v1,v2,v3", "identity drop: order unchanged");
  const n = notifies();
  store.reorderTab("v1", "g0", 0);            // index 0 → also own slot
  ok(notifies() === n, "identity drop: no spurious notify (N2)");
}
{
  const { store, g0 } = mkStore();
  store.reorderTab("v3", "g0", 0);            // drag v3 before v1's midpoint → index 0 → to front
  ok(g0.tabs.map((t) => t.viewId).join() === "v3,v1,v2", "same-group: dragged to front");
}
{
  const { store, g0 } = mkStore();
  store.reorderTab("v2", "g0", 3);            // from=1, index 3 → to = 2 → end
  ok(g0.tabs.map((t) => t.viewId).join() === "v1,v3,v2", "same-group: middle tab to end (index shift)");
}

// ---- cross-group positional merge ---------------------------------------
{
  const { store, g0, g1, loads } = mkStore();
  store.reorderTab("v1", "g1", 0);
  ok(g0.tabs.map((t) => t.viewId).join() === "v2,v3", "cross-group: source loses the tab");
  ok(g0.activeTab === "v2", "cross-group: source activeTab falls back");
  ok(g1.tabs.map((t) => t.viewId).join() === "v1,v4", "cross-group: inserted at index 0");
  ok(g1.activeTab === "v1", "cross-group: moved tab activates (moveTab parity)");
  ok(store.state.focusedGroup === "g1", "cross-group: focus follows the drop");
  ok(loads.includes("v1"), "cross-group: loadView called for moved tab");
}
{
  const { store, g1 } = mkStore();
  g1.selectedRuleId = "r_x"; g1.ruleMarkSource = "rule";
  store.reorderTab("v1", "g1", 1);            // g1's activeTab v4→v1 changes → selection dies
  ok(g1.activeTab === "v1", "cross-group: activation applies");
  ok(g1.selectedRuleId == null, "cross-group: target's stale rule selection cleared");
}
{
  const { store, g0 } = mkStore();
  g0.selectedRuleId = "r_y"; g0.ruleMarkSource = "rule";
  store.reorderTab("v1", "g0", 3);            // same-group reorder keeps selection
  ok(g0.selectedRuleId === "r_y", "same-group: rule selection survives");
}

// ---- emptied source group collapses -------------------------------------
{
  const { store, g0, g1 } = mkStore();
  store.state.focusedGroup = "g1";
  store.reorderTab("v4", "g0", 1);            // g1's only tab leaves → g1 dies
  ok(store.state.viewGroups.length === 1 && store.state.viewGroups[0].id === "g0", "emptied source group collapsed");
  ok(g0.tabs.map((t) => t.viewId).join() === "v1,v4,v2,v3" || g0.tabs.map((t) => t.viewId).join() === "v1,v2,v4,v3"
    || g0.tabs.map((t) => t.viewId).join() === "v4,v1,v2,v3", "cross-group insert at index");
  ok(store.state.focusedGroup === "g0", "focus lands on the live group");
}

// ---- guards ---------------------------------------------------------------
{
  const { store, notifies } = mkStore();
  const n = notifies();
  store.reorderTab("nope", "g0", 0);
  store.reorderTab("v1", "nope", 0);
  ok(notifies() === n, "unknown viewId/gid → silent return, no notify");
}

console.log(`${pass} passed${fail ? `, ${fail} FAILED` : ""}`);
process.exit(fail ? 1 : 0);
