#!/usr/bin/env node
// build-function-catalog.mjs — compile shared/function-catalog/ YAML into
// generated/function-catalog.json (adr-0015/0016/0018).
// Steps: parse (strict) → schema-validate (closed) → classification-validate
// → inventory-validate vs engine dispatch map → TODO gate → emit deterministic
// JSON → lint warnings.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { execSync } from "node:child_process";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAT = path.join(ROOT, "shared", "function-catalog");
const ENG = process.env.OM_ENGINE_ZIG || path.join(ROOT, "..", "om-engine-zig-dev");
const ENGINE_ZIG = path.join(ENG, "src", "engine.zig");

const errors = [];
const warnings = [];
const fail = (f, m) => errors.push(`${f}: ${m}`);
const warn = (f, m) => warnings.push(`${f}: ${m}`);

// --- 1. load classifications + schema -----------------------------------------
const cls = parse(fs.readFileSync(path.join(CAT, "classifications.yaml"), "utf8"));
const schema = JSON.parse(fs.readFileSync(path.join(CAT, "schema.json"), "utf8"));
const OP_TAGS = new Set(cls.domains.operation.tags);
const SUBJ_TAGS = new Set(cls.domains.subject.tags);
const DET_TAGS = new Set(cls.domains.determinism.tags);
const VOCABS = cls.vocabularies ?? {};

// --- 2. parse + validate each function file ------------------------------------
const dir = path.join(CAT, "functions");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort();
const fns = {};
const nameSet = new Set();      // canonical names
const dispatchNames = new Set(); // name + dispatch aliases
const knownAsIndex = {};         // label → canonical (search layer)
const TOP_KEYS = new Set(Object.keys(schema.properties));
const REQUIRED = schema.required;

for (const file of files) {
  const fp = path.join(dir, file);
  let rec;
  try {
    rec = parse(fs.readFileSync(fp, "utf8"), { uniqueKeys: true, strict: true });
  } catch (e) {
    fail(file, `YAML parse: ${e.message.split("\n")[0]}`);
    continue;
  }
  if (rec == null || typeof rec !== "object") { fail(file, "empty or non-map record"); continue; }

  for (const k of Object.keys(rec)) {
    if (!TOP_KEYS.has(k)) fail(file, `unknown field '${k}'`);
  }
  for (const k of REQUIRED) if (!(k in rec)) fail(file, `missing required field '${k}'`);

  const want = file.replace(/\.yaml$/, "").toUpperCase();
  if (rec.name !== want) fail(file, `name '${rec.name}' must match filename '${want}'`);
  if (typeof rec.name !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(rec.name ?? ""))
    fail(file, `name '${rec.name}' is not a valid dispatch name`);
  if (nameSet.has(rec.name)) fail(file, `duplicate name '${rec.name}'`);
  nameSet.add(rec.name);

  if (typeof rec.description !== "string" || rec.description.length < 10)
    fail(file, `description too short`);
  else if (/\bTODO\b|placeholder|tbd/i.test(rec.description))
    fail(file, `placeholder description (zero-debt gate)`);
  else if (/[()]\s*$/.test(rec.description.trim()))
    warn(file, `description ends like a signature — write prose`);

  if (typeof rec.syntax !== "string" || rec.syntax.length < 3)
    fail(file, `syntax too short`);

  const om = rec.classification?.om ?? {};
  if (!OP_TAGS.has(om.operation)) fail(file, `operation '${om.operation}' not in ${[...OP_TAGS]}`);
  if (!SUBJ_TAGS.has(om.subject)) fail(file, `subject '${om.subject}' not in ${[...SUBJ_TAGS]}`);
  if (!DET_TAGS.has(om.determinism)) fail(file, `determinism '${om.determinism}' not in ${[...DET_TAGS]}`);
  for (const k of Object.keys(rec.classification ?? {})) {
    if (k !== "om") fail(file, `unknown classification key '${k}' — foreign categories live under 'familiar'`);
  }

  for (const [vocab, cat] of Object.entries(rec.familiar ?? {})) {
    if (!(vocab in VOCABS)) fail(file, `unknown vocabulary '${vocab}'`);
    else if (!VOCABS[vocab].includes(cat)) fail(file, `'${cat}' not in ${vocab} vocabulary`);
  }

  for (const a of rec.aliases ?? []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(a)) fail(file, `alias '${a}' is not a dispatch name — foreign labels go in also_known_as`);
    if (dispatchNames.has(a)) fail(file, `alias '${a}' collides with a name or another alias`);
    dispatchNames.add(a);
  }
  if (dispatchNames.has(rec.name)) fail(file, `name '${rec.name}' collides with another entry's alias`);
  dispatchNames.add(rec.name);
  for (const k of rec.also_known_as ?? []) {
    if (knownAsIndex[k]) warn(file, `also_known_as '${k}' claimed by both ${rec.name} and ${knownAsIndex[k]}`);
    knownAsIndex[k] = rec.name;
  }

  fns[rec.name] = rec;
}

// --- 3. inventory vs engine dispatch map ---------------------------------------
let dispatch = [];
try {
  const src = fs.readFileSync(ENGINE_ZIG, "utf8");
  const i = src.indexOf("function_dispatch_map");
  if (i < 0) throw new Error("identifier not found");
  for (const m of src.slice(i, i + 20000).matchAll(/\.\{\s*"([A-Z0-9_]+)"\s*,\s*\.[a-z_0-9]+\s*\}/g))
    dispatch.push(m[1]);
} catch (e) {
  fail("(engine)", `cannot extract function_dispatch_map: ${e.message}`);
}
const missing = dispatch.filter((n) => !dispatchNames.has(n));
const orphans = [...dispatchNames].filter((n) => !dispatch.includes(n));
if (missing.length) fail("(inventory)", `dispatch names with no file: ${missing.join(", ")}`);
if (orphans.length) fail("(inventory)", `catalog names not in dispatch map: ${orphans.join(", ")}`);

// --- 4. report ------------------------------------------------------------------
for (const w of warnings) console.warn(`  warn ${w}`);
if (errors.length) {
  for (const e of errors) console.error(`  FAIL ${e}`);
  console.error(`\n${errors.length} error(s), ${warnings.length} warning(s) — no catalog emitted`);
  process.exit(1);
}

// --- 5. emit deterministic JSON --------------------------------------------------
const aliasIndex = {};
for (const rec of Object.values(fns))
  for (const a of rec.aliases ?? []) aliasIndex[a] = rec.name;

const functions = {};
for (const name of Object.keys(fns).sort()) {
  const r = fns[name];
  const out = {
    name: r.name,
    description: r.description,
    syntax: r.syntax,
    classification: { om: r.classification.om },
  };
  if (r.aliases?.length) out.aliases = [...r.aliases].sort();
  if (r.also_known_as?.length) out.also_known_as = [...r.also_known_as].sort();
  if (r.familiar && Object.keys(r.familiar).length) out.familiar = r.familiar;
  functions[name] = out;
}

let git7 = "unknown";
try { git7 = execSync("git rev-parse --short=7 HEAD", { cwd: ROOT }).toString().trim(); } catch {}
let engGit7 = "unknown";
try { engGit7 = execSync("git rev-parse --short=7 HEAD", { cwd: ENG }).toString().trim(); } catch {}

const catalog = {
  schemaVersion: 1,
  generated: { tool: git7, engine: engGit7, engineFunctions: dispatch.length },
  domains: cls.domains,
  vocabularies: VOCABS,
  aliasIndex,
  knownAsIndex,
  functions,
};

const outPath = path.join(CAT, "generated", "function-catalog.json");
const json = JSON.stringify(catalog, null, 2) + "\n";
const prev = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : null;
fs.writeFileSync(outPath, json);
console.log(`wrote ${outPath} — ${Object.keys(functions).length} functions, ${Object.keys(aliasIndex).length} dispatch aliases, ${dispatch.length} engine names`);
if (prev !== null && prev !== json) console.log("  (content changed vs previous generated file)");
