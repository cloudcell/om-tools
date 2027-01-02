import { Transport } from "./transport";
import { timed } from "./rpcStats";
import type { FsListResult, PickFileParams, UiState, OpenWriteParams, OpenWriteResult, CloseWriteResult } from "../shared/messages";

/** Typed OM Core API client. Wraps the query/command vocabulary exposed by the
 *  om-core runtime (see lib_command/core/query_service.py + bootstrap.py).
 *  All methods return plain JSON data (DTOs) — never engine objects. */

export interface DimSummary { id: string; name: string; items: number; item_list?: { id: string; name: string }[] }
export interface CubeSummary { id: string; name: string; dimensions: number }
export interface ViewSummary { id: string; name: string; cube_id?: string }
export interface DimDetail { id: string; name: string; items: { id: string; name: string }[]; outline?: any[] }
export interface ViewDetail {
  id: string; name: string; cube_id: string;
  row_dim_ids: string[]; col_dim_ids: string[]; page_dim_ids: string[];
  layout: { rows: string[]; cols: string[]; page: string[] };
  /** Saved column/row-header widths, string keys (engine-emitted, like the Qt GUI). */
  col_widths?: Record<string, number>; row_header_widths?: Record<string, number>;
}
/** Dead-component attribution on an error cell (error-source MVP). All
 *  fields optional — bare `#REF!` errors carry none, engines without the
 *  feature omit the map entirely. */
export interface ErrorSource {
  kind?: string;                    // "dead_ref"
  component_kind?: string;          // "cube" | "dimension" | "item"
  component_name?: string;          // items qualified "Dim.Item"
  ref_text?: string;
  rule_id?: string;                 // rule containing the dead ref
  detail?: string;                  // tombstone cause, e.g. "item deleted"
  marker_slot?: string;             // which slot held the "#REF!" marker
  ref_pos?: number;                 // byte offset of ref's first token
  marker_pos?: number;              // byte offset of the "#REF!" marker
  span?: [number, number];          // UTF-8 byte span of the ref literal
  tombstone_id?: string;
}
export interface CellExplain { source: string; rule_body: string | null; error: string | null; depends: any;
  /** The rule that produced this cell (engine-reported; optional forever —
   *  engines that never emit it work via the client-side mask classifier). */
  rule_id?: string | null;
  /** Dead-ref provenance — origin of the error's root cause. */
  error_source?: ErrorSource | null }
export interface CellDTO {
  view_id: string; cube_id: string;
  row_key: string[]; col_key: string[]; addr: string[];
  value: any; display_value: string; kind: string; explain: CellExplain;
  /** `@`-channel paints from `grid_viewport_snapshot` (channels.fill / .font_color). */
  fill?: string | null; font_color?: string | null;
  /** `@`-channel format masks applied to display_value (om-core format_cell_value). */
  format_number?: string | null; format_text?: string | null;
  format_null?: string | null; format_error?: string | null;
  /** plan-25 D4: interned-format id (u16) into the workspace FormatTable —
   *  replaces the six per-cell string fields when the fmtrec pipeline merges
   *  the cell's channels. 0 = default record. */
  xfId?: number;
  /** plan-34 D: the cell came from `view_pane_snapshot` (persisted last-known
   *  values), not a live eval — paints the subtle "refreshing" tint until the
   *  real pane/band overwrites the slot in place. */
  provisional?: boolean;
}
export interface CellRangeDTO {
  view_id: string; cube_id: string;
  row_start: number; col_start: number; row_end: number; col_end: number;
  cells: CellDTO[]; row_keys: string[][]; col_keys: string[][];
  /** plan-22 F1: present only when the request carried `channels` and the
   *  session backend packs them — sparse `{ch: {viewportCellKey: value}}`
   *  (non-null entries only). ABSENT (not null/empty) on backends that
   *  ignore the param — loadView reads that as packing=false. */
  channels?: Record<string, Record<string, any>>;
  /** plan-25 D4 piece 2: the packed alternative to `channels` — emitted
   *  only when the request carried `channels_rle: true` and the backend
   *  understands it; never alongside `channels`. Per channel
   *  `{palette: [distinct raw values], runs: [[palIdx | -1, runLen], ...]}`
   *  over contiguous row-major band order (index = r*colKeys.length + c;
   *  palIdx -1 = the cells the fat map would omit). */
  channels_rle?: Record<string, { palette: any[]; runs: [number, number][] }>;
  /** plan-25 D4 piece 3: live workspace publication counter — the
   *  revision-keyed resolution cache's invalidation tag. null/absent =
   *  the engine doesn't track revisions → caches always miss. */
  eval_workspace_revision?: number | null;
}
export interface RuleDTO {
  id: string; cube_id: string; expression: string;
  targets: any[]; addr_mask: any[]; specificity?: number; is_anchored?: boolean;
}
export interface WorkspaceRules { type: string; rules: RuleDTO[]; rule_order?: string[]; cube_ids?: string[] }
export interface WorkspaceSummary {
  saved_default_view_id?: string | null;
  view_ids?: string[]; cube_ids?: string[]; dimension_ids?: string[];
  /** plan-25 D4 piece 3: live workspace publication counter (null/absent
   *  on engines without revision tracking → resolution caches always miss). */
  eval_workspace_revision?: number | null;
  /** plan-26 S2: monotonic save epoch — bumped on every mutation/undo/redo/
   *  load, never reset in-process (unlike eval_workspace_revision, which is
   *  non-monotonic across undo). Absent on engines predating it: the no-op
   *  save gate and the epoch-driven dirty ● stay disabled. */
  workspace_epoch?: number | null;
}
export interface SelectionStats { sum?: number; avg?: number; count?: number; [k: string]: any }

export class OmApi {
  constructor(private t: Transport) {
    // Time every request once at the transport boundary — q.<query_id>,
    // c.<command_id>, host.<method> — into the rpcStats registry
    // (Performance Watch panel, window.__omPerf, console slow-call log).
    const raw = t.request.bind(t);
    t.request = (method: string, params?: Record<string, any>) =>
      timed(this.rpcLabel(method, params), raw(method, params));
  }

  private rpcLabel(method: string, params?: Record<string, any>): string {
    if (method === "query") return `q.${params?.query_id ?? "?"}`;
    if (method === "command") return `c.${params?.command_id ?? "?"}`;
    return `host.${method}`;
  }

  ping() { return this.t.request("ping"); }
  reconnect() { return this.t.request("reconnect"); }
  startRuntime() { return this.t.request("startRuntime"); }
  stopRuntime() { return this.t.request("stopRuntime"); }
  /** Native Open/Save dialog in the host (VS Code only, see AppConfig.nativeFileDialogs). */
  pickFile(params: PickFileParams): Promise<{ path: string | null }> { return this.t.request("pickFile", params as any); }
  /** Directory listing for the server-side file browser (bridge only, see AppConfig.serverFileBrowse). */
  fsList(dir: string): Promise<FsListResult> { return this.t.request("fsList", { dir }); }
  /** Editor tab title in VS Code (`panel.title`); a no-op in the bridge, where `document.title` is the tab title. */
  setTitle(title: string) { return this.t.request("setTitle", { title }); }
  /** Saved panel sizes etc. (T-045): synchronous, null when nothing is saved. */
  loadUiState(): UiState | null { return this.t.loadUiState(); }
  saveUiState(state: UiState): void { this.t.saveUiState(state); }
  /** Saves only the given fields and keeps the rest (layout and theme are written by different code and
   *  must not wipe each other: `saveUiState` replaces the whole state). */
  updateUiState(patch: Partial<UiState>): void { this.t.saveUiState({ ...(this.t.loadUiState() || {}), ...patch }); }
  /** Ask the host to open the fixed feedback destination (GitHub Discussions → Ideas).
   *  The request carries no URL — the host owns it. Used only when the transport
   *  cannot open links natively (`supportsNativeExternalLinks === false`); in a
   *  real browser the feedback control is a plain anchor instead. */
  openFeedback() { return this.t.request("openFeedback"); }
  openPrivacySettings() { return this.t.request("openPrivacySettings"); }
  openExternal(url: string) { return this.t.request("openExternal", { url }); }
  /** Host reads a picked/given text file (webview cannot touch the filesystem). */
  readTextFile(path: string): Promise<{ text: string | null }> { return this.t.request("readTextFile", { path }); }
  /** Host shows a save dialog, writes `text`, returns the chosen path (or download flag). */
  saveTextFile(suggestedName: string, text: string, filters?: Record<string, string[]>): Promise<{ path: string | null; downloaded?: boolean }> {
    return this.t.request("saveTextFile", { suggestedName, text, filters });
  }
  /** Host assembles the diagnostics report text (scrubbed); the webview sends
   *  its own build string — the host cannot know the vendored bundle version. */
  getDiagnosticsReport(guiVersion: string): Promise<{ text: string; suggestedName: string }> {
    return this.t.request("getDiagnosticsReport", { gui_version: guiVersion });
  }
  /** Same save flow for binary payloads (.omz bundles) — bytes travel base64. */
  saveBinaryFile(suggestedName: string, bytes: Uint8Array): Promise<{ path: string | null; downloaded?: boolean }> {
    return this.t.request("saveTextFile", { suggestedName, bytesB64: b64Encode(bytes) });
  }

  // ---- chunked writes (plan-26 S1/S5) ----

  /** Chunked-write capability — probed on the first streamed save: a host
   *  that predates the protocol answers `openWrite` with "unknown method"
   *  and the session permanently takes the one-shot save path. null =
   *  unprobed. */
  private chunkedWrite: boolean | null = null;
  get supportsChunkedWrite(): boolean | null { return this.chunkedWrite; }

  /** plan-26 S1: model bytes in bounded slices + the `workspace_epoch`
   *  captured atomically with the serialize (worker-side encode — the model
   *  never becomes one giant string on this thread). null reply on engines
   *  without the variant — callers fall back to `serializeWorkspace`.
   *  Slices cross the transport base64 (the seam is JSON); decoded here. */
  serializeWorkspaceSlices(includeDerived = true): Promise<{ slices: Uint8Array[]; epoch: number | null; chunk_refs?: any } | null> {
    return this.t.request("query", { query_id: "serialize_workspace_slices", params: includeDerived ? {} : { include_derived: false } })
      .then((res: any) => {
        if (!res || !Array.isArray(res.slices)) return null;
        const slices: Uint8Array[] = [];
        for (const s of res.slices) { const b = chunkBytes(s); if (b.length) slices.push(b); }
        return {
          slices,
          epoch: typeof res.epoch === "number" && Number.isFinite(res.epoch) ? res.epoch : null,
          chunk_refs: res.chunk_refs,
        };
      })
      .catch(() => null);
  }

  /** plan-26 S2: the engine's monotonic save epoch (u64). null on engines
   *  without the field — the no-op save gate and the epoch-driven dirty ●
   *  stay disabled, never gate against an absent counter. */
  async workspaceEpoch(): Promise<number | null> {
    const r = await this.t.request("query", { query_id: "workspace_epoch" }).catch(() => null);
    const e = typeof r === "number" ? r : r?.workspace_epoch;
    return typeof e === "number" && Number.isFinite(e) ? e : null;
  }

  /** Stream `chunks` to a host-chosen file: openWrite → writeChunk* →
   *  closeWrite (the host commits temp+fsync+rename, so a crash mid-stream
   *  can never leave a truncated target). `chunks` is a FACTORY — the
   *  retained-handle re-pick retry re-iterates the source, which a consumed
   *  generator cannot. `{path:null}` = the user cancelled the picker. */
  async saveBinaryFileStream(suggestedName: string, chunks: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array>, opts?: { filters?: Record<string, string[]>; saveKey?: string; repick?: boolean }): Promise<{ path: string | null; downloaded?: boolean } | null> {
    return this.streamSave(suggestedName, chunks, { binary: true, filters: opts?.filters, saveKey: opts?.saveKey, repick: opts?.repick },
      async () => this.saveBinaryFile(suggestedName, await concatChunks(chunks())));
  }

  /** Same streamed flow for text payloads — encoded once, chunked on write. */
  async saveTextFileStream(suggestedName: string, text: string, opts?: { filters?: Record<string, string[]>; saveKey?: string; repick?: boolean }): Promise<{ path: string | null; downloaded?: boolean } | null> {
    return this.streamSave(suggestedName, () => [new TextEncoder().encode(text)], { binary: false, filters: opts?.filters, saveKey: opts?.saveKey, repick: opts?.repick },
      () => this.saveTextFile(suggestedName, text, opts?.filters));
  }

  /** Chunked save with capability probing + one retained-handle re-pick.
   *  The fallback runs when the host proves it lacks the protocol. */
  private async streamSave(suggestedName: string, chunks: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    opts: { binary: boolean; filters?: Record<string, string[]>; saveKey?: string; repick?: boolean },
    fallback: () => Promise<{ path: string | null; downloaded?: boolean }>): Promise<{ path: string | null; downloaded?: boolean } | null> {
    if (this.chunkedWrite === false) return fallback();
    let repick = opts.repick === true;
    for (;;) {
      try {
        const res = await this.streamWrite({ suggestedName, binary: opts.binary, filters: opts.filters, saveKey: opts.saveKey, repick }, chunks);
        this.chunkedWrite = true;
        return res;
      } catch (e: any) {
        if (isUnsupportedMethod(e)) { this.chunkedWrite = false; return fallback(); }
        // A retained destination that fails mid-write may have moved —
        // clear nothing client-side (the host drops the key); retry once
        // with repick so the user chooses again instead of losing the save.
        if (opts.saveKey && !repick) { repick = true; continue; }
        throw e;
      }
    }
  }

  private async streamWrite(p: OpenWriteParams, chunks: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<{ path: string | null }> {
    const opened: OpenWriteResult = await this.t.request("openWrite", p as any);
    if (!opened || opened.writeId == null) return { path: null };
    const writeId = opened.writeId;
    try {
      // Coalesce the zip generator's small pieces (~header-sized) into
      // bounded write RPCs — one message per yielded slice would be thousands.
      let n = 0;
      const parts: Uint8Array[] = [];
      const flush = async () => {
        if (!n) return;
        await this.t.request("writeChunk", { writeId, chunk: b64Encode(concatAll(parts)) });
        parts.length = 0; n = 0;
      };
      for await (const c of asAsyncChunks(chunks())) {
        if (!c.length) continue;
        parts.push(c); n += c.length;
        if (n >= WRITE_CHUNK_BYTES) await flush();
      }
      await flush();
      const closed: CloseWriteResult = await this.t.request("closeWrite", { writeId });
      return { path: closed?.path ?? opened.path };
    } catch (e) {
      await this.t.request("abortWrite", { writeId }).catch(() => {});
      throw e;
    }
  }
  /** True in a real browser tab (native anchor navigation works); false in the VS Code webview. */
  get supportsNativeExternalLinks(): boolean { return this.t.supportsNativeExternalLinks; }

  // ---- queries ----
  workspaceSummary(): Promise<WorkspaceSummary> { return this.t.request("query", { query_id: "workspace_summary" }); }
  dimensionList(): Promise<{ dimensions: DimSummary[] }> { return this.t.request("query", { query_id: "dimension_list" }); }
  cubeList(): Promise<{ cubes: CubeSummary[] }> { return this.t.request("query", { query_id: "cube_list" }); }
  viewList(): Promise<{ views: ViewSummary[] }> { return this.t.request("query", { query_id: "view_list" }); }
  dimensionDetail(dimId: string): Promise<DimDetail> { return this.t.request("query", { query_id: "dimension_detail", params: { dim_id: dimId } }); }
  cubeDetail(cubeId: string): Promise<any> { return this.t.request("query", { query_id: "cube_detail", params: { cube_id: cubeId } }); }
  /** `quiet` keeps the backend's require_view off the loading bus (plan-22
   *  F2); ignored by engines that don't know the param (kwargs.get). */
  viewDetail(viewId: string, quiet = false): Promise<ViewDetail> { return this.t.request("query", { query_id: "view_detail", params: { view_id: viewId, quiet } }); }
  /** plan-39 E9.2: optional [lo,hi) leaf range — ranged engines answer
   *  `{keys: <slice>, total}` (the client never materializes the product);
   *  older engines ignore the params and answer the full list. */
  viewRowKeys(viewId: string, lo?: number, hi?: number): Promise<{ keys: string[][]; total?: number }> {
    const params: Record<string, unknown> = { view_id: viewId };
    if (lo !== undefined) params.lo = lo;
    if (hi !== undefined) params.hi = hi;
    return this.t.request("query", { query_id: "view_row_keys", params });
  }
  viewColKeys(viewId: string, lo?: number, hi?: number): Promise<{ keys: string[][]; total?: number }> {
    const params: Record<string, unknown> = { view_id: viewId };
    if (lo !== undefined) params.lo = lo;
    if (hi !== undefined) params.hi = hi;
    return this.t.request("query", { query_id: "view_col_keys", params });
  }
  viewRowHeader(viewId: string, section: number): Promise<{ header: string }> { return this.t.request("query", { query_id: "view_row_header", params: { view_id: viewId, section } }); }
  viewColHeader(viewId: string, section: number): Promise<{ header: string }> { return this.t.request("query", { query_id: "view_col_header", params: { view_id: viewId, section } }); }
  // Batched whole-axis variants — session layer resolves names client-side,
  // one keys RPC instead of one per section. Old engines throw → callers
  // fall back to the per-section queries.
  // plan-34 B1 (F10): optional row_lo/row_hi / col_lo/col_hi bound the reply
  // to a key-space range (default full axis — backward compatible); engines
  // that predate the params ignore them and answer full-length, which
  // callers detect by reply length and index by global position.
  viewRowHeaders(viewId: string, rowLo?: number, rowHi?: number): Promise<{ headers: string[] }> {
    return this.t.request("query", { query_id: "view_row_headers", params: { view_id: viewId, ...(rowLo != null ? { row_lo: rowLo } : {}), ...(rowHi != null ? { row_hi: rowHi } : {}) } });
  }
  viewColHeaders(viewId: string, colLo?: number, colHi?: number): Promise<{ headers: string[] }> {
    return this.t.request("query", { query_id: "view_col_headers", params: { view_id: viewId, ...(colLo != null ? { col_lo: colLo } : {}), ...(colHi != null ? { col_hi: colHi } : {}) } });
  }
  /** plan-22 F1/F2 options: `channels` asks the session backend to pack each
   *  @-channel probe into the same evaluate_cells (reply gains `channels`);
   *  `quiet` keeps the call off the loading bus; `view_detail`/
   *  `page_selections` are the caller-resolved metadata so the backend skips
   *  its own require_view/page_selection fetches. All ignored by runtimes
   *  that predate them (the reply then just lacks `channels`).
   *  plan-25 D4 piece 2: `channels_rle` (with `channels`) asks for the
   *  packed {palette,runs} encoding — reply gains `channels_rle` INSTEAD of
   *  `channels`; backends that ignore it keep emitting `channels`. */
  cellRange(viewId: string, rowKeys: string[][], colKeys: string[][],
    opts?: { channels?: string[] | null; channels_rle?: boolean; quiet?: boolean; view_detail?: ViewDetail; page_selections?: Record<string, string> }): Promise<CellRangeDTO> {
    return this.t.request("query", { query_id: "cell_range", params: { view_id: viewId, row_keys: rowKeys, col_keys: colKeys, ...(opts ?? {}) } });
  }
  /** plan-34 D warm-pane front: the view's PERSISTED last-known cells over a
   *  key-space rect ([row_lo,row_hi) × [col_lo,col_hi)) — a stored read, never
   *  an eval, so it answers well ahead of the pane's first evaluate_cells.
   *  Reply is cell_range-shaped ({rk, ck, cells}, row-major) covering the
   *  clamped range. null on engines without the query (they throw — the
   *  front is a pure no-op) or an empty/unrecognized payload. */
  viewPaneSnapshot(viewId: string, rowLo: number, rowHi: number, colLo: number, colHi: number,
    opts?: { view_detail?: ViewDetail; page_selections?: Record<string, string> }): Promise<{ rk: string[][]; ck: string[][]; cells: CellDTO[] } | null> {
    // view_detail/page_selections ride along so the backend builds DTOs with
    // ZERO extra engine RPCs — without them its view_detail fetch queues
    // behind the pane eval on the serial FIFO and the front lands late.
    return this.t.request("query", { query_id: "view_pane_snapshot", params: { view_id: viewId, row_lo: rowLo, row_hi: rowHi, col_lo: colLo, col_hi: colHi, ...(opts ?? {}) } })
      .then((r: any) => (r && Array.isArray(r.rk) && Array.isArray(r.ck) && Array.isArray(r.cells) && r.cells.length ? r : null))
      .catch(() => null);
  }
  cellDetail(viewId: string, rowKey: string[], colKey: string[]): Promise<CellDTO> {
    return this.t.request("query", { query_id: "cell_detail", params: { view_id: viewId, row_key: rowKey, col_key: colKey } });
  }
  /** Engine-computed coverage statuses for one rule over a rect — webview
   *  vocabulary `view_rule_coverage`, routed by the session layer to the zig
   *  `rule_coverage` RPC. statuses[i] indexes exactly like cells[i] (row-major
   *  over rowKeys × colKeys). Old engines error → caller falls back to the
   *  client-side classifier (ruleMarks.ts). */
  ruleCoverage(viewId: string, ruleId: string, rowKeys: string[][], colKeys: string[][]): Promise<{ statuses: string[] }> {
    return this.t.request("query", { query_id: "view_rule_coverage", params: { view_id: viewId, rule_id: ruleId, row_keys: rowKeys, col_keys: colKeys } });
  }
  workspaceRules(): Promise<WorkspaceRules> { return this.t.request("query", { query_id: "workspace_rules" }); }
  cubeRuleCounts(cubeId: string): Promise<{ cell_rules: number; rules: number }> { return this.t.request("query", { query_id: "cube_rule_counts", params: { cube_id: cubeId } }); }
  selectionStats(params: any = {}): Promise<SelectionStats> { return this.t.request("query", { query_id: "selection_stats", params }); }
  outlineTree(dimId: string): Promise<any> { return this.t.request("query", { query_id: "outline_tree", params: { dim_id: dimId } }); }
  timelineSnapshots(): Promise<any> { return this.t.request("query", { query_id: "timeline_snapshots" }); }

  // ---- commands ----
  createDimension(name: string, dimType = "set") { return this.t.request("command", { command_id: "create_dimension", params: { name, dim_type: dimType } }); }
  createDimensionItem(dimId: string, name: string, position: "append" | "prepend" = "append") { return this.t.request("command", { command_id: "create_dimension_item", params: { dim_id: dimId, name, position } }); }
  /** Qt Delete Dimension warning: hard-number cells and rules that go with the dimension. */
  dimensionDeletionImpact(dimId: string, itemIds: string[]): Promise<{ total_data_cells: number; anchored_rules: number; rules: number }> { return this.t.request("query", { query_id: "dimension_deletion_impact", params: { dim_id: dimId, item_ids: itemIds } }); }
  /** Qt Delete-Items warning: per-cube cell/rule impact of removing items from one dimension. */
  dimensionItemDeletionImpact(dimId: string, itemIds: string[]): Promise<{ dim_id: string; dim_name: string; item_ids: string[]; item_names: string[]; cube_count: number; total_data_cell_count: number; impacted_cubes: { cube_id: string; cube_name: string; data_cell_count: number }[]; affected_anchored_rules: number; affected_rules: number; total_affected_rules: number;
    /** Rules that break — mask AND RHS references (engines without the RHS
     *  scan report mask-only). Capped detail list for the references view. */
    affected_rule_details?: { rule_id: string; expression: string; via?: string }[];
    rule_details_truncated?: boolean }> { return this.t.request("query", { query_id: "dimension_item_deletion_impact", params: { dim_id: dimId, item_ids: itemIds } }); }
  createCube(name: string, dimensionIds: string[]) { return this.t.request("command", { command_id: "create_cube", params: { name, dimension_ids: dimensionIds } }); }
  createView(name: string, cubeId: string, rowDims: string[], colDims: string[], pageDims?: string[]) {
    const params: Record<string, any> = { name, cube_id: cubeId, row_dims: rowDims, col_dims: colDims };
    if (pageDims) params.page_dim_ids = pageDims;
    return this.t.request("command", { command_id: "create_view", params });
  }
  setCellHardvalueByAddr(cubeId: string, addr: string[], value: any) { return this.t.request("command", { command_id: "set_cell_hardvalue_by_addr", params: { cube_id: cubeId, addr, value } }); }
  setCellHardvaluesBatchByAddr(cubeId: string, entries: { addr: string[]; value: any }[]) { return this.t.request("command", { command_id: "set_cell_hardvalues_batch_by_addr", params: { cube_id: cubeId, entries } }); }
  setRule(cubeId: string, targets: any[], expression: string, isAnchored = false) { return this.t.request("command", { command_id: "set_rule", params: { cube_id: cubeId, targets, expression, is_anchored: isAnchored } }); }
  deleteRule(ruleId: string) { return this.t.request("command", { command_id: "delete_rule", params: { rule_id: ruleId } }); }
  recalc(scope = "all") { return this.t.request("command", { command_id: "run_recalculation", params: { scope } }); }
  setActiveView(viewId: string) { return this.t.request("command", { command_id: "set_active_view", params: { view_id: viewId } }); }
  moveViewDimension(viewId: string, dimId: string, dest: "row" | "col" | "page", index?: number) {
    return this.t.request("command", { command_id: "move_view_dimension", params: { view_id: viewId, dim_id: dimId, dest, index: index ?? null } });
  }
  setViewAxes(viewId: string, rowDimId: string, colDimId: string) { return this.t.request("command", { command_id: "set_view_axes", params: { view_id: viewId, row_dimension_id: rowDimId, col_dimension_id: colDimId } }); }
  setPageItemId(viewId: string, dimId: string, itemId: string) { return this.t.request("command", { command_id: "set_page_item_id", params: { view_id: viewId, dim_id: dimId, item_id: itemId } }); }
  /** User-transaction brackets (zig engine): nested mutations defer their
   *  per-RPC commit work to tx_commit and undo as one burst. Engines without
   *  the RPCs error on tx_begin — callers fall back to unwrapped applies. */
  txBegin() { return this.t.request("command", { command_id: "tx_begin", params: {} }); }
  txCommit() { return this.t.request("command", { command_id: "tx_commit", params: {} }); }
  txRollback() { return this.t.request("command", { command_id: "tx_rollback", params: {} }); }
  /** Selected page item for ONE page dimension of a view. Runtime requires both ids;
   *  returns { type: "page_selection", view_id, dim_id, item_id: string | null }. */
  pageSelection(viewId: string, dimId: string): Promise<{ dim_id: string; item_id: string | null }> {
    return this.t.request("query", { query_id: "page_selection", params: { view_id: viewId, dim_id: dimId } });
  }
  checkpoint(description: string, parentId?: string, branch?: string) { return this.t.request("command", { command_id: "create_checkpoint", params: { description, parent_id: parentId ?? null, branch: branch ?? null } }); }
  restoreCheckpoint(snapshotId: string) { return this.t.request("command", { command_id: "restore_checkpoint", params: { snapshot_id: snapshotId } }); }
  renameCheckpoint(checkpointId: string, description: string) { return this.t.request("command", { command_id: "rename_checkpoint", params: { checkpoint_id: checkpointId, description } }); }
  deleteCheckpoint(checkpointId: string) { return this.t.request("command", { command_id: "delete_checkpoint", params: { checkpoint_id: checkpointId } }); }
  saveWorkspace(path?: string) { return this.t.request("command", { command_id: "save_workspace", params: { path: path || null } }); }
  /** Engine-serialized workspace JSON — the same bytes save_workspace writes.
   *  Used to embed the live model into an .omz bundle without touching files. */
  serializeWorkspace(includeDerived = true): Promise<{ json: string }> { return this.t.request("query", { query_id: "serialize_workspace", params: includeDerived ? {} : { include_derived: false } }); }
  /** Deleted-identity ledger for the tombstones.json .omz member — null when
   *  the engine lacks the feature (member simply isn't written). */
  serializeTombstones(): Promise<{ tombstones: any[] } | null> { return this.t.request("query", { query_id: "serialize_tombstones" }).catch(() => null); }
  /** plan-20 warm-load payload for the derived_values/*.bin .omz members —
   *  {cube_id: base64}; null when the engine predates the feature. */
  /** `pin` (r8-F1): verify pulled chunks against the manifest/epoch captured
   *  WITH the model member — a pulled chunk from a newer epoch must abort the
   *  save, never land in the same file as an older model. */
  serializeDerivedChunks(pin?: { chunk_refs?: any; epoch?: number | null }): Promise<{ derived_chunks?: Record<string, string>; epoch?: number | null } | null> {
    const params: any = {};
    if (pin?.chunk_refs && typeof pin.chunk_refs === "object") params.chunk_refs = pin.chunk_refs;
    if (typeof pin?.epoch === "number") params.epoch = pin.epoch;
    return this.t.request("query", { query_id: "serialize_derived_chunks", params }).catch(() => null);
  }
  /** Install a tombstones.json payload after workspace load — best-effort. */
  loadTombstones(payload: { tombstones: any[] }) { return this.t.request("command", { command_id: "load_tombstones", params: { payload } }).catch(() => null); }
  /** Status-pill backing (error-source MVP): null = engine lacks the query.
   *  `affected_rules_count` is absent on engines predating it. */
  errorCount(): Promise<{ roots_count: number; affected_rules_count?: number; error_cells_count: number; unknown_count: number; truncated: boolean; by_cube?: Record<string, { roots_count: number; affected_rules_count: number; error_cells_count: number; unknown_count: number; rule_ids?: string[]; error_addrs?: string[] }> } | null> { return this.t.request("query", { query_id: "error_count" }).catch(() => null); }
  loadWorkspace(path: string) { return this.t.request("command", { command_id: "load_workspace", params: { path } }); }
  createNewWorkspace(engineType = "python") { return this.t.request("command", { command_id: "create_new_workspace", params: { engine_type: engineType } }); }
  undo() { return this.t.request("command", { command_id: "undo", params: {} }); }
  redo() { return this.t.request("command", { command_id: "redo", params: {} }); }
  undoState(): Promise<{ can_undo: boolean; can_redo: boolean; undo_description?: string; redo_description?: string }> { return this.t.request("query", { query_id: "undo_state" }); }
  setProperty(target: string, property: string, value: any) { return this.t.request("command", { command_id: "set_property", params: { target, property, value } }); }
  formatBold(target = "selection", value = true) { return this.setProperty(target, "format.bold", value); }
  formatItalic(target = "selection", value = true) { return this.setProperty(target, "format.italic", value); }
  formatUnderline(target = "selection", value = true) { return this.setProperty(target, "format.underline", value); }
  formatColor(target = "selection", value: string) { return this.setProperty(target, "format.color", value); }
  formatBgColor(target = "selection", value: string) { return this.setProperty(target, "format.bg_color", value); }
  formatFontSize(target = "selection", value: number) { return this.setProperty(target, "format.font_size", value); }
  formatNumberFormat(target = "selection", value: string) { return this.setProperty(target, "format.number_format", value); }
  renameDimension(dimId: string, newName: string) { return this.t.request("command", { command_id: "rename_dimension", params: { dim_id: dimId, new_name: newName } }); }
  renameDimensionItem(dimId: string, itemId: string, newName: string) { return this.t.request("command", { command_id: "rename_dimension_item", params: { dim_id: dimId, item_id: itemId, new_name: newName } }); }
  renameCube(cubeId: string, newName: string) { return this.t.request("command", { command_id: "rename_cube", params: { cube_id: cubeId, new_name: newName } }); }
  renameView(viewId: string, newName: string) { return this.t.request("command", { command_id: "rename_view", params: { view_id: viewId, new_name: newName } }); }
  deleteView(viewId: string) { return this.t.request("command", { command_id: "delete_view", params: { view_id: viewId } }); }
  deleteDimension(dimId: string) { return this.t.request("command", { command_id: "delete_dimension", params: { dim_id: dimId } }); }
  deleteCube(cubeId: string) { return this.t.request("command", { command_id: "delete_cube", params: { cube_id: cubeId } }); }
  deleteDimensionItems(dimId: string, itemIds: string[]) { return this.t.request("command", { command_id: "delete_dimension_items", params: { dim_id: dimId, item_ids: itemIds } }); }
  attachDimensionToCube(cubeId: string, dimId: string, defaultItemId?: string) { return this.t.request("command", { command_id: "attach_dimension_to_cube", params: { cube_id: cubeId, dim_id: dimId, default_item_id: defaultItemId ?? null } }); }
  detachDimensionFromCube(cubeId: string, dimId: string) { return this.t.request("command", { command_id: "detach_dimension_from_cube", params: { cube_id: cubeId, dim_id: dimId } }); }
  setViewLayout(viewId: string, layout: { rows: string[]; cols: string[]; page: string[] }) { return this.t.request("command", { command_id: "set_view_layout", params: { view_id: viewId, layout } }); }
  setCellHardvalue(viewId: string, cellRef: any, value: any) { return this.t.request("command", { command_id: "set_cell_hardvalue", params: { view_id: viewId, cell_ref: cellRef, value } }); }
  clearCellHardvalue(viewId: string, cellRef: any) { return this.t.request("command", { command_id: "clear_cell_hardvalue", params: { view_id: viewId, cell_ref: cellRef } }); }
  setRuleAnchored(viewId: string, cellRef: any, expression: string) { return this.t.request("command", { command_id: "set_rule_anchored", params: { view_id: viewId, cell_ref: cellRef, expression } }); }
  deleteRuleAnchored(viewId: string, cellRef: any) { return this.t.request("command", { command_id: "delete_rule_anchored", params: { view_id: viewId, cell_ref: cellRef } }); }
  updateRule(ruleId: string, targets: any[], expression: string, isAnchored = false) { return this.t.request("command", { command_id: "update_rule", params: { rule_id: ruleId, targets, expression, is_anchored: isAnchored } }); }
  /** Expression-only rule edit (both engines) — the Replace-with… ref rewrite. */
  updateCellRule(ruleId: string, expression: string) { return this.t.request("command", { command_id: "update_cell_rule", params: { rule_id: ruleId, expression } }); }
  setRuleOrder(ruleIds: string[]) { return this.t.request("command", { command_id: "set_rule_order", params: { rule_ids: ruleIds } }); }
  setSelection(row: number, col: number, mode = "cell", anchorRow?: number, anchorCol?: number, selectedIndices?: any[], viewId?: string) { return this.t.request("command", { command_id: "set_selection", params: { row, col, mode, anchor_row: anchorRow ?? null, anchor_col: anchorCol ?? null, selected_indices: selectedIndices ?? [], view_id: viewId ?? null } }); }
  moveSelection(direction: string, amount = 1, viewId?: string) { return this.t.request("command", { command_id: "move_selection", params: { direction, amount, view_id: viewId ?? null } }); }
  setEngine(engineType: string, dependencyTracking = true) { return this.t.request("command", { command_id: "set_engine", params: { engine_type: engineType, dependency_tracking: dependencyTracking } }); }
  setDependencyTracking(enabled: boolean) { return this.t.request("command", { command_id: "set_dependency_tracking", params: { enabled } }); }
  setMultithreadRecompute(enabled: boolean) { return this.t.request("command", { command_id: "set_multithread_recompute", params: { enabled } }); }
  clearProfilerSnapshot() { return this.t.request("command", { command_id: "clear_profiler_snapshot", params: {} }); }
  clearCache(scope = "all") { return this.t.request("command", { command_id: "clear_cache", params: { scope } }); }
  cancelOperation() { return this.t.request("command", { command_id: "cancel_operation", params: {} }); }
  setDimensionItemOrder(dimId: string, itemIds: string[]) { return this.t.request("command", { command_id: "set_dimension_item_order", params: { dim_id: dimId, item_ids: itemIds } }); }
  setDimensionOutline(dimId: string, outline: any[] | null) { return this.t.request("command", { command_id: "set_dimension_outline", params: { dim_id: dimId, outline } }); }
  clearDimensionOutline(dimId: string) { return this.t.request("command", { command_id: "clear_dimension_outline", params: { dim_id: dimId } }); }
  createGroup(dimId: string, label: string, parentGroupId?: string, childItemIds?: string[]) { return this.t.request("command", { command_id: "create_group", params: { dim_id: dimId, label, parent_group_id: parentGroupId ?? null, child_item_ids: childItemIds ?? null } }); }
  deleteGroup(dimId: string, groupNodeId: string, cascade = true) { return this.t.request("command", { command_id: "delete_group", params: { dim_id: dimId, group_node_id: groupNodeId, cascade } }); }
  deleteGroupNode(dimId: string, nodeId: string) { return this.t.request("command", { command_id: "delete_group_node", params: { dim_id: dimId, node_id: nodeId, promote_children: "to_parent" } }); }
  moveItemsToGroup(dimId: string, itemIds: string[], groupNodeId?: string) { return this.t.request("command", { command_id: "move_items_to_group", params: { dim_id: dimId, item_ids: itemIds, group_node_id: groupNodeId ?? null } }); }
  ungroupItems(dimId: string, itemIds: string[]) { return this.t.request("command", { command_id: "ungroup_items", params: { dim_id: dimId, item_ids: itemIds } }); }
  renameGroupNode(dimId: string, nodeId: string, newLabel: string) { return this.t.request("command", { command_id: "rename_group_node", params: { dim_id: dimId, node_id: nodeId, new_label: newLabel } }); }
  moveNodes(dimId: string, nodeIds: string[], parentNodeId: string | null, anchorNodeId?: string | null, position = "after", moveEmptyParents = false) { return this.t.request("command", { command_id: "move_nodes", params: { dim_id: dimId, node_ids: nodeIds, parent_node_id: parentNodeId, anchor_node_id: anchorNodeId ?? null, position, move_empty_parents: moveEmptyParents } }); }
  placeItemNodes(dimId: string, itemIds: string[], parentNodeId: string | null, anchorNodeId?: string | null, position = "after") { return this.t.request("command", { command_id: "place_item_nodes", params: { dim_id: dimId, item_ids: itemIds, parent_node_id: parentNodeId, anchor_node_id: anchorNodeId ?? null, position } }); }
  createAggregateItem(dimId: string, groupNodeId: string, name: string) { return this.t.request("command", { command_id: "create_aggregate_item", params: { dim_id: dimId, group_node_id: groupNodeId, name } }); }
  ensureGroupInGraph(dimId: string, label: string, children: any[], parentGroupId?: string) { return this.t.request("command", { command_id: "ensure_group_in_graph", params: { dim_id: dimId, label, children, parent_group_id: parentGroupId ?? null } }); }
  createDimensionItemsBatch(entries: { dim_id: string; name: string; position?: string }[]) { return this.t.request("command", { command_id: "create_dimension_items_batch", params: { entries } }); }
  setRangeValues(viewId: string, top: number, left: number, values: any[][], grow?: { row?: { dim_id: string; names: string[] }; col?: { dim_id: string; names: string[] } }) { return this.t.request("command", { command_id: "set_range_values", params: { view_id: viewId, top, left, values, ...(grow ? { grow } : {}) } }); }
  runExcelImport(path: string) { return this.t.request("command", { command_id: "run_excel_import", params: { path } }); }
  setViewColWidth(viewId: string, colIndex: number, width: number) { return this.t.request("command", { command_id: "set_view_col_width", params: { view_id: viewId, col_index: colIndex, width } }); }
  setViewRowHeaderWidth(viewId: string, depthOrIndex: number, width: number) { return this.t.request("command", { command_id: "set_view_row_header_width", params: { view_id: viewId, depth_or_index: depthOrIndex, width } }); }

  // ---- diagnostics queries ----
  diagnosticsCalculationFlow(cubeId: string, addr: string[], maxDepth?: number, maxItems?: number): Promise<any> { return this.t.request("query", { query_id: "diagnostics_calculation_flow", params: { cube_id: cubeId, addr, max_depth: maxDepth, max_precedents_per_node: maxItems } }); }
  diagnosticsCircularReferences(cubeId: string, addr: string[], maxDepth?: number): Promise<any> { return this.t.request("query", { query_id: "diagnostics_circular_references", params: { cube_id: cubeId, addr, max_depth: maxDepth } }); }
  diagnosticsDependencyMetrics(): Promise<any> { return this.t.request("query", { query_id: "diagnostics_dependency_metrics" }); }
  diagnosticsDependencyTrackingState(): Promise<{ dependency_tracking_enabled: boolean }> { return this.t.request("query", { query_id: "diagnostics_dependency_tracking_state" }); }
  calculationModeState(): Promise<{ mode: string; dirty_count: number; calculation_status: string; untracked: boolean }> { return this.t.request("query", { query_id: "calculation_mode_state" }); }
  setCalculationMode(mode: "automatic" | "manual"): Promise<any> { return this.t.request("command", { command_id: "set_calculation_mode", params: { mode } }); }
  diagnosticsMultithreadConfig(): Promise<any> { return this.t.request("query", { query_id: "diagnostics_multithread_config" }); }
  diagnosticsEngineBackend(): Promise<any> { return this.t.request("query", { query_id: "diagnostics_engine_backend" }); }
  diagnosticsRuleEvalProfile(topN = 10): Promise<any> { return this.t.request("query", { query_id: "diagnostics_rule_eval_profile", params: { top_n: topN } }); }
  diagnosticsDirtyCount(includeKeys = false): Promise<{ dirty_count: number }> { return this.t.request("query", { query_id: "diagnostics_dirty_count", params: { include_keys: includeKeys } }); }
  ruleTargetResolve(cubeId: string, lhs: string): Promise<any> { return this.t.request("query", { query_id: "rule_target_resolve", params: { cube_id: cubeId, lhs } }); }
  cellRule(cubeId: string, addr: string[]): Promise<{ expression: string | null }> { return this.t.request("query", { query_id: "cell_rule", params: { cube_id: cubeId, addr } }); }
  ruleDetail(cubeId: string, addr: string[]): Promise<{ expression: string | null }> { return this.t.request("query", { query_id: "rule_detail", params: { cube_id: cubeId, addr } }); }
  cubeDetachImpact(cubeId: string, dimId: string): Promise<any> { return this.t.request("query", { query_id: "cube_detach_impact", params: { cube_id: cubeId, dim_id: dimId } }); }
  outlineTreeView(viewId: string, axis: string): Promise<any> { return this.t.request("query", { query_id: "outline_tree", params: { view_id: viewId, axis } }); }
  selectionCurrent(): Promise<any> { return this.t.request("query", { query_id: "selection_current" }); }
  activeViewCurrent(): Promise<{ view_id: string; view_name?: string }> { return this.t.request("query", { query_id: "active_view_current" }); }
  cellChannelValues(viewId: string, rowKey: string[], colKey: string[], pageSelections: any, channels: string[]): Promise<any> { return this.t.request("query", { query_id: "cell_channel_values", params: { view_id: viewId, row_key: rowKey, col_key: colKey, page_selections: pageSelections, channels } }); }
  gridViewportSnapshot(viewId: string, rowKeys: string[][], colKeys: string[][], pageSelections: any, channels?: string[], quiet = false): Promise<any> { return this.t.request("query", { query_id: "grid_viewport_snapshot", params: { view_id: viewId, row_keys: rowKeys, col_keys: colKeys, page_selections: pageSelections, channels: channels ?? null, quiet } }); }
  dimensionEffectiveOrder(dimId: string): Promise<{ item_ids: string[] }> { return this.t.request("query", { query_id: "dimension_effective_order", params: { dim_id: dimId } }); }

  subscribe(topic: string, cb: (env: any) => void) { this.t.subscribe(topic, cb); }
}

// ── chunked-write helpers (plan-26) ──

/** Host-side write RPCs carry at most this much per message — the zip
 *  generator yields header-sized pieces that would each become an RPC. */
const WRITE_CHUNK_BYTES = 256 * 1024;

/** "unknown method" / "not implemented" — the host predates the
 *  chunked-write protocol; the session permanently takes the one-shot path. */
function isUnsupportedMethod(e: any): boolean {
  return /unknown method|not implemented|unsupported|not a function/i.test(String(e?.message || e));
}

function b64Encode(u8: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/** Accept the shapes a transport may deliver for one binary value: base64
 *  string (JSON seams — all shipped transports), Uint8Array (structured
 *  clone), a byte array, or node's serialized {type:"Buffer"} form. */
function chunkBytes(v: any): Uint8Array {
  if (typeof v === "string") return b64Decode(v);
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return Uint8Array.from(v);
  if (v && v.type === "Buffer" && Array.isArray(v.data)) return Uint8Array.from(v.data);
  return new Uint8Array(0);
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function* asAsyncChunks(it: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  if (Symbol.asyncIterator in (it as AsyncIterable<Uint8Array>)) {
    for await (const c of it as AsyncIterable<Uint8Array>) yield c;
  } else {
    for (const c of it as Iterable<Uint8Array>) yield c;
  }
}

async function concatChunks(it: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const c of asAsyncChunks(it)) parts.push(c);
  return concatAll(parts);
}
