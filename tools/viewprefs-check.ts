/* viewprefs descriptor + bundle-member unit test
 * (plan-20261206 outline-header-presentation, i-review 21 CC1).
 * Pure-layer coverage — the check scripts run under node with no DOM, so
 * geometry is verified visually; this exercises parseViewPrefs sanitizing,
 * makeBundle/readBundle round-trip + manifest-first resolution,
 * parseSession tolerance of the top-level key, and the host merge helper.
 * Run: esbuild --bundle --platform=node + node (npm run test:viewprefs).
 */
import {
  VIEWPREFS_SCHEMA, BUNDLE_VIEWPREFS_MEMBER, MAX_LEVEL_INDENT,
  parseViewPrefs, viewPrefsFromObject, mergeViewPrefsIntoSessionText,
} from "../shared/viewprefs";
import { makeBundle, readBundle, makeZip, BUNDLE_MODEL_MEMBER } from "../shared/omz";
import { parseSession, SESSION_SCHEMA } from "../shared/session";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };

const te = new TextEncoder();

async function main() {
  // ---- parseViewPrefs: strict skeleton, sanitized contents ----
  {
    ok(!parseViewPrefs("not json").ok, "non-JSON rejected");
    ok(!parseViewPrefs("{}").ok, "missing schema rejected");
    ok(!parseViewPrefs(JSON.stringify({ schema: "om.viewprefs/9", views: {} })).ok, "wrong schema rejected");
    ok(!parseViewPrefs(JSON.stringify({ schema: VIEWPREFS_SCHEMA, views: [] })).ok, "non-object views rejected");

    const r = parseViewPrefs(JSON.stringify({
      schema: VIEWPREFS_SCHEMA,
      views: {
        v_ok:    { presentation: "outline", levelIndent: { "1": 2 } },
        v_bad:   { presentation: "ladder" },                       // bad mode → entry dropped
        v_extra: { presentation: "normal", levelIndent: { "0": 1.7, "2": "3", "3": 99, "4": -2, "5": "x" } },
        v_shape: "not-an-object",                                  // non-object entry dropped
        v_ghost: { presentation: "outline" },                      // viewId not in model — tolerated
      },
    }));
    ok(r.ok, "fixture parses");
    if (r.ok) {
      const { views } = r.prefs;
      ok(views.v_ok?.presentation === "outline" && views.v_ok.levelIndent?.["1"] === 2, "valid entry kept");
      ok(views.v_bad === undefined, "bad presentation drops the view entry");
      ok(views.v_shape === undefined, "non-object entry dropped");
      ok(views.v_ghost?.presentation === "outline", "unknown viewIds tolerated");
      const li = views.v_extra?.levelIndent ?? {};
      ok(li["0"] === 1, "levelIndent float int-coerced (1.7 → 1)");
      ok(li["2"] === 3, "levelIndent numeric string coerced ('3' → 3)");
      ok(li["3"] === MAX_LEVEL_INDENT, `levelIndent clamped to MAX_LEVEL_INDENT (${MAX_LEVEL_INDENT})`);
      ok(li["4"] === undefined && li["5"] === undefined, "negative + non-numeric indent values dropped");
      // presentation:"normal" elided — default isn't stored
      ok(views.v_extra?.presentation === undefined, "explicit 'normal' elides to default");
    }
  }

  // ---- viewPrefsFromObject: embedded session key form ----
  {
    ok(viewPrefsFromObject(undefined) === null, "absent key → null");
    ok(viewPrefsFromObject("junk") === null, "non-object → null");
    ok(viewPrefsFromObject({ views: {} }) === null, "empty views → null (nothing non-default)");
    const vp = viewPrefsFromObject({ views: { v1: { presentation: "outline" } } });
    ok(vp?.schema === VIEWPREFS_SCHEMA && vp.views.v1.presentation === "outline", "embedded object sanitized");
  }

  // ---- makeBundle / readBundle round-trip ----
  {
    const model = te.encode(JSON.stringify({ dims: [] }));
    const sessionJson = JSON.stringify({ schema: SESSION_SCHEMA, model: { path: "m.json" } });

    // No prefs → three-member bundle, manifest has no viewprefs key
    const plain = await readBundle(await makeBundle(model, sessionJson));
    ok(!plain.members.includes(BUNDLE_VIEWPREFS_MEMBER), "Normal-only bundle stays 3-member");
    ok(plain.viewprefsText === null, "no viewprefs member → null text");
    ok(plain.manifest?.viewprefs === undefined, "manifest omits viewprefs key when member absent");
    ok(plain.modelBytes !== null && plain.sessionText === sessionJson, "model+session still picked");

    // With prefs → member written, manifest names it, readBundle extracts
    const vpJson = JSON.stringify({ schema: VIEWPREFS_SCHEMA, views: { v1: { presentation: "outline", levelIndent: { "0": 2 } } } });
    const b = await readBundle(await makeBundle(model, sessionJson, vpJson));
    ok(b.members.includes(BUNDLE_VIEWPREFS_MEMBER), "viewprefs.json member written");
    ok(b.manifest?.viewprefs === BUNDLE_VIEWPREFS_MEMBER, "manifest names the member");
    ok(b.viewprefsText === vpJson, "viewprefsText round-trips");

    // Manifest-first resolution: a custom member name still resolves via manifest
    const custom = await readBundle(await makeZip([
      ["manifest.json", te.encode(JSON.stringify({ schema: "om.bundle/1", model: BUNDLE_MODEL_MEMBER, session: "session.omsession.json", viewprefs: "prefs/custom-vp.json" }))],
      [BUNDLE_MODEL_MEMBER, model],
      ["session.omsession.json", te.encode(sessionJson)],
      ["prefs/custom-vp.json", te.encode(vpJson)],
    ]));
    ok(custom.viewprefsText === vpJson, "manifest-first pick resolves custom member name");
  }

  // ---- Old-reader tolerance + host merge ----
  {
    const session = JSON.stringify({ schema: SESSION_SCHEMA, model: { path: "m.json" } });
    const vpJson = JSON.stringify({ schema: VIEWPREFS_SCHEMA, views: { v1: { presentation: "outline" } } });
    const merged = mergeViewPrefsIntoSessionText(session, vpJson);
    const parsed = parseSession(merged);
    ok(parsed.ok, "parseSession tolerates the merged viewprefs key");
    if (parsed.ok) {
      const vp = viewPrefsFromObject(parsed.session.viewprefs);
      ok(vp?.views.v1.presentation === "outline", "merged prefs readable via session.viewprefs");
    }
    ok(mergeViewPrefsIntoSessionText(session, null) === session, "null member → session unchanged");
    ok(mergeViewPrefsIntoSessionText(session, "{bad json") === session, "bad member JSON → session unchanged");
    ok(mergeViewPrefsIntoSessionText("{bad", vpJson) === "{bad", "bad session JSON → unchanged");
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
