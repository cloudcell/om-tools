/* computeRuleInfos regression test — the "Overridden by #N" false positive:
 * a channel-pinned anchored rule (@.format_number) must never read as
 * overriding a value-channel rule on the same item territory. The bug needed
 * atSlot unresolved (all-cubes listing / dimIds without "@") so the stored
 * mask's null @ slot survived as a wildcard. @ is structurally slot 0 of
 * every engine addr_mask, so normalisation applies regardless of cube context.
 * Run: esbuild --bundle --platform=node + node.
 */
import { computeRuleInfos } from "../webview/ruleInfo";
import type { RuleDTO } from "../webview/api";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };

const C = "cube_1";
const dimIds = ["@", "dim_CheckLine", "dim_Period"];
const dimName = (id: string) => id.replace(/^dim_/, "");
const fmtTargets = [["@", "format_number"], ["CheckLine", "AP_Load"], ["Period", "P1"]];
const valTargets = [["CheckLine", "AP_Load"]];

// Stored-mask shapes exactly as workspace_rules emits them: the non-anchored
// value rule keeps null @ (defaulted to at_value only in the effective mask);
// the anchored format rule pins every slot with at_format_number at slot 0.
const valRule: RuleDTO = { id: "r_val", cube_id: C, expression: "[CheckLine.Load]", targets: valTargets, addr_mask: [null, "it_ap", null] };
const fmtRule: RuleDTO = { id: "r_fmt", cube_id: C, expression: "0.00", targets: fmtTargets, addr_mask: ["at_format_number", "it_ap", "it_p1"] };

// Same territory pinned to the VALUE channel — the genuine-overlap control:
// this one really does shadow #1 and must keep reporting it.
const valAnc: RuleDTO = { id: "r_vanc", cube_id: C, expression: "0", targets: valTargets, addr_mask: ["at_value", "it_ap", "it_p1"] };
// Two format-channel rules on the same cell — cross-channel rules must still
// resolve among themselves.
const fmtAnc2: RuleDTO = { id: "r_fmt2", cube_id: C, expression: "0.000", targets: fmtTargets, addr_mask: ["at_format_number", "it_ap", "it_p1"] };

for (const [name, hasCube, dids] of [
  ["dimIds with @", true, dimIds],
  ["all-cubes listing (hasCube=false)", false, dimIds],
  ["dimIds without @", true, ["dim_CheckLine", "dim_Period"]],
  ["dimIds not yet loaded", true, null],
] as const) {
  const infos = computeRuleInfos([valRule, fmtRule], { dimIds: dids, hasCube, dimName });
  ok(infos[0].status === "<Unique>", `${name}: value rule unique (was "${infos[0].status}")`);
  ok(infos[1].status === "<Unique>", `${name}: format rule unique (was "${infos[1].status}")`);
}

// Control: same-shape anchored rule on at_value still shadows the looser rule.
{
  const infos = computeRuleInfos([valRule, valAnc], { dimIds, hasCube: true, dimName });
  ok(infos[0].status === "Overridden by #2", `genuine overlap flagged (got "${infos[0].status}")`);
  ok(infos[1].status === "Overrides #1", `genuine winner flagged (got "${infos[1].status}")`);
}
// Control: two format-channel rules on the same cell still resolve.
{
  const infos = computeRuleInfos([fmtRule, fmtAnc2], { dimIds, hasCube: true, dimName });
  ok(infos[0].status === "Overridden by #2", `format-channel tie resolved (got "${infos[0].status}")`);
}

// Same-channel genuine overlap must also survive the all-cubes listing.
{
  const infos = computeRuleInfos([valRule, valAnc], { dimIds, hasCube: false, dimName });
  ok(infos[0].status === "<Unique>" || infos[0].status === "Overridden by #2",
     `hasCube=false keeps <Unique> or real override (got "${infos[0].status}")`);
}

console.log(`${pass} ok, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
