/**
 * View presentation preferences (`om.viewprefs/1`) — per-view display state
 * that is NOT model data: header presentation ("normal"|"outline") and
 * per-nesting-level child-depth indent steps. Travels as the `viewprefs.json`
 * member inside .omz bundles (manifest-first name resolution) and as a
 * top-level `viewprefs` key in standalone .omsession.json descriptors.
 * Engines/Qt/model.json never see it; old readers ignore both surfaces.
 *
 * Mirrors shared/session.ts: strict skeleton, tolerant contents — but
 * sanitized: bad presentation values drop the view entry, levelIndent values
 * are int-coerced and clamped to [0, MAX_LEVEL_INDENT]. Unknown viewIds pass
 * through — the view may not exist in the target model.
 */

export const VIEWPREFS_SCHEMA = "om.viewprefs/1";
/** Conventional bundle member name — the manifest's `viewprefs` key wins when present. */
export const BUNDLE_VIEWPREFS_MEMBER = "viewprefs.json";
/** Parse-sanitize clamp only — render-time geometry clamps (Σ-accumulation,
 *  Normal-mode content width) live in the grid. */
export const MAX_LEVEL_INDENT = 8;

export type ViewPresentation = "normal" | "outline";

export interface ViewPrefsView {
  presentation?: ViewPresentation;
  /** row-axis nesting level (string key) → extra child-depth steps. */
  levelIndent?: Record<string, number>;
}

export interface ViewPrefsDescriptor {
  schema: typeof VIEWPREFS_SCHEMA;
  views: Record<string, ViewPrefsView>;
}

export type ViewPrefsParseResult =
  | { ok: true; prefs: ViewPrefsDescriptor }
  | { ok: false; error: string };

/** Sanitize one views-map object → a fresh map. Entries that fail shape
 *  checks are dropped (never throw) — tolerant like the session layer. */
function sanitizeViews(obj: any): Record<string, ViewPrefsView> {
  const out: Record<string, ViewPrefsView> = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [vid, raw] of Object.entries(obj)) {
    if (typeof vid !== "string" || !vid || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const v = raw as any;
    const entry: ViewPrefsView = {};
    if (v.presentation !== undefined) {
      if (v.presentation !== "normal" && v.presentation !== "outline") continue; // bad mode → drop entry
      if (v.presentation !== "normal") entry.presentation = v.presentation; // "normal" is default — elide
    }
    if (v.levelIndent !== undefined) {
      if (typeof v.levelIndent !== "object" || v.levelIndent === null || Array.isArray(v.levelIndent)) continue;
      const li: Record<string, number> = {};
      for (const [k, n] of Object.entries(v.levelIndent)) {
        const num = typeof n === "number" ? n : typeof n === "string" && n.trim() !== "" ? Number(n) : NaN;
        if (!Number.isFinite(num)) continue;
        const c = Math.max(0, Math.min(MAX_LEVEL_INDENT, Math.trunc(num)));
        if (c > 0) li[k] = c;
      }
      if (Object.keys(li).length) entry.levelIndent = li;
    }
    if (entry.presentation || entry.levelIndent) out[vid] = entry;
  }
  return out;
}

/** Object form — the `viewprefs` key on a parsed session descriptor. Returns
 *  null when absent/unusable (callers treat null as "no prefs"). */
export function viewPrefsFromObject(obj: unknown): ViewPrefsDescriptor | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const views = sanitizeViews((obj as any).views);
  return Object.keys(views).length ? { schema: VIEWPREFS_SCHEMA, views } : null;
}

/** Merge a bundle's viewprefs member into its session JSON so the webview's
 *  single parse path sees a top-level `viewprefs` key on both surfaces
 *  (bundle member and standalone session file). Unparseable input returns the
 *  session text unchanged — same tolerance as the session layer. */
export function mergeViewPrefsIntoSessionText(sessionText: string, viewprefsText: string | null | undefined): string {
  if (!viewprefsText) return sessionText;
  try {
    const s = JSON.parse(sessionText);
    const vp = JSON.parse(viewprefsText);
    if (s && typeof s === "object" && !Array.isArray(s) && vp && typeof vp === "object" && !Array.isArray(vp)) {
      s.viewprefs = vp;
      return JSON.stringify(s);
    }
  } catch {}
  return sessionText;
}

/** Text form — the bundle member / standalone file. */
export function parseViewPrefs(text: string): ViewPrefsParseResult {
  let obj: any;
  try { obj = JSON.parse(text); } catch (e: any) { return { ok: false, error: `not JSON: ${e?.message || e}` }; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, error: "not a viewprefs object" };
  if (obj.schema !== VIEWPREFS_SCHEMA) return { ok: false, error: `unsupported schema "${obj.schema}" (want ${VIEWPREFS_SCHEMA})` };
  if (obj.views !== undefined && (typeof obj.views !== "object" || obj.views === null || Array.isArray(obj.views)))
    return { ok: false, error: `"views" must be an object` };
  const views = sanitizeViews(obj.views);
  return { ok: true, prefs: { schema: VIEWPREFS_SCHEMA, views } };
}
