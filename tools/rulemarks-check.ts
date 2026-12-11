/* ruleMarks classifier unit test (plan-20261206 rule-selection-grid-shading).
 * Fixture mirrors the Quantrix reference captures: dims [@, Product, Channel,
 * Year, Region]; r1 generic, r2 = Channel.Total, r3 = Product.Total (spec-tied
 * with r2, later eval order → r3 overrides r2 at Total×Total).
 * Run: esbuild --bundle --platform=node + node.
 */
import { aggregateClassifier, classifyCellsForRule, claimantsForCell, computingRuleForCell, dormantClaimantsForCell } from "../webview/ruleMarks";
import { maskCoversAddr, masksOverlap, selectorToken } from "../webview/ruleInfo";
import type { CellDTO, RuleDTO } from "../webview/api";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };

const AT = 0; // '@' slot index in the cube's dimension_ids
const V = "at_value";

const rules: RuleDTO[] = [
  { id: "r1", cube_id: "c1", expression: "at_value", targets: [], addr_mask: [V, null, null, null, null] },
  { id: "r2", cube_id: "c1", expression: "sum(Channel)", targets: [], addr_mask: [null, null, "it_ch_total", null, null] },
  { id: "r3", cube_id: "c1", expression: "sum(Product)", targets: [], addr_mask: [null, "it_p_total", null, null, null] },
];

const cell = (addr: string[], source: string, rule_body: string | null): CellDTO =>
  ({ view_id: "v1", cube_id: "c1", row_key: [], col_key: [], addr, value: 1, display_value: "1", kind: "number",
     explain: { source, rule_body, error: null, depends: null } });

const cLeaf   = cell([V, "it_p1",      "it_c1",       "it_y1", "it_r1"], "rule", "at_value");
const cChTot  = cell([V, "it_p1",      "it_ch_total", "it_y1", "it_r1"], "rule", "sum(Channel)");
const cPTot   = cell([V, "it_p_total", "it_c1",       "it_y1", "it_r1"], "rule", "sum(Product)");
const cTotTot = cell([V, "it_p_total", "it_ch_total", "it_y1", "it_r1"], "rule", "sum(Product)");
const cHard   = cell([V, "it_p_total", "it_ch_total", "it_y2", "it_r1"], "override", "sum(Product)");
const cChTot2 = cell([V, "it_p2",      "it_ch_total", "it_y1", "it_r1"], "rule", "=  sum(Channel)"); // engine norm quirks

// ---- Vacuous-truth pins (review-04 R4): asymmetric on purpose ----
ok(maskCoversAddr([], ["a", "b"]) === true, "maskCoversAddr([]) vacuous-true — generic rules claim everything");
ok(masksOverlap([], []) === false, "masksOverlap([]) false — empty mask overlaps nothing");

// ---- Under r3 (S3/S10/S12): Total×Total + Product.Total live; r2's kept
// Channel.Total territory is unmarked — the selected rule's mask is the only
// painted land (out-of-mask cells are never the selection's business) ----
{
  const m = classifyCellsForRule(rules, "r3", [cLeaf, cChTot, cPTot, cTotTot, cHard, cChTot2], AT);
  ok(m[0] === "out", "r3 sel: r1 leaf cell unmarked");
  ok(m[1] === "out", "r3 sel: r2's Channel.Total stripe unmarked (out of mask)");
  ok(m[2] === "live", "r3 sel: Product.Total×leaf computed by r3");
  ok(m[3] === "live", "r3 sel: Total×Total computed by r3");
  ok(m[4] === "out", "r3 sel: hardvalue in-mask stays unmarked (source gate)");
  ok(m[5] === "out", "r3 sel: body norm tolerates '='/whitespace, still unmarked");
}

// ---- Under r2 (S5/S8/S11): no out-of-mask marks ----
{
  const m = classifyCellsForRule(rules, "r2", [cLeaf, cChTot, cPTot, cTotTot, cHard], AT);
  ok(m[0] === "out", "r2 sel: r1 leaf unmarked");
  ok(m[1] === "live", "r2 sel: Channel.Total computed by r2");
  ok(m[2] === "out", "r2 sel: Product.Total×leaf computed by r3 — out of mask");
  ok(m[3] === "dormant", "r2 sel: Total×Total in-mask but overridden by r3");
  ok(m[4] === "out", "r2 sel: hardvalue unmarked");
}

// ---- Under r1 (generic): everything it computes is live; cells a
// restricted rule wins over it are dormant ----
{
  const m = classifyCellsForRule(rules, "r1", [cLeaf, cChTot, cPTot], AT);
  ok(m[0] === "live", "r1 sel: leaf cell live");
  ok(m[1] === "dormant", "r1 sel: Channel.Total in-mask, overridden by r2");
  ok(m[2] === "dormant", "r1 sel: Product.Total×leaf in-mask, overridden by r3");
}

// ---- Unknown selection → all out; pane claimants are pure mask cover ----
{
  const m = classifyCellsForRule(rules, "nope", [cLeaf, cChTot], AT);
  ok(m.every((x) => x === "out"), "unknown rule id → all out");
  ok(claimantsForCell(rules, cLeaf.addr, AT).join(",") === "r1", "claimants: leaf claimed by r1 only");
  ok(claimantsForCell(rules, cTotTot.addr, AT).join(",") === "r1,r2,r3", "claimants: Total×Total claimed by all three");
  ok(claimantsForCell(rules, cChTot.addr, AT).join(",") === "r1,r2", "claimants: Channel.Total×leaf by r1+r2");
}

// ---- Pane hatch = dormant claimants only (user review): the winner never
// hatches — a unique claim paints nothing; contested cells hatch only losers ----
{
  ok(dormantClaimantsForCell(rules, cLeaf, AT).join(",") === "", "dormant: unique winner r1 → no hatch (COGS case)");
  ok(dormantClaimantsForCell(rules, cChTot, AT).join(",") === "r1", "dormant: r2 wins → only r1 hatches");
  ok(dormantClaimantsForCell(rules, cTotTot, AT).join(",") === "r1,r2", "dormant: r3 wins → r1+r2 hatch");
  ok(dormantClaimantsForCell(rules, cHard, AT).join(",") === "r1,r2,r3", "dormant: hardvalue → all claimants hatch (none wins)");
  ok(computingRuleForCell(rules, cLeaf, AT) === "r1", "winner: leaf computed by r1 (takes .selected wash)");
  ok(computingRuleForCell(rules, cHard, AT) === null, "winner: hardvalue → none");
}

// ---- Same-body fixtures (plan-20261206 rule-id-explain): identical expression
// bodies are endemic — the body match must be coverage-gated + precedence-ordered ----
const sameBody: RuleDTO[] = [
  { id: "r8",  cube_id: "c1", expression: "0.05", targets: [], addr_mask: [V, "it_p1", null, null, null] },
  { id: "r14", cube_id: "c1", expression: "0.05", targets: [], addr_mask: [V, "it_p2", null, null, null] },
];
// Two covering same-body rules for the precedence checks (spec tier + ord tie).
const sameBodyCover: RuleDTO[] = [
  { id: "g1", cube_id: "c1", expression: "0.05", targets: [], addr_mask: [V, null, null, null, null] },
  { id: "s1", cube_id: "c1", expression: "0.05", targets: [], addr_mask: [V, "it_p1", null, null, null] },
  { id: "s2", cube_id: "c1", expression: "0.05", targets: [], addr_mask: [V, null, "it_c1", null, null] },
];
const cP2 = cell([V, "it_p2", "it_c1", "it_y1", "it_r1"], "rule", "0.05");
const cP1C1 = cell([V, "it_p1", "it_c1", "it_y1", "it_r1"], "rule", "0.05");

{
  // (a) emitted rule_id wins — even when it is NOT the first body match —
  // and survives pointing at a non-covering rule (id is authoritative).
  const withId = { ...cP2, explain: { ...cP2.explain!, rule_id: "r14" } };
  ok(computingRuleForCell(sameBody, withId, AT) === "r14", "rule_id: exact resolution, not first body match");
  const idR8 = { ...cP2, explain: { ...cP2.explain!, rule_id: "r8" } };
  ok(computingRuleForCell(sameBody, idR8, AT) === "r8", "rule_id: authoritative over coverage (r8 emits)");
  // unmatched id → warn + coverage-gated fallback resolves the covering rule.
  const idBad = { ...cP2, explain: { ...cP2.explain!, rule_id: "nope" } };
  ok(computingRuleForCell(sameBody, idBad, AT) === "r14", "rule_id: unmatched id falls back to coverage gate");

  // (b) live repro: disjoint same-body masks — covering rule wins, not
  // the first match in eval order (pre-fix: r8 false-won MRP cells).
  ok(computingRuleForCell(sameBody, cP2, AT) === "r14", "same-body disjoint: covering r14 wins, not first-match r8");
  const cP1 = cell([V, "it_p1", "it_c1", "it_y1", "it_r1"], "rule", "0.05");
  ok(computingRuleForCell(sameBody, cP1, AT) === "r8", "same-body disjoint: covering r8 wins at its own cell");

  // (c) two covering same-body rules → engine mirror: higher spec wins;
  // spec-tie → later eval order wins.
  ok(computingRuleForCell(sameBodyCover, cP1C1, AT) === "s2",
     "same-body covering: spec-tie s1(2)=s2(2) → later ord s2 wins (engine mirror)");
  const coverOrdSwap = [sameBodyCover[2], sameBodyCover[1], sameBodyCover[0]]; // s2 first → s1 later
  ok(computingRuleForCell(coverOrdSwap, cP1C1, AT) === "s1",
     "same-body covering: ord order flipped → s1 wins (later in this order)");
  const cP1Other = cell([V, "it_p1", "it_cX", "it_y1", "it_r1"], "rule", "0.05");
  ok(computingRuleForCell(sameBodyCover, cP1Other, AT) === "s1", "same-body covering: s1 outspecs generic g1");

  // (d) invariant: source=rule with a covering same-body candidate →
  // winner ∈ claimants (rule 8 can never wash an MRP cell again).
  const winners = [cP2, cP1, cP1C1].map((c) => computingRuleForCell(
    c === cP1C1 ? sameBodyCover : sameBody, c, AT));
  ok(winners.every((w) => w !== null), "invariant: every rule-source cell resolves a winner");
  ok(claimantsForCell(sameBody, cP2.addr, AT).includes("r14"), "invariant: winner ∈ claimants (r14 claims its cell)");
  ok(!claimantsForCell(sameBody, cP2.addr, AT).includes("r8"), "invariant: non-covering r8 is NOT a claimant");

  // (e) user's live repro: claimants={r14}, winner=r14 → dormant={} —
  // nothing hatches, the real winner gets the wash.
  ok(dormantClaimantsForCell(sameBody, cP2, AT).join(",") === "", "dormant: winner is the only claimant → no hatch");
  const m = classifyCellsForRule(sameBody, "r14", [cP2], AT);
  ok(m[0] === "live", "selected true winner renders live wash");
  const m8 = classifyCellsForRule(sameBody, "r8", [cP2], AT);
  ok(m8[0] === "out", "non-covering same-body rule renders out on MRP cell");
}

// ---- Selector masks (%DET/%AGG — dimension-item selectors): classification
// comes from the outline graph, threaded as an AggregateClassifier over
// cube.dimension_ids slots. Without one, selector slots never cover. ----
ok(selectorToken("%AGG") === "%agg", "selectorToken %AGG");
ok(selectorToken(" %det ") === "%det", "selectorToken trims + case-folds");
ok(selectorToken("jan") === null && selectorToken(null) === null && selectorToken("%FOO") === null, "selectorToken: concrete/null/unknown → null");

const selDims = ["@", "dim_month", "dim_metric"];
const monthOutline = [
  { item_id: "jan", is_aggregate: false },
  { item_id: "feb", is_aggregate: false },
  { item_id: null, node_id: "g1", label: "Q1g", children: [
    { item_id: "jan", is_aggregate: false },
    { item_id: "q1", is_aggregate: true },   // aggregate item inside a group
  ] },
];
const aggCls = aggregateClassifier(selDims, (id) => (id === "dim_month" ? monthOutline : undefined));
ok(aggCls(1, "q1") === true, "classifier: nested aggregate item found");
ok(aggCls(1, "jan") === false, "classifier: detail item");
ok(aggCls(1, "nope") === false, "classifier: unknown item in known dim → detail");
ok(aggCls(0, "x") === null, "classifier: @ dim (no outline) → unknown");
ok(aggCls(2, "x") === null, "classifier: dim without outline → unknown");

const selRules: RuleDTO[] = [
  { id: "g0",   cube_id: "c1", expression: "base", targets: [], addr_mask: [V, null, null] },
  { id: "rAGG", cube_id: "c1", expression: "aggExpr", targets: [], addr_mask: [V, "%AGG", null] },
  { id: "rDET", cube_id: "c1", expression: "detExpr", targets: [], addr_mask: [V, "%DET", null] },
];
const cJan = cell([V, "jan", "it_m1"], "rule", "detExpr");
const cQ1  = cell([V, "q1",  "it_m1"], "rule", "aggExpr");

ok(maskCoversAddr([V, "%AGG"], [V, "q1", "it_m1"], aggCls) === true,  "maskCovers %AGG covers aggregate cell");
ok(maskCoversAddr([V, "%AGG"], [V, "jan", "it_m1"], aggCls) === false, "maskCovers %AGG rejects detail cell");
ok(maskCoversAddr([V, "%DET"], [V, "jan", "it_m1"], aggCls) === true,  "maskCovers %DET covers detail cell");
ok(maskCoversAddr([V, "%DET"], [V, "q1", "it_m1"], aggCls) === false,  "maskCovers %DET rejects aggregate cell");
ok(maskCoversAddr([V, "%AGG"], [V, "q1", "it_m1"]) === false, "maskCovers %AGG without classifier → not covered");

ok(claimantsForCell(selRules, cQ1.addr, 0, aggCls).join(",") === "g0,rAGG", "claimants: aggregate cell → generic + %AGG");
ok(claimantsForCell(selRules, cJan.addr, 0, aggCls).join(",") === "g0,rDET", "claimants: detail cell → generic + %DET");
ok(claimantsForCell(selRules, cQ1.addr, 0).join(",") === "g0", "claimants without classifier → generic only");
ok(dormantClaimantsForCell(selRules, cQ1, 0, aggCls).join(",") === "g0", "dormant: %AGG wins its cell → only generic hatches");
ok(computingRuleForCell(selRules, cQ1, 0, aggCls) === "rAGG", "winner: %AGG rule resolves its cell via body match");
{
  const m = classifyCellsForRule(selRules, "rAGG", [cJan, cQ1], 0, aggCls);
  ok(m[0] === "out" && m[1] === "live", "classify %AGG: detail cell out, aggregate cell live");
  const mD = classifyCellsForRule(selRules, "rDET", [cJan, cQ1], 0, aggCls);
  ok(mD[0] === "live" && mD[1] === "out", "classify %DET: detail cell live, aggregate cell out");
}

// ---- Anchored rules emit source "cell_rule" (zig evaluate_cells; python
// parity in _engine_core) — a rule-computed source, not a hardvalue. The
// winner gate must accept it: an anchored rule's own cell is live, and
// selecting that cell never hatches the winner as a dormant claimant. ----
const anchoredRules: RuleDTO[] = [
  { id: "g0", cube_id: "c1", expression: "genExpr",   targets: [], addr_mask: [V, null, null, null, null] },
  { id: "a1", cube_id: "c1", expression: "anchExpr",  targets: [], addr_mask: [V, "it_p1", "it_c1", "it_y1", "it_r1"], is_anchored: true },
];
const cAnch = { ...cell([V, "it_p1", "it_c1", "it_y1", "it_r1"], "cell_rule", "anchExpr"),
                explain: { source: "cell_rule", rule_body: "anchExpr", rule_id: "a1", error: null, depends: null } };
{
  ok(computingRuleForCell(anchoredRules, cAnch, AT) === "a1",
     "cell_rule: anchored winner resolves (was null — gate dropped the source before rule_id ran)");
  const m = classifyCellsForRule(anchoredRules, "a1", [cAnch], AT);
  ok(m[0] === "live", "cell_rule: anchored selection paints live wash on its cell");
  const mGen = classifyCellsForRule(anchoredRules, "g0", [cAnch], AT);
  ok(mGen[0] === "dormant", "cell_rule: generic claimant in-mask → dormant (a1 wins)");
  ok(dormantClaimantsForCell(anchoredRules, cAnch, AT).join(",") === "g0",
     "cell_rule: winner a1 never hatches on its own cell — only the generic claimant does");
  // Without an emitted rule_id the body match still resolves it.
  const cAnchNoId = cell([V, "it_p1", "it_c1", "it_y1", "it_r1"], "cell_rule", "anchExpr");
  ok(computingRuleForCell(anchoredRules, cAnchNoId, AT) === "a1", "cell_rule: body-match fallback also resolves");
}

console.log(fail === 0 ? `\n${pass} passed` : `\n${pass} passed, ${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
