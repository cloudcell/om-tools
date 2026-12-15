/** posthog-js stub for tools/analytics-check.ts — esbuild --alias swaps it in
 *  for the real SDK so the harness can assert exactly what would go on the
 *  wire without a browser. Records every SDK call in `calls`. */

export const calls: any[] = [];
export const initConfig: { token?: string; cfg?: any } = {};

const posthog: any = {
  init(token: string, cfg: any) { initConfig.token = token; initConfig.cfg = cfg; calls.push({ init: true }); },
  set_config(cfg: any) { Object.assign(initConfig.cfg, cfg); },
  capture(name: string, props: any) { calls.push({ capture: { name, props } }); },
  register(props: any) { calls.push({ register: props }); },
  opt_in_capturing() { calls.push({ opt_in: true }); },
  opt_out_capturing() { calls.push({ opt_out: true }); },
  reset() { calls.push({ reset: true }); },
};

export default posthog;
