import type { UiOptions } from "../shared/messages";

/** User-choosable mark colours (Tools → Options). Four roles: the two marks a
 *  rule selection paints in the grid (computed-cell wash, dormant/partner
 *  diagonal lines) and the two a cell selection paints (selected-cell fill,
 *  claimant diagonal lines on pane rows). */
export type MarkColorKey = "ruleWash" | "ruleHatch" | "cellFill" | "cellHatch";

/** Role → the CSS custom property an override writes on documentElement. */
export const MARK_COLOR_TOKENS: Record<MarkColorKey, string> = {
  ruleWash: "--ml-rule-live-wash",
  ruleHatch: "--ml-rule-dormant-hatch",
  cellFill: "--ml-cell-selection",
  cellHatch: "--ml-cell-claimant-hatch",
};

export const MARK_COLOR_LABELS: Record<MarkColorKey, { label: string; hint: string }> = {
  ruleWash: { label: "Rule highlight", hint: "cells the selected rule computes" },
  ruleHatch: { label: "Rule lines", hint: "diagonal lines on covered cells" },
  cellFill: { label: "Cell highlight", hint: "selected cell fill" },
  cellHatch: { label: "Cell lines", hint: "diagonal lines on claiming rules" },
};

const HATCH_PRESETS = [
  "rgba(80, 90, 110, 0.30)",
  "rgba(42, 118, 210, 0.30)",
  "rgba(38, 148, 86, 0.32)",
  "rgba(204, 68, 68, 0.28)",
  "rgba(146, 92, 216, 0.30)",
];

/** Curated palettes — the ONLY choices offered (HIG: a user-chosen colour must
 *  never break usability). Alphas are fixed low enough that cell text stays
 *  readable and hue families stay distinguishable from each other and from
 *  the hardvalue yellow. No free-form picker. */
export const MARK_COLOR_PRESETS: Record<MarkColorKey, string[]> = {
  ruleWash: [
    "rgba(42, 118, 210, 0.14)",
    "rgba(38, 148, 86, 0.16)",
    "rgba(224, 158, 32, 0.20)",
    "rgba(146, 92, 216, 0.16)",
    "rgba(216, 84, 122, 0.16)",
  ],
  ruleHatch: HATCH_PRESETS,
  cellFill: [
    "rgba(42, 118, 210, 0.30)",
    "rgba(38, 148, 86, 0.28)",
    "rgba(224, 158, 32, 0.34)",
    "rgba(146, 92, 216, 0.28)",
    "rgba(216, 84, 122, 0.28)",
  ],
  cellHatch: HATCH_PRESETS,
};

/** Apply overrides on <html>: inline custom properties beat both :root theme
 *  blocks. Absent keys clear the override → theme default (per-theme values
 *  come back automatically). Called on options load and every setOptions. */
export function applyMarkColors(options: UiOptions): void {
  const root = document.documentElement;
  for (const key of Object.keys(MARK_COLOR_TOKENS) as MarkColorKey[]) {
    const v = options.markColors?.[key];
    if (v) root.style.setProperty(MARK_COLOR_TOKENS[key], v);
    else root.style.removeProperty(MARK_COLOR_TOKENS[key]);
  }
}
