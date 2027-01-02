// Build script for the release bundle. Stamps every component with the
// standard OM build string (docs/versioning.md):
//   {semver}-{YYYYMMDD}-{HHMMSS}-{git7}-{MODE}-{toolchain}-b{seq}
// semver comes from the component's own version file, git7 from the
// component's own repo, seq from a gitignored per-component .build_counter.
// Dev/watch builds (watch:ext, watch:webview) skip this and show "dev".
// Usage: npm run build

import { build, version as esbuildVersion } from "esbuild";
import { execSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";

const toolchain = `esb${esbuildVersion}`;

function git7(dir) {
  try {
    return execSync("git rev-parse --short=7 HEAD", { cwd: dir, stdio: ["pipe", "pipe", "ignore"] }).toString().trim();
  } catch { return "nogit"; }
}

function nextSeq(counterPath) {
  let n = 1;
  try { n = parseInt(readFileSync(counterPath, "utf8").trim(), 10) + 1 || 1; } catch { /* first build */ }
  try { writeFileSync(counterPath, `${n}\n`); } catch { /* counter is advisory only */ }
  return n;
}

// The standard OM build string (docs/versioning.md). `dir` is the component's
// repo root: its package.json supplies the semver, its .build_counter supplies
// the sequence, its HEAD supplies git7.
function utcStamp(d = new Date()) {
  const p = (v, w = 2) => String(v).padStart(w, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function omBuildString(dir, { semverFile = "package.json", counter = ".build_counter", mode = "REL" } = {}) {
  const semver = JSON.parse(readFileSync(`${dir}/${semverFile}`, "utf8")).version;
  return `${semver}-${utcStamp()}-${git7(dir)}-${mode}-${toolchain}-b${nextSeq(`${dir}/${counter}`)}`;
}

const extVersion = omBuildString(".");
const guiVersion = omBuildString("webview");
let feedbackCommit = "unavailable";
let guiGitSha = "unavailable";
try {
  feedbackCommit = execSync("git rev-parse HEAD", {stdio:["pipe","pipe","ignore"]}).toString().trim();
  // A build stamps the commit the tree was BASED on — the change commit
  // always lands after the build (a commit can't hash itself). "+dirty"
  // marks uncommitted content so the stamp honestly identifies the source.
  const dirty = execSync("git status --porcelain", {stdio:["pipe","pipe","ignore"]}).toString().trim().length > 0;
  guiGitSha = feedbackCommit + (dirty ? "+dirty" : "");
} catch { /* development archive */ }
const guiDefine = { OM_GUI_VERSION: JSON.stringify(guiVersion), OM_GUI_GITSHA: JSON.stringify(guiGitSha) };

await build({
  entryPoints: ["src/extension.ts"], bundle: true, platform: "node", format: "cjs",
  external: ["vscode"], define: { OM_TOOLS_BUILD: JSON.stringify(extVersion), OM_TOOLS_GITSHA: JSON.stringify(guiGitSha) },
  // .md imports (the financial-model SKILL.md inlined into the MCP server) bundle as text.
  loader: { ".md": "text" }, outfile: "dist/extension.js",
});
await build({
  entryPoints: ["webview/main.ts"], bundle: true, platform: "browser", format: "iife",
  define: {...guiDefine, OM_FEEDBACK_COMMIT: JSON.stringify(feedbackCommit)}, loader: { ".png": "dataurl" }, outfile: "dist/webview.js",
});
await build({
  // ESM variant of the om-gui library: exports mount()/transports, no self-mount.
  // Hosts that can import modules (om-tools-web, future embedders) use this.
  entryPoints: ["webview/index.ts"], bundle: true, platform: "browser", format: "esm",
  // Keep the desktop IIFE self-contained. Only the ESM host loads the SDK on demand.
  plugins: [{ name: "defer-web-analytics", setup(build) {
    build.onResolve({ filter: /^posthog-js$/ }, () => ({ path: "./posthog.mjs", external: true }));
  } }],
  define: guiDefine, loader: { ".png": "dataurl" }, outfile: "dist/webview.mjs",
});
await build({
  entryPoints: ["posthog-js"], bundle: true, platform: "browser", format: "esm",
  minify: true, outfile: "dist/posthog.mjs",
});
copyFileSync("webview/index.html", "dist/index.html");
// Bundled examples: repo-root examples/ + shared/catalog.json → dist/examples/.
// extension.ts resolves `om-example:<id>` refs against this directory; the
// root-anchored `examples/**` rule in .vscodeignore ships dist/ but not the source dir.
mkdirSync("dist/examples", { recursive: true });
for (const f of readdirSync("examples")) copyFileSync(`examples/${f}`, `dist/examples/${f}`);
copyFileSync("shared/catalog.json", "dist/examples/catalog.json");
await build({
  entryPoints: ["bridge/server.ts"], bundle: true, platform: "node", format: "cjs",
  external: ["ws"], outfile: "dist/bridge.js",
});
// TS runtime (canonical source: the om-runtime-ts sibling checkout). Bundled
// into dist/ so the vsix ships self-contained; OM_TS_RUNTIME_DIR overrides the checkout.
// Absent on machines without the checkout (e.g. CI): build a socket-only
// extension — embedded mode then needs omCore.tsRuntimePath at runtime.
const tsRuntimeDir = process.env.OM_TS_RUNTIME_DIR || "../om-runtime-ts";
const wasmSrc = [`${tsRuntimeDir}/assets/om_engine.wasm`, `${tsRuntimeDir}/dist/om_engine.wasm`, "engine/om_engine.wasm"].find(existsSync);
let tsBundled = false;
let tsrVersion = null;
if (existsSync(`${tsRuntimeDir}/src/engineWorker.ts`)) {
  // tsr gets its own build string stamped at compile time (TS_RUNTIME_BUILD);
  // semver/git7/counter come from the ts_runtime checkout itself.
  tsrVersion = omBuildString(tsRuntimeDir);
  const tsrDefine = { TS_RUNTIME_BUILD: JSON.stringify(tsrVersion) };
  await build({
    entryPoints: [`${tsRuntimeDir}/src/engineWorker.ts`], bundle: true, platform: "node", format: "cjs",
    define: tsrDefine, outfile: "dist/engineWorker.cjs",
  });
  await build({
    entryPoints: [`${tsRuntimeDir}/src/tsEngineServer.ts`], bundle: true, platform: "node", format: "cjs",
    define: tsrDefine, banner: { js: "#!/usr/bin/env node" }, outfile: "dist/tsEngineServer.cjs",
  });
  chmodSync("dist/tsEngineServer.cjs", 0o755);
  tsBundled = true;
} else if (existsSync(`${tsRuntimeDir}/dist/engineWorker.cjs`)) {
  // Checkout without sources — reuse its prebuilt artifacts. ts_runtime's own
  // dist build never defines TS_RUNTIME_BUILD, so re-bundle with the stamp —
  // a raw copy reports runtime_version null and the status bar shows
  // "tsr unknown" (same for the vendored branch below).
  tsrVersion = omBuildString(tsRuntimeDir);
  await build({
    entryPoints: [`${tsRuntimeDir}/dist/engineWorker.cjs`], bundle: true, platform: "node", format: "cjs",
    define: { TS_RUNTIME_BUILD: JSON.stringify(tsrVersion) }, outfile: "dist/engineWorker.cjs",
  });
  if (existsSync(`${tsRuntimeDir}/dist/tsEngineServer.cjs`)) {
    await build({
      entryPoints: [`${tsRuntimeDir}/dist/tsEngineServer.cjs`], bundle: true, platform: "node", format: "cjs",
      define: { TS_RUNTIME_BUILD: JSON.stringify(tsrVersion) }, banner: { js: "#!/usr/bin/env node" },
      outfile: "dist/tsEngineServer.cjs",
    });
    chmodSync("dist/tsEngineServer.cjs", 0o755);
  }
  tsBundled = true;
} else if (existsSync("engine/engineWorker.cjs")) {
  // No checkout (CI, contributors) — fall back to the vendored build in
  // engine/ (refresh it with tools/sync-engine.sh). Re-bundle with a VND-mode
  // stamp derived from engine/VERSION so runtime_version stays self-describing.
  const vMatch = /ts_runtime (\S+) @ (\w+)/.exec(readFileSync("engine/VERSION", "utf8"));
  tsrVersion = vMatch
    ? `${vMatch[1]}-${utcStamp()}-${vMatch[2]}-VND-${toolchain}-b0`
    : "vendored-unstamped";
  const tsrDefine = { TS_RUNTIME_BUILD: JSON.stringify(tsrVersion) };
  await build({
    entryPoints: ["engine/engineWorker.cjs"], bundle: true, platform: "node", format: "cjs",
    define: tsrDefine, outfile: "dist/engineWorker.cjs",
  });
  if (existsSync("engine/tsEngineServer.cjs")) {
    await build({
      entryPoints: ["engine/tsEngineServer.cjs"], bundle: true, platform: "node", format: "cjs",
      define: tsrDefine, banner: { js: "#!/usr/bin/env node" }, outfile: "dist/tsEngineServer.cjs",
    });
    chmodSync("dist/tsEngineServer.cjs", 0o755);
  }
  tsBundled = true;
} else {
  console.warn(`ts_runtime not found at ${tsRuntimeDir} and engine/ is empty — socket-only build (embedded mode will need omCore.tsRuntimePath)`);
}
if (wasmSrc) copyFileSync(wasmSrc, "dist/om_engine.wasm");
else if (tsBundled) console.warn("om_engine.wasm not found — embedded engine unavailable in this build");
// plan-34 Phase E shared-memory variant — opt-in artifact, silent when absent.
const sharedWasmSrc = [`${tsRuntimeDir}/assets/om_engine.shared.wasm`, `${tsRuntimeDir}/dist/om_engine.shared.wasm`, "engine/om_engine.shared.wasm"].find(existsSync);
if (sharedWasmSrc) copyFileSync(sharedWasmSrc, "dist/om_engine.shared.wasm");
// Ship binary terms and CORE-MATH attribution inside every VSIX. Do not
// assume the repository-wide AGPL licence applies to the separately licensed WASM.
copyFileSync("legal/ENGINE-BINARY-LICENSE.md", "dist/ENGINE-BINARY-LICENSE.md");
copyFileSync("legal/CORE-MATH-MIT.txt", "dist/CORE-MATH-MIT.txt");
copyFileSync("engine/PROVENANCE.json", "dist/engine-provenance.json");
console.log(`ext: ${extVersion}\ngui: ${guiVersion}\ntsr: ${tsBundled ? (tsrVersion ?? `${tsRuntimeDir} (prebuilt)`) : "not bundled"}`);
