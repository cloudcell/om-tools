/** VS Code host half of the privacy harness — fresh process so the analytics
 *  singleton initializes under hostKind 'vscode' (cookieless must NOT apply). */

import { initAnalytics } from "../webview/analytics";
import { calls, initConfig } from "./posthog-stub";

let failures = 0;
function check(name: string, ok: boolean) {
  if (ok) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}`); }
}

async function run() {
await initAnalytics({ hostKind: "vscode", enabled: true });
const c = initConfig.cfg ?? {};
check("vscode init called", calls.some(x => x.init));
check("vscode: NO cookieless_mode (persistent distinct_id)", !("cookieless_mode" in c));
check("vscode: session recording hard-off", c.disable_session_recording === true);
check("vscode: no remote config", c.advanced_disable_flags === true);
check("vscode: EU host", c.api_host === "https://eu.i.posthog.com");

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

}
void run().catch(error => { console.error(error); process.exitCode = 1; });
