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

/** Fixed opacity per role — the readability guardrail. Applies to presets AND
 *  custom colours alike: the user chooses the hue, never the opacity, so a
 *  chosen colour can never bury cell text or vanish entirely. */
export const MARK_COLOR_ALPHAS: Record<MarkColorKey, number> = {
  ruleWash: 0.16,
  ruleHatch: 0.32,
  cellFill: 0.30,
  cellHatch: 0.32,
};

/** One shared hue family for every role — the same 5 swatches in the same
 *  order on all four rows, distinguished only by the role's alpha. */
const HUES = [
  { name: "slate", r: 80, g: 90, b: 110 },
  { name: "blue", r: 42, g: 118, b: 210 },
  { name: "green", r: 38, g: 148, b: 86 },
  { name: "amber", r: 204, g: 148, b: 32 },
  { name: "purple", r: 146, g: 92, b: 216 },
];

export const MARK_COLOR_PRESETS: Record<MarkColorKey, string[]> = {
  ruleWash: HUES.map((h) => `rgba(${h.r}, ${h.g}, ${h.b}, ${MARK_COLOR_ALPHAS.ruleWash})`),
  ruleHatch: HUES.map((h) => `rgba(${h.r}, ${h.g}, ${h.b}, ${MARK_COLOR_ALPHAS.ruleHatch})`),
  cellFill: HUES.map((h) => `rgba(${h.r}, ${h.g}, ${h.b}, ${MARK_COLOR_ALPHAS.cellFill})`),
  cellHatch: HUES.map((h) => `rgba(${h.r}, ${h.g}, ${h.b}, ${MARK_COLOR_ALPHAS.cellHatch})`),
};

/** `#rrggbb` → the role's guarded rgba (hue from the user, alpha fixed by the
 *  role). Returns null on malformed input. */
export function customMarkColor(key: MarkColorKey, hex: string): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255}, ${(v >> 8) & 255}, ${v & 255}, ${MARK_COLOR_ALPHAS[key]})`;
}

/** `rgba(r, g, b, a)` → `#rrggbb` (alpha dropped) for pre-filling the native
 *  picker with a stored custom value; null when the string doesn't parse. */
export function markColorToHex(value: string): string | null {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value);
  if (!m) return null;
  const hex = (n: string) => Math.min(255, +n).toString(16).padStart(2, "0");
  return `#${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
}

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
