#!/usr/bin/env node
// scaffold-function-catalog.mjs — ONE-SHOT bootstrap (adr-0015).
// Emits shared/function-catalog/{schema.json,classifications.yaml,functions/*.yaml}
// from the embedded seed table (transcribed from plan-20261130-1649 iteration-3
// matrix + the familiarity research) and asserts coverage against the engine's
// function_dispatch_map. After seeding, the YAML files are the truth — this
// tool must not be re-run over hand-edited files (it refuses if the dir exists).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "shared", "function-catalog");
const ENG = process.env.OM_ENGINE_ZIG || path.join(ROOT, "..", "om-engine-zig-dev");
const ENGINE_ZIG = path.join(ENG, "src", "engine.zig");

// --- seed table -------------------------------------------------------------
// n: canonical name · syn: signature · d: description
// o/s/det: iteration-3 tags · dv: det provenance (seeded|engine-verified)
// al: dispatch aliases · aka: also_known_as labels · x: excel · q: quantrix
// (x/q omitted where no real equivalent is verified)
const SEED = [
  // aggregate · numeric
  { n:"SUM", syn:"SUM(values)", d:"Sum of the given values.", o:"aggregate", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"AVERAGE", al:["AVG"], syn:"AVERAGE(values)", d:"Arithmetic mean of the given values.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical", q:"Statistical" },
  { n:"COUNT", syn:"COUNT(values)", d:"Count of numeric values in the given values.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical", q:"Statistical" },
  { n:"COUNTIF", syn:"COUNTIF(range, criterion)", d:"Count of cells in range that satisfy the criterion.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical", q:"Statistical" },
  { n:"COUNTIFS", syn:"COUNTIFS(range1, criterion1, ...)", d:"Count of cells satisfying all range/criterion pairs.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical" },
  { n:"SUMIF", syn:"SUMIF(range, criterion, [sum_range])", d:"Sum of cells in range that satisfy the criterion.", o:"aggregate", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Statistical" },
  { n:"SUMIFS", syn:"SUMIFS(sum_range, range1, criterion1, ...)", d:"Sum of cells satisfying all range/criterion pairs.", o:"aggregate", s:"numeric", det:"deterministic", x:"Math & Trig" },
  { n:"MAX", syn:"MAX(values)", d:"Largest of the given values.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical", q:"Statistical" },
  { n:"MIN", syn:"MIN(values)", d:"Smallest of the given values.", o:"aggregate", s:"numeric", det:"deterministic", x:"Statistical", q:"Statistical" },
  // aggregate · value
  { n:"COUNTA", syn:"COUNTA(values)", d:"Count of non-empty values, regardless of type.", o:"aggregate", s:"value", det:"deterministic", x:"Statistical", q:"Statistical" },
  // compute · numeric
  { n:"ABS", syn:"ABS(x)", d:"Absolute value of a number.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"ACOS", syn:"ACOS(x)", d:"Arccosine of a number, in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"ASIN", syn:"ASIN(x)", d:"Arcsine of a number, in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"ATAN", syn:"ATAN(x)", d:"Arctangent of a number, in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"ATAN2", syn:"ATAN2(x, y)", d:"Arctangent of the point (x, y), in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"CEILING", syn:"CEILING(x, significance)", d:"Rounds a number up to the nearest multiple of significance.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"COS", syn:"COS(x)", d:"Cosine of an angle given in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"DEGREES", syn:"DEGREES(x)", d:"Converts radians to degrees.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"EXP", syn:"EXP(x)", d:"Euler's number raised to the given power.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"FLOOR", syn:"FLOOR(x, significance)", d:"Rounds a number down to the nearest multiple of significance.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"INT", syn:"INT(x)", d:"Rounds a number down to the nearest integer.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"LN", syn:"LN(x)", d:"Natural logarithm of a number.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig" },
  { n:"LOG", syn:"LOG(x, [base])", d:"Logarithm of a number in the given base (default 10).", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"LOG10", syn:"LOG10(x)", d:"Base-10 logarithm of a number.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"MOD", syn:"MOD(x, divisor)", d:"Remainder after division; result has the sign of the divisor.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"PI", syn:"PI()", d:"The constant pi (~3.14159265358979).", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"POWER", syn:"POWER(base, exponent)", d:"Base raised to the given exponent.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"QUOTIENT", syn:"QUOTIENT(numerator, denominator)", d:"Integer part of a division, without the remainder.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig" },
  { n:"RADIANS", syn:"RADIANS(x)", d:"Converts degrees to radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"RAND", syn:"RAND([seed])", d:"Random number in [0, 1). Pass a seed for a reproducible draw — deterministic per call site and identical across engines.", o:"compute", s:"numeric", det:"volatile", dv:"engine-verified", x:"Math & Trig", q:"Math" },
  { n:"RANDBETWEEN", syn:"RANDBETWEEN(bottom, top[, seed])", d:"Random integer between bottom and top, inclusive. Pass a seed for a reproducible draw — deterministic per call site and identical across engines.", o:"compute", s:"numeric", det:"volatile", dv:"engine-verified", x:"Math & Trig" },
  { n:"ROUND", syn:"ROUND(x, digits)", d:"Rounds a number to the given number of digits.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"ROUNDDOWN", syn:"ROUNDDOWN(x, digits)", d:"Rounds a number toward zero to the given number of digits.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"ROUNDUP", syn:"ROUNDUP(x, digits)", d:"Rounds a number away from zero to the given number of digits.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"SIGN", syn:"SIGN(x)", d:"Sign of a number: -1, 0, or +1.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"SIN", syn:"SIN(x)", d:"Sine of an angle given in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"SQRT", syn:"SQRT(x)", d:"Square root of a non-negative number.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  { n:"TAN", syn:"TAN(x)", d:"Tangent of an angle given in radians.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Trigonometric" },
  { n:"TRUNC", syn:"TRUNC(x, [digits])", d:"Truncates a number to the given precision by removing the fractional part.", o:"compute", s:"numeric", det:"deterministic", x:"Math & Trig", q:"Math" },
  // compute · textual
  { n:"CHAR", syn:"CHAR(code)", d:"Character for the given character-set code.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"CODE", syn:"CODE(text)", d:"Numeric code of the first character of the text.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"CONCAT", syn:"CONCAT(text1, text2, ...)", d:"Joins text values into one string.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"CONCATENATE", syn:"CONCATENATE(text1, text2, ...)", d:"Joins text values into one string.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"FIND", syn:"FIND(find_text, within_text, [start])", d:"Position of the first occurrence of find_text within within_text (case-sensitive).", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"JOIN", syn:"JOIN([separator,] value1, value2, ...)", d:"Concatenates list values into text, inserting the separator (default ',').", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text", aka:["TEXTJOIN (Excel)"] },
  { n:"LEFT", syn:"LEFT(text, [num_chars])", d:"First num_chars characters of the text (default 1).", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"LEN", syn:"LEN(text)", d:"Number of characters in the text.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"LOWER", syn:"LOWER(text)", d:"The text with all letters lowercased.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"MID", syn:"MID(text, start, num_chars)", d:"num_chars characters of the text starting at position start.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"PROPER", syn:"PROPER(text)", d:"The text in title case — first letter of each word uppercased.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"REPLACE", syn:"REPLACE(text, start, num_chars, new_text)", d:"Replaces num_chars characters starting at start with new_text.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"REPT", syn:"REPT(text, times)", d:"The text repeated the given number of times.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"RIGHT", syn:"RIGHT(text, [num_chars])", d:"Last num_chars characters of the text (default 1).", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"SUBSTITUTE", syn:"SUBSTITUTE(text, old_text, new_text, [instance])", d:"Replaces occurrences of old_text with new_text (all, or the given instance).", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"TEXT", syn:"TEXT(value, format)", d:"Formats a value as text according to the format string.", o:"compute", s:"textual", det:"deterministic", x:"Text" },
  { n:"TRIM", syn:"TRIM(text)", d:"Removes leading/trailing spaces and collapses interior runs to a single space.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"UPPER", syn:"UPPER(text)", d:"The text with all letters uppercased.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  { n:"VALUE", syn:"VALUE(text)", d:"Converts a text string that represents a number to a number.", o:"compute", s:"textual", det:"deterministic", x:"Text", q:"Text" },
  // compute · logical
  { n:"AND", syn:"AND(bool1, bool2, ...)", d:"TRUE if all arguments are TRUE, otherwise FALSE.", o:"compute", s:"logical", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"FALSE", syn:"FALSE()", d:"The logical value FALSE.", o:"compute", s:"logical", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"NOT", syn:"NOT(x)", d:"Logical negation of the argument.", o:"compute", s:"logical", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"OR", syn:"OR(bool1, bool2, ...)", d:"TRUE if any argument is TRUE, otherwise FALSE.", o:"compute", s:"logical", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"TRUE", syn:"TRUE()", d:"The logical value TRUE.", o:"compute", s:"logical", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"XOR", syn:"XOR(bool1, bool2, ...)", d:"TRUE when an odd number of arguments are TRUE.", o:"compute", s:"logical", det:"deterministic", x:"Logical" },
  // compute · temporal
  { n:"DATE", syn:"DATE(year, month, day)", d:"Date value from the given year, month, and day.", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time", q:"Date & Time" },
  { n:"DAY", syn:"DAY(date)", d:"Day of the month (1–31) of a date.", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time", q:"Date & Time" },
  { n:"EOMONTH", syn:"EOMONTH(date, months)", d:"Last day of the month that is months before/after the date.", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time", q:"Date & Time" },
  { n:"MONTH", syn:"MONTH(date)", d:"Month of a date (1 = January … 12 = December).", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time", q:"Date & Time" },
  { n:"NOW", syn:"NOW()", d:"Current date and time.", o:"compute", s:"temporal", det:"volatile", dv:"engine-verified", x:"Date & Time", q:"Date & Time" },
  { n:"TODAY", syn:"TODAY()", d:"Current date.", o:"compute", s:"temporal", det:"volatile", dv:"engine-verified", x:"Date & Time", q:"Date & Time" },
  { n:"WEEKDAY", syn:"WEEKDAY(date, [type])", d:"Day of the week for a date (numbering per type).", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time" },
  { n:"WEEKNUM", syn:"WEEKNUM(date, [type])", d:"Week number of the year for a date.", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time" },
  { n:"YEAR", syn:"YEAR(date)", d:"Year of a date.", o:"compute", s:"temporal", det:"deterministic", x:"Date & Time", q:"Date & Time" },
  // compute · financial
  { n:"IRR", syn:"IRR(values, [guess])", d:"Internal rate of return of a series of cash flows.", o:"compute", s:"financial", det:"deterministic", x:"Financial", q:"Financial" },
  { n:"NPV", syn:"NPV(rate, values)", d:"Net present value of a series of cash flows at a discount rate.", o:"compute", s:"financial", det:"deterministic", x:"Financial", q:"Financial" },
  { n:"XIRR", syn:"XIRR(values, dates, [guess])", d:"Internal rate of return of cash flows on irregular dates.", o:"compute", s:"financial", det:"deterministic", x:"Financial" },
  // compute · chromatic
  { n:"COLORMAP", syn:"COLORMAP(palette, position)", d:"Hex color string from a named palette (viridis, plasma, coolwarm, rdylgn, blues, greens, grayscale) at position clamped to [0, 1].", o:"compute", s:"chromatic", det:"deterministic" },
  { n:"HSV2RGB", syn:"HSV2RGB(h, s, v)", d:"Hex color string from hue (degrees), saturation and value (percent).", o:"compute", s:"chromatic", det:"deterministic" },
  { n:"RGB", syn:"RGB(r, g, b)", d:"Hex color string (#rrggbb) from red, green, blue components (0–255).", o:"compute", s:"chromatic", det:"deterministic" },
  // select · value
  { n:"CHOOSE", syn:"CHOOSE(index, value1, value2, ...)", d:"The value at the 1-based index within the argument list.", o:"select", s:"value", det:"deterministic", x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"IF", syn:"IF(condition, value_if_true, value_if_false)", d:"value_if_true when the condition holds, otherwise value_if_false.", o:"select", s:"value", det:"deterministic", x:"Logical", q:"Logical" },
  { n:"IFERROR", syn:"IFERROR(value, fallback)", d:"The value, or fallback when evaluating it produces an error.", o:"select", s:"value", det:"deterministic", x:"Logical" },
  // select · structural
  { n:"INDEX", syn:"INDEX(range, position)", d:"The value at the given position within the range.", o:"select", s:"structural", det:"deterministic", x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"LOOKUP", syn:"LOOKUP(key, range, search_axis, return_offset, [exact])", d:"Locates key along search_axis of the range and returns the value at return_offset.", o:"select", s:"structural", det:"deterministic", x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"OFFSET", syn:"OFFSET(reference, rows, cols, [height, width])", d:"The range shifted by rows/cols cells from the reference, optionally resized.", o:"select", s:"structural", det:"deterministic", x:"Lookup & Reference" },
  { n:"REF", syn:"REF(reference)", d:"Resolves a reference to the value it points at.", o:"select", s:"structural", det:"deterministic" },
  { n:"XLS_HLOOKUP", syn:"XLS_HLOOKUP(key, range, row_offset, [exact])", d:"Horizontal lookup — Excel-compatible semantics.", o:"select", s:"structural", det:"deterministic", aka:["HLOOKUP (Excel)"], x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"XLS_INDEX", syn:"XLS_INDEX(range, position)", d:"Index into a range — Excel-compatible semantics.", o:"select", s:"structural", det:"deterministic", aka:["INDEX (Excel)"], x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"XLS_VLOOKUP", syn:"XLS_VLOOKUP(key, range, col_offset, [exact])", d:"Vertical lookup — Excel-compatible semantics.", o:"select", s:"structural", det:"deterministic", aka:["VLOOKUP (Excel)"], x:"Lookup & Reference", q:"Lookup & Reference" },
  // describe · structural
  { n:"AXIS_SIZE", syn:"AXIS_SIZE(range, axis)", d:"Item count along the given axis of the range's coordinate space.", o:"describe", s:"structural", det:"deterministic" },
  { n:"LABEL", syn:"LABEL([dimension])", d:"Name of the item under the evaluating cell along the current (or given) dimension.", o:"describe", s:"structural", det:"deterministic", q:"Structural" },
  { n:"LENGTH", syn:"LENGTH(range)", d:"Item count along the first axis of the range's coordinate space.", o:"describe", s:"structural", det:"deterministic" },
  { n:"MATCH", syn:"MATCH(value, range, [0])", d:"Position of the first occurrence of value within the range (exact match only).", o:"describe", s:"structural", det:"deterministic", x:"Lookup & Reference", q:"Lookup & Reference" },
  { n:"POS", syn:"POS(dimension)", d:"1-based position of the item under the evaluating cell along the given dimension.", o:"describe", s:"structural", det:"deterministic" },
  { n:"POSMAX", syn:"POSMAX(dimension)", d:"Number of items along the given dimension.", o:"describe", s:"structural", det:"deterministic" },
  { n:"SHAPE", syn:"SHAPE(range)", d:"Item count along the first axis of the range's coordinate space.", o:"describe", s:"structural", det:"deterministic" },
  { n:"SLICE", syn:"SLICE(range, axis)", d:"Item count along the given axis of the range's coordinate space.", o:"describe", s:"structural", det:"deterministic" },
  { n:"XLS_COLUMNS", syn:"XLS_COLUMNS(range)", d:"Item count along the second axis — Excel-compatible semantics.", o:"describe", s:"structural", det:"deterministic", aka:["COLUMNS (Excel)"], x:"Lookup & Reference" },
  { n:"XLS_ROWS", syn:"XLS_ROWS(range)", d:"Item count along the first axis — Excel-compatible semantics.", o:"describe", s:"structural", det:"deterministic", aka:["ROWS (Excel)"], x:"Lookup & Reference" },
  // control · systemic
  { n:"CLEAR_SEED", syn:"CLEAR_SEED()", d:"Deprecated — pass a seed directly to RAND([seed]) / RANDBETWEEN(bottom, top[, seed]) instead. Clears the function PRNG seed, reverting unseeded RAND/RANDBETWEEN to a time-seeded stream.", o:"control", s:"systemic", det:"stateful", dv:"engine-verified" },
  { n:"SEED", syn:"SEED(n)", d:"Deprecated — pass a seed directly to RAND([seed]) / RANDBETWEEN(bottom, top[, seed]) instead. Sets the PRNG seed that unseeded RAND/RANDBETWEEN draw from. Returns the argument.", o:"control", s:"systemic", det:"stateful", dv:"engine-verified" },
];

const CLASSIFICATIONS = `domains:
  operation:
    question: What does the function do?
    tags: [aggregate, compute, select, describe, control]
  subject:
    question: What is the function concerned with?
    tags: [numeric, textual, logical, temporal, financial,
           structural, chromatic, systemic, value]
  determinism:
    question: Does the result depend on evaluation state beyond its inputs?
    tags: [deterministic, volatile, stateful]

arg_types:
  - number
  - text
  - boolean
  - date
  - numeric_series
  - text_series
  - series
  - reference
  - any

vocabularies:
  excel:
    - Compatibility
    - Cube
    - Database
    - Date & Time
    - Engineering
    - Financial
    - Information
    - Logical
    - Lookup & Reference
    - Math & Trig
    - Statistical
    - Text
    - Web
  quantrix:
    - Date & Time
    - Financial
    - Information
    - Logical
    - Lookup & Reference
    - Math
    - Probability Distribution
    - Statistical
    - Structural
    - Text
    - Trigonometric

definitions:
  operation:
    aggregate: Reduces a collection of values to a summary; any permutation of the input yields the same result (order-invariant fold).
    compute: Derives a new value from its arguments; residual class — applies only when no other tag fits.
    select: Returns an input candidate or the referent of a reference, unchanged.
    describe: Returns metadata about the model's coordinate system — position, size, or name — never the cell's value.
    control: Mutates evaluation engine state; side-effect beats return-shape.
  subject:
    numeric: Scalar quantity computation, including aggregation over numbers.
    textual: String content, encoding, and text representation of values.
    logical: Truth values and conditional connectives.
    temporal: Dates, times, and the calendar.
    financial: Time-value-of-money and cashflow semantics.
    structural: The model's coordinate system — dimensions, items, positions, references.
    chromatic: Cell-paint color.
    systemic: Evaluation engine state.
    value: Type-agnostic — the function's subject is the value itself regardless of space.
  determinism:
    deterministic: Result varies only when inputs change — stable across recalculation.
    volatile: Result may differ across recalculations with no input change.
    stateful: Mutates evaluation engine state; the call changes what subsequent evaluations see.
`;

const SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "OM function-catalog entry (record v2)",
  type: "object",
  additionalProperties: false,
  required: ["name", "summary", "syntax", "arguments", "returns", "classification"],
  properties: {
    name: { type: "string", pattern: "^[A-Z][A-Z0-9_]*$" },
    aliases: { type: "array", items: { type: "string", pattern: "^[A-Z][A-Z0-9_]*$" }, uniqueItems: true },
    also_known_as: { type: "array", items: { type: "string" }, uniqueItems: true },
    summary: { type: "string", minLength: 10 },
    details: { type: "string", minLength: 20 },
    syntax: { type: "string", minLength: 3 },
    arguments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type", "description"],
        properties: {
          name: { type: "string", minLength: 1 },
          type: { type: "string" },
          required: { type: "boolean" },
          variadic: { type: "boolean" },
          description: { type: "string", minLength: 5 },
        },
      },
    },
    returns: {
      type: "object",
      additionalProperties: false,
      required: ["type", "description"],
      properties: { type: { type: "string" }, description: { type: "string", minLength: 5 } },
    },
    formula: { type: "string", minLength: 1 },
    examples: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["expression"],
        properties: {
          expression: { type: "string", minLength: 3 },
          result: {},
          result_error: { type: "string" },
        },
      },
    },
    classification: {
      type: "object",
      additionalProperties: false,
      required: ["om"],
      properties: {
        om: {
          type: "object",
          additionalProperties: false,
          required: ["operation", "subject", "determinism"],
          properties: {
            operation: { type: "string" },
            subject: { type: "string" },
            determinism: { type: "string" },
          },
        },
      },
    },
    familiar: {
      type: "object",
      additionalProperties: { type: "string" },
    },
  },
};

// --- dispatch extraction -----------------------------------------------------
function dispatchNames() {
  const src = fs.readFileSync(ENGINE_ZIG, "utf8");
  const i = src.indexOf("function_dispatch_map");
  if (i < 0) throw new Error(`function_dispatch_map not found in ${ENGINE_ZIG}`);
  const names = new Set();
  const re = /\.\{\s*"([A-Z0-9_]+)"\s*,\s*\.[a-z_0-9]+\s*\}/g;
  const tail = src.slice(i, i + 20000);
  for (const m of tail.matchAll(re)) names.add(m[1]);
  return [...names];
}

// --- YAML emission (hand-rolled; values are controlled) -----------------------
const q = (s) => JSON.stringify(s);
function emitYaml(e) {
  const L = [`name: ${q(e.n)}`]; // quoted — bare TRUE/FALSE would parse as booleans
  if (e.al?.length) L.push(`aliases: [${e.al.map(q).join(", ")}]`);
  if (e.aka?.length) L.push(`also_known_as: [${e.aka.map(q).join(", ")}]`);
  L.push(`summary: ${q(e.d)}`);
  L.push(`syntax: ${q(e.syn)}`);
  L.push(`arguments: []`);
  L.push(`returns: { type: any, description: "TODO" }`); // gate-tripping stub
  L.push(`classification:`, `  om:`, `    operation: ${e.o}`, `    subject: ${e.s}`, `    determinism: ${e.det}`);
  const fam = [["excel", e.x], ["quantrix", e.q]].filter(([, v]) => v);
  if (fam.length) { L.push("familiar:"); for (const [k, v] of fam) L.push(`  ${k}: ${q(v)}`); }
  return L.join("\n") + "\n";
}

// --- main --------------------------------------------------------------------
if (fs.existsSync(OUT)) {
  console.error(`refusing: ${OUT} already exists — the YAML files are now the truth; edit them, don't re-seed`);
  process.exit(1);
}
const dispatch = dispatchNames();
const covered = new Set();
for (const e of SEED) {
  covered.add(e.n);
  for (const a of e.al ?? []) covered.add(a);
}
const missing = dispatch.filter((n) => !covered.has(n));
const orphans = [...covered].filter((n) => !dispatch.includes(n));
if (missing.length || orphans.length) {
  console.error("seed/dispatch mismatch:", { missing, orphans });
  process.exit(1);
}
fs.mkdirSync(path.join(OUT, "functions"), { recursive: true });
fs.mkdirSync(path.join(OUT, "generated"), { recursive: true });
fs.writeFileSync(path.join(OUT, "schema.json"), JSON.stringify(SCHEMA, null, 2) + "\n");
fs.writeFileSync(path.join(OUT, "classifications.yaml"), CLASSIFICATIONS);
for (const e of SEED) {
  fs.writeFileSync(path.join(OUT, "functions", `${e.n.toLowerCase()}.yaml`), emitYaml(e));
}
console.log(`scaffolded ${SEED.length} files covering ${dispatch.length} dispatch names`);
