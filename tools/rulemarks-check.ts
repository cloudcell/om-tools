/* ruleMarks classifier unit test (plan-20261206 rule-selection-grid-shading).
 * Fixture mirrors the Quantrix reference captures: dims [@, Product, Channel,
 * Year, Region]; r1 generic, r2 = Channel.Total, r3 = Product.Total (spec-tied
 * with r2, later eval order → r3 eclipses r2 at Total×Total).
 * Run: esbuild --bundle --platform=node + node.
 */
import { classifyCellsForRule, claimantsForCell, computingRuleForCell, dormantClaimantsForCell } from "../webview/ruleMarks";
import { maskCoversAddr, masksOverlap } from "../webview/ruleInfo";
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

// ---- Under r3 (S3/S10/S12): Total×Total + Product.Total live, Channel.Total
// stripe = partner (r2 eclipsed: spec-tied 2=2, r3 later in eval order) ----
{
  const m = classifyCellsForRule(rules, "r3", [cLeaf, cChTot, cPTot, cTotTot, cHard, cChTot2], AT);
  ok(m[0] === "out", "r3 sel: r1 leaf cell unmarked");
  ok(m[1] === "partner", "r3 sel: r2's Channel.Total stripe hatches (partner)");
  ok(m[2] === "live", "r3 sel: Product.Total×leaf computed by r3");
  ok(m[3] === "live", "r3 sel: Total×Total computed by r3");
  ok(m[4] === "out", "r3 sel: hardvalue in-mask stays unmarked (source gate)");
  ok(m[5] === "partner", "r3 sel: body norm tolerates '='/whitespace");
}

// ---- Under r2 (S5/S8/S11): no out-of-mask marks — r2 eclipses only generic
// r1, and unrestricted masks are excluded from the partner set ----
{
  const m = classifyCellsForRule(rules, "r2", [cLeaf, cChTot, cPTot, cTotTot, cHard], AT);
  ok(m[0] === "out", "r2 sel: r1 leaf unmarked (generic rule can't be partner)");
  ok(m[1] === "live", "r2 sel: Channel.Total computed by r2");
  ok(m[2] === "out", "r2 sel: Product.Total×leaf computed by r3 — no symmetric partner");
  ok(m[3] === "dormant", "r2 sel: Total×Total in-mask but eclipsed by r3");
  ok(m[4] === "out", "r2 sel: hardvalue unmarked");
}

// ---- Under r1 (generic): everything it computes is live; restricted rules
// it can't eclipse produce no partner marks ----
{
  const m = classifyCellsForRule(rules, "r1", [cLeaf, cChTot, cPTot], AT);
  ok(m[0] === "live", "r1 sel: leaf cell live");
  ok(m[1] === "dormant", "r1 sel: Channel.Total in-mask, eclipsed by r2");
  ok(m[2] === "dormant", "r1 sel: Product.Total×leaf in-mask, eclipsed by r3");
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

console.log(fail === 0 ? `\n${pass} passed` : `\n${pass} passed, ${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
