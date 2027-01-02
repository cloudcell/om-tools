/* zf-0057 — page_selections missing-dim verbatim-vs-merge parity check.
 * The bug: cell_range / grid_viewport_snapshot / cell_channel_values took
 * caller `page_selections` verbatim (`p.page_selections ?? pageSelMap`), so
 * an explicit-but-incomplete map like {} dropped the STORED selection and
 * resolved the page dim to its first item; the merge paths
 * (selection_stats, command cell_ref) correctly layered the param over the
 * stored map. Drives the real engineSession query handlers against a stub
 * OmEngine.rpc (msgpack in/out) and captures every evaluate_cells keys
 * array — the page-dim slot must resolve identically on all paths:
 *   stored p_y + {}            → p_y everywhere (was p_first pre-fix)
 *   stored p_y + {d_page:p_x}  → p_x everywhere (param still wins)
 *   no stored selection        → first item p_first (fallback intact)
 * Run: esbuild --bundle --platform=node + node (npm run test:pagesel).
 * OM_TS_RUNTIME_DIR selects the runtime checkout (default ../om-runtime-ts).
 */
// Bundled via esbuild --alias (npm run test:pagesel maps @om/engine-session +
// @om/msgpack → om-runtime-ts/src/*). The ambient decls keep `tsc --noEmit`
// green when the sibling checkout is absent (the bundled check then fails at
// esbuild, which is the honest signal — formatpipeline-check precedent).
declare module "@om/engine-session" {
  export interface EngineSession {
    query(queryId: string, params: any): Promise<any>;
    command(commandId: string, params: any): Promise<any>;
    zrpc(method: string, kwargs?: any, args?: any[] | null): Promise<any>;
    rpcResult(method: string, kwargs?: any, args?: any[] | null): Promise<any>;
  }
  export function createEngineSession(om: any, hooks: any): EngineSession;
}
declare module "@om/msgpack" {
  export function decode(buf: Uint8Array | ArrayBuffer, pos?: { i: number }): any;
  export function encodeBytes(v: any): Uint8Array;
  export function frame(payload: Uint8Array): Uint8Array;
}
import { createEngineSession } from "@om/engine-session";
import { decode, encodeBytes, frame } from "@om/msgpack";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const eq = (a: any, b: any, name: string) => ok(a === b, `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

// ── Fixture ─────────────────────────────────────────────────────────────
// Cube dims ["@","d_row","d_col","d_page"] → addr key "at|r|c|<page>" — the
// page item lands at slot PAGE_SLOT of every evaluate_cells key.
const CUBE_DIMS = ["@", "d_row", "d_col", "d_page"];
const PAGE_SLOT = CUBE_DIMS.indexOf("d_page");
const RK0 = ["r_a"], CK0 = ["c_a"];
const WS = {
  dimensions: {
    "@": { name: "@", items: [{ id: "at_value" }, { id: "at_fill" }] },
    d_row: { name: "Rows", items: [{ id: "r_a" }, { id: "r_b" }] },
    d_col: { name: "Cols", items: [{ id: "c_a" }, { id: "c_b" }] },
    d_page: { name: "Page", items: [{ id: "p_first" }, { id: "p_y" }] },
  },
  cubes: { cu1: { name: "Cube", dimension_ids: CUBE_DIMS, data: {} } },
  views: { v1: { name: "V1", cube_id: "cu1" } },
};
const VIEW = { view_id: "v1", cube_id: "cu1", row_dim_ids: ["d_row"], col_dim_ids: ["d_col"], page_dim_ids: ["d_page"] };
// The engine-side stored page selection — mutable so scenario B can clear it.
const storedPageSel: Record<string, string | null> = { d_page: "p_y" };

// ── Stub OmEngine: counting msgpack RPC ─────────────────────────────────
const evalCalls: string[][] = [];
const om = {
  rpc(reqBytes: Uint8Array): Uint8Array {
    const req = decode(reqBytes);
    const reply = (result: any) => frame(encodeBytes({ id: req.id, result }));
    switch (req.method) {
      case "get_workspace": return reply(WS);
      case "require_view": return reply(req.kwargs?.view_id === "v1" ? VIEW : null);
      case "page_selection": {
        const it = storedPageSel[req.kwargs?.dim_id];
        return reply(it != null ? { item_id: it } : null);
      }
      case "view_row_keys": return reply([RK0]);
      case "view_col_keys": return reply([CK0]);
      case "evaluate_cells": {
        const keys: string[] = req.args?.[1] ?? [];
        evalCalls.push(keys);
        return reply(keys.map(() => ({ value: 1, source: "rule" })));
      }
      default: return reply(null);
    }
  },
};

const session = createEngineSession(om, {
  saveWorkspace: async () => {},
  loadWorkspaceBytes: async () => new Uint8Array(),
  onEvent: () => {},
});

const lastKeys = (): string[] => { const k = evalCalls[evalCalls.length - 1] ?? []; evalCalls.length = 0; return k; };
const pageSlot = (k: string | undefined) => (k ?? "").split("|")[PAGE_SLOT];
const rangeParams = (sel: any) => ({ view_id: "v1", row_keys: [RK0], col_keys: [CK0], page_selections: sel });
const statsParams = (sel: any) => ({ view_id: "v1", mode: "cell", cell_keys: [[RK0, CK0]], page_selections: sel });

async function main() {
  // ── stored selection p_y ────────────────────────────────────────────────
  // 1. cell_range with page dim MISSING from page_selections — the stored
  //    selection must fill the gap (zf-0057: verbatim {} resolved p_first).
  await session.query("cell_range", rangeParams({}));
  const rangeMissing = lastKeys();
  eq(pageSlot(rangeMissing[0]), "p_y", "cell_range {} → stored page_selection p_y");

  // 2. selection_stats (the merge path) — identical keys to cell_range.
  await session.query("selection_stats", statsParams({}));
  const statsMissing = lastKeys();
  eq(pageSlot(statsMissing[0]), "p_y", "selection_stats {} → stored page_selection p_y");
  eq(JSON.stringify(rangeMissing), JSON.stringify(statsMissing),
    "cell_range vs selection_stats produce identical keys on {}");

  // 3. Explicit param still wins on both paths.
  await session.query("cell_range", rangeParams({ d_page: "p_x" }));
  const rangeExplicit = lastKeys();
  await session.query("selection_stats", statsParams({ d_page: "p_x" }));
  const statsExplicit = lastKeys();
  eq(pageSlot(rangeExplicit[0]), "p_x", "cell_range {d_page:p_x} → param wins");
  eq(pageSlot(statsExplicit[0]), "p_x", "selection_stats {d_page:p_x} → param wins");
  eq(JSON.stringify(rangeExplicit), JSON.stringify(statsExplicit),
    "cell_range vs selection_stats identical keys on explicit param");

  // 5. The other two verbatim sites get the same stored-merge treatment.
  await session.query("grid_viewport_snapshot", { ...rangeParams({}), channels: ["fill"] });
  eq(pageSlot(lastKeys()[0]), "p_y", "grid_viewport_snapshot {} → stored page_selection p_y");
  await session.query("cell_channel_values", { view_id: "v1", row_key: RK0, col_key: CK0, channels: ["fill"], page_selections: {} });
  eq(pageSlot(lastKeys()[0]), "p_y", "cell_channel_values {} → stored page_selection p_y");

  // ── no stored selection → first-item fallback intact ─────────────────
  storedPageSel.d_page = null;
  await session.query("cell_range", rangeParams({}));
  eq(pageSlot(lastKeys()[0]), "p_first", "cell_range: no stored → first-item fallback");
  await session.query("selection_stats", statsParams({}));
  eq(pageSlot(lastKeys()[0]), "p_first", "selection_stats: no stored → first-item fallback");
  await session.query("grid_viewport_snapshot", { ...rangeParams({}), channels: ["fill"] });
  eq(pageSlot(lastKeys()[0]), "p_first", "grid_viewport_snapshot: no stored → first-item fallback");
  await session.query("cell_channel_values", { view_id: "v1", row_key: RK0, col_key: CK0, channels: ["fill"], page_selections: {} });
  eq(pageSlot(lastKeys()[0]), "p_first", "cell_channel_values: no stored → first-item fallback");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
