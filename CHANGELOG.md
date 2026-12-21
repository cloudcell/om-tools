# Changelog

## 0.1.73

- ruleInfo: classify the channel from the mask's `@` slot when a rule
  carries no `targets` — engines that never send `targets` previously
  classified every rule as `@.value`, breaking channel pill filtering.

## 0.1.72

- Rule panel: render LHS from `addr_mask` when a rule carries no
  `targets` (anchored/imported models) — Qt `_format_rule_lhs` port.
- Jump-to-error flips page chips to the cell where the error lives
  (plan-13).
- **Engine**: wasm @`7922c5c` (`154c38d`, provenance verified) —
  `error_count` per-cube `error_addrs`.

## 0.1.71

- ruleInfo: regression test for cross-channel 'Overridden by' false
  positive.
- **Engine**: wasm @`25c8290` (`4abf034`, provenance verified) —
  plan-12: python channel plumb + bool hardvalues + `set_style` bridge.

## 0.1.70

- Rule panel: always normalize the @ channel slot in precedence checks.
- **Engine**: wasm @`911b371` (`ca3f0f3`, provenance verified) —
  stamp `9453ba2`.

## 0.1.69

- **Engine**: wasm @`c6fe8f5` (`29172ed`, provenance verified) —
  plan-11 eval stack-byte budget + `wasm-eval-budget-bytes` option.

## 0.1.68

- **MCP**: tools surface `error_count` + `update_rule` for error-rule
  repair; test:mcp harness unbroken (.md loader for bundled skill
  import, getConn option rename).
- Rule edit input closes as soon as the engine accepts the edit (fast
  resolve reply), not the mutation reply.
- Problems pill click reveals the first affected rule when no error
  cell is visible.
- **Engine**: wasm @`0b8a6ef` (`1cfd5ff`, provenance verified) —
  `error_count`: eval-error rule attribution + `rule_ids`.

## 0.1.67

- **Analytics**: web analytics now require explicit consent and the
  PostHog SDK lazy-loads in ESM builds — no requests before consent.

## 0.1.66

- **Engine**: wasm @`0095d5d` (`8515030`, provenance verified) —
  deep-rule-chain iterative eval (om-tools#183); issue-188 closed as fixed.
- Docs: `tx_begin`/`tx_commit`/`tx_rollback` compound-tx gotcha for
  session-layer adoption (om-tools#187).

## 0.1.65

- **Engine**: wasm @`4321611` (`91ab5f5`, provenance verified) —
  issue 182: wildcard aggregate invalidation + dep-edge preservation +
  heap-graph UAFs; issue 184: streaming wildcard expansion.

## 0.1.64

- **Theme**: off-palette purples removed — accent/dialog/chip/rule colors
  stay in the blue family.
- Calc flow: deleted cube/dim/item addresses diagnosed on cell navigation.
- Rule subpane: double-click opens inline rule edit; rule selection is
  exclusive across panes — one selected rule total.
- **Engine**: wasm @`1cba47e` (`ea8f3e3`, provenance verified) —
  `error_count` counts rules whose target mask went dead on item delete.

## 0.1.63

- **Engine**: wasm @`403553e` (`cdcb85b`, provenance verified) — skill
  alignment: mid-period DCF + view numbering.

## 0.1.62

- **financial-model skill**: number view sheets `NN-CubeName` so they sort
  in statement order; mid-period DCF convention, valuation date/stub,
  position-anchored terminal rules, tranche depreciation.

## 0.1.61

- **Error tracking**: `tombstones.omz` member, delete-consequence dialog,
  error-cell tooltip + go-to-source.
- **Problems pill**: click/Enter jumps to the first error cell; secondary
  affected-rules count `N problems (M rules)`; badges on cube/view/tab
  rows with cross-view pill jump; cube-click opens-or-creates a view;
  debounced refresh fix.
- **Engine**: wasm @`afe5eef` (`b3c54c3`, provenance verified) —
  `#REF!` propagation through aggregates, `setViewAxes` single-axis fix,
  error-source attribution + tombstone ledger + `error_count`
  (roots/by_cube/view_list cube_id), `delete_cube` tombstone + stale-cell
  cleanup, `rule_coverage` dead-ref → live.
- `tools/sync-engine.sh --no-build` for orchestrated wasm releases.

## 0.1.60

- **Splitter fixes**: bottom-dock max clamps to the center region (was
  center+zone — off-screen overshoot); collapsed state read from the DOM
  class; owner state synced to rendered truth at drag start.
- **Perf**: pane-split divider moves throttled to rAF; per-event
  `snapBand` dropped; band re-snap skipped during drag.
- **a11y**: splitters drop `aria-expanded`; `valuemax` floored at size.

## 0.1.59

- **View tabs**: drag to reorder across panes with an insert caret.
- Rule panel: dead target names render as `Dim.#REF!`.
- **Engine**: wasm @`613358d` (`92f068d`, provenance verified) —
  `delete_dimension_items` poisons the LHS mask slot to `#REF!`.

## 0.1.58

- **Examples**: new "Valuation" demo (DEMO-112) — integrated valuation
  model with P&L, balance sheet, cash flow, DCF, and checks.
- **Rule marks**: aggregate-aware classifier; engine `view_rule_coverage`
  fingerprint keyed on full key tuples and statuses bound to the exact
  cells array they were computed for — stale hits impossible.
- Rule panel: pointer-drag reorder (HTML5 DnD doesn't work inside the
  sandboxed webview) with ghost + insert-line affordances.
- **Engine**: wasm @`e012aad` (`c1a3e25`, `ReleaseSmall` 1.65 MB,
  provenance verified, freshness @`80c38ef`) — RHS ref strictness:
  expressions referencing a cube dimension neither pinned nor shared are
  rejected (`%DET`/`%AGG` selectors for floating rules,
  `ref_resolution` pin|mark|leave on `attach_dimension_to_cube`,
  `unresolved_refs` query + `repair_unresolved_refs` command). MCP tool
  description + AGENTS/financial-model skill updated to match.

## 0.1.57

- **Engine**: vendored wasm @`194e038` (`9b4edaa`, provenance verified) —
  `%REC*ADR` stale/duplicate address-item fix.

## 0.1.56

- **Rule marks**: partner mark dropped; coverage status renamed
  `eclipsed` → `overridden`.
- **Engine**: wasm @`35695b1` (`1ca9d59`, provenance verified),
  resynced to ts_runtime @`1f50224`.

## 0.1.55

- **Outline**: Σ marker lands on the aggregate item's own rectangle, not
  every leaf — item-level label rows carry `is_aggregate` directly.
- Grid resize drag no longer resets scroll on the second move (Firefox:
  offsets were read off a detached element).
- Rule panel keeps list scroll + focus on rule selection and refreshes.

## 0.1.54

- Collapse state re-keyed by dimId; warning on all-blank `cell_range`;
  collapse cleared on workspace reset.
- Centered header text, clearer chevron toggles, Σ marker placement fixed;
  null guard in `isAggregateBand`.
- **Engine**: wasm @`86058e0` (`cef4ada`, provenance verified) —
  poisonCache fix; also @`09285d2` bounded-slot overflow fix.

## 0.1.53

- **Calc-flow trace**: honest flags on flow nodes; Tools→Options gains a
  trace-depth limit.
- **Engine**: re-vendored wasm @`41ad26c` (`8f5332d`, SML, provenance
  verified).

## 0.1.52

- **Telemetry hardening**: `preserveDocumentTitle` option — webview
  `setTitle` is gated too (the web backend maps it to `document.title`,
  which a pageview would capture); heatmap URL keys sanitized.

## 0.1.51

- **Usage telemetry** (PostHog, EU host): anonymous signals on which
  controls get used + performance timings — model contents (cells, item
  names, rules, file names) are never collected. Events are allowlist-in
  with a fail-closed send filter.
- Sent only when **both** VS Code's own telemetry setting and
  `omCore.telemetry` are on — either off and the webview SDK never
  initializes, so zero requests leave the machine. Consent changes take
  effect live without reload.
- Help → Privacy Settings… surfaces the `omCore.telemetry` toggle.
- Cookieless consent mapping fixed; `$pageview` fires only after consent
  settles.

## 0.1.50

- **Engine**: vendored wasm @`db19d97` (`166d9a1b`, provenance verified) —
  aggregate-flatten fix.

## 0.1.49

- **Outline presentation**: header renders as single-column indented
  label rows (laddered band columns + per-level indent).
- **Indentation by mouse drag** — the Indent ▸ menu is gone; smooth
  indent drag with strip-width resize; the drag grip is Outline-only.
- Double-chevron collapse affordance — hover-revealed, edge-anchored.
- Label-row placeholders strip vertical separators; consecutive label
  rows merge cleanly; row separators kept in the label column.
- `viewprefs` bundle member merges into session text on open
  (`shared/viewprefs.ts`); AGENTS documents view-presentation prefs.

## 0.1.48

- **ruleMarks**: trusts the engine's `explain.rule_id` emission — the
  heuristic body fallback now runs only when coverage is absent;
  `AGENTS.md` documents the emission + fallback semantics.
- **Engine**: vendored wasm @`29dfabb` (provenance verified) — emits
  `explain.rule_id` on rule cells.

## 0.1.47

- **Rule-selection shading**: cells compute which rules claim them and the
  grid shades the marks — the selected cell's computing rule takes the
  `.selected` wash; a latch option keeps the shading on; hatch marks
  dormant claimants only (the winner never hatches), drawn as an SVG mask
  tile so hairlines stay uniform at any zoom; selection text stays
  readable on the wash; a cell gesture clears the wash.
- **User-choosable mark colours** in Tools → Options — unified highlight
  palettes with aligned hints and a swatch-size custom colour input; pane
  selection wash follows the chosen colours; Options dialog widened;
  selection remap is dim-order-independent on axis-chip reorder.
- Rule context-menu Edit no longer leaks across panes.
- **Engine**: vendored wasm @`d3f861e` (`ReleaseSmall`, provenance
  verified, freshness @`b62d4c2`) — `update_rule` now applies
  targets/anchored, not just the expression.
- Docs: design-guideline references point at a-standards a-12/a-13.

## 0.1.46

- **Paste**: dimensions grow to fit clipboard content; a single combined
  dialog confirms overwrites of existing items.
- **Flow trace**: dormant rule expressions hidden on `[override]` flow
  nodes — the masked formula no longer misleads.
- **Engine**: vendored wasm @`e78a31a` (`ReleaseSmall`, 1.6 MB) (provenance verified) — cell
  `source` taxonomy aligned across engines per adr-004: hardcoded cells
  without a covering rule now report `input` (was `override`); `override`
  is reserved for rule cells masked by a user value. Wildcard-rule
  dependents now emit concrete per-cell addresses and skip masked cells
  instead of a rule-level pseudo-entry. Memory-safety fixes:
  construction-in-place for self-referential RPC storage (N13), engine
  teardown ordering (N12), reentrant-eval scratch corruption, bounded
  decode storage selected by operating mode.
- ts_runtime session layer consumes the engine's `source` tag as
  authoritative.

## 0.1.45

- **Inline leaf-header editing on stacked axes**: click an item header to
  edit in place; Enter on the last header appends a new item and edits it;
  free-range arrow-key nav stays confined to the edited block; the grid
  cursor lands on the edited item and focus is restored when editing ends;
  editors scroll into view smoothly and stay glued to their targets.
- Selection follows items on reorder; the created-item block is resolved
  by key prefix rather than stale index; `delete-items` resolves the leaf
  dim as the last axis dim; mutation repaints coalesced to one paint per op.
- Dialogs: Prepend checkbox + Default item select dropped; tour seq-dim
  copy fixed; zone dash border dropped during chip drags.
- **Engine**: vendored wasm @`82c00d9`, provenance verified.
- Examples: DEMO-106 valuation model updated.
- ci: second `cross-spawn` advisory (GHSA-m6qr-m48x-3xhh) waived — same
  Windows-only dead code path, same fix, pending `min-release-age`.

## 0.1.44

- **Engine**: vendored wasm @`69d6f29` — msgpack `isSafeInteger` gate +
  `requireInt` hardening + decode comments; plan-06/plan-07 A-bounds
  test build; `ReleaseSmall` regen (11.8 MB → 1.5 MB). Provenance
  verified, freshness @`aa7ecef`.

## 0.1.43

- **Engine**: refreshed the bundled WASM from the local Zig `ReleaseSmall`
  build (1.52 MB). Fixes the DEMO-05 wildcard-rule key lifetime trap —
  `findDependents` fallback candidates are budgeted so wildcards can't
  monopolize the RPC loop — keeps view-layout mutations from changing
  computational schema revision, and synchronizes evaluation state for
  `recalculate_all` (zig `d2cd635`, provenance verified). The rule-edit
  regression and 20-round DEMO-05 chip-permutation smoke pass.
- Diagnostics dump reachable from the loading overlay via a
  `om-show-debug-dump` event; dependent-trace warning reworded.

## 0.1.42

- Diagnostics report: guaranteed save path for embedded browsers.
- Grid repaints coalesced during drag-drop reorder; functions pane
  examples block labeled.
- **Deps**: `ws` 8.21.3 → 8.23.0 (GHSA-37g9-w4hg-h9qr — memory-
  exhaustion DoS via unbounded pong responses).

## 0.1.41

- **Functions tool pane** (minimal Quantrix-style): category picker via
  chip-dropdown, MathML display formulas centered and enlarged (1.5em),
  selectable doc text, list/doc sash with a slim floor — the hairline is
  the handle.
- Function catalog: math-block class for display paragraphs, details
  newlines folded, NPV second formula as display math, example range
  syntax fixed to OM grammar.

## 0.1.40

- Splitter collapse/reopen hysteresis fixed — the re-open threshold sat
  below the dismiss point; gap on the view side of the collapsed right
  dock strip.
- **Engine**: vendored wasm @`4a87fa0` — dep-graph bootstrap on
  DependencyTrackingDisabled; provenance verified.
- CI: `cross-spawn` advisory (Windows-only batch-spawn injection,
  unreachable code path) waived until the fix ages past min-release-age.

## 0.1.39

- Pivot chip dropdown toggles closed on a second chip click; sash
  push-to-dismiss (collapse at panel min, snap-back to reopen); pivot
  column sizes to content, chip padding + seq-link alignment.
- **Engine**: vendored wasm @`60bdc37` — `normalizeAddrKey` +1-arity
  heuristic gated on channel presence (zig `6d94e74`, provenance
  verified).

## 0.1.38

- **Calculation Flow becomes a dockable `p:flow` panel**: `CalcFlowView`
  extracted into a shared component bound to the focused view pane,
  controls in the dock header; docked bottom by default (persisted
  layouts opt in via View → Calculation Flow). Rules panes collapse via
  a sash grabber.
- Calc-flow toolbar: seg Graph/List + chevron depth stepper; system dims
  get a disabled context-menu row; dim cache invalidates surgically on
  `dimension.*` events (outline/group edits still drop it fully).
- Pivot canvas zone styling; redundant grid focus outline and
  collapsed-sash grip offset removed.
- Marketplace: discovery keywords added to the listing.

## 0.1.37

- **Engine**: vendored wasm @`facd8c6` — build-counter refresh, no
  engine-source changes; provenance verified.

## 0.1.36

- **Surgical notify**: store notifies carry a reason; the Model Browser
  skips selection/stats and updates the active-view row on focus — cell
  navigation no longer rebuilds the tree, re-opens collapsed roots, or
  resets scroll. Collapsed root branches persist across refreshes.
- Pane reconcile re-appends members only on real order changes
  (descendant scroll preserved); cell drag-select bails on the `buttons`
  bitmask — a mouseup on the scrollbar/outside no longer sticks the drag.

## 0.1.35

- **Function catalog**: YAML-per-function authoring compiled to JSON
  (adr-0015..0018); catalog record v2 — typed signatures, dual-repr
  formulas, executable examples; schema + scaffold/migrate/build tools.
- **Unified pane model**: every workspace leaf is a pane whose members
  mix tool panels and view groups; dock zones and the view area share
  one split-tree vocabulary. Compass drops on populated zones, rect-based
  hit-testing, click-safe drag handles, capture-phase click-away for
  menus, Assistant pane decoupled from the option toggle.
- **Sash polish**: pixel-snapped hover bands, seam-edge suppression,
  pointer-capture leak fix, and splitters read the rendered size so a
  stale stored width can't snap the sash after a window resize.
- Pivot chip-arrow: real hit zone + pointer cursor; Escape closes the
  item picker.

## 0.1.34

- **Perf**: selection stats computed locally from loaded grid cells;
  surgical selection repaint instead of a full grid rebuild; per-command
  timing registry + click-to-paint span.
- Boot: saved theme stamped on `<html>` pre-paint — no light→dark flash;
  status bar shows no git element until host config answers.
- Diagnostics: errors and warnings counted separately (`E errors, W warnings`).
- **Engine**: vendored @`16e1cb3` — `cell_range` flag lookup fix;
  provenance verified.

## 0.1.33

- **Calculation modes**: status-bar pill + Options selector switch the
  engine between `automatic`/`manual`; UI degrades cleanly on engines
  without the calc-mode RPCs.
- **Engine**: vendored wasm @`7d435b8` — user-facing calculation modes
  (zig `141b623`, provenance verified).
- Docs: legacy-compat surfaces marked for future deprecation.

## 0.1.32

- **Engine**: vendored wasm @`e7dc643` — sweep free-mismatch fix
  (`move_nodes` wedge). Provenance verified, freshness @`da404dd`.

## 0.1.31

- **Engine**: vendored wasm sweep @`3a02c4d` — request-scoped response
  arena; response-tree leaks fixed (`1264ed1`); exact leak attribution
  (scopes + ptr→tag map + arena census, `3911fdc`); `set_page_item_id`
  no longer forces eval rebuild; streamed ws serialization; audit live
  counters + gzip undo snapshots (`49d4385`); per-method alloc
  attribution (`d459badf`). Provenance verified, freshness @`b14cbf3`.

## 0.1.30

- **Engine**: vendored wasm @`cf3daa3c` — per-transaction scratch arena
  for `snapshotBytes` trees (zig `ba41ea3`, provenance verified).

## 0.1.29

- **Engine**: vendored wasm @`355227b` — persistent rebuild-scratch
  arena + `serializeSnapshot` alloc fix (zig `642725d`, provenance
  verified); @`b0908d3` undo byte budget + view guards.

## 0.1.28

- Grid: row/column headers pinned via `position:sticky` — headers track
  the scrollport-edge seam correctly and stay visible while scrolling.
- Model Browser: Assistant dock integration ported upstream from the
  om-tools-web vendor patch; dropped dock-zone members detach in
  `reconcile()`; model refresh skipped on UI-only command echoes.
- **Engine**: vendored wasm @`fb7df50` (outline-ordered axis keys) +
  resync to ts_runtime `0b6bbf0`; provenance verified.

## 0.1.27

- Model Browser: attach/detach dimension↔cube via the context menu;
  cube rows styled as items (not sections) and collapsed by default.
- `@` channel dim protected from cube mutations; scalar-cube views allowed.
- Diagnostics: `engine_log` ring rendered as an `[engine stderr]` section;
  session chip-skip dialog surfaces the underlying error.
- **Engine**: vendored wasm @`085fd4d` + resync to ts_runtime `1983887`
  (attach `default_item_id` kwargs fix); provenance verified.

## 0.1.26

- Model Browser: cube nodes expand to show attached dims (Qt parity).
- Rules panel: correct empty-state when no view is open.
- **Engine**: vendored wasm resynced to zig `4fe516e` — create_view
  fill test + helper refactor; provenance verified.

## 0.1.25

- `launch-dev.sh`: the Extension Development Host now gets its own
  extensions dir — a locally installed vsix can no longer collide with
  the dev-path extension (the duplicated sidebar sections symptom).

## 0.1.24

- **Dependency-tracking visibility**: recalc live/off pill in the status
  bar plus an Options-dialog toggle; `dep_tracking` now boots on so the
  pill reads live on a fresh engine (engine @`d9df0a3`); `set_engine`
  echoes refetch tracking state deterministically.
- Skill: bulk-load batch guidance; MCP discovery notes.
- About dialog: personal name dropped.

## 0.1.23

- Status-bar version chip now shows the host repo's git7 source commit;
  full sha in the tooltip and click-to-copy payload, `+dirty` stamped
  when the tree isn't clean at build time.
- `check:sensitive` extended to block OM model/workspace files.
- Grid no longer blanks to "Loading view…" on reload.

## 0.1.22

- Grid: selection restored after a row/column drag now persists through
  the store — a subsequent refresh no longer loses it.

## 0.1.21

- **Engine**: vendored wasm resynced to zig `1734a32` — persisted
  `col_widths` follow the column on reorder; provenance verified.
- Grid: `colWidths` re-seeds when the engine's persisted map changes.

## 0.1.20

- **Engine**: vendored wasm resynced to zig `68ea4b8` —
  `serializeSnapshot` corruption fix; provenance verified.

## 0.1.19

- `TS_RUNTIME_BUILD` is now stamped in the vendored/prebuilt fallback
  build paths too — every vsix reports which engine its bundled runtime
  came from, closing the unstamped-`tsr` gap the diagnostics report
  exposed.
- Help menu: Privacy Settings item restored in source (was a vendored
  hand-patch).

## 0.1.18

- **Engine**: vendored wasm resynced to ts_runtime `158b952f` (zig
  `f233771`) — eval-state resilience and dep-graph fixes that the 0.1.17
  package missed; provenance verified.
- **Packaging**: `vscode:prepublish` now runs
  `check-engine-freshness.mjs` — the vendored engine must match
  `ts_runtime` HEAD (skips when the checkout is absent), so a release
  can no longer ship a stale engine. Diagnostics reports annotate an
  unstamped `tsr` component accordingly.

## 0.1.17

- **Diagnostics report** (Developer → Save Diagnostics Report): gathers
  engine diagnostics, host lifecycle events, and bounded engine log into
  a scrubbed report — names are salted hashes, values are type tags,
  paths masked, settings whitelisted.
- `connect()` is now idempotent while connected — a second connect (Open
  GUI after Start Runtime, an MCP call, a second Start click) no longer
  disposes a healthy embedded engine and silently loses the workspace.

## 0.1.16

- **Engine**: vendored wasm resynced to zig `1460e04` — quadratic-memory
  fix and unsigned wasm pointer corrections, provenance verified.

## 0.1.15

- Docs: `cloudcell.om-tools` on both the VS Code Marketplace and Open VSX
  (identical vsix); exercised daily on Devin Desktop/Windsurf, verified
  on VS Code. Per-editor MCP discovery documented, plus the fixed-port /
  shared-runtime caveat.
- First release published to Open VSX via OIDC trusted publishing — no
  stored token.

## 0.1.14

- **Per-window MCP discovery**: on bind, each window writes its own
  server URL into `<workspace>/.devin/mcp_config.local.json` — Devin and
  Windsurf agents (which read project-scoped MCP config, not VS Code's
  provider API) reach their own window's embedded runtime instead of
  racing for one fixed port. The entry is removed on stop/deactivate and
  the file is gitignored.
- Releases now publish to **Open VSX** alongside the VS Marketplace —
  PAT publish when `OVSX_PAT` is set, OIDC trusted publishing once a
  trusted publisher is registered (step is non-blocking).
- README links to the browser-based Open Modeling application.

## 0.1.13

- **Tour feedback dialog**: opt-in post-tour feedback form posting to
  Google Forms — isolated `webview/vscodeFeedback.ts` (no engine access,
  no external scripts), Help menu entry, build commit embedded via
  `OM_FEEDBACK_COMMIT`.
- `.omz` hardening: import-boundary caps (entry/member/total limits),
  usize verification, compressed-size bounds (a-08-0d D.3.3).
- CSP `style-src` tightening: `cssText` strings replaced with
  `Object.assign(style, …)`; `.npmrc` audit allows token-free files,
  `min-release-age=7` added.

## 0.1.12

- **Contextual first-use tips + guided tour**: tips (`webview/tips.ts`)
  and a step-by-step tour (`webview/tour.ts`) — anchored callouts with
  arrows, a cream bubble, explainers for dims/cubes/views, pivot chips,
  rules + calc flow, @ channels, hard-value precedence, and set vs
  sequence dims. The tour re-invites on each new version and opens the
  DCF example live; privacy step covers the marketplace link and the
  local-model assistant option.
- **About dialog**: OM Core logo (CSP `img-src` unblocked), copyright +
  licence lines matching Qt, clickable om-docs link, centred layout,
  version line.
- Toolbar: inactive recalc/format clusters hidden behind feature flags.
- Paste: empty cells send `null` instead of `""` — Qt coercion parity.
- **Engine**: vendored wasm resynced to zig `156ca49` (persistent
  unseeded PRNG for RAND/RANDBETWEEN) with verified provenance, so the
  release gate passes.

## 0.1.11

- **Engine licensing + provenance**: the vendored WASM is pinned by
  `engine/PROVENANCE.json` (size, git blob SHA-1, SHA-256) and every vsix
  ships the engine binary licence, CORE-MATH attribution, and the
  provenance manifest inside `dist/`. `tools/verify-engine-artifacts.mjs`
  checks fingerprint + notices on every PR; `tools/sync-engine.sh`
  refreshes licence copies from the source checkout when available.
  README gains "Source, licensing and the bundled engine" and a
  Commercial Licensing note.

## 0.1.10

- **MCP: financial-model skill built in.** The MCP server now advertises the
  financial-modeling playbook — server instructions describe it, an
  `om-skill://` resource serves the full text, and a prompt entry point lets
  agents load it on demand. AI clients get correct modeling conventions
  (separate statement cubes, explicit formulas, scenarios, checks) without
  any local setup.

## 0.1.9

- **Delete dimension items from the grid**: select items and delete them,
  with an `item_deletion_impact` query showing which cells and rules the
  deletion would touch. The vendored engine was re-synced for deletion
  parity (cascade-guard removal).
- **`.omz` everywhere**: Save now suggests a real `OM_Workspace_<ts>.omz`
  filename (was `*.json`), and the two heaviest bundled examples —
  Valuation and Three-Statement Model — ship as `.omz` bundles that open
  the **whole workspace** (model + session), not just the model.
- **Per-pane lower panel**: each view pane remembers its own lower-panel
  tab (Rules / Calc flow / Format) — one pane's choice no longer flips
  another's.
- Webview creation is deferred during workbench startup; a filename-regex
  bug that broke activation was repaired.

## 0.1.8

- **Sessions restore the lower panel**: applying a session descriptor now
  brings back which lower-panel tab (Rules / Calc flow / Format) was open
  and whether the pane was collapsed.

## 0.1.7

- **Calc flow cross-cube navigation**: rule-panel calc-flow references now
  navigate — click opens the target view, slices page dimensions to the
  context, and selects the referenced cell.
- CI: `actions/checkout`/`actions/setup-node` bumped to the Node 24 releases
  (clears the Node 20 deprecation warning).

## 0.1.6

- **Fixed: embedded engine missing from the Marketplace build.** The CI
  package for 0.1.5 was built without the ts_runtime checkout, so the
  published vsix fell back to a socket-only bundle and Start Runtime failed
  with "ts_runtime not bundled". The engine artifacts (worker, wasm, engine
  server) are now vendored in `engine/` — refreshed from a checkout via
  `tools/sync-engine.sh` — so every build ships self-contained, and a
  checkout-free build only warns when the vendored copy is also absent.

## 0.1.5

- **Embedded engine**: the OM Core engine is now bundled inside the extension
  as WebAssembly and runs in-process — no Python, no uv, no install step.
  `omCore.engineMode` picks the backend: `auto` (default — embedded unless a
  runtime endpoint is explicitly configured), `embedded`, `socket`. The worker
  spawns lazily on first need and respawns automatically after a crash (open
  views reload; in-flight mutations error instead of replaying).
  `omCore.tsRuntimePath`/`OM_TS_RUNTIME_DIR` point at an external runtime
  build — ignored in Restricted Mode. **Install Engine and its commands are
  removed** — an external Python om-core runtime is still supported via
  `engineMode: "socket"`, `omCore.runtimeEndpoint`, and `omCore.omCorePath`.
- **Sessions and sharing**: session descriptor files capture the full UI state
  (open views, layout, options) and link back to their model; share-session
  links are self-hosted session files; `.omz` bundles zip model + session into
  one shareable file. The Share dialog owns the model-reachability question,
  and the File menu was consolidated around Open / Open Example / Save / Share.
- **File > Open Example**: a bundled catalog of demo models (three-statement,
  budget vs actual, payroll, valuation, formatting and more) opens read-only
  via the `om-example:` scheme.
- **om-gui**: the webview is now a host-agnostic library (`mount(root,
  { transport })`) shipped as `webview.js` (self-mounting iife) and
  `webview.mjs` (ESM) + `webview.css`. `WebSocketTransport` accepts a real URL
  or a `WebSocketLike` shim, so in-process backends can drive the same GUI —
  this is the seam the standalone web build mounts on.
- **Model browser**: alphabetical sort within groups ("Col 2" < "Col 10"),
  hand-drawn kind icons for dimensions/cubes/views, sequential-dimension link
  marks.
- **Community**: Feedback button in the top toolbar (GitHub Discussions →
  Ideas), GitHub / Discord / Docs links in the menubar, Help > Welcome Screen.
- **Build stamps**: every component (extension, om-gui, ts_runtime) is stamped
  at build time with `{semver}-{date}-{time}-{git7}-{mode}-{toolchain}-b{n}`;
  the status-bar version chip shows the GUI + engine builds and copies all
  four full strings for bug reports.
- **Fixes**: the views area no longer flashes on Save (save_workspace events
  skip the model refresh), accounting-formatted columns pad the missing `)`
  so digits align with parenthesized negatives, the Circular References tab
  is hidden.
- **MCP server**: the extension now exposes the connected om-core runtime to AI
  agents over MCP Streamable HTTP at `http://127.0.0.1:<port>/mcp`. Two tools —
  `om_query` and `om_command` — forward any om-core query/command through the
  same session the GUI uses, so an agent's edits refresh open views and its
  reads see your live workspace. VS Code ≥ 1.102 picks the server up
  automatically via the MCP definition provider; other clients register the URL
  manually — **OM Core: MCP Server Info** copies the URL or a `mcp.json`
  snippet. Localhost-only on an ephemeral port; the tools return a clean
  "not connected" error while the runtime is down. Settings: `omCore.mcp.enabled`
  (default on) and `omCore.mcp.port` (default `0` = ephemeral). Relative paths in
  `save_workspace`/`load_workspace` resolve against the workspace folder.
  End-to-end check: `npm run test:mcp` spawns a throwaway runtime and drives the
  tools through the real MCP client transport.
- **Fixed: raw `item_…` ids on stacked axes after external edits.** Item adds,
  renames, or recreations made by another client (an MCP agent, a second GUI)
  only re-ran `refreshModel`, which never re-fetched a cached dimension — so
  stacked row/column headers fell back to truncated item ids. `refreshModel`
  now reconciles the dimension cache against `dimension_list` (dropping stale
  or deleted entries), `event.dimension.*`/`event.workspace.*` invalidate the
  cache outright, and the stacked-axis renderer falls back to the
  server-resolved `view_*_header` labels. Check: `npm run test:dimcache`.

## 0.1.4

- **MCP server**: the extension now exposes the connected om-core runtime to AI
  agents over MCP Streamable HTTP at `http://127.0.0.1:<port>/mcp`. Two tools —
  `om_query` and `om_command` — forward any om-core query/command through the
  same session the GUI uses, so an agent's edits refresh open views and its
  reads see your live workspace. VS Code ≥ 1.102 picks the server up
  automatically via the MCP definition provider; other clients register the URL
  manually — **OM Core: MCP Server Info** copies the URL or a `mcp.json`
  snippet. Localhost-only on an ephemeral port; the tools return a clean
  "not connected" error while the runtime is down. Settings: `omCore.mcp.enabled`
  (default on) and `omCore.mcp.port` (default `0` = ephemeral). Relative paths in
  `save_workspace`/`load_workspace` resolve against the workspace folder.
  End-to-end check: `npm run test:mcp` spawns a throwaway runtime and drives the
  tools through the real MCP client transport.
- **Fixed: raw `item_…` ids on stacked axes after external edits.** Item adds,
  renames, or recreations made by another client (an MCP agent, a second GUI)
  only re-ran `refreshModel`, which never re-fetched a cached dimension — so
  stacked row/column headers fell back to truncated item ids. `refreshModel`
  now reconciles the dimension cache against `dimension_list` (dropping stale
  or deleted entries), `event.dimension.*`/`event.workspace.*` invalidate the
  cache outright, and the stacked-axis renderer falls back to the
  server-resolved `view_*_header` labels. Check: `npm run test:dimcache`.

## 0.1.4

- **Install Engine**: the extension can now download and install om-core itself —
  a managed clone in extension storage at the tested commit, verified, with `uv sync`
  run for you. New entry points: the **Install Engine** button under Settings in the
  Actions section, the Engine path row, and the prompt shown when Start Runtime finds
  no engine. Blocked in Restricted Mode; never overwrites a configured `omCorePath`.
  Manual setup (own clone + `omCore.omCorePath`) still works and takes precedence.


## 0.1.3

- Adopt the OM Core logo: the vectorised hexagon+cube mark now drives the activity
  bar button and view icons (`media/button.svg`, `media/icon.svg`), a square render
  is the Marketplace listing icon (`media/om-core-icon.png`), and the full lockup
  appears at the top of the README / Marketplace page.
- No changes to the OM Core extension functionality since 0.1.0.

## 0.1.2

- Correct the extension publisher identifier to `cloudcell` for Visual Studio Marketplace publishing.
- No changes to the OM Core extension functionality since 0.1.0.

## 0.1.0 (preview)

First public preview.

- Opens the om-core grid GUI inside a VS Code editor tab; connects to a running om-core
  runtime or starts one with `uv`.
- Model Browser, multi-level grid, pivot (page selection, moving dimensions between axes), cell
  editing with recalculation, rule bar, Rules tab, Calculation Flow tab (list and graph),
  Undo / Redo, creating dimensions, items, cubes and views.
- File → New / Open / Save through system dialogs (`.json` models).
- Resizable and collapsible left column and bottom panel.
- Everything outside this scope is visible but disabled.

Tested with om-core commit `72a90ca`.
