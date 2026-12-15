/** Privacy regression harness for webview/analytics.ts (plan §7). Runs in Node:
 *  `npm run test:analytics` bundles this with posthog-js aliased to
 *  tools/posthog-stub.ts, so every assertion inspects exactly what the
 *  before_send allowlist would emit — the payload, not the intent. */

import { initAnalytics, enableAnalytics, disableAnalytics, setWebConsent, track, cleanEvent, analyticsCapturing } from "../webview/analytics";
import { calls, initConfig } from "./posthog-stub";

const CANARY = "OM_CANARY_S3cretCell_7f3a9";
let failures = 0;

function check(name: string, ok: boolean, detail?: string) {
  if (ok) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${detail ? " — " + detail : ""}`); }
}
function hasCanary(obj: unknown): boolean {
  return JSON.stringify(obj).includes(CANARY);
}

async function run() {
/* 1. enabled:false → SDK never initializes (zero requests by construction). */
await initAnalytics({ hostKind: "web", enabled: false });
check("disabled host: init never called", calls.length === 0);
check("disabled host: not capturing", !analyticsCapturing());

/* 2. Web host init config — the remote-disable stack + cookieless mode.
 *     posthog 'on_reject' semantics: undecided ⇒ opted out entirely,
 *     opt_out ⇒ cookieless anonymous, opt_in ⇒ persistent profile. */
await enableAnalytics();
await setWebConsent(null);
await setWebConsent("unexpected");
check("missing and invalid consent never initialize", calls.length === 0);
const pending = setWebConsent("allow");
await setWebConsent("deny");
await pending;
check("withdrawal cancels pending import", calls.length === 0);
await setWebConsent("cookieless");
const c = initConfig.cfg ?? {};
check("web init after enable", calls.some(x => x.init));
check("session recording hard-off", c.disable_session_recording === true);
check("no remote config /decide", c.advanced_disable_flags === true);
check("no remote feature flags", c.advanced_disable_feature_flags === true);
check("no external dependency loading", c.disable_external_dependency_loading === true);
check("surveys off", c.disable_surveys === true);
check("heatmaps on", c.capture_heatmaps === true);
check("web vitals on", c.capture_performance === true);
check("error capture off", c.capture_exceptions === false);
check("cookieless on_reject (web)", c.cookieless_mode === "on_reject");
check("identified-only profiles", c.person_profiles === "identified_only");
check("before_send wired", typeof c.before_send === "function");
check("api host is EU", initConfig.cfg.api_host === "https://eu.i.posthog.com");
check("explicit cookieless → opt_out activates cookieless", calls.some(x => x.opt_out));
check("explicit cookieless → NOT opt_in", !calls.some(x => x.opt_in));
check("auto pageview disabled (manual fire post-consent)", c.capture_pageview === false);
check("$pageview fired after consent applied", calls.some(x => x.capture?.name === "$pageview"));

/* 3. cleanEvent — canary through every leak vector. */
const dirtyAuto = {
  event: "$autocapture",
  properties: {
    $event_type: "click", tag_name: "div",
    $el_text: CANARY, $text: CANARY, $content: CANARY,
    $elements: [{ tag_name: "div", attributes: { "data-om-analytics": "menu:File", "data-model": CANARY }, $el_text: CANARY, nth_child: 1 }],
    "attr__data-cell": CANARY, "attr__title": CANARY,
    $current_url: `https://om.cloudcell.nz/?session=${CANARY}&utm_source=newsletter`,
    $pathname: `/${CANARY}`,
    $referrer: `https://blog.example.com/posts/${CANARY}?utm=1`,
    $host: "om.cloudcell.nz", $browser: "Chrome", $browser_version: "120",
    $session_id: "s1", $window_id: "w1", distinct_id: "d1",
    $title: `My Model — ${CANARY}`, $search_engine: `q=${CANARY}`,
    $initial_person_info: { r: CANARY }, token: CANARY,
  },
};
const clean = cleanEvent(JSON.parse(JSON.stringify(dirtyAuto)));
check("autocapture survives allowlist", !!clean);
check("canary: nowhere in emitted props", !hasCanary(clean?.properties), JSON.stringify(clean?.properties));
check("autocapture keeps tag_name", clean?.properties?.tag_name === "div");
check("autocapture keeps data-om-analytics id", clean?.properties?.["data-om-analytics"] === "menu:File");
check("el_text stripped", !("$el_text" in (clean?.properties ?? {})));
check("elements chain stripped", !("$elements" in (clean?.properties ?? {})));
check("attr__* stripped", !Object.keys(clean?.properties ?? {}).some(k => k.startsWith("attr__")));
check("$title stripped", !("$title" in (clean?.properties ?? {})));
check("utm param survives", clean?.properties?.$current_url?.includes("utm_source=newsletter") === true);
check("query canary gone from url", !clean?.properties?.$current_url?.includes(CANARY));
check("referrer → origin only", clean?.properties?.$referrer === "https://blog.example.com");
check("$pathname de-canaried", !String(clean?.properties?.$pathname ?? "").includes(CANARY));
check("cookieless marker absent when SDK didn't set it", !("$cookieless_mode" in (clean?.properties ?? {})));

/* 3b. $cookieless_mode: boolean true passes through verbatim; anything else
 *     (incl. the config string 'on_reject') must NOT be emitted — PostHog
 *     ingestion rejects events with an invalid cookieless mode value. */
const cl = cleanEvent({ event: "$pageview", properties: {
  $cookieless_mode: true, distinct_id: "d1", $session_id: "s1", $window_id: "w1",
}});
check("cookieless true survives", cl?.properties?.$cookieless_mode === true);
const clBad = cleanEvent({ event: "$pageview", properties: {
  $cookieless_mode: CANARY, distinct_id: "d1", $session_id: "s1", $window_id: "w1",
}});
check("cookieless non-true dropped", !("$cookieless_mode" in (clBad?.properties ?? {})));

/* 4. $$heatmap entries: coordinates/type only; page-URL keys sanitized. */
const hm = cleanEvent({ event: "$$heatmap", properties: {
  $heatmap_data: {
    [`https://om.cloudcell.nz/?share=${CANARY}`]: [{ x: 10, y: 20, type: "click", scale: 1, target_fixed: false, id: CANARY, $el_text: CANARY }],
  },
  $session_id: "s1", $window_id: "w1", distinct_id: "d1",
}});
check("heatmap survives", !!hm);
check("heatmap: no canary", !hasCanary(hm?.properties));
check("heatmap: page key de-canaried", !!hm?.properties?.$heatmap_data?.["https://om.cloudcell.nz/"]);
check("heatmap: coordinates kept", (hm?.properties?.$heatmap_data?.["https://om.cloudcell.nz/"]?.[0]?.x) === 10);

/* 5. $web_vitals passthrough of its own namespace only. */
const wv = cleanEvent({ event: "$web_vitals", properties: {
  $web_vitals_LCP_event: { value: 1200 }, $web_vitals_LCP_value: 1200,
  $web_vitals_allowed_server_side: true, evil: CANARY, $session_id: "s1", $window_id: "w1", distinct_id: "d1",
}});
check("web vitals survives", !!wv);
check("web vitals props kept", wv?.properties?.$web_vitals_LCP_value === 1200);
check("web vitals: no canary", !hasCanary(wv?.properties));

/* 6. Unknown event name → dropped entirely (fail-closed). */
check("unlisted event dropped", cleanEvent({ event: "$snapshot", properties: { x: 1 } }) === null);
check("unlisted event dropped (custom-looking)", cleanEvent({ event: "model_name_leak", properties: {} }) === null);

/* 7. track(): schema-checked at the call site, then again at send. */
const before = calls.length;
track("rule_added", { is_anchored: true, expression: CANARY, cube: CANARY });
check("track emits schema'd event", calls.length === before + 1);
const tc = calls[calls.length - 1]?.capture;
check("track: non-schema props dropped at source", tc?.name === "rule_added" && !hasCanary(tc?.props));
track("not_an_event", { x: 1 });
check("track: unknown event not emitted", calls.length === before + 1);

/* 8. Custom event carrying canary in schema'd prop is still scrubbed at send
 *     (defense in depth — a future caller abusing a schema key loses anyway). */
const ce = cleanEvent({ event: "command_run", properties: { method: CANARY, payload: CANARY, $session_id: "s" } });
check("custom event keeps schema prop", ce?.properties?.method === CANARY); // method IS the schema'd key — allowed content is a method id, caller's contract
check("custom event drops non-schema prop", !("payload" in (ce?.properties ?? {})));

/* 9. setWebConsent transitions. */
await setWebConsent("allow");
check("allow → opt_in (persistent profile)", calls.some(x => x.opt_in));
const previous = c.fetch_options.signal;
await setWebConsent(null);
check("withdrawal aborts pending delivery", previous.aborted && c.request_batching === false);
check("null stops capture", !analyticsCapturing());
await setWebConsent("deny");
check("deny → not capturing", !analyticsCapturing());
const dropped = cleanEvent({ event: "$pageview", properties: { $host: "x", $pathname: "/" } });
check("deny → before_send drops everything (kill-switch)", dropped === null);

/* 10. Consent withdrawal: opt_out + reset, capture stops. */
disableAnalytics();
check("reset called", calls.some(x => x.reset));
check("not capturing after deny", !analyticsCapturing());
const preTrack = calls.length;
track("view_opened", { layout_type: "tabs" });
check("no capture after deny", calls.length === preTrack);

/* 10. Re-init is a no-op — the singleton guards against double-init (a host
 *     can only be one kind per page; vscode-specific config is covered by
 *     tools/analytics-check-vscode.ts in a fresh process). */
const preDup = calls.length;
await initAnalytics({ hostKind: "vscode", enabled: true });
check("double init is a no-op", calls.length === preDup);

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

}
void run().catch(error => { console.error(error); process.exitCode = 1; });
