import type { CellDTO, RuleDTO } from "./api";
import { normalizeMask, maskCoversAddr, type Mask } from "./ruleInfo";

/** Rule-shading classification — formula-coverage highlight, pure functions, no DOM.
 *  Semantics (plan-20261206-rule-selection-grid-shading):
 *  - "live"    — the selected rule computes the cell (in its effective range, wins precedence)
 *  - "dormant" — in the selected rule's mask but computed by a different rule (overridden)
 *  - "out"     — no overlay (hardvalues/inputs in-mask included — they carry rule_body for
 *                overrides but are not *computed*; only rule/error sources count)
 */
export type CellMark = "live" | "dormant" | "out";

interface RuleMeta {
  id: string;
  mask: Mask;
  /** Non-null slots in the normalized mask — the same specificity computeRuleInfos uses. */
  spec: number;
  /** Position in the `rules` argument — must be evaluation order (rule_order). */
  ord: number;
}

function ruleMeta(rules: RuleDTO[], atSlot: number | null): RuleMeta[] {
  return rules.map((r, i) => {
    const mask = normalizeMask((r.addr_mask || []) as Mask, atSlot);
    return {
      id: r.id,
      mask,
      spec: mask.reduce((n, v) => n + (v != null ? 1 : 0), 0),
      ord: i,
    };
  });
}

/** The engine's own winner rule (`findRuleForKeyUncached`: "best specificity,
 *  last wins on ties") — A outranks B on higher spec, or later ord on a tie. */
function outranks(a: RuleMeta, b: RuleMeta): boolean {
  return a.spec > b.spec || (a.spec === b.spec && a.ord > b.ord);
}

/** Strip a leading `=` and collapse whitespace — compares `explain.rule_body`
 *  (engine `_normalize_expression` output, RHS only) to `rule.expression`. */
function norm(s: string | null | undefined): string {
  return (s ?? "").replace(/^\s*=+\s*/, "").replace(/\s+/g, " ").trim();
}

interface RuleMetaWithBody extends RuleMeta { body: string }

/** Which rule computed a cell, by `explain.rule_id` (preferred) or body-text match.
 *  Returns the rule's id, or null for non-computed cells / unresolved bodies.
 *  An emitted id that matches no pane rule warns and falls through — a stale or
 *  foreign-namespace id must not crown a dead winner. The body match is
 *  coverage-gated (a rule can't win a cell its mask doesn't cover) and resolves
 *  same-body ambiguity by the engine's own precedence (`outranks`). */
function winnerId(cell: CellDTO, metas: RuleMetaWithBody[]): string | null {
  const ex = cell.explain;
  if (!ex || (ex.source !== "rule" && ex.source !== "error")) return null;
  const rid = (ex as any).rule_id;
  if (rid != null) {
    if (metas.some((m) => m.id === rid)) return rid;
    console.warn("[ruleMarks] explain.rule_id matches no pane rule:", rid);
  }
  const body = norm(ex.rule_body);
  if (!body) return null;
  const addr = cell.addr || [];
  let best: RuleMetaWithBody | null = null;
  for (const m of metas) {
    if (m.body !== body || !maskCoversAddr(m.mask, addr)) continue;
    if (!best || outranks(m, best)) best = m;
  }
  return best?.id ?? null;
}

/** The rule that computed `cell` (explain attribution), or null when the cell
 *  isn't rule-computed (hardvalue/input) or the winner can't be resolved. */
export function computingRuleForCell(
  rules: RuleDTO[], cell: CellDTO, atSlot: number | null,
): string | null {
  const metas: RuleMetaWithBody[] = ruleMeta(rules, atSlot).map((m, i) => ({ ...m, body: norm(rules[i].expression) }));
  return winnerId(cell, metas);
}

/** Grid direction — one call per render; returns marks parallel to `cells`
 *  (row-major, same indexing as cell_range). `rules` must be the pane's
 *  cube-scoped list in evaluation order; `atSlot` is the `@` index in the
 *  cube's dimension_ids (null when unknown). */
export function classifyCellsForRule(
  rules: RuleDTO[], selectedRuleId: string,
  cells: CellDTO[], atSlot: number | null,
): CellMark[] {
  const metas: RuleMetaWithBody[] = ruleMeta(rules, atSlot).map((m, i) => ({ ...m, body: norm(rules[i].expression) }));
  const sel = metas.find((m) => m.id === selectedRuleId);
  if (!sel) return cells.map(() => "out");
  return cells.map((cell) => {
    const w = winnerId(cell, metas);
    if (maskCoversAddr(sel.mask, cell.addr || [])) {
      if (w === sel.id) return "live";
      if (w !== null) return "dormant";
    }
    return "out";
  });
}

/** Pane direction — rule ids whose normalized mask covers `addr` (all
 *  claimants, winner included — mask arithmetic only, no explain data). */
export function claimantsForCell(
  rules: RuleDTO[], addr: string[], atSlot: number | null,
): string[] {
  return ruleMeta(rules, atSlot)
    .filter((m) => maskCoversAddr(m.mask, addr))
    .map((m) => m.id);
}

/** Pane direction for the live UI — claimants minus the computing rule: a
 *  row hatches only when its rule covers the selected cell but another rule
 *  wins it there (dormant claimant). A unique/winner claim paints nothing —
 *  "the rule is unique, yet it's shaded" is noise, not signal. Hardvalues and
 *  uncomputed cells keep all claimants hatched (they claim but don't win). */
export function dormantClaimantsForCell(
  rules: RuleDTO[], cell: CellDTO, atSlot: number | null,
): string[] {
  const winner = computingRuleForCell(rules, cell, atSlot);
  return claimantsForCell(rules, cell.addr || [], atSlot).filter((id) => id !== winner);
}
