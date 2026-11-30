#!/usr/bin/env node
// migrate-catalog-v2.mjs — one-shot codemod: record v1 → record v2.
// description → summary; adds typed `arguments` + `returns` per the SIG
// table below (authored against engine.zig impls); re-emits keys in
// canonical order. Refuses to run if a file already has `summary`
// unless --force. Existing `arguments` descriptions are preserved —
// the spec only adds type/required/variadic.
//
// SIG shorthand per arg: [name, type, description] — flags appended as
// a 4th object { req: false, var: true } when non-default.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const FORCE = process.argv.includes("--force");
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "shared", "function-catalog", "functions");

// arg helpers
const A = (name, type, description, flags) => ({ name, type, description, ...flags });
const R = (type, description) => ({ type, description });

// variadic aggregate tail — the engine iterates all args
const VAR_VALUES = ["values", "numeric_series", "Values to aggregate; may be a series or repeated arguments.", { var: true }];

const SIG = {
  ABS:       { a: [A("x","number","Value whose absolute value is returned.")], r: R("number","Non-negative magnitude of x.") },
  ACOS:      { a: [A("x","number","Cosine value in [-1, 1].")], r: R("number","Angle in radians whose cosine is x.") },
  AND:       { a: [A("bools","boolean","Conditions to test; all must be true.",{var:true})], r: R("boolean","True when every argument is true.") },
  ASIN:      { a: [A("x","number","Sine value in [-1, 1].")], r: R("number","Angle in radians whose sine is x.") },
  ATAN:      { a: [A("x","number","Tangent value.")], r: R("number","Angle in radians whose tangent is x.") },
  ATAN2:     { a: [A("x","number","X coordinate."), A("y","number","Y coordinate.")], r: R("number","Angle in radians from the x-axis to (x, y).") },
  AVERAGE:   { a: [A(...VAR_VALUES)], r: R("number","Arithmetic mean of the numeric values.") },
  AXIS_SIZE: { a: [A("range","reference","Range or cell reference to measure."), A("axis","number","Axis index (0-based) into the reference's dimensions.")], r: R("number","Number of items along the given axis.") },
  CEILING:   { a: [A("x","number","Value to round up."), A("significance","number","Multiple to round toward.")], r: R("number","Smallest multiple of significance ≥ x.") },
  CHAR:      { a: [A("code","number","Character code (1–255).")], r: R("text","Single-character string for the code.") },
  CHOOSE:    { a: [A("index","number","1-based position of the value to return."), A("values","any","Candidate values; the index selects one.",{var:true})], r: R("any","The value at the given index, unchanged.") },
  CLEAR_SEED:{ a: [], r: R("boolean","Confirmation that the function seed was cleared.") },
  CODE:      { a: [A("text","text","String whose first character's code is returned.")], r: R("number","Character code of the first character.") },
  COLORMAP:  { a: [A("palette","text","Named palette to sample."), A("position","number","Position within the palette (0–1 or index).")], r: R("text","Color string sampled from the palette.") },
  CONCAT:    { a: [A("texts","text","Text fragments to concatenate.",{var:true})], r: R("text","All fragments joined with no separator.") },
  CONCATENATE:{a: [A("texts","text","Text fragments to concatenate.",{var:true})], r: R("text","All fragments joined with no separator.") },
  COS:       { a: [A("x","number","Angle in radians.")], r: R("number","Cosine of x.") },
  COUNT:     { a: [A(...VAR_VALUES)], r: R("number","Count of numeric values.") },
  COUNTA:    { a: [A("values","series","Values to count; non-empty cells only.",{var:true})], r: R("number","Count of non-empty values.") },
  COUNTIF:   { a: [A("range","reference","Cells to test."), A("criterion","any","Condition each cell must satisfy.")], r: R("number","Count of cells matching the criterion.") },
  COUNTIFS:  { a: [A("range1","reference","First range to test."), A("criterion1","any","Condition for range1."), A("pairs","any","Additional (range, criterion) pairs.",{var:true})], r: R("number","Count of cells matching all criteria.") },
  DATE:      { a: [A("year","number","Full year."), A("month","number","Month 1–12."), A("day","number","Day of month.")], r: R("date","Serial date value.") },
  DAY:       { a: [A("date","date","Date to extract from.")], r: R("number","Day of month (1–31).") },
  DEGREES:   { a: [A("x","number","Angle in radians.")], r: R("number","Angle in degrees.") },
  EOMONTH:   { a: [A("date","date","Start date."), A("months","number","Months to add (may be negative).")], r: R("date","Serial of the last day of the resulting month.") },
  EXP:       { a: [A("x","number","Exponent.")], r: R("number","e raised to x.") },
  FALSE:     { a: [], r: R("boolean","The false value.") },
  FIND:      { a: [A("find_text","text","Substring to locate."), A("within_text","text","Text to search."), A("start","number","1-based position to start from.",{req:false})], r: R("number","1-based position of find_text, or an error.") },
  FLOOR:     { a: [A("x","number","Value to round down."), A("significance","number","Multiple to round toward.")], r: R("number","Largest multiple of significance ≤ x.") },
  HSV2RGB:   { a: [A("h","number","Hue 0–360."), A("s","number","Saturation 0–1."), A("v","number","Value 0–1.")], r: R("text","RGB color string.") },
  IF:        { a: [A("condition","boolean","Condition to test."), A("value_if_true","any","Returned when condition is true."), A("value_if_false","any","Returned when condition is false.")], r: R("any","One of the two branches, unchanged.") },
  IFERROR:   { a: [A("value","any","Expression to evaluate."), A("fallback","any","Returned when value errors.")], r: R("any","value, or fallback on error.") },
  INDEX:     { a: [A("range","reference","Range to index."), A("position","number","1-based position in the range.")], r: R("any","Value at the position.") },
  INT:       { a: [A("x","number","Value to truncate toward −∞.")], r: R("number","Integer part of x.") },
  IRR:       { a: [A("values","numeric_series","Cash flows in period order; must contain at least one sign change."), A("guess","number","Starting rate for the solver.",{req:false})], r: R("number","Internal rate of return per period.") },
  JOIN:      { a: [A("separator","text","Separator between values; default ','.",{req:false}), A("values","any","Values to join.",{var:true})], r: R("text","Values joined by the separator.") },
  LABEL:     { a: [A("dimension","reference","Dimension whose label is returned.",{req:false})], r: R("text","Dimension label.") },
  LEFT:      { a: [A("text","text","Source text."), A("num_chars","number","Characters to take; default 1.",{req:false})], r: R("text","Leftmost num_chars characters.") },
  LEN:       { a: [A("text","text","Text to measure.")], r: R("number","Character count.") },
  LENGTH:    { a: [A("range","reference","Range to measure.")], r: R("number","Number of cells in the range.") },
  LN:        { a: [A("x","number","Positive value.")], r: R("number","Natural logarithm of x.") },
  LOG:       { a: [A("x","number","Positive value."), A("base","number","Logarithm base; default 10.",{req:false})], r: R("number","Logarithm of x in the given base.") },
  LOG10:     { a: [A("x","number","Positive value.")], r: R("number","Base-10 logarithm of x.") },
  LOOKUP:    { a: [A("key","any","Value to search for."), A("range","reference","Range to search."), A("search_axis","number","0 = first column (VLOOKUP-style), 1 = first row."), A("return_offset","number","Offset into the matched row/column to return."), A("exact","boolean","Require exact match.",{req:false})], r: R("any","Value at the matched offset.") },
  LOWER:     { a: [A("text","text","Text to lower-case.")], r: R("text","Lower-cased text.") },
  MATCH:     { a: [A("value","any","Value to find."), A("range","reference","Range to search."), A("type","number","Match mode (0 = exact).",{req:false})], r: R("number","1-based position of the match.") },
  MAX:       { a: [A(...VAR_VALUES)], r: R("number","Largest value.") },
  MID:       { a: [A("text","text","Source text."), A("start","number","1-based start position."), A("num_chars","number","Characters to take.")], r: R("text","Substring of num_chars from start.") },
  MIN:       { a: [A(...VAR_VALUES)], r: R("number","Smallest value.") },
  MOD:       { a: [A("x","number","Dividend."), A("divisor","number","Divisor.")], r: R("number","Remainder of x ÷ divisor.") },
  MONTH:     { a: [A("date","date","Date to extract from.")], r: R("number","Month (1–12).") },
  NOT:       { a: [A("x","boolean","Value to negate.")], r: R("boolean","Logical negation of x.") },
  NOW:       { a: [], r: R("date","Current date and time as a serial.") },
  NPV:       { a: [A("rate","number","Discount rate per period (0.1 = 10%)."), A("cashflows","numeric_series","Future periodic cash flows in order; each position i is discounted by (1+r)^i.",{var:true})], r: R("number","Present value of the cash flows.") },
  OFFSET:    { a: [A("reference","reference","Anchor cell or range."), A("rows","number","Rows to shift (may be negative)."), A("cols","number","Columns to shift."), A("height","number","Result height.",{req:false}), A("width","number","Result width.",{req:false})], r: R("reference","Shifted reference.") },
  OR:        { a: [A("bools","boolean","Conditions to test; any may be true.",{var:true})], r: R("boolean","True when at least one argument is true.") },
  PI:        { a: [], r: R("number","π = 3.14159…") },
  POS:       { a: [A("dimension","reference","Dimension to query.")], r: R("number","Current position within the dimension.") },
  POSMAX:    { a: [A("dimension","reference","Dimension to query.")], r: R("number","Number of items in the dimension.") },
  POWER:     { a: [A("base","number","Base value."), A("exponent","number","Exponent.")], r: R("number","base raised to exponent.") },
  PROPER:    { a: [A("text","text","Text to title-case.")], r: R("text","Title-cased text.") },
  QUOTIENT:  { a: [A("numerator","number","Dividend."), A("denominator","number","Divisor.")], r: R("number","Integer quotient (truncated).") },
  RADIANS:   { a: [A("x","number","Angle in degrees.")], r: R("number","Angle in radians.") },
  RAND:      { a: [], r: R("number","Pseudo-random value in [0, 1); volatile.") },
  RANDBETWEEN:{a: [A("bottom","number","Lower bound (inclusive)."), A("top","number","Upper bound (inclusive).")], r: R("number","Pseudo-random integer in [bottom, top].") },
  REF:       { a: [A("reference","reference","Cell or range to read.")], r: R("any","Value at the reference.") },
  REPLACE:   { a: [A("text","text","Source text."), A("start","number","1-based position to replace at."), A("num_chars","number","Characters to replace."), A("new_text","text","Replacement text.")], r: R("text","Text with the span replaced.") },
  REPT:      { a: [A("text","text","Text to repeat."), A("times","number","Repetition count.")], r: R("text","Text repeated times times.") },
  RGB:       { a: [A("r","number","Red 0–255."), A("g","number","Green 0–255."), A("b","number","Blue 0–255.")], r: R("text","Color string for cell paint.") },
  RIGHT:     { a: [A("text","text","Source text."), A("num_chars","number","Characters to take; default 1.",{req:false})], r: R("text","Rightmost num_chars characters.") },
  ROUND:     { a: [A("x","number","Value to round."), A("digits","number","Decimal places.")], r: R("number","x rounded to digits places.") },
  ROUNDDOWN: { a: [A("x","number","Value to round."), A("digits","number","Decimal places.")], r: R("number","x rounded toward zero to digits places.") },
  ROUNDUP:   { a: [A("x","number","Value to round."), A("digits","number","Decimal places.")], r: R("number","x rounded away from zero to digits places.") },
  SEED:      { a: [A("n","number","Seed value for the RAND/RANDBETWEEN stream.")], r: R("number","The seed value n.") },
  SHAPE:     { a: [A("range","reference","Range whose shape is returned.")], r: R("numeric_series","Per-axis item counts.") },
  SIGN:      { a: [A("x","number","Value to test.")], r: R("number","−1, 0 or 1 as x is negative, zero, positive.") },
  SIN:       { a: [A("x","number","Angle in radians.")], r: R("number","Sine of x.") },
  SLICE:     { a: [A("range","reference","Range to measure."), A("axis","number","Axis index (0-based).")], r: R("number","Number of items along the axis.") },
  SQRT:      { a: [A("x","number","Non-negative value.")], r: R("number","Square root of x.") },
  SUBSTITUTE:{ a: [A("text","text","Source text."), A("old_text","text","Substring to replace."), A("new_text","text","Replacement."), A("instance","number","Which occurrence to replace; all when omitted.",{req:false})], r: R("text","Text with substitution applied.") },
  SUM:       { a: [A(...VAR_VALUES)], r: R("number","Total of the values.") },
  SUMIF:     { a: [A("range","reference","Cells to test."), A("criterion","any","Condition each cell must satisfy."), A("sum_range","reference","Cells to sum; defaults to range.",{req:false})], r: R("number","Sum of cells whose test cells match.") },
  SUMIFS:    { a: [A("sum_range","reference","Cells to sum."), A("range1","reference","First range to test."), A("criterion1","any","Condition for range1."), A("pairs","any","Additional (range, criterion) pairs.",{var:true})], r: R("number","Sum over cells matching all criteria.") },
  TAN:       { a: [A("x","number","Angle in radians.")], r: R("number","Tangent of x.") },
  TEXT:      { a: [A("value","number","Value to format."), A("format","text","Format pattern.")], r: R("text","Formatted value as text.") },
  TODAY:     { a: [], r: R("date","Current date as a serial.") },
  TRIM:      { a: [A("text","text","Text to clean.")], r: R("text","Text with outer and doubled spaces removed.") },
  TRUE:      { a: [], r: R("boolean","The true value.") },
  TRUNC:     { a: [A("x","number","Value to truncate."), A("digits","number","Decimal places; default 0.",{req:false})], r: R("number","x truncated to digits places.") },
  UPPER:     { a: [A("text","text","Text to upper-case.")], r: R("text","Upper-cased text.") },
  VALUE:     { a: [A("text","text","Numeric text to convert.")], r: R("number","Numeric value of the text.") },
  WEEKDAY:   { a: [A("date","date","Date to extract from."), A("type","number","Numbering scheme for weekdays.",{req:false})], r: R("number","Weekday number per type.") },
  WEEKNUM:   { a: [A("date","date","Date to extract from."), A("type","number","Week-start convention.",{req:false})], r: R("number","Week number of the year.") },
  XIRR:      { a: [A("values","numeric_series","Cash flows paired with dates."), A("dates","series","Dates of each cash flow, same length as values."), A("guess","number","Starting rate for the solver.",{req:false})], r: R("number","Internal rate of return for irregular dates.") },
  XLS_COLUMNS:{a: [A("range","reference","Range to measure.")], r: R("number","Column count of the range.") },
  XLS_HLOOKUP:{a: [A("key","any","Value to search for in the first row."), A("range","reference","Range to search."), A("row_offset","number","Row offset into the match."), A("exact","boolean","Require exact match.",{req:false})], r: R("any","Value at the matched row offset.") },
  XLS_INDEX: { a: [A("range","reference","Range to index."), A("position","number","1-based position in the range.")], r: R("any","Value at the position.") },
  XLS_ROWS:  { a: [A("range","reference","Range to measure.")], r: R("number","Row count of the range.") },
  XLS_VLOOKUP:{a: [A("key","any","Value to search for in the first column."), A("range","reference","Range to search."), A("col_offset","number","Column offset into the match."), A("exact","boolean","Require exact match.",{req:false})], r: R("any","Value at the matched column offset.") },
  XOR:       { a: [A("bools","boolean","Conditions to test.",{var:true})], r: R("boolean","True when an odd number of arguments are true.") },
  YEAR:      { a: [A("date","date","Date to extract from.")], r: R("number","Full year.") },
};

const KEY_ORDER = ["name","aliases","also_known_as","summary","details","syntax","arguments","returns","formula","examples","see_also","classification","familiar"];

// syntax patches — variadic fns whose syntax must show the … tail,
// plus placeholder-arg fixes
const SYNTAX_FIX = {
  SUM: "SUM(values…)", AVERAGE: "AVERAGE(values…)", AVG: "AVG(values…)",
  MIN: "MIN(values…)", MAX: "MAX(values…)", COUNT: "COUNT(values…)",
  COUNTA: "COUNTA(values…)", MATCH: "MATCH(value, range, [type])",
  NPV: "NPV(rate, cashflows…)",
};

let changed = 0, skipped = 0;
for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".yaml")).sort()) {
  const fp = path.join(DIR, file);
  const name = file.replace(/\.yaml$/, "").toUpperCase();
  const rec = parse(fs.readFileSync(fp, "utf8"), { uniqueKeys: true });
  if (rec.summary !== undefined && !FORCE) { skipped++; continue; }
  const spec = SIG[name];
  if (!spec) { console.error(`no SIG spec for ${name}`); process.exitCode = 1; continue; }

  const out = {};
  out.name = rec.name;
  if (rec.aliases) out.aliases = rec.aliases;
  if (rec.also_known_as) out.also_known_as = rec.also_known_as;
  out.summary = rec.summary ?? rec.description;
  if (rec.details) out.details = rec.details;
  out.syntax = SYNTAX_FIX[name] ?? rec.syntax;

  // merge: spec supplies structure; existing entries keep their descriptions
  const prevArgs = new Map((rec.arguments ?? []).map((a) => [a.name, a]));
  out.arguments = spec.a.map((s) => {
    const prev = prevArgs.get(s.name);
    const arg = { name: s.name, type: s.type,
      required: !(s.req === false || prev?.required === false || prev?.optional === true),
      description: prev?.description ?? s.description };
    if (s.var) arg.variadic = true;
    return arg;
  });
  out.returns = rec.returns ?? spec.r;

  if (rec.formula) out.formula = rec.formula;
  if (rec.examples) {
    // v1 string examples → v2 objects
    out.examples = rec.examples.map((ex) =>
      typeof ex === "string" ? { expression: ex } : ex);
  }
  if (rec.see_also) out.see_also = rec.see_also;
  out.classification = rec.classification;
  if (rec.familiar) out.familiar = rec.familiar;

  fs.writeFileSync(fp, stringify(out, { lineWidth: 0 }));
  changed++;
}
console.log(`migrated ${changed} files, skipped ${skipped} (already v2)`);
if (process.exitCode) console.log("SIG table incomplete — fix and re-run with --force");
