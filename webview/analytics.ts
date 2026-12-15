/** PostHog analytics — shared module for both hosts (VS Code webview and the
 *  om-tools-web browser app; the latter vendors this file inside dist/webview.*).
 *  Contract per docs/e-plans/plan-20261207-1802--01-posthog-analytics-integration.md:
 *  - Only specific approved properties leave this process — allowlist-in at
 *    collection (ph-no-capture regions, schema-checked track()), fail-closed
 *    allowlist at send (enforceAllowlist), and wire-level tests prove it.
 *  - Session replay is off and cannot be remotely enabled (advanced_disable_*
 *    + disable_external_dependency_loading; no /decide call is ever made).
 *  - Hosts own consent: initAnalytics({enabled:false}) never creates the SDK —
 *    zero requests by construction. */

let posthog: typeof import("posthog-js").default;
let revision = 0;
let delivery: AbortController | undefined;

// posthog-js 1.455.4 passes fetch_options through to fetch and retains it
// on retries. Give each permission period its own cancellation signal.
function webDelivery() {
  delivery?.abort();
  delivery = new AbortController();
  const fetch_options = { cache: "no-store" as const, signal: delivery.signal };
  return { api_transport: "fetch" as const, disable_beacon: true, fetch_options };
}

const POSTHOG_TOKEN = "phc_tNWp5uFqUj3ge2Xvtekk5ERDydmYEa5hijFsAtuvGRuE";
const POSTHOG_HOST = "https://eu.i.posthog.com";

export interface AnalyticsConfig {
  hostKind: "vscode" | "web";
  /** When false the SDK is never initialized — the durable opt-out path. */
  enabled: boolean;
  /** Build string for the `release` super-property (ext/gui/web version). */
  release?: string;
  /** Additional super-properties — safe identifiers only (engine_mode, backend). */
  superProps?: Record<string, string>;
  /** Web capture requires an explicit positive choice, even when enabled. */
  consent?: "allow" | "cookieless" | "undecided" | "deny";
  /** Test hook: point at a capture server instead of the EU host. */
  apiHost?: string;
}

let cfg: AnalyticsConfig | null = null;
let inited = false;
let capturing = false;

export function analyticsCapturing(): boolean {
  return inited && capturing;
}

/* ---------- allowlists (plan §3) ---------- */

/** Auto events we accept on the wire; everything else is dropped outright. */
const AUTO_EVENTS = new Set([
  "$pageview", "$pageleave", "$autocapture", "$rageclick", "$dead_click",
  "$$heatmap", "$web_vitals", "$performance_event", "$opt_in",
]);

/** Custom track() events → their allowed property keys (plan §6). */
const CUSTOM_EVENTS: Record<string, readonly string[]> = {
  gui_mounted: ["host", "theme", "engine_mode", "version"],
  model_loaded: ["dim_count", "cube_count", "view_count", "file_size_bytes"],
  view_opened: ["layout_type", "presentation"],
  recalc_completed: ["scope", "duration_ms", "success"],
  rule_added: ["is_anchored"],
  command_run: ["method"],
  assistant_used: ["message_count"],
};

/** Properties every event may carry — no text, no element attrs, no raw URLs. */
const COMMON_PROPS = new Set([
  "$host", "$pathname", "$browser", "$browser_version", "$os",
  "$device_type", "$viewport_width", "$viewport_height",
  "$lib", "$lib_version", "host", "release",
  "$session_id", "$window_id", "timestamp", "$time", "distinct_id",
  "$process_person_profile",
]);

/** Keep these keys verbatim on $$heatmap entries — coordinates and type only. */
const HEATMAP_ENTRY_KEYS = new Set(["x", "y", "type", "scale", "width", "height"]);

/* ---------- URL / referrer sanitization (plan §3, port of safePage/safeReferrer) ---------- */

const UTM_KEYS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id"]);

/** origin + pathname + utm_* only — query and fragment never leave (share links live there). */
function safeUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const u = new URL(raw);
    const safe = new URL(u.origin + u.pathname);
    for (const k of UTM_KEYS) {
      const v = u.searchParams.get(k);
      if (v) safe.searchParams.set(k, v.slice(0, 100));
    }
    return safe.href;
  } catch {
    return undefined; // unparsable (e.g. vscode-webview:// internals) — emit nothing
  }
}

function safeReferrer(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try { return new URL(raw).origin; } catch { return undefined; }
}

/* ---------- before_send: fail-closed property allowlist ---------- */

/** Exported for the privacy regression harness (tools/analytics-check.ts). */
export function cleanEvent(ev: any): any | null {
  if (!capturing) return null; // hard kill-switch — zero events when disabled
  const name: string | undefined = ev?.event;
  const props = ev?.properties;
  if (!name || typeof props !== "object" || props === null) return null;
  const isAuto = AUTO_EVENTS.has(name);
  const customKeys = CUSTOM_EVENTS[name];
  if (!isAuto && !customKeys) return null; // event name not allowlisted → drop

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (COMMON_PROPS.has(k)) out[k] = v;
  }
  // Required for ingestion — the SDK drops events that lose props it set.
  // token: emit our own constant rather than trusting the event value.
  out.token = POSTHOG_TOKEN;
  // $cookieless_mode: the SDK sets boolean `true` only while cookieless is
  // active (opted-out under 'on_reject'); the server rejects any other
  // value, and opted-in events must not carry the prop at all.
  if (props.$cookieless_mode === true) out.$cookieless_mode = true;
  // Sanitized URL context — never the raw href/referrer.
  const url = safeUrl(props.$current_url);
  if (url) {
    out.$current_url = url;
    try { out.$pathname = new URL(url).pathname; } catch { /* keep nothing */ }
  }
  const ref = safeReferrer(props.$referrer);
  if (ref) out.$referrer = ref;

  if (name === "$autocapture" || name === "$rageclick" || name === "$dead_click") {
    // Only our own analytics id + the tag name survive from the elements chain;
    // $el_text, attr__*, $elements are all dropped (model contents can hide there).
    out.$event_type = props.$event_type;
    const first = Array.isArray(props.$elements) ? props.$elements[0] : undefined;
    const tag = first?.tag_name;
    if (typeof tag === "string") out.tag_name = tag;
    const om = first?.attributes?.["data-om-analytics"] ?? props["attr__data-om-analytics"];
    if (typeof om === "string") out["data-om-analytics"] = om;
  } else if (name === "$$heatmap") {
    const buf = props.$heatmap_data;
    if (buf && typeof buf === "object") {
      const stripped: Record<string, unknown> = {};
      for (const [k, entries] of Object.entries(buf)) {
        if (!Array.isArray(entries)) continue;
        // Keys are page URLs — sanitize like $current_url or a share-link
        // query would ride through as the heatmap page key.
        const pageKey = safeUrl(k) ?? k.split(/[?#]/)[0];
        stripped[pageKey] = (entries as any[]).map((e) => {
          const o: Record<string, unknown> = {};
          if (e && typeof e === "object")
            for (const [ek, ev2] of Object.entries(e))
              if (HEATMAP_ENTRY_KEYS.has(ek)) o[ek] = ev2;
          return o;
        });
      }
      out.$heatmap_data = stripped;
    }
  } else if (name === "$web_vitals") {
    for (const [k, v] of Object.entries(props))
      if (k.startsWith("$web_vitals_")) out[k] = v;
  } else if (customKeys) {
    for (const k of customKeys) if (k in props) out[k] = props[k];
  }
  ev.properties = out;
  return ev;
}

/* ---------- lifecycle ---------- */

function start(c: AnalyticsConfig): void {
  if (inited) return;
  posthog.init(POSTHOG_TOKEN, {
    api_host: c.apiHost ?? POSTHOG_HOST,
    autocapture: { capture_copied_text: false },
    // Fired manually after applyWebConsent — init-time auto-capture races the
    // consent call and gets dropped while the SDK is still opted out.
    capture_pageview: false,
    capture_pageleave: true,
    capture_performance: true,          // web vitals
    capture_heatmaps: true,
    capture_exceptions: false,          // error text can embed model strings
    ...(c.hostKind === "web" ? {
      // Never leave a batch to flush on pagehide after consent is withdrawn.
      request_batching: false,
      ...webDelivery(),
      cookieless_mode: "on_reject" as const,
      persistence: "localStorage" as const,
      cross_subdomain_cookie: false,
    } : {}),
    disable_session_recording: true,
    advanced_disable_flags: true,          // no /decide → remote config can't
    advanced_disable_feature_flags: true,  //   flip anything on (incl. replay)
    disable_surveys: true,
    disable_external_dependency_loading: true, // no recorder/toolbar injection
    person_profiles: "identified_only",
    opt_out_capturing_by_default: false,
    before_send: cleanEvent,
  });
  inited = true;
  const sup: Record<string, string> = { host: c.hostKind, ...(c.release ? { release: c.release } : {}), ...(c.superProps ?? {}) };
  posthog.register(sup);
  installSurfaceMasks();
  if (c.hostKind === "web") applyWebConsent(c.consent);
  else capturing = true;
  if (capturing) posthog.capture("$pageview");
}

function applyWebConsent(choice: AnalyticsConfig["consent"]): void {
  // In on_reject mode SDK opt-out *enables* cookieless capture. Keep
  // before_send closed through identity changes and all teardown callbacks.
  capturing = false;
  if (choice === "allow") posthog.opt_in_capturing();
  else if (choice === "cookieless") posthog.opt_out_capturing();
  else return;
  capturing = true;
}

export async function initAnalytics(c: AnalyticsConfig): Promise<void> {
  if (inited) return;
  cfg = c;
  if (c.enabled) await enableAnalytics();
}

export async function enableAnalytics(): Promise<void> {
  const c = cfg;
  if (!c || (c.hostKind === "web" && c.consent !== "allow" && c.consent !== "cookieless")) return;
  c.enabled = true;
  const ticket = ++revision;
  try {
    if (!inited) {
      const sdk = await import("posthog-js");
      if (ticket !== revision || cfg !== c || !c.enabled) return;
      posthog = sdk.default;
      start(c);
    } else if (c.hostKind === "web") {
      posthog.set_config(webDelivery());
      applyWebConsent(c.consent);
    } else {
      posthog.opt_in_capturing();
      capturing = true;
    }
  } catch { capturing = false; } // Analytics must never interrupt modeling.
}

export function disableAnalytics(): void {
  ++revision;
  if (cfg) cfg.enabled = false;
  capturing = false;
  delivery?.abort();
  if (!inited) return;
  try { posthog.opt_out_capturing(); } catch { /* best effort */ }
  try { posthog.reset(); } catch { /* best effort */ }
}

export function setAnalyticsEnabled(enabled: boolean): void {
  if (enabled) void enableAnalytics(); else disableAnalytics();
}

export async function setWebConsent(choice: string | null): Promise<void> {
  if (!cfg || cfg.hostKind !== "web") return;
  if (choice !== "allow" && choice !== "cookieless") {
    cfg.consent = "deny";
    disableAnalytics();
    return;
  }
  if (cfg.consent === choice && capturing) return;
  cfg.consent = choice;
  await enableAnalytics();
}

/* ---------- custom events (schema-checked at the call site) ---------- */

export function track(name: keyof typeof CUSTOM_EVENTS | string, props: Record<string, unknown> = {}): void {
  const allowed = CUSTOM_EVENTS[name];
  if (!allowed || !analyticsCapturing()) return;
  const clean: Record<string, unknown> = {};
  for (const k of allowed) if (k in props) clean[k] = props[k];
  try { posthog.capture(name, clean); } catch { /* never break the app */ }
}

/* ---------- ph-no-capture surface masking (plan §3) ---------- */

/** Regions rendering anything the user typed or the engine stores. Class is
 *  posthog-js's own marker: it excludes the element AND descendants from
 *  autocapture, heatmaps, and rageclicks at collection time. */
const MASK_SELECTORS = [
  ".center",          // view area: pivot + tab strip + grid (all model surfaces)
  ".ml-grid", ".matrix-grid",
  ".rule-panel",      // rule expressions
  ".statusbar",       // model/file name
  ".dock",            // all dock panels (browser/info/format/perf/timeline/assistant)
  ".ctx-menu",        // context menus can carry item names
  ".dlg", ".dlg-overlay",
  ".om-tour", ".om-tip",
  ".om-assist",       // om-tools-web assistant dock (chat text, API key field)
  ".model-name",      // web-side model-name displays
];

let maskObserver: MutationObserver | null = null;

function tag(el: Element): void {
  if (el.nodeType !== 1) return;
  for (const sel of MASK_SELECTORS) {
    if (el.matches(sel)) { el.classList.add("ph-no-capture"); break; }
  }
  for (const sel of MASK_SELECTORS)
    for (const n of el.querySelectorAll(sel)) n.classList.add("ph-no-capture");
}

/** Marks current and future (MutationObserver) model-content surfaces. Runs
 *  regardless of capture state so regions are masked before first consent too. */
export function installSurfaceMasks(root?: ParentNode): void {
  if (typeof document === "undefined") return; // Node test harness
  const r = root ?? document.body ?? document.documentElement;
  tag(r as Element);
  if (maskObserver || typeof MutationObserver === "undefined") return;
  maskObserver = new MutationObserver((muts) => {
    for (const m of muts)
      for (const n of m.addedNodes)
        if (n instanceof Element) tag(n);
  });
  try { maskObserver.observe(r as Node, { childList: true, subtree: true }); } catch { /* never break the app */ }
}
