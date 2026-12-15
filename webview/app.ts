import { OmApi } from "./api";
import { Store } from "./state";
import { AppShell } from "./components/appShell";
import { applyTheme, sanitizeTheme } from "./theme";
import { parseSession } from "../shared/session";
import { alertDialog } from "./components/dialogs";
import { initTips } from "./tips";
import { initTour } from "./tour";
import type { Transport } from "./transport";
import { VsCodeTransport } from "./transport";
import { initAnalytics, setAnalyticsEnabled, setWebConsent, installSurfaceMasks, track } from "./analytics";
import * as rpcStats from "./rpcStats";
import "./styles.css";

export interface MountOptions {
  /** The host's transport: VsCodeTransport in the extension webview,
   *  WebSocketTransport (real ws or a WebSocket-like shim) in the browser. */
  transport: Transport;
  /** Analytics wiring. VS Code supplies nothing — enabled comes from the
   *  pushed AppConfig. The web host passes `{ hostKind: "web", enabled:
   *  explicitOptIn }` and drives live changes via
   *  `window.omAnalyticsConsent`. */
  analytics?: {
    hostKind?: "vscode" | "web";
    enabled?: boolean;
    /** Read after transport startup so consent changes during boot are honored. */
    readConsent?: () => string | null;
    consent?: "cookieless" | "allow" | "undecided" | "deny";
    superProps?: Record<string, string>;
    apiHost?: string;   // test harness override
  };
  /** Web: keep index.html's SEO title — skips both document.title and the
   *  setTitle host call (the web backend maps that back to document.title). */
  preserveDocumentTitle?: boolean;
}

/** What the host gets back — mostly for debugging/test hooks; the GUI runs itself. */
export interface OmGui {
  api: OmApi;
  store: Store;
  shell: AppShell;
}

/** The GUI library's single entry point. The host supplies a root element and a
 *  Transport; everything else (API client, store, shell, subscriptions) is the
 *  library's business. webview/main.ts is the self-mounting VS Code wrapper. */
export async function mount(root: HTMLElement, opts: MountOptions): Promise<OmGui> {
  const transport = opts.transport;
  const api = new OmApi(transport);
  const store = new Store(api);

  // Saved colour theme goes on <html> before the first render, so nothing paints in the wrong colours.
  applyTheme(sanitizeTheme(api.loadUiState()?.theme));

  // Render the shell first so the GUI is visible even while connecting.
  const shell = new AppShell(store, { preserveDocumentTitle: !!opts.preserveDocumentTitle });
  root.replaceWith(shell.render());

  // Contextual first-use tips (T-tips): subscribes to the store's UI-event channel.
  initTips(store);
  // First-run guided tour: registers the tips suppression gate + first-run invite.
  // The tour opens a catalog example so its steps point at a real model.
  initTour(store, { openExample: (id) => shell.openExampleById(id) });

  // Status updates from the host (connecting/connected/disconnected/error).
  transport.onStatus((status, message, extra) => {
    if (status === "connected") {
      store.setStatus(true, message || "connected");
      // A new runtime holds another model: tabs, file name and "unsaved" of the old one go (like File → New).
      (extra?.freshRuntime ? store.onRuntimeReplaced() : store.refreshModel()).catch(() => {});
      applyPendingSession();
    } else if (status === "disconnected" || status === "error") {
      store.setStatus(false, message || status, extra?.hint);
    } else {
      store.state.statusMessage = message || status;
      store.state.statusHint = "";     // connecting: the way out of "disconnected" is being taken
      store.notify();
    }
  });

  // Pull config (showSystemElements, endpoint) from the host — non-blocking.
  // Mask model surfaces before anything is captured (or before consent
  // resolves) — ph-no-capture is a collection-time exclusion.
  installSurfaceMasks();
  const hostKind = opts.analytics?.hostKind ?? (transport instanceof VsCodeTransport ? "vscode" : "web");
  if (hostKind === "vscode") {
    // Help → Privacy Settings…: the menu item is gated on this flag (the web
    // host's privacy.js sets it); here it routes to the extension, which
    // opens the Settings UI at omCore.telemetry.
    document.documentElement.dataset.omPrivacyAvailable = "true";
    window.addEventListener("om-show-privacy-settings", () => void api.openPrivacySettings());
  }
  transport.getConfig().then((cfg) => {
    store.state.showSystemElements = cfg.showSystemElements;
    store.state.endpoint = cfg.endpoint;
    store.state.nativeFileDialogs = !!cfg.nativeFileDialogs;
    store.state.serverFileBrowse = !!cfg.serverFileBrowse;
    store.state.defaultDir = cfg.defaultDir || "";
    store.state.engineVersion = cfg.engine_version || "";
    store.state.extVersion = cfg.ext_version || "";
    store.state.hostGitSha = cfg.git_sha || "";
    store.state.tsRuntimeVersion = cfg.ts_runtime_version || "";

    // Analytics: the host resolves consent — VS Code AND-gates VS Code
    // telemetry × omCore.telemetry into cfg.analytics.enabled; the web host
    // passes its own decision via MountOptions. Live pushes keep it in sync.
    const choice = opts.analytics?.readConsent ? opts.analytics.readConsent() : opts.analytics?.consent;
    const enabled = hostKind === "vscode" ? cfg.analytics?.enabled === true :
      opts.analytics?.readConsent ? choice === "allow" || choice === "cookieless" : opts.analytics?.enabled === true;
    const ready = initAnalytics({
      hostKind, enabled, release: cfg.ext_version || cfg.git_sha || undefined,
      apiHost: opts.analytics?.apiHost,
      consent: choice === "allow" || choice === "cookieless" ? choice : "undecided",
      superProps: { engine_mode: cfg.endpoint?.startsWith("wasm://") ? "embedded" : "socket", ...(opts.analytics?.superProps ?? {}) },
    });
    if (hostKind === "vscode")
      transport.onConfig?.((c) => setAnalyticsEnabled(c.analytics?.enabled === true));
    if (hostKind === "web")
      (window as any).omAnalyticsConsent = (choice: string | null) => setWebConsent(choice);
    void ready.then(() => track("gui_mounted", { host: hostKind, engine_mode: cfg.endpoint?.startsWith("wasm://") ? "embedded" : "socket", theme: document.documentElement.dataset.theme === "light" ? "light" : "dark", version: cfg.ext_version || cfg.git_sha || "unknown" }));
    store.state.hostInfoLoaded = true;
    store.notify();
  }).catch(() => { store.state.hostInfoLoaded = true; store.notify(); });

  // Engine bus events → refresh model/rules on structural changes.
  // UI-state commands (set_selection on every click, set_active_view) emit
  // <domain>.changed echoes with nothing changed — the refresh they trigger
  // repaints the grid flat and drops the dim-outline cache behind group bands.
  // Same guard as command.*.succeeded below.
  const uiEcho = (ev: any) => ev?.data?.command_id && Store.UI_ONLY_COMMANDS.has(ev.data.command_id);
  // Group/outline edits leave no fingerprint in dimension_list, so refreshModel
  // pruning cannot spot them — a full dim-cache drop is still required for those
  // commands. Everything else (create/delete/rename/items) is pruned surgically,
  // which keeps unrelated dims and cube children rendered instead of flashing.
  const OUTLINE_COMMANDS = new Set([
    "set_dimension_outline", "create_group", "delete_group", "delete_group_node",
    "move_nodes", "move_items_to_group", "ungroup_items", "rename_group_node",
    "place_item_nodes", "create_aggregate_item", "ensure_group_in_graph",
  ]);
  api.subscribe("event.dimension.*", (ev) => {
    if (uiEcho(ev)) return;
    if (ev?.data?.command_id && OUTLINE_COMMANDS.has(ev.data.command_id)) store.invalidateDimCache();
    store.refreshModel();
  });
  api.subscribe("event.cube.*", (ev) => { if (uiEcho(ev)) return; store.refreshModel(); });
  api.subscribe("event.view.*", (ev) => { if (uiEcho(ev)) return; store.refreshModel(); });
  api.subscribe("event.workspace.*", (ev) => {
    // Saving serializes the model out — nothing changed, refreshing only repaints.
    if (ev?.topic === "event.workspace.saved" || uiEcho(ev)) return;
    store.invalidateDimCache(); store.refreshModel();
  });
  api.subscribe("command.*.succeeded", (ev) => {
    const cmd = ev.topic?.split(".")[1];
    // UI-state commands (set_selection on every click, width persists) cannot
    // change model or cell data — refreshing on their echo just repaints twice.
    if (cmd && Store.UI_ONLY_COMMANDS.has(cmd)) return;
    store.notePendingEdit(cmd);
    store.refreshModel(); store.refreshRules();
    // Any succeeded command may have changed cell data — reload open views so
    // mutations from other clients (MCP om_command, REPL) show up immediately.
    // Own edits already reloaded; the debounce makes that second pass cheap.
    // Recalc events are the refresh's own echo — scheduling another recalc
    // off them loops forever (each recalc emits calculation.finished again).
    if (cmd === "run_recalculation" || cmd === "recompute_dirty") {
      store.scheduleViewReload();
    } else {
      store.scheduleExternalRefresh(cmd);
    }
  });
  api.subscribe("event.calculation.finished", () => store.scheduleViewReload());

  // If already connected by the time we mount (host auto-connects), load model.
  if (store.state.connected) store.refreshModel().catch(() => {});

  // Web `?session=`/`#session=` links: the host stashes the fetched descriptor object on
  // window.__omPendingSession (and fires om-session-ready if it arrives after mount).
  // Applied once we're connected — applySessionDescriptor loads the model itself.
  const applyPendingSession = () => {
    const raw = (window as any).__omPendingSession;
    const err = (window as any).__omPendingSessionError;
    if (!api.supportsNativeExternalLinks || !store.state.connected) return;
    if (err) {
      (window as any).__omPendingSessionError = null;
      void alertDialog("Session", "The session link could not be loaded.");
      return;
    }
    if (!raw) return;
    (window as any).__omPendingSession = null;
    const parsed = parseSession(typeof raw === "string" ? raw : JSON.stringify(raw));
    // The fetched session's own URL is the base for a relative model.path —
    // session+model self-hosted in one directory just works.
    if (parsed.ok) void shell.applySessionDescriptor(parsed.session, (window as any).__omPendingSessionUrl ?? null);
  };
  window.addEventListener("om-session-ready", applyPendingSession);
  if (store.state.connected) applyPendingSession();
  (window as any).__om = { api, store, shell };
  // Per-command timing registry — console: __omPerf.snapshot() /
  // .recentCalls() / .reset() / .exportJson().
  (window as any).__omPerf = rpcStats;
  return { api, store, shell };
}
