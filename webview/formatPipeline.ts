/**
 * plan-25 D4 piece 1 — the client-side format pipeline core: packed fmtrec
 * records, the workspace-scoped interned format table, and the channel-merge
 * entry point. The decorator registry the renderer reads through lives in
 * cellDecorators.ts; the compiled-preset closures live in formatting.ts.
 *
 * fmtrec = {hot: u64, aux: u64} (zg-research 20270101-0131 §"bit-packed"):
 * one object that is simultaneously the interning key (integer compare, no
 * string hashing), the XOR delta mask (changed fields = nonzero bits), and
 * the mask-merge operand — `(base & ~mask) | (layer & mask)`. TS carries the
 * two u64 words as BigInt.
 *
 * Hot word — the 15 paint-visible fields, 64 bits exactly:
 *
 *   fill_idx:8  font_color_idx:8  font_family_idx:5  font_size:6
 *   font_weight:4 (÷100)  italic:1  h_align:2  v_align:2  indent:3  wrap:1
 *   rotation:3 (×45°)  fmt_number_idx:9  fmt_text_idx:5  fmt_null_idx:3
 *   fmt_error_idx:3  spare:1
 *
 * Aux word — cold/composite channels as interned record ids + flag bits:
 *
 *   border_set_idx:10 (six sides interned as one tuple)  style_json_idx:10
 *   validation_idx:10 (4-field tuple)  font_size_ext_idx:5 (>62 pt landing
 *   zone)  comment:1  spare:28
 *
 * Invariants (zg-0131 §"order-independence" + "extensibility"):
 *  - Field assignment is SEMANTIC and append-only: new channels append new
 *    fields/fields' palette ids; field positions NEVER reshuffle (a reshuffle
 *    would invalidate every interned xfId).
 *  - Encodings key on channel id (`fill`, `format_number`, …), never on
 *    @-item ordinal — @-item order cannot affect the encoding.
 *  - Quantized fields must be LOSSLESS for representable values
 *    (font_weight ÷100, text_rotation ×45°, integer fields): an
 *    unrepresentable value ESCAPES to a spec-keyed entry (rec === null —
 *    still interned, still rendered through the compiled formatter; it just
 *    can't take part in bit ops) rather than silently collapsing.
 *  - xfId is u16 (id 0 = the default record). >65,535 distinct formats →
 *    intern() returns null and the caller writes per-cell string fields —
 *    today's behaviour, the escape clause.
 *  - Palette fields: idx 0 = default/absent; capacity = (1<<bits)-1 per
 *    field palette; exhaustion → escape. Palette idxs are only comparable
 *    within ONE table — mask-merge/delta ops on packed records assume the
 *    records were packed against the same table's palettes.
 */

import { formatCellValue, compileCellFormatter } from "./formatting";
import type { CellDTO } from "./api";

// ---- Channels the grid fetches / paints (order = wire fetch order) ----
export const PAINT_CHANNELS = ["fill", "font_color"];
export const FORMAT_CHANNELS = ["format_number", "format_text", "format_null", "format_error"];
export const GRID_FORMAT_CHANNELS = FORMAT_CHANNELS;
export const GRID_PAINT_CHANNELS = [...PAINT_CHANNELS, ...FORMAT_CHANNELS];

/** piece-1 A/B flag — the naive merge path stays available as the parity
 *  oracle and the bench control while the pipeline lands. */
export const FMT_PIPELINE = { enabled: true };

// ---- fmtrec -------------------------------------------------------------

export interface FmtRec { hot: bigint; aux: bigint }
export const REC_ZERO: FmtRec = { hot: 0n, aux: 0n };

export interface FieldDesc {
    name: string;
    word: "hot" | "aux";
    shift: number;
    bits: number;
    /** Palette field — the fmtrec carries an interned idx, not the value. */
    palette?: boolean;
}

export const HOT_FIELDS: FieldDesc[] = [
    { name: "fill_idx",       word: "hot", shift: 0,  bits: 8, palette: true },
    { name: "font_color_idx", word: "hot", shift: 8,  bits: 8, palette: true },
    { name: "font_family_idx",word: "hot", shift: 16, bits: 5, palette: true },
    { name: "font_size",      word: "hot", shift: 21, bits: 6 },
    { name: "font_weight",    word: "hot", shift: 27, bits: 4 },
    { name: "italic",         word: "hot", shift: 31, bits: 1 },
    { name: "h_align",        word: "hot", shift: 32, bits: 2 },
    { name: "v_align",        word: "hot", shift: 34, bits: 2 },
    { name: "indent",         word: "hot", shift: 36, bits: 3 },
    { name: "wrap",           word: "hot", shift: 39, bits: 1 },
    { name: "rotation",       word: "hot", shift: 40, bits: 3 },
    { name: "fmt_number_idx", word: "hot", shift: 43, bits: 9, palette: true },
    { name: "fmt_text_idx",   word: "hot", shift: 52, bits: 5, palette: true },
    { name: "fmt_null_idx",   word: "hot", shift: 57, bits: 3, palette: true },
    { name: "fmt_error_idx",  word: "hot", shift: 60, bits: 3, palette: true },
    { name: "spare",          word: "hot", shift: 63, bits: 1 },
];

export const AUX_FIELDS: FieldDesc[] = [
    { name: "border_set_idx",    word: "aux", shift: 0,  bits: 10, palette: true },
    { name: "style_json_idx",    word: "aux", shift: 10, bits: 10, palette: true },
    { name: "validation_idx",    word: "aux", shift: 20, bits: 10, palette: true },
    { name: "font_size_ext_idx", word: "aux", shift: 30, bits: 5,  palette: true },
    { name: "comment",           word: "aux", shift: 35, bits: 1 },
    { name: "spare",             word: "aux", shift: 36, bits: 28 },
];

const FIELD_BY_NAME = new Map<string, FieldDesc>(
    [...HOT_FIELDS, ...AUX_FIELDS].map((f) => [f.name, f]),
);

/** Channel → field semantic map (append-only). Tuple slots intern several
 *  channels as ONE palette entry (border six-pack, validation four-pack). */
interface Slot {
    field: string;
    kind: "palette" | "tuple" | "int" | "quant" | "enum" | "flag";
    channels: string[];
    enumMap?: Record<string, number>;
    quantStep?: number;
    /** int overflow landing field (font_size: >62pt → aux palette, the
     *  hot field carries its max value as the "extended" sentinel). */
    extField?: string;
}

const SLOTS: Slot[] = [
    { field: "fill_idx",        kind: "palette", channels: ["fill"] },
    { field: "font_color_idx",  kind: "palette", channels: ["font_color"] },
    { field: "font_family_idx", kind: "palette", channels: ["font_family"] },
    { field: "font_size",       kind: "int",     channels: ["font_size"], extField: "font_size_ext_idx" },
    { field: "font_weight",     kind: "quant",   channels: ["font_weight"], quantStep: 100 },
    { field: "italic",          kind: "flag",    channels: ["font_italic"] },
    { field: "h_align",         kind: "enum",    channels: ["text_h_align"], enumMap: { left: 1, center: 2, right: 3 } },
    { field: "v_align",         kind: "enum",    channels: ["text_v_align"], enumMap: { top: 1, middle: 2, bottom: 3 } },
    { field: "indent",          kind: "int",     channels: ["text_indent"] },
    { field: "wrap",            kind: "flag",    channels: ["text_wrap"] },
    { field: "rotation",        kind: "quant",   channels: ["text_rotation"], quantStep: 45 },
    { field: "fmt_number_idx",  kind: "palette", channels: ["format_number"] },
    { field: "fmt_text_idx",    kind: "palette", channels: ["format_text"] },
    { field: "fmt_null_idx",    kind: "palette", channels: ["format_null"] },
    { field: "fmt_error_idx",   kind: "palette", channels: ["format_error"] },
    { field: "border_set_idx",  kind: "tuple",   channels: ["border_top", "border_bottom", "border_left", "border_right", "border_diag_up", "border_diag_down"] },
    { field: "style_json_idx",  kind: "palette", channels: ["style"] },
    { field: "validation_idx",  kind: "tuple",   channels: ["validation_type", "validation_rule", "validation_message", "validation_allow_empty"] },
    { field: "comment",         kind: "flag",    channels: ["comment"] },
];

const CHANNEL_SLOT = new Map<string, Slot>();
for (const s of SLOTS) for (const c of s.channels) CHANNEL_SLOT.set(c, s);

function fieldMaskBits(f: FieldDesc): bigint {
    return ((1n << BigInt(f.bits)) - 1n) << BigInt(f.shift);
}

export function fieldValue(rec: FmtRec, fieldName: string): number {
    const f = FIELD_BY_NAME.get(fieldName);
    if (!f) return 0;
    return Number((rec[f.word] >> BigInt(f.shift)) & ((1n << BigInt(f.bits)) - 1n));
}

/** fmtrec mask covering one field — the `applyXxx` bit for mask-merge. */
export function fieldMask(fieldName: string): FmtRec {
    const f = FIELD_BY_NAME.get(fieldName);
    const rec: FmtRec = { hot: 0n, aux: 0n };
    if (f) rec[f.word] = fieldMaskBits(f);
    return rec;
}

/** Mask of the fmtrec field a channel packs into. Tuple-slot channels get the
 *  whole tuple field — mask granularity is the field, not the channel. */
export function channelMask(channel: string): FmtRec {
    const slot = CHANNEL_SLOT.get(channel);
    return slot ? fieldMask(slot.field) : { hot: 0n, aux: 0n };
}

export function recEqual(a: FmtRec, b: FmtRec): boolean {
    return a.hot === b.hot && a.aux === b.aux;
}

/** XOR delta — nonzero bits = changed fields. */
export function recDelta(a: FmtRec, b: FmtRec): FmtRec {
    return { hot: a.hot ^ b.hot, aux: a.aux ^ b.aux };
}

/** Mask-merge layering — `(base & ~mask) | (layer & mask)`. */
export function recMaskMerge(base: FmtRec, mask: FmtRec, layer: FmtRec): FmtRec {
    return {
        hot: (base.hot & ~mask.hot) | (layer.hot & mask.hot),
        aux: (base.aux & ~mask.aux) | (layer.aux & mask.aux),
    };
}

/** Field names with nonzero bits in a delta — the changed-channel set. */
export function changedFields(delta: FmtRec): string[] {
    const out: string[] = [];
    for (const f of FIELD_BY_NAME.values()) {
        if (f.name === "spare") continue;
        if ((delta[f.word] & fieldMaskBits(f)) !== 0n) out.push(f.name);
    }
    return out;
}

// ---- canonical spec tuples ----------------------------------------------

/** Sparse channel → raw value tuple (what a snap carries for one cell). */
export type ChannelSpecs = Record<string, string | number | boolean | null | undefined>;

/** Canonical sparse spec record — null/undefined dropped, values stringified,
 *  key order normalized (the encoding keys on channel id, not order). */
export function canonicalSpecs(specs: ChannelSpecs): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of Object.keys(specs).sort()) {
        const v = specs[k];
        if (v !== null && v !== undefined) out[k] = String(v);
    }
    return out;
}

/** Injective interning key for escaped records (JSON of sorted [k,v] pairs —
 *  no separator-injection collisions). */
function specsKey(specs: Record<string, string>): string {
    return JSON.stringify(Object.keys(specs).sort().map((k) => [k, specs[k]]));
}

function recKey(rec: FmtRec): string {
    return rec.hot.toString(36) + ":" + rec.aux.toString(36);
}

// ---- format table --------------------------------------------------------

export const XFID_DEFAULT = 0;
export const XFID_MAX = 0xffff; // u16 — id 0 is the default record
/** Per-entry (value,kind)→display memo bound — a uniform band hits after its
 *  first occurrence of each pair; past the cap entries stop caching (the
 *  formatted string is still computed, just not memoized). */
export const DISPLAY_MEMO_CAP = 8192;

export interface FormatEntry {
    xfId: number;
    /** Packed record, or null when the spec tuple can't be represented in
     *  the field layout (escaped — renders via the compiled formatter built
     *  from the raw specs; bit ops don't apply to it). */
    rec: FmtRec | null;
    readonly escaped: boolean;
    /** Canonical resolved specs — painter reads fill/font_color here, and
     *  re-merges (a snap that omits a channel keeps the prior value). */
    readonly specs: Record<string, string>;
    readonly fill: string | null;
    readonly fontColor: string | null;
    /** Any of the four format channels resolved non-empty — the cached-map
     *  replay stamps display_value only for these entries. */
    readonly hasFormat: boolean;
    /** Compiled preset composition — (value, kind) => display_value. */
    readonly format: (value: unknown, kind: string) => string;
}

/** Workspace-scoped interned format table — one per workspace/model
 *  (fmtrecs are pure functions of spec strings, so identical specs across
 *  cubes intern once; per-view state holds only cell/slice → xfId maps). */
export class FormatTable {
    readonly entries: FormatEntry[] = [];
    private byKey = new Map<string, number>();
    private palettes = new Map<string, Map<string, number>>();
    private formatterCache = new Map<string, FormatEntry["format"]>();
    /** Set once xfId space saturated — the table stays live (existing ids
     *  still resolve) but new tuples fall to per-cell string specs. */
    saturated = false;

    constructor() {
        this.entries.push(this.makeEntry(XFID_DEFAULT, REC_ZERO, {}));
    }

    entry(xfId: number): FormatEntry {
        return this.entries[xfId] ?? this.entries[XFID_DEFAULT];
    }

    /** Intern a channel-spec tuple → xfId. null = xfId space exhausted. */
    intern(specs: ChannelSpecs): number | null {
        const canon = canonicalSpecs(specs);
        const rec = this.pack(canon);
        const key = rec ? recKey(rec) : "e:" + specsKey(canon);
        const hit = this.byKey.get(key);
        if (hit !== undefined) return hit;
        if (this.entries.length > XFID_MAX) { this.saturated = true; return null; }
        const xfId = this.entries.length;
        this.byKey.set(key, xfId);
        this.entries.push(this.makeEntry(xfId, rec, canon));
        return xfId;
    }

    private makeEntry(xfId: number, rec: FmtRec | null, specs: Record<string, string>): FormatEntry {
        // The compiled formatter depends only on the four format channels —
        // key its cache on those so fill-only variants share one closure.
        const fkey = specsKey({
            format_number: specs.format_number ?? "",
            format_text: specs.format_text ?? "",
            format_null: specs.format_null ?? "",
            format_error: specs.format_error ?? "",
        });
        let format = this.formatterCache.get(fkey);
        if (!format) {
            format = compileCellFormatter({
                format_number: specs.format_number ?? null,
                format_text: specs.format_text ?? null,
                format_null: specs.format_null ?? null,
                format_error: specs.format_error ?? null,
            });
            this.formatterCache.set(fkey, format);
        }
        // Formatted-string memo keyed on (kind, value) — the go-fast-docs
        // numfmt cache. Pure function ⇒ safe; bounded per entry.
        const bound = format, memo = new Map<string, string>();
        const memoized = (value: unknown, kind: string): string => {
            const key = kind + "\x00" + (value === null || value === undefined ? "" : String(value));
            let d = memo.get(key);
            if (d !== undefined) return d;
            d = bound(value, kind);
            if (memo.size < DISPLAY_MEMO_CAP) memo.set(key, d);
            return d;
        };
        format = memoized;
        return {
            xfId, rec, escaped: rec === null, specs,
            fill: specs.fill ?? null,
            fontColor: specs.font_color ?? null,
            hasFormat: FORMAT_CHANNELS.some((ch) => specs[ch] != null),
            format,
        };
    }

    /** Pack a canonical spec tuple into a fmtrec. null = unrepresentable
     *  (unknown channel, palette exhausted, quantization escape) — the
     *  caller interns it spec-keyed instead. */
    pack(specs: Record<string, string>): FmtRec | null {
        const rec: FmtRec = { hot: 0n, aux: 0n };
        let tuples: Map<Slot, Record<string, string>> | null = null;
        for (const k of Object.keys(specs)) {
            const slot = CHANNEL_SLOT.get(k);
            if (!slot) return null;
            if (slot.kind === "tuple") {
                if (!tuples) tuples = new Map();
                let acc = tuples.get(slot);
                if (!acc) { acc = {}; tuples.set(slot, acc); }
                acc[k] = specs[k];
                continue;
            }
            const enc = this.encodeScalar(slot, specs[k]);
            if (enc === null) return null;
            for (const [field, value] of enc) {
                const f = FIELD_BY_NAME.get(field)!;
                rec[f.word] |= BigInt(value) << BigInt(f.shift);
            }
        }
        if (tuples) {
            for (const [slot, acc] of tuples) {
                const idx = this.palIdx(slot.field,
                    JSON.stringify(slot.channels.map((c) => acc[c] ?? "")));
                if (idx < 0) return null;
                const f = FIELD_BY_NAME.get(slot.field)!;
                rec[f.word] |= BigInt(idx) << BigInt(f.shift);
            }
        }
        return rec;
    }

    /** → [fieldName, numericValue] pairs, or null when unrepresentable. */
    private encodeScalar(slot: Slot, raw: string): [string, number][] | null {
        const field = FIELD_BY_NAME.get(slot.field)!;
        const cap = (1 << field.bits) - 1;
        switch (slot.kind) {
            case "palette": {
                const idx = this.palIdx(slot.field, raw);
                return idx < 0 ? null : [[slot.field, idx]];
            }
            case "int": {
                const v = Number(raw);
                if (!Number.isInteger(v) || v < 0) return null;
                if (slot.extField) {
                    // cap value doubles as the "extended — see aux" sentinel
                    if (v <= cap - 1) return [[slot.field, v]];
                    const idx = this.palIdx(slot.extField, String(v));
                    return idx < 0 ? null : [[slot.field, cap], [slot.extField, idx]];
                }
                return v <= cap ? [[slot.field, v]] : null;
            }
            case "quant": {
                const v = Number(raw);
                const step = slot.quantStep!;
                if (!Number.isInteger(v) || v < 0 || v % step !== 0 || v / step > cap) return null;
                return [[slot.field, v / step]];
            }
            case "enum": {
                const idx = slot.enumMap![raw];
                return idx === undefined ? null : [[slot.field, idx]];
            }
            case "flag": {
                const on = raw !== "" && raw !== "false" && raw !== "0";
                return [[slot.field, on ? 1 : 0]];
            }
            default: return null;
        }
    }

    private palIdx(field: string, s: string): number {
        let p = this.palettes.get(field);
        if (!p) { p = new Map(); this.palettes.set(field, p); }
        const hit = p.get(s);
        if (hit !== undefined) return hit;
        const cap = (1 << FIELD_BY_NAME.get(field)!.bits) - 1;
        if (p.size >= cap) return -1;
        const idx = p.size + 1;
        p.set(s, idx);
        return idx;
    }
}

// ---- channel merge (the producer side) -----------------------------------

/** The cell's effective specs before this snap lands — from its xfId when
 *  the pipeline painted it, else its legacy string fields. Mirrors the naive
 *  merge's "a snap that omits a channel leaves the prior value" semantics. */
function priorSpecs(table: FormatTable, cell: CellDTO): Record<string, string> {
    if (cell.xfId != null) return { ...table.entry(cell.xfId).specs };
    const out: Record<string, string> = {};
    for (const ch of GRID_PAINT_CHANNELS) {
        const v = (cell as any)[ch];
        if (v != null) out[ch] = String(v);
    }
    return out;
}

/** plan-25 merge path: channels → canonical specs → fmtrec → xfId; the
 *  compiled formatter resolves display_value at pour time. xfId-space
 *  saturation escapes to per-cell string fields (today's shape). Output is
 *  pixel-identical to the naive mergeChannelPaints below — the parity suite
 *  proves it. */
export function mergeChannels(table: FormatTable, cell: CellDTO,
    chans: Record<string, Record<string, any>>, key: string): void {
    const incoming: ChannelSpecs = {};
    for (const ch of GRID_PAINT_CHANNELS) {
        const v = chans[ch]?.[key];
        if (v != null) incoming[ch] = String(v);
    }
    const specs = { ...priorSpecs(table, cell), ...incoming };
    const xfId = table.intern(specs);
    const hasFmt = FORMAT_CHANNELS.some((ch) => incoming[ch] != null);
    if (xfId == null) {
        // >65,535 distinct formats — u16 saturated: per-cell string fields.
        for (const ch of GRID_PAINT_CHANNELS) {
            const v = specs[ch];
            if (v != null) (cell as any)[ch] = v;
        }
        if (hasFmt) cell.display_value = formatCellValue(cell.value, cell, cell.kind);
        return;
    }
    cell.xfId = xfId;
    if (hasFmt) cell.display_value = table.entries[xfId].format(cell.value, cell.kind);
}

// ---- piece 2: run-length packed channel wire shape -------------------------

/** plan-25 D4 piece 2 wire shape — the session layer's packed alternative
 *  to the fat `{ch: {viewportCellKey: value}}` map (encodeChannelRuns in
 *  om-runtime-ts/src/channelRle.ts; om-tools-web ports it). Arrives as
 *  `channels_rle` only when the request opted in — the two shapes are never
 *  emitted together. */
export interface ChannelRunsBlock {
    /** Distinct raw channel values, first-seen order. */
    palette: any[];
    /** [paletteIndex | RLE_ELIDED, runLength] pairs, row-major band order —
     *  cell i corresponds to row floor(i/bandCols), col i%bandCols. */
    runs: [number, number][];
}
/** Pal index for elided cells — the same cells the fat map omits. */
export const RLE_ELIDED = -1;

/** plan-33 P1: the per-channel dense alternative to {palette,runs} — a
 *  flat value array in row-major cell order. The engine picks per channel:
 *  runs when the palette stays small, dense when it would degenerate
 *  (~unique values, e.g. at_value floats). null entries are the elided
 *  cells — exactly what an RLE_ELIDED run decodes to. One reply may mix
 *  both shapes across channels. */
export interface ChannelDenseBlock {
    dense: any[];
}
/** A `channels_rle` per-channel block — either wire shape. */
export type ChannelBlock = ChannelRunsBlock | ChannelDenseBlock;

/** Expand a runs or dense block to dense per-cell values (undefined = elided). */
export function decodeChannelRuns(block: ChannelBlock | undefined, nCells: number): any[] {
    const values = new Array<any>(nCells);
    if (!block) return values;
    if ("dense" in block) {
        for (let i = 0; i < Math.min(block.dense.length, nCells); i++)
            if (block.dense[i] != null) values[i] = block.dense[i];
        return values;
    }
    let i = 0;
    for (const [palIdx, len] of block.runs ?? []) {
        const v = palIdx === RLE_ELIDED ? undefined : block.palette[palIdx];
        for (let k = 0; k < len && i < nCells; k++, i++) values[i] = v;
    }
    return values;
}

/** Per-channel value cursor: next() yields the value at successive row-major
 *  cells (undefined once the block exhausts — decode is defensive, malformed
 *  short blocks elide rather than misalign). Reads {palette,runs} and the
 *  plan-33 {dense} flat-array shape alike; a dense null is the same elided
 *  cell an RLE_ELIDED run yields undefined for. */
class RunCursor {
    private ri = 0;
    private di = 0;
    private left = 0;
    private pal = RLE_ELIDED;
    constructor(private block: ChannelBlock | undefined) {}
    next(): any {
        const b = this.block;
        if (b && "dense" in b)
            return this.di < b.dense.length ? b.dense[this.di++] : undefined;
        while (this.left === 0) {
            const run = b?.runs[this.ri++];
            if (!run) return undefined;
            this.pal = run[0];
            this.left = run[1];
        }
        this.left--;
        return this.pal === RLE_ELIDED ? undefined : b!.palette[this.pal];
    }
}

function specsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) if (a[k] !== b[k]) return false;
    return true;
}

/** plan-25 D4 piece 2 merge: decode {palette,runs} → the same spec merge +
 *  intern as mergeChannels, but runs mean a cell whose resolved specs equal
 *  the previous cell's reuses the interned xfId — a uniform band interns
 *  exactly once. plan-33: each channel's block may instead be {dense:
 *  [v0…vN]} — the RunCursor reads both, so a mixed-shape reply merges in
 *  one pass. Output is pixel-identical to mergeChannels fed the fat map
 *  (the parity suite proves it). cellAt indexes row-major over the band. */
export function mergeChannelsRuns(table: FormatTable,
    cellAt: (i: number) => CellDTO | undefined, nCells: number,
    runsByCh: Record<string, ChannelBlock | undefined>): void {
    const curs = GRID_PAINT_CHANNELS.map((ch) => new RunCursor(runsByCh[ch]));
    const isFmt = GRID_PAINT_CHANNELS.map((ch) => FORMAT_CHANNELS.includes(ch));
    let memoSpecs: Record<string, string> | null = null;
    let memoXfId: number | null = null;
    for (let i = 0; i < nCells; i++) {
        const incoming: Record<string, string> = {};
        let hasFmt = false;
        for (let c = 0; c < curs.length; c++) {
            const v = curs[c].next();
            if (v !== undefined && v !== null) {
                incoming[GRID_PAINT_CHANNELS[c]] = String(v);
                if (isFmt[c]) hasFmt = true;
            }
        }
        const cell = cellAt(i);
        if (!cell) continue;
        const specs = { ...priorSpecs(table, cell), ...incoming };
        let xfId: number | null;
        if (memoSpecs !== null && specsEqual(specs, memoSpecs)) xfId = memoXfId;
        else {
            xfId = table.intern(specs);
            memoSpecs = specs;
            memoXfId = xfId;
        }
        if (xfId == null) {
            // >65,535 distinct formats — u16 saturated: per-cell strings.
            for (const ch of GRID_PAINT_CHANNELS) {
                const v = specs[ch];
                if (v != null) (cell as any)[ch] = v;
            }
            if (hasFmt) cell.display_value = formatCellValue(cell.value, cell, cell.kind);
            continue;
        }
        cell.xfId = xfId;
        if (hasFmt) cell.display_value = table.entries[xfId].format(cell.value, cell.kind);
    }
}

// ---- piece 3: revision-keyed resolution-map cache --------------------------

/** Sentinel inside a cached xf map: cell recorded "no interned format"
 *  (dead spot, or the saturated escape — replays as no paint, exactly what
 *  the live merge leaves). */
export const FMT_NO_XF = 0xffffffff;

/** piece-3 entry — resolved xfId per cell over the view's full key space
 *  (row-major, stride = col-key count), tagged with the workspace revision
 *  it was resolved at. */
export interface ResolutionEntry {
    revision: number;
    xf: Uint32Array;
}

/** plan-25 D4 piece 3 — per-view, page-selection-keyed LRU of resolved
 *  xfId maps. An entry hits only when its stored revision equals the live
 *  eval_workspace_revision — the airtight invalidation key (any workspace
 *  mutation bumps it; a key-space mutation changes shape, guarded by the
 *  caller's xf.length check). clear() runs on workspace load: the revision
 *  counter resets AND the xfIds die with their FormatTable. */
export class ResolutionCache {
    private byView = new Map<string, Map<string, ResolutionEntry>>();
    constructor(private readonly lru = 8) {}

    /** Candidate lookup without the revision gate — lets the caller decide
     *  whether probing the live revision is worth an extra RPC. */
    peek(viewId: string, selKey: string): ResolutionEntry | null {
        return this.byView.get(viewId)?.get(selKey) ?? null;
    }

    /** Revision-gated hit; a stale entry is dropped eagerly (it can never
     *  hit again — revisions only move forward within a workspace). */
    get(viewId: string, selKey: string, revision: number): ResolutionEntry | null {
        const pv = this.byView.get(viewId);
        const e = pv?.get(selKey);
        if (!pv || !e) return null;
        if (e.revision !== revision) { pv.delete(selKey); return null; }
        pv.delete(selKey); pv.set(selKey, e); // LRU touch
        return e;
    }

    put(viewId: string, selKey: string, entry: ResolutionEntry): void {
        let pv = this.byView.get(viewId);
        if (!pv) { pv = new Map(); this.byView.set(viewId, pv); }
        pv.delete(selKey); pv.set(selKey, entry);
        while (pv.size > this.lru) pv.delete(pv.keys().next().value!);
    }

    delete(viewId: string, selKey: string): void {
        this.byView.get(viewId)?.delete(selKey);
    }

    clear(): void { this.byView.clear(); }
}

/** plan-27 S1 — per-view, page-selection-keyed cache of the COMPLETED
 *  cells matrix (values + merged channel paints): the value-level twin of
 *  ResolutionCache. A warm tab re-open installs the matrix outright —
 *  zero evaluate_cells. Same freshness contract: entry.revision must
 *  equal the live eval_workspace_revision, plus a key-CONTENT guard
 *  (sameKeys on stored rk/ck) at the call site.
 *
 *  Two differences (S2): entries are big (rk×ck CellDTOs), so retention
 *  is bounded by a GLOBAL cell budget across all views via an
 *  insertion-ordered global LRU (globalLru: "viewId\0selKey", MRU at
 *  tail); a whole view's entries drop on close (evictView); a single
 *  entry over budget is never stored (debug-logged once). Callers store
 *  and install .slice() copies — the cached array must never be the live
 *  viewStates[].cells (post-fill writes would corrupt it). */
export interface BandEntry {
    revision: number;
    cells: (CellDTO | undefined)[];
    rk: string[][];
    ck: string[][];
    /** plan-34 B1 (r5-F6): sorted disjoint [lo,hi) data-row intervals the
     *  fill actually fetched — horizon-bounded fills cache PARTIAL matrices.
     *  A hit is complete only when coverage ⊇ the request region; a partial
     *  hit seeds the matrix and demand-fills the remainder. Absent = a
     *  legacy/hand-built entry assumed complete. */
    coverage?: [number, number][];
}

export class BandCache {
    private byView = new Map<string, Map<string, BandEntry>>();
    private globalLru = new Map<string, [string, string]>();
    private cellsTotal = 0;
    private loggedOverBudget = false;

    constructor(private readonly cellBudget = 262144, private readonly lru = 8) {}

    /** Candidate lookup without the revision gate — lets the caller decide
     *  whether probing the live revision is worth an extra RPC. */
    peek(viewId: string, selKey: string): BandEntry | null {
        return this.byView.get(viewId)?.get(selKey) ?? null;
    }

    /** Revision-gated hit; a stale entry is dropped eagerly (it can never
     *  hit again under a monotonic counter — undo-reduction is handled by
     *  the caller's stepHistory clear, not this gate). */
    get(viewId: string, selKey: string, revision: number): BandEntry | null {
        const pv = this.byView.get(viewId);
        const e = pv?.get(selKey);
        if (!pv || !e) return null;
        if (e.revision !== revision) { this.drop(pv, viewId, selKey, e); return null; }
        this.touch(viewId, selKey, pv, e);
        return e;
    }

    put(viewId: string, selKey: string, entry: BandEntry): void {
        if (entry.cells.length > this.cellBudget) {
            if (!this.loggedOverBudget) {
                this.loggedOverBudget = true;
                console.debug("[bandCache] entry over cell budget — not cached", { viewId, cells: entry.cells.length, budget: this.cellBudget });
            }
            return;
        }
        let pv = this.byView.get(viewId);
        if (!pv) { pv = new Map(); this.byView.set(viewId, pv); }
        const old = pv.get(selKey);
        if (old) this.drop(pv, viewId, selKey, old);
        pv.set(selKey, entry);
        this.cellsTotal += entry.cells.length;
        this.touch(viewId, selKey, pv, entry);
        while (pv.size > this.lru) {
            const k = pv.keys().next().value!;
            this.drop(pv, viewId, k, pv.get(k)!);
        }
        while (this.cellsTotal > this.cellBudget && this.globalLru.size) {
            const [gk, [v, s]] = this.globalLru.entries().next().value!;
            const epv = this.byView.get(v);
            const ee = epv?.get(s);
            if (epv && ee) this.drop(epv, v, s, ee); else this.globalLru.delete(gk);
        }
    }

    delete(viewId: string, selKey: string): void {
        const pv = this.byView.get(viewId);
        const e = pv?.get(selKey);
        if (pv && e) this.drop(pv, viewId, selKey, e);
    }

    /** Whole-view drop — view close / viewStates reap (closeViewTab,
     *  syncTabsWithViews sweep). */
    evictView(viewId: string): void {
        const pv = this.byView.get(viewId);
        if (!pv) return;
        for (const [k, e] of pv) {
            this.cellsTotal -= e.cells.length;
            this.globalLru.delete(viewId + "\0" + k);
        }
        this.byView.delete(viewId);
    }

    clear(): void { this.byView.clear(); this.globalLru.clear(); this.cellsTotal = 0; }

    private touch(viewId: string, selKey: string, pv: Map<string, BandEntry>, e: BandEntry): void {
        pv.delete(selKey); pv.set(selKey, e);
        const gk = viewId + "\0" + selKey;
        this.globalLru.delete(gk); this.globalLru.set(gk, [viewId, selKey]);
    }

    private drop(pv: Map<string, BandEntry>, viewId: string, selKey: string, e: BandEntry): void {
        pv.delete(selKey);
        this.cellsTotal -= e.cells.length;
        this.globalLru.delete(viewId + "\0" + selKey);
    }
}
