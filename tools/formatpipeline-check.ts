/* plan-25 D4 piece 1 — fmtrec / format-table / compiled-preset parity suite.
 * The bitwise layer is an optimization; the proof is that every
 * transformation is output-identical to the naive chain (formatCellValue +
 * string-field merge). Covers: fmtrec layout statics, pack/unpack,
 * interning injectivity + order-independence, quantization escapes,
 * palette/xfId saturation, per-op parity (mask-merge, XOR delta,
 * single-channel patch), corpus parity (kind × args × value classes) +
 * seeded spec fuzz, and mergeChannels vs the naive merge end-to-end.
 * Run: esbuild --bundle --platform=node + node (npm run test:formatpipeline).
 */
import {
  FormatTable, FMT_PIPELINE, PAINT_CHANNELS, FORMAT_CHANNELS,
  GRID_PAINT_CHANNELS,
  HOT_FIELDS, AUX_FIELDS, XFID_MAX,
  fieldValue, fieldMask, channelMask, recEqual, recDelta, recMaskMerge,
  changedFields, canonicalSpecs, mergeChannels,
  decodeChannelRuns, mergeChannelsRuns, ResolutionCache, FMT_NO_XF,
} from "../webview/formatPipeline";
// The canonical piece-2 encoder — bundled via esbuild --alias (npm run
// test:formatpipeline maps @om/channel-rle → om-runtime-ts/src/channelRle.ts,
// OM_TS_RUNTIME_DIR override). The ambient decl keeps `tsc --noEmit` green
// when the sibling checkout is absent (the bundled check then fails at
// esbuild, which is the honest signal).
declare module "@om/channel-rle" {
  export interface ChannelRunsBlock { palette: any[]; runs: [number, number][] }
  export const RLE_ELIDED: number;
  export function encodeChannelRuns(results: any[], base: number, nCells: number): ChannelRunsBlock;
}
import { encodeChannelRuns } from "@om/channel-rle";
import { formatCellValue, compileCellFormatter, compileNumberFormat, canonicalPresetKey } from "../webview/formatting";
import type { CellDTO } from "../webview/api";
import * as fs from "node:fs";
import * as path from "node:path";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const eq = (a: any, b: any, name: string) => ok(a === b, `${name} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

// Small deterministic PRNG (mulberry32) for spec fuzz.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---- Naive oracle: the flag-off merge path, replicated -------------------

function naiveMerge(cell: CellDTO, chans: Record<string, Record<string, any>>, key: string) {
  const fills = chans.fill ?? {}, fonts = chans.font_color ?? {};
  if (fills[key] != null) cell.fill = String(fills[key]);
  if (fonts[key] != null) cell.font_color = String(fonts[key]);
  let hasFmt = false;
  for (const ch of FORMAT_CHANNELS) {
    const v = (chans[ch] ?? {})[key];
    if (v != null) { (cell as any)[ch] = String(v); hasFmt = true; }
  }
  if (hasFmt) cell.display_value = formatCellValue(cell.value, cell, cell.kind);
}

function makeCell(value: any, kind: string): CellDTO {
  return { view_id: "v", cube_id: "c", row_key: [], col_key: [], addr: [], value, display_value: String(value ?? ""), kind, explain: { source: "rule", rule_body: null, error: null, depends: [] } };
}

// ---- fmtrec layout statics (the 66-bit bug must stay compile-checked) ----

{
  const sum = (fs: { bits: number }[]) => fs.reduce((a, f) => a + f.bits, 0);
  eq(sum(HOT_FIELDS), 64, "hot word field widths sum to exactly 64");
  eq(sum(AUX_FIELDS), 64, "aux word field widths sum to 64");
  eq(HOT_FIELDS.filter((f) => f.name !== "spare").length, 15, "hot word packs 15 fields");
  ok((HOT_FIELDS.find((f) => f.name === "spare")?.bits ?? 0) >= 0, "hot spare >= 0 bits");
  for (const [name, fields] of [["hot", HOT_FIELDS], ["aux", AUX_FIELDS]] as const) {
    let used = 0n;
    let overlap = false;
    for (const f of fields) {
      const mask = ((1n << BigInt(f.bits)) - 1n) << BigInt(f.shift);
      if ((used & mask) !== 0n) overlap = true;
      used |= mask;
    }
    ok(!overlap, `${name} word: no overlapping fields`);
  }
}

// ---- pack / unpack roundtrip + interning ---------------------------------

const table = new FormatTable();
{
  eq(table.entries.length, 1, "table starts with the default record at xfId 0");

  const specs = { fill: "#e8f4ff", font_color: "#222222", format_number: "preset:number(decimals=2; group=true)" };
  const rec = table.pack(canonicalSpecs(specs));
  ok(rec !== null, "paint+format tuple packs");
  if (rec) {
    ok(fieldValue(rec, "fill_idx") > 0, "fill palette idx assigned");
    ok(fieldValue(rec, "font_color_idx") > 0, "font_color palette idx assigned");
    ok(fieldValue(rec, "fmt_number_idx") > 0, "fmt_number palette idx assigned");
    eq(fieldValue(rec, "font_weight"), 0, "unfetched channel field stays default");
  }

  const a = table.intern(specs);
  const b = table.intern(specs);
  ok(a !== null && a === b, "identical specs intern to the same xfId");
  const c = table.intern({ font_color: "#222222", format_number: "preset:number(decimals=2; group=true)", fill: "#e8f4ff" });
  eq(c, a, "@-item/insertion order does not affect encoding (order-independence)");

  // Interning injectivity — render-different specs → distinct records.
  const distinct = [
    { fill: "#111111" }, { fill: "#222222" }, { fill: "#111111", font_color: "#fff" },
    { format_number: "preset:number(decimals=0)" }, { format_number: "preset:number(decimals=1)" },
    { format_number: "preset:percent(decimals=0)" }, { format_number: "preset:currency(code=USD)" },
    { format_text: "upper" }, { format_null: "dash" }, { format_error: "x" },
  ];
  const seen = new Set<number>();
  let allDistinct = true;
  for (const s of distinct) {
    const id = table.intern(s);
    if (id === null || seen.has(id)) allDistinct = false;
    seen.add(id!);
  }
  ok(allDistinct, "render-different specs intern to distinct xfIds");
  // …and distinct fmtrecs (no collisions in the packed rep).
  const recs = new Set<string>();
  let recsDistinct = true;
  for (const id of seen) {
    const e = table.entry(id);
    if (!e.rec) continue;
    const k = e.rec.hot.toString() + "/" + e.rec.aux.toString();
    if (recs.has(k)) recsDistinct = false;
    recs.add(k);
  }
  ok(recsDistinct, "render-different specs pack to distinct fmtrecs");
}

// ---- quantization + escape semantics --------------------------------------

{
  const escapes: [string, Record<string, string>][] = [
    ["font_weight=451 not divisible by 100", { font_weight: "451" }],
    ["font_weight=1600 above u4×100 range", { font_weight: "1600" }],
    ["text_rotation=30 not a multiple of 45", { text_rotation: "30" }],
    ["text_rotation=360 out of range", { text_rotation: "360" }],
    ["font_size=10.5 not an integer", { font_size: "10.5" }],
    ["text_indent=9 above u3 range", { text_indent: "9" }],
    ["text_h_align=justify not in enum", { text_h_align: "justify" }],
    ["unknown channel escapes", { databar: "blue" }],
  ];
  for (const [name, specs] of escapes) {
    const id = table.intern(specs);
    ok(id !== null && table.entry(id).escaped, `escape (not collapse): ${name}`);
  }
  // Representable quantized values pack losslessly.
  const w = table.intern({ font_weight: "400" });
  const r = table.intern({ text_rotation: "90" });
  ok(w !== null && fieldValue(table.entry(w).rec!, "font_weight") === 4, "font_weight 400 → 4 (÷100)");
  ok(r !== null && fieldValue(table.entry(r).rec!, "rotation") === 2, "rotation 90° → 2 (×45°)");
  // font_size >62pt lands in the aux extension palette — not an escape.
  const fs72 = table.intern({ font_size: "72" });
  ok(fs72 !== null && !table.entry(fs72).escaped, "font_size 72 packs via aux ext");
  if (fs72 !== null) {
    const rec = table.entry(fs72).rec!;
    ok(fieldValue(rec, "font_size") === 63 && fieldValue(rec, "font_size_ext_idx") > 0,
      "font_size 72: hot sentinel 63 + aux ext palette idx");
  }
  // Escaped records still render through the compiled formatter.
  const esc = table.intern({ font_weight: "451", format_number: "preset:percent(decimals=1)" })!;
  const e = table.entry(esc);
  eq(e.format(0.456, "number"), formatCellValue(0.456, { format_number: "preset:percent(decimals=1)" }, "number"),
    "escaped record renders identical to naive path");
}

// ---- palette exhaustion → escape ------------------------------------------

{
  const t = new FormatTable();
  // fmt_null_idx is 3 bits → 7 non-default palette slots.
  let lastOk = true, firstEsc = false;
  for (let i = 1; i <= 9; i++) {
    const id = t.intern({ format_null: `nullstyle${i}` });
    if (id === null) { lastOk = false; break; }
    if (i <= 7 && t.entry(id).escaped) lastOk = false;
    if (i === 8) firstEsc = t.entry(id).escaped;
  }
  ok(lastOk, "fmt_null palette holds 7 distinct specs");
  ok(firstEsc, "8th distinct fmt_null spec escapes (palette exhausted)");
}

// ---- xfId saturation → per-cell string fallback ----------------------------

{
  const t = new FormatTable();
  let saturated: number | null = null;
  for (let i = 0; i < XFID_MAX + 3; i++) {
    const id = t.intern({ [`weird_${i}`]: "x" }); // unknown channel → escaped entries
    if (id === null) { saturated = i; break; }
  }
  eq(saturated, XFID_MAX, `intern() returns null at ${XFID_MAX + 1} distinct formats`);
  ok(t.saturated, "saturation flag set");
  eq(t.entries.length, XFID_MAX + 1, "table holds u16-max + default entries");
  // …and mergeChannels degrades to per-cell string fields there.
  const cell = makeCell(1.25, "number");
  mergeChannels(t, cell, { format_number: { k: "preset:number(decimals=3)" } }, "k");
  eq(cell.xfId, undefined, "saturated merge leaves xfId unset");
  eq(cell.format_number, "preset:number(decimals=3)", "saturated merge writes legacy string field");
  eq(cell.display_value, formatCellValue(1.25, { format_number: "preset:number(decimals=3)" }, "number"),
    "saturated merge formats via the naive chain");
}

// ---- per-op parity: mask-merge / XOR delta / single-channel patch ---------

{
  const t = new FormatTable();
  const specsA = { fill: "#111111", font_color: "#222222", format_number: "preset:number(decimals=2)" };
  const specsB = { fill: "#333333", format_number: "preset:percent(decimals=1)" };
  const recA = t.pack(canonicalSpecs(specsA))!;
  const recB = t.pack(canonicalSpecs(specsB))!;
  ok(recA !== null && recB !== null, "op-parity fixtures pack");

  // mask-merge vs naive "merge the spec tuples, re-pack" —
  const mask = {
    hot: channelMask("fill").hot | channelMask("format_number").hot,
    aux: channelMask("fill").aux | channelMask("format_number").aux,
  };
  const merged = recMaskMerge(recA, mask, recB);
  const naiveMerged = t.pack(canonicalSpecs({ ...specsA, fill: specsB.fill, format_number: specsB.format_number }))!;
  ok(recEqual(merged, naiveMerged), "mask-merge == naive merge-then-repack");
  // …and identical rendered output through the interned entries.
  const idM = t.intern({ ...specsA, fill: specsB.fill, format_number: specsB.format_number })!;
  ok(recEqual(t.entry(idM).rec!, merged), "merged specs intern to the mask-merge fmtrec");
  eq(t.entry(idM).format(-0.5, "number"), formatCellValue(-0.5, specsB, "number"),
    "merged record renders identical to naive");

  // XOR delta — changed fields, no false positives. recB lacks font_color
  // (its default differs from A's) — compare against recB2 which shares it.
  const recB2 = t.pack(canonicalSpecs({ ...specsB, font_color: specsA.font_color }))!;
  const delta = recDelta(recA, recB2);
  const changed = changedFields(delta);
  ok(changed.includes("fill_idx") && changed.includes("fmt_number_idx"), "delta names changed fields");
  ok(!changed.includes("font_color_idx"), "unchanged field absent from delta");
  ok((delta.hot & ~fieldMask("fill_idx").hot & ~fieldMask("fmt_number_idx").hot) === 0n
      && delta.aux === 0n, "delta is exactly the changed field bits");

  // Single-channel patch vs full re-derive.
  const patched = recMaskMerge(recA, channelMask("fill"), t.pack(canonicalSpecs({ fill: "#999999" }))!);
  const rederived = t.pack(canonicalSpecs({ ...specsA, fill: "#999999" }))!;
  ok(recEqual(patched, rederived), "single-channel patch == re-derive");
  // Patch to absent (clear) = merge with the zero record's field.
  const cleared = recMaskMerge(recA, channelMask("fill"), { hot: 0n, aux: 0n });
  const naiveCleared = t.pack(canonicalSpecs({ font_color: "#222222", format_number: "preset:number(decimals=2)" }))!;
  ok(recEqual(cleared, naiveCleared), "channel-clear patch == re-derive without the channel");
}

// ---- corpus parity: every preset kind × args × value classes ---------------

{
  const numSpecs = [
    "general", "preset:number(decimals=0)", "preset:number(decimals=2; group=true; negative=parentheses)",
    "preset:number(decimals=4; group=false; negative=minus; zero=dash)",
    "preset:number(group=true;zero=dash)", "preset:number(decimals=2;decimals=6)",
    "preset:currency(code=USD; decimals=2)", "preset:currency(code=EUR; decimals=0; negative=parentheses)",
    "preset:percent(decimals=1)", "preset:percent(decimals=0)", "preset:percent()",
    "preset:scientific(decimals=2)", "preset:scientific(decimals=5)", "preset:scientific()",
    "preset:boolean(style=true_false)", "preset:boolean(style=yes_no)", "preset:boolean(style=one_zero)",
    "preset:date(pattern=yyyy-mm-dd)", "preset:time(pattern=hh:mm)", "preset:datetime(pattern=x)",
    "pattern:#,##0.00", "bogus-format", "preset:unknown()", "preset:currency()",
    "preset:number(decimals=x)", "'preset:number(decimals=3)'", "number", "percentage", "",
    "preset:number( decimals = 2 ; group = true )", // spacing variant → same canonical key
  ];
  const numValues = [0, 1.5, -42.75, 1234567.891234, -0.001, "text", "0.5", "-3.7", "abc", NaN, Infinity, 1e-10];
  const textSpecs = ["", "upper", "lower", "title", "truncate:5", "truncate:0", "truncate:abc", "weirdmask"];
  const textValues = ["hello world", "Mixed Case Here", "", "a", "exactly"];
  const nullSpecs = ["", "na", "dash", "other"];
  const errSpecs = ["", "1", "brackets"];

  let n = 0;
  const both = (fmt: { format_number?: string; format_text?: string; format_null?: string; format_error?: string },
                value: any, kind: string, name: string) => {
    const comp = compileCellFormatter(fmt);
    const want = formatCellValue(value, fmt, kind);
    const got = comp(value, kind);
    if (got !== want) { fail++; console.log(`FAIL ${name}: ${JSON.stringify(fmt)} ${JSON.stringify(value)}/${kind} → ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
    n++;
  };

  for (const s of numSpecs) for (const v of numValues) {
    both({ format_number: s }, v, "number", "num");
    both({ format_number: s }, v, "other", "num-other-kind"); // non-number kinds bypass the spec
  }
  for (const s of textSpecs) for (const v of textValues) both({ format_text: s }, v, "text", "text");
  for (const s of nullSpecs) {
    both({ format_null: s }, null, "number", "null");
    both({ format_null: s }, undefined, "text", "null");
  }
  for (const s of errSpecs) for (const v of ["#REF!", "boom", 0]) both({ format_error: s }, v, "error", "err");
  // Combined tuple — all four channels set at once.
  for (const s of numSpecs.slice(0, 8)) for (const v of numValues.slice(0, 6))
    both({ format_number: s, format_text: "upper", format_null: "na", format_error: "1" }, v, "number", "combined");
  ok(true, `corpus parity: ${n} spec×value×kind cases output-identical`);
}

// canonical key: surface variants collapse, arg order irrelevant
{
  eq(canonicalPresetKey("preset:number(decimals=2; group=true)"), canonicalPresetKey("preset:number( group = true ; decimals = 2 )"),
    "canonical spec key ignores arg order/spacing");
  ok(canonicalPresetKey("preset:number(decimals=2)") !== canonicalPresetKey("preset:number(decimals=3)"),
    "canonical key distinguishes args");
  ok(compileNumberFormat("preset:number(decimals=2)") === compileNumberFormat("preset:number( decimals = 2 )"),
    "compiled-preset cache shares canonical-equivalent specs");
}

// ---- seeded spec fuzz (differential culture) -------------------------------

{
  const rand = rng(0xd4);
  const kinds = ["general", "number", "currency", "percent", "scientific", "boolean", "date", "time", "datetime", "nope"];
  const argKeys = ["decimals", "group", "negative", "zero", "code", "style", "pattern", "bogus"];
  const argVals = ["0", "1", "2", "8", "true", "false", "minus", "parentheses", "normal", "dash", "USD", "yes_no", "x"];
  let checked = 0, bad = 0;
  for (let i = 0; i < 4000; i++) {
    const k = kinds[Math.floor(rand() * kinds.length)];
    const nArgs = Math.floor(rand() * 4);
    const args = Array.from({ length: nArgs }, () =>
      `${argKeys[Math.floor(rand() * argKeys.length)]}=${argVals[Math.floor(rand() * argVals.length)]}`).join("; ");
    const spec = rand() < 0.85 ? `preset:${k}(${args})` : `junk-${i}`;
    const vals = [0, 1.5, -2.5, "txt", "abc", NaN, 1e6, null];
    const kindsC = ["number", "text", "error", "empty"];
    for (const v of vals) for (const kind of kindsC) {
      const fmt = { format_number: spec };
      const want = formatCellValue(v, fmt, kind);
      const got = compileCellFormatter(fmt)(v, kind);
      if (got !== want) { bad++; if (bad < 5) console.log(`fuzz mismatch ${spec} ${JSON.stringify(v)}/${kind}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`); }
      checked++;
    }
  }
  eq(bad, 0, `spec fuzz: ${checked} cases output-identical`);
}

// ---- mergeChannels vs the naive merge, end to end --------------------------

{
  FMT_PIPELINE.enabled = true;
  const t = new FormatTable();
  const chans = {
    fill: { "[\"r1\"]\uf8ff[\"c1\"]": "#fff2cc", "[\"r2\"]\uf8ff[\"c1\"]": "#fce4ec" },
    font_color: { "[\"r1\"]\uf8ff[\"c1\"]": "#1a237e" },
    format_number: { "[\"r1\"]\uf8ff[\"c1\"]": "preset:percent(decimals=1)", "[\"r2\"]\uf8ff[\"c1\"]": "preset:number(decimals=3)" },
    format_null: { "[\"r3\"]\uf8ff[\"c1\"]": "dash" },
  };
  const fixtures: [any, string, string][] = [
    [0.456, "number", "[\"r1\"]\uf8ff[\"c1\"]"],
    [-1234.5, "number", "[\"r2\"]\uf8ff[\"c1\"]"],
    [null, "number", "[\"r3\"]\uf8ff[\"c1\"]"],
    ["plain", "text", "[\"r4\"]\uf8ff[\"c1\"]"],   // no channel entries at all
    ["eng-val", "number", "[\"r5\"]\uf8ff[\"c1\"]"],
  ];
  let mergedOk = true;
  for (const [value, kind, key] of fixtures) {
    const naive = makeCell(value, kind);
    const piped = makeCell(value, kind);
    naiveMerge(naive, chans, key);
    mergeChannels(t, piped, chans, key);
    const e = piped.xfId != null ? t.entry(piped.xfId) : null;
    const gotFill = e ? e.fill : piped.fill ?? null;
    const gotColor = e ? e.fontColor : piped.font_color ?? null;
    if (piped.display_value !== naive.display_value) mergedOk = false;
    if (gotFill !== (naive.fill ?? null)) mergedOk = false;
    if (gotColor !== (naive.font_color ?? null)) mergedOk = false;
    if (kind === "number" && key.includes("r5") && piped.display_value !== naive.display_value) mergedOk = false;
  }
  ok(mergedOk, "mergeChannels == naive merge (display_value + resolved paints)");
  // fill-only cells must NOT recompute display_value (hasFmt semantics).
  const naive = makeCell("engine-supplied", "number");
  naive.display_value = "engine-supplied";
  const piped = makeCell("engine-supplied", "number");
  piped.display_value = "engine-supplied";
  naiveMerge(naive, { fill: { k: "#abc" } }, "k");
  mergeChannels(t, piped, { fill: { k: "#abc" } }, "k");
  eq(piped.display_value, naive.display_value, "fill-only snap leaves engine display_value");
  // Prior-prop retention: a snap omitting a channel keeps the old value.
  const c2 = makeCell(1, "number");
  mergeChannels(t, c2, { fill: { k: "#111" }, format_number: { k: "preset:percent()" } }, "k");
  mergeChannels(t, c2, { format_number: { k: "preset:number(decimals=0)" } }, "k");
  const e2 = t.entry(c2.xfId!);
  eq(e2.fill, "#111", "omitted channel retains prior merged value");
  eq(c2.display_value, formatCellValue(1, { format_number: "preset:number(decimals=0)" }, "number"),
    "second merge reformats on the merged specs");
}

// ---- piece 2: channels_rle — decode + merge parity vs the canonical encoder --

{
  FMT_PIPELINE.enabled = true;
  const W = 3, H = 5, nCells = W * H;
  const keyAt = (i: number) => `[\"r${Math.floor(i / W)}\"]\uf8ff[\"c${i % W}\"]`;
  // Per-channel evaluate_cells result streams — object entries ({value}),
  // raw scalars, nulls — covering run structure, elision and dedup.
  const chanResults: Record<string, any[]> = {
    fill:          Array.from({ length: nCells }, (_, i) => ({ value: i < 9 ? "#fff2cc" : null })),
    font_color:    Array.from({ length: nCells }, (_, i) => ({ value: i % 3 === 0 ? "#1a237e" : "#222222" })),
    format_number: Array.from({ length: nCells }, (_, i) => ({ value: i % 4 === 0 ? "preset:number(decimals=2)" : null })),
    format_text:   Array.from({ length: nCells }, () => ({ value: null })),
    format_null:   Array.from({ length: nCells }, (_, i) => (i === 7 ? { value: "dash" } : null)),
    format_error:  Array.from({ length: nCells }, () => null),
  };
  // Fat map (the naive feed) + RLE (the pipeline feed) over identical results.
  const fat: Record<string, Record<string, any>> = {};
  const rle: Record<string, { palette: any[]; runs: [number, number][] }> = {};
  for (const ch of GRID_PAINT_CHANNELS) {
    const res = chanResults[ch] ?? [];
    const map: Record<string, any> = {};
    for (let i = 0; i < nCells; i++) {
      const r = res[i];
      const v = r && typeof r === "object" ? (r.value ?? null) : r;
      if (v !== null && v !== undefined) map[keyAt(i)] = v;
    }
    fat[ch] = map;
    rle[ch] = encodeChannelRuns(res, 0, nCells);
  }
  // decode(rle) must equal the fat-map projection cell-for-cell.
  for (const ch of GRID_PAINT_CHANNELS) {
    const decoded = decodeChannelRuns(rle[ch], nCells);
    const same = decoded.every((v, i) => {
      const r = chanResults[ch][i];
      const want = r && typeof r === "object" ? (r.value ?? null) : r;
      return (v ?? null) === (want ?? null);
    });
    ok(same, `channels_rle decode parity: ${ch}`);
  }
  // mergeChannelsRuns(rle) == mergeChannels(fat) over a mixed band —
  // identical display_value AND identical xfId (same table ⇒ same ids).
  const t2 = new FormatTable();
  const fatCells: CellDTO[] = [], rleCells: CellDTO[] = [];
  for (let i = 0; i < nCells; i++) {
    const v = i % 3 ? i * 0.5 : null;
    const kind = typeof v === "number" ? "number" : "empty";
    fatCells.push(makeCell(v, kind));
    rleCells.push(makeCell(v, kind));
  }
  for (let i = 0; i < nCells; i++) mergeChannels(t2, fatCells[i], fat, keyAt(i));
  mergeChannelsRuns(t2, (i) => rleCells[i], nCells, rle);
  let same = true;
  for (let i = 0; i < nCells; i++) {
    const a = fatCells[i], b = rleCells[i];
    if (a.display_value !== b.display_value || a.xfId !== b.xfId) {
      same = false;
      console.log(`  cell ${i}: fat {xfId=${a.xfId}, dv=${a.display_value}} vs rle {xfId=${b.xfId}, dv=${b.display_value}}`);
    }
  }
  ok(same, "mergeChannelsRuns(channels_rle) == mergeChannels(channels) — same xfIds, same display_value");
  // Run-granular interning: a uniform band interns once per run combination.
  const t3 = new FormatTable();
  let internCalls = 0;
  const origIntern = t3.intern.bind(t3);
  t3.intern = (s: any) => { internCalls++; return origIntern(s); };
  const uniCells = Array.from({ length: nCells }, () => makeCell(1, "number"));
  mergeChannelsRuns(t3, (i) => uniCells[i], nCells,
    { fill: { palette: ["#eeeeee"], runs: [[0, nCells]] } });
  eq(internCalls, 1, "uniform band: resolved spec interns exactly once per run");
  // Prior-merge memoization still respects per-cell prior specs (re-merge on
  // an already-painted cell keeps the omitted channel's prior value).
  const t4 = new FormatTable();
  const c0 = makeCell(2, "number");
  mergeChannels(t4, c0, { fill: { k: "#111111" }, format_number: { k: "preset:percent(decimals=1)" } }, "k");
  const c1 = makeCell(2, "number");
  mergeChannels(t4, c1, { fill: { k: "#111111" }, format_number: { k: "preset:percent(decimals=1)" } }, "k");
  const cells2 = [c0, c1];
  mergeChannelsRuns(t4, (i) => cells2[i], 2,
    { format_number: { palette: ["preset:number(decimals=0)"], runs: [[0, 2]] } });
  eq(t4.entry(c0.xfId!).fill, "#111111", "RLE re-merge retains prior fill");
  eq(c0.display_value, c1.display_value, "RLE re-merge memo handles prior specs");
}

// ---- piece 3: ResolutionCache — revision keying, LRU bound, load clear -----

{
  const cache = new ResolutionCache(3);
  const xf = new Uint32Array([1, 2, FMT_NO_XF]);
  cache.put("v1", "sel-a", { revision: 5, xf });
  ok(cache.peek("v1", "sel-a") !== null, "cache peek sees stored entry");
  eq(cache.get("v1", "sel-a", 5)?.xf[1], 2, "revision match hits");
  ok(cache.get("v1", "sel-b", 5) === null, "other page selection misses");
  cache.put("v1", "sel-b", { revision: 6, xf });
  // The DoD negative case: a value edit bumps eval_workspace_revision → the
  // stale entry misses AND is dropped eagerly (it can never hit again).
  ok(cache.get("v1", "sel-a", 6) === null, "stale revision misses (edit invalidates)");
  ok(cache.peek("v1", "sel-a") === null, "stale entry dropped eagerly");
  cache.put("v1", "sel-c", { revision: 6, xf });
  cache.put("v1", "sel-d", { revision: 6, xf });
  cache.put("v1", "sel-e", { revision: 6, xf });
  ok(cache.peek("v1", "sel-b") === null, "LRU bound evicts the oldest selection");
  ok(cache.peek("v1", "sel-e") !== null, "LRU keeps the newest selection");
  ok(cache.get("v2", "sel-a", 6) === null, "views key independently");
  cache.delete("v1", "sel-e");
  ok(cache.peek("v1", "sel-e") === null, "delete() drops a single entry (mid-fill flip)");
  cache.clear();
  ok(cache.peek("v1", "sel-d") === null, "clear() drops everything (workspace load reset)");
  eq(FMT_NO_XF, 0xffffffff, "FMT_NO_XF sentinel fits Uint32");
}

// ---- decorator registry: renderer reads no channel names -------------------

{
  const gridSrc = fs.readFileSync(path.join(__dirname, "..", "webview", "components", "multilevelGrid.ts"), "utf8");
  const leaks = /cell\??\.(fill|font_color|format_number|format_text|format_null|format_error)\b/.exec(gridSrc);
  ok(!leaks, `multilevelGrid reads no channel props directly${leaks ? ` (found ${leaks[0]})` : ""}`);
  ok(gridSrc.includes("paintCell("), "multilevelGrid paints through the decorator registry");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
