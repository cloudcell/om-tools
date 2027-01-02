/** Shared message protocol between the extension host and the webview UI.
 *  Kept transport-agnostic so the same webview bundle can run in a browser
 *  later (the browser transport would be a WebSocket instead of postMessage). */

export type HostRequestMethod = "ping" | "openSession" | "command" | "query" | "subscribe" | "unsubscribe" | "getConfig" | "startRuntime" | "stopRuntime" | "reconnect" | "pickFile" | "fsList" | "setTitle" | "saveUiState" | "openFeedback" | "openExternal" | "readTextFile" | "saveTextFile" | "openWrite" | "writeChunk" | "closeWrite" | "abortWrite" | "getDiagnosticsReport" | "openPrivacySettings";

/** `getDiagnosticsReport` params — the host cannot know the vendored webview
 *  build, so the GUI sends its own version for the report header.
 *  Response data: `{ text: string, suggestedName: string }`. Works while
 *  disconnected — a partial report is exactly what a crash needs. */
export interface GetDiagnosticsReportParams { gui_version?: string }

/** One-click feedback: the only external destination the webview may ask the host to open.
 *  The `openFeedback` request carries no URL — the host always opens this. */
export const FEEDBACK_URL = "https://github.com/cloudcell/om-tools/discussions/categories/ideas";

/** Fixed external destinations for the menubar link buttons. `openExternal` carries a URL
 *  but the host only opens one of these — anything else is rejected at the boundary. */
export const LINKS = {
  github: "https://github.com/cloudcell/om-tools",
  discord: "https://discord.gg/GfU5ypAbaD",
  docs: "https://cloudcell.github.io/om-docs/",
  vscodeExt: "https://marketplace.visualstudio.com/items?itemName=cloudcell.om-tools",
} as const;
export const LINK_URLS: readonly string[] = Object.values(LINKS);

/** `readTextFile` params — the webview cannot read files itself; the host returns text.
 *  Scoped: VS Code serves only `*.omsession.json` paths; the browser host serves the
 *  file the user just picked. */
export interface ReadTextFileParams { path: string }
/** `saveTextFile` params — host picks the destination (native save dialog), writes the
 *  text, returns the chosen path. `downloaded` = browser download fallback (no picker).
 *  `filters` overrides the default dialog filter (label → extensions) so a payload
 *  is never offered under a misdescribing file type. */
export interface SaveTextFileParams { suggestedName?: string; text?: string; bytesB64?: string; filters?: Record<string, string[]> }

/** Chunked write protocol (plan-26 S1/S5): the webview streams a file to the
 *  host in bounded chunks instead of one base64 monolith — a multi-GB bundle
 *  as a single JSON envelope would hit V8's string cap before it ever reached
 *  the dialog. Flow: `openWrite` (host picks the destination once, opens a
 *  temp sibling) → `writeChunk` × N → `closeWrite` (fsync + rename commits
 *  atomically) or `abortWrite` (temp discarded, target never touched).
 *  Hosts that predate the protocol answer `openWrite` with "unknown method" —
 *  callers detect that once and keep using `saveTextFile`. */
export interface OpenWriteParams {
  /** File name the save dialog suggests when a picker is needed. */
  suggestedName?: string;
  /** Dialog filters (label → extensions) — validated like saveTextFile's. */
  filters?: Record<string, string[]>;
  /** true = binary payload (chunks carry raw bytes); false = utf-8 text. */
  binary?: boolean;
  /** Handle-retention key (plan-26 S3): repeat saves with the same key reuse
   *  the host-remembered destination WITHOUT re-opening the picker; a write
   *  failure clears the memory so the next save re-picks (the file may have
   *  moved). Short `[\\w.-]` identifier, e.g. "workspace-bundle". */
  saveKey?: string;
  /** Force the picker even when `saveKey` has a remembered target. */
  repick?: boolean;
}
/** `writeId`/`path` are null together = the user cancelled the picker. */
export interface OpenWriteResult { writeId: string | null; path: string | null }
/** `chunk` carries the payload: base64 string at JSON-only seams (both
 *  shipped transports serialize params), raw bytes (array / Uint8Array)
 *  where the transport can move them. Hosts accept either. */
export interface WriteChunkParams { writeId: string; chunk?: string | number[] | Uint8Array }
export interface CloseWriteParams { writeId: string }
export interface CloseWriteResult { path: string | null; bytesWritten: number }
export interface AbortWriteParams { writeId: string }

export interface HostRequest {
  type: "request";
  id: string;
  method: HostRequestMethod;
  params?: Record<string, any>;
}

export interface HostResponse {
  type: "response";
  id: string;
  ok: boolean;
  data?: any;
  error?: string;
}

export interface HostEvent {
  type: "event";
  envelope: any;
}

export interface HostStatus {
  type: "status";
  status: "connecting" | "connected" | "disconnected" | "error" | "starting" | "ready";
  message?: string;
  /** Only on "connected": the host launched a new runtime (or stopped the old one) since the page last was connected,
   *  so what the page shows (tabs, file name, "unsaved") belongs to another model. */
  freshRuntime?: boolean;
  /** Only on "disconnected": what the user can do about it, in the host's own terms (VS Code: a button in the side panel).
   *  The page shows it under the menu bar until the connection is back. */
  hint?: string;
}

/** What `onStatus` callbacks get besides the status and its message. */
export interface StatusExtra {
  freshRuntime?: boolean;
  hint?: string;
}

export interface HostConfig {
  type: "config";
  config: AppConfig;
}

export type HostToWebview = HostResponse | HostEvent | HostStatus | HostConfig;
export type WebviewToHost = HostRequest;

export interface AppConfig {
  showSystemElements: boolean;
  endpoint: string;
  /** true: the host shows native Open/Save dialogs (`pickFile`); false: the webview asks for a path in a text field. */
  nativeFileDialogs?: boolean;
  /** true: the host answers `fsList` — the webview offers a server-side file-browser
   *  dialog for Open/Save (bridge mode: the runtime needs a real path, which a
   *  browser file input cannot return). */
  serverFileBrowse?: boolean;
  /** Absolute folder for default file paths. In the bridge, relative paths for save/load resolve against it. */
  defaultDir?: string;
  /** Connected engine's build string (zig `version` RPC), when the host can read it. */
  engine_version?: string;
  /** Host extension's build string (OM_TOOLS_BUILD), when the host is the VS Code extension. */
  ext_version?: string;
  /** Host repo's full commit sha (`+dirty` when the tree wasn't clean at stamp
   *  time) — identifies the host app's source state: om-tools in the
   *  extension, om-tools-web on the web. */
  git_sha?: string;
  /** TS runtime's build string (`runtime_version` session query), when it can report one. */
  ts_runtime_version?: string;
  /** Analytics gate — the host resolves consent; the webview only mirrors it.
   *  VS Code: isTelemetryEnabled && omCore.telemetry. Absent → capture stays off. */
  analytics?: { enabled?: boolean };
}

/** `fsList` response: directory listing for the webview's server-side file browser. */
export interface FsListResult {
  dir: string;
  parent: string | null;
  dirs: string[];
  files: string[];
}

/** `pickFile` params. The runtime reads and writes workspace files itself, by path, so the UI only needs an
 *  absolute path on the runtime's machine. Response data: `{ path: string | null }`, null when cancelled. */
export interface PickFileParams {
  mode: "open" | "save";
  /** Current workspace file, if any: Save starts on it, Open starts in its folder. */
  current?: string | null;
  /** File name Save suggests when there is no current file. */
  defaultName?: string;
}

/** Dockable tool-window ids. `"rules"` is the bottom Rule Panel; the others match the
 *  `dockVisible` keys in AppState. */
export type DockPanelId = "browser" | "info" | "format" | "perf" | "timeline" | "rules" | "assistant" | "flow" | "functions";

/** Edge dock zones (Quantrix-style): panels tab-stack inside a zone, one visible at a time. */
export type DockZoneId = "left" | "right" | "bottom";

/** A pane member unit — a tab of a pane. `p:<panel>` = a tool panel; `v:<gid>` =
 *  a views unit (the view group's band + grid + rules as one tab — its own view
 *  tabs stay nested inside). Panes mix unit kinds freely: [p:browser, v:g0] is
 *  the "Model Browser + Views" combined pane. */
export type PaneUnit = string;
export const unitOfPanel = (p: DockPanelId): PaneUnit => `p:${p}`;
export const unitOfViews = (gid: string): PaneUnit => `v:${gid}`;
export const unitPanel = (u: PaneUnit): DockPanelId | null =>
  u.startsWith("p:") ? (u.slice(2) as DockPanelId) : null;
export const unitGid = (u: PaneUnit): string | null =>
  u.startsWith("v:") ? u.slice(2) : null;

/** A pane: a tab group of member units, one visible at a time. The pane is the
 *  unit that moves between zones and view-area tree leaves; its id is
 *  home-independent so a move never re-identifies it. */
export interface ToolPaneState {
  id: string;                          // "t_browser", "t3", …
  /** Member units in tab order. Panels: DockPanelId minus "rules" (a views subpane). */
  members: PaneUnit[];
  /** The tab showing — one of `members`, or null when empty. */
  active: PaneUnit | null;
}

/** An edge zone: an ordered stack of tool panes (a single pane until pane stacks land). */
export interface DockZoneState {
  /** Tool pane ids in stack order; resolves through `DockLayout.panes`. */
  panes: string[];
}

/** Tool-pane registry + which edge zones hold which panes + re-dock memory (T-dock). */
export interface DockLayout {
  left: DockZoneState;
  right: DockZoneState;
  bottom: DockZoneState;
  /** All tool panes, wherever they live (zone stack or view-area `tools` leaf). */
  panes: Record<string, ToolPaneState>;
  /** Last zone a hidden panel lived in — where it re-docks when shown again. */
  lastZone: Record<DockPanelId, DockZoneId>;
}

/** Default zone membership mirrors the default panel visibility: Model Browser left,
 *  Flow (Calculation Flow) docked as a full-width bottom pane; info/format/perf/
 *  timeline/assistant stay in `lastZone` so they re-dock in their Quantrix home
 *  when enabled. Persisted layouts do NOT gain t_flow on load (same shipped-stance
 *  as perf/timeline) — it appears via the View menu. */
export const DEFAULT_DOCK: DockLayout = {
  left: { panes: ["t_browser"] },
  right: { panes: [] },
  bottom: { panes: ["t_flow"] },
  panes: {
    t_browser: { id: "t_browser", members: ["p:browser"], active: "p:browser" },
    t_flow: { id: "t_flow", members: ["p:flow"], active: "p:flow" },
    // The solo views pane — leaf `t_v_g0` in the default workspace tree.
    t_v_g0: { id: "t_v_g0", members: ["v:g0"], active: "v:g0" },
  },
  lastZone: { browser: "left", info: "left", format: "left", perf: "right", timeline: "right", assistant: "right", rules: "bottom", flow: "bottom", functions: "left" },
};

/** The workspace split tree (UiLayout.area / viewArea): every leaf is a pane —
 *  `tid` resolves through `DockLayout.panes` to the pane's member units. A solo
 *  views pane is `{members: ["v:gN"]}` (band-only chrome); merged panes carry
 *  mixed units. Inner nodes tile children; a y-split IS a stack. */
export type WorkspaceAreaNode =
  | { kind: "pane"; tid: string }
  | { kind: "split"; dir: "x" | "y"; sizes: number[]; children: WorkspaceAreaNode[] };

/** Panel sizes the webview remembers (T-045) plus the dock-zone layout (T-dock). Kept by the host
 *  in `globalState` (VS Code) or in `localStorage` (browser). Every field is optional: a missing or
 *  invalid one falls back to the default. */
export interface UiLayout {
  leftDockWidth?: number;
  leftCollapsed?: boolean;
  rightDockWidth?: number;
  rightCollapsed?: boolean;
  rulePanelHeight?: number;
  rulePanelCollapsed?: boolean;
  /** Functions pane list/doc split (px the list column takes, and its collapsed state). */
  fnListWidth?: number;
  fnListCollapsed?: boolean;
  dock?: DockLayout;
  /** Persisted workspace split tree — tool-pane leaves survive reloads; view
   *  leaves prune to live gids (view membership is session state). */
  area?: WorkspaceAreaNode;
}

/** Colour theme (T-039). Chosen by hand with the switch in the menu bar; dark when nothing is saved. */
export type UiTheme = "light" | "dark";

/** Display options, shown and edited in Tools → Options. All fields optional in the
 *  persisted state; DEFAULT_OPTIONS fills the gaps. */
export interface UiOptions {
  /** Pale-yellow fill + red corner triangle on hardvalue cells (Qt "hardnumber" style). */
  markHardvalues?: boolean;
  /** Quantrix formula-coverage highlight: selecting a rule row shades the cells it
   *  computes (wash), claims-but-loses (hatch), plus beaten-rule ranges (hatch);
   *  selecting a cell hatches its claiming rules' pane rows. */
  shadeSelectedRule?: boolean;
  /** Sign marking aggregate items in row/column headers, e.g. "Σ". */
  aggregateSign?: string;
  /** Show the AI Assistant panel toggle (om-tools-web). */
  assistant?: boolean;
  /** Quantrix-style dockable panels: edge zones with tabbed tool windows, drag between zones.
   *  Off = the fixed legacy column layout. */
  docking?: boolean;
  /** Experimental panels: Performance Watch and Timeline in the View menu. Off by default. */
  advancedPanels?: boolean;
  /** Contextual first-use tips (T-tips). Managed in Tools → Options and Help → Show Tips. */
  showTips?: boolean;
  /** How auto-created dimension items are named (header Enter-create, Insert
   *  Relative, paste growth). Names only — item ids are always engine uuids.
   *  See NEW_ITEM_NAME_CHOICES. */
  newItemNaming?: string;
  /** Mark-colour overrides (Tools → Options, curated presets only). Keys are
   *  MarkColorKey; values are CSS colour strings written onto <html> as custom
   *  properties. Absent key = theme default. */
  markColors?: { ruleWash?: string; ruleHatch?: string; cellFill?: string; cellHatch?: string };
  /** FLOW panel display cap: max precedents/dependents listed per cell
   *  (diagnostics_calculation_flow max_precedents_per_node, 1–500). Display
   *  only — never affects calculation. */
  flowTraceLimit?: number;
  /** .omz bundles carry derived_values/*.bin chunks of computed cells —
   *  reopening warms them instead of re-running the lazy cascade. Off =
   *  smaller bundle, cold load (values recompute on first read). */
  omzIncludeDerivedValues?: boolean;
}

/** What a fresh install uses — shown next to each control in the Options dialog. */
export const DEFAULT_OPTIONS: Required<UiOptions> = {
  markHardvalues: true,
  shadeSelectedRule: true,
  aggregateSign: "Σ",
  assistant: true,
  docking: true,
  advancedPanels: false,
  showTips: true,
  newItemNaming: "random5",
  markColors: {},
  flowTraceLimit: 12,
  omzIncludeDerivedValues: true,
};

/** Auto-created dimension-item naming schemas offered in Tools → Options.
 *  All produce space-free names (names flow into rule expressions and
 *  copy/paste surfaces). The first entry is the default. */
export const NEW_ITEM_NAME_CHOICES: { value: string; label: string }[] = [
  { value: "random5", label: "Random code — x3k9q" },
  { value: "itemN", label: "Item + number — Item1, Item2" },
  { value: "dimN", label: "Dimension + number — Metric4" },
];

/** Aggregate-sign choices offered in Tools → Options. The first entry is the default. */
export const AGGREGATE_SIGN_CHOICES: { value: string; label: string }[] = [
  { value: "Σ", label: "Σ  Sigma" },
  { value: "+", label: "+  Plus" },
  { value: "≡", label: "≡  Identical" },
  { value: "T", label: "T  Total" },
  { value: "#", label: "#  Hash" },
];

/** Contextual-tip memory: ids the user acknowledged with "Got it". Dismissed-but-unacknowledged
 *  tips are absent, so they may re-fire — `seen` is deliberately small. */
export interface UiTips {
  seen?: string[];
  /** First-run guided tour completed/skipped/declined — suppresses the invite. */
  tourDone?: boolean;
  /** The gui build string the tour was answered at — a new deploy re-offers the
   *  invite (tourDone alone suppresses only within the same version). */
  tourVersion?: string;
}

/** Everything the webview persists. `saveUiState` params: `{ state: UiState }`.
 *  NOTE: every field added here must also gain a whitelist branch in the host's
 *  `sanitizeUiState` (src/uiState.ts) or it is silently stripped in VS Code. */
export interface UiState {
  layout?: UiLayout;
  theme?: UiTheme;
  options?: UiOptions;
  tips?: UiTips;
}

/** Name of the `<meta>` tag through which the VS Code host hands the saved UiState to a new webview
 *  (content: `encodeURIComponent(JSON.stringify(state))`). */
export const UI_STATE_META = "om-ui-state";
