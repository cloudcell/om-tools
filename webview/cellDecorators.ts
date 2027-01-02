/**
 * plan-25 D4 piece 1 — cell-decorator registry. The renderer reads every
 * paint-visible channel through `channel → cellPainter/cellEditor`
 * registrations instead of hardcoding channel names — the one hook where
 * databar/iconset/colorscale underlays and validation-driven editors
 * (list → picker, range → slider) land later (zg-research
 * 20270101-0131 §"extensibility contract"). Channel-name literals appear
 * ONLY inside this module's built-in registrations; components call
 * `paintCell` / `cellEditorFor`.
 *
 * A painter resolves a cell's channel state into a {@link CellPaint} delta.
 * Under the fmtrec pipeline the cell carries `xfId` and the painter resolves
 * through the workspace FormatTable; cells that never went through the
 * channel merge (or fell back to string specs on xfId saturation) resolve
 * through their legacy string fields — identical output either way.
 */

import type { CellDTO } from "./api";
import type { FormatTable } from "./formatPipeline";

/** Paint facets a decorator can set. Sparse — only registered facets emit. */
export interface CellPaint {
    /** CSS background for the data cell (fill channel), or undefined. */
    background?: string;
    /** CSS foreground text color (font_color channel), or undefined. */
    color?: string;
    /** Resolved display text (the four format channels → display_value). */
    text?: string;
}

export interface CellPaintCtx {
    /** The workspace-scoped format table that owns `cell.xfId`. */
    table: FormatTable;
}

export type CellPainter = (cell: CellDTO, ctx: CellPaintCtx, out: CellPaint) => void;

/** Factory for an in-cell editor affordance — future input controls ride
 *  the existing `validation_*` channels; nothing registers one yet. */
export type CellEditorFactory = (cell: CellDTO, ctx: CellPaintCtx) => unknown;

interface PainterReg {
    /** @-channel ids this painter consumes (`fill`, `format_number`, …) —
     *  semantic names, registry-owned; positions never reshuffle. */
    channels: string[];
    painter: CellPainter;
}

const painterRegs: PainterReg[] = [];
const editorRegs = new Map<string, CellEditorFactory>();

export function registerCellPainter(channels: string[], painter: CellPainter): void {
    // Contract with the grid's incremental repaint (multilevelGrid
    // computeInputSig): the sig tuple must cover every field any registered
    // painter reads — a painter reading a field not in the tuple repaints
    // stale.
    painterRegs.push({ channels: [...channels], painter });
}

export function registerCellEditor(channel: string, factory: CellEditorFactory): void {
    editorRegs.set(channel, factory);
}

export function cellEditorFor(channel: string): CellEditorFactory | undefined {
    return editorRegs.get(channel);
}

/** Registered channel set — for introspection/tests. */
export function registeredChannels(): string[] {
    return [...new Set(painterRegs.flatMap((r) => r.channels))];
}

/** Run every registered painter over the cell. `out` is caller-owned — the
 *  grid passes one scratch object to keep the paint loop alloc-free. */
export function paintCell(cell: CellDTO, ctx: CellPaintCtx, out: CellPaint = {}): CellPaint {
    out.background = undefined;
    out.color = undefined;
    out.text = undefined;
    for (const r of painterRegs) r.painter(cell, ctx, out);
    return out;
}

// ---- Built-in decorators (the only place channel literals appear) ----

function fillPainter(cell: CellDTO, ctx: CellPaintCtx, out: CellPaint): void {
    if (cell.xfId != null) out.background = ctx.table.entry(cell.xfId).fill ?? undefined;
    else out.background = cell.fill ?? undefined;
}

function fontColorPainter(cell: CellDTO, ctx: CellPaintCtx, out: CellPaint): void {
    if (cell.xfId != null) out.color = ctx.table.entry(cell.xfId).fontColor ?? undefined;
    else out.color = cell.font_color ?? undefined;
}

/** display_value resolves at pour/merge, never in the paint loop — this
 *  painter only surfaces it (the fmtrec formatter is the fallback for cells
 *  that carry an xfId but no resolved text yet). */
function formatTextPainter(cell: CellDTO, ctx: CellPaintCtx, out: CellPaint): void {
    if (cell.display_value != null) { out.text = cell.display_value; return; }
    if (cell.xfId != null) { out.text = ctx.table.entry(cell.xfId).format(cell.value, cell.kind); return; }
    out.text = cell.value != null ? String(cell.value) : "";
}

registerCellPainter(["fill"], fillPainter);
registerCellPainter(["font_color"], fontColorPainter);
registerCellPainter(["format_number", "format_text", "format_null", "format_error"], formatTextPainter);
