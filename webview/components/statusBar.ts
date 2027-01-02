import { Store } from "../state";
import { el } from "../dom";
import { guiVersion, guiVersionShort, guiGitSha, shortForm } from "../version";

/** StatusBar — bottom bar showing focus path, cell address, nav mode, selection stats.
 *  Mirrors lib_gui/app.py status bar. The stats widget is the Qt dropdown button
 *  (_StatsDropdownButton): click toggles which metrics render, like the menubar
 *  checkable actions (Average, CountA, Count, Maximum, Minimum, Sum, Selection
 *  count — plus Scientific format and None). Qt defaults: Average + Sum. */
export class StatusBar {
  constructor(private store: Store, private onOpenOptions?: () => void) {}

  /** `HH:MM` for the "saved HH:MM" span (plan-26 r4-J1). */
  private hhmm(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  /** Qt _render_stats_from_dto._fmt: None -> "0", ints bare, else %.6f trimmed,
   *  or %.6e with a two-digit exponent when scientific is on. */
  private fmt(v: any, sci: boolean): string {
    if (v == null || isNaN(Number(v))) return "0";
    if (sci) return Number(v).toExponential(6).replace(/e([+-])(\d)$/, "e$10$2");
    if (Number.isInteger(v)) return String(v);
    return Number(v).toFixed(6).replace(/\.?0+$/, "");
  }

  private statsText(): string {
    const s = this.store.state;
    const st = s.selectionStats;
    const m = s.statsMetrics;
    if (m.size === 0) return "";   // "None"
    const chunks: string[] = [];
    if (m.has("selcount")) chunks.push(`Selection count: ${st.total_count ?? 0}`);
    if (m.has("count")) chunks.push(`Count: ${st.count ?? 0}`);
    if (m.has("counta")) chunks.push(`CountA: ${st.counta ?? 0}`);
    if (m.has("sum")) chunks.push(`Sum: ${this.fmt(st.sum, s.statsSci)}`);
    if (m.has("avg")) chunks.push(`Average: ${this.fmt(st.avg, s.statsSci)}`);
    if (m.has("min")) chunks.push(`Min: ${this.fmt(st.min, s.statsSci)}`);
    if (m.has("max")) chunks.push(`Max: ${this.fmt(st.max, s.statsSci)}`);
    return chunks.join("  ");
  }

  private showStatsMenu(anchor: HTMLElement) {
    document.querySelector(".ctx-menu")?.remove();
    const s = this.store.state;
    const menu = el("div", { class: "ctx-menu" });
    const close = (ev: MouseEvent) => { if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener("mousedown", close); } };
    const closeMenu = () => { menu.remove(); document.removeEventListener("mousedown", close); };

    const addCheck = (label: string, checked: boolean, fn: () => void, title = label) => {
      const item = el("div", { class: "ctx-item", title }, [
        el("span", { class: "ctx-checkmark" }, [checked ? "✓" : ""]),
        label,
      ]);
      item.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
      item.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); closeMenu(); fn(); });
      menu.appendChild(item);
    };
    const addSep = () => menu.appendChild(el("div", { class: "ctx-sep" }));

    // Qt stat_defs menu order.
    const defs: [string, string][] = [
      ["avg", "Average"], ["counta", "CountA"], ["count", "Count"],
      ["max", "Maximum"], ["min", "Minimum"], ["sum", "Sum"], ["selcount", "Selection count"],
    ];
    for (const [key, label] of defs) {
      addCheck(label, s.statsMetrics.has(key as any), () => {
        const m = s.statsMetrics as Set<any>;
        if (m.has(key)) m.delete(key); else m.add(key);
        this.store.notify();
      });
    }
    addSep();
    addCheck("Scientific format", s.statsSci, () => { s.statsSci = !s.statsSci; this.store.notify(); });
    addSep();
    addCheck("None", s.statsMetrics.size === 0, () => { s.statsMetrics.clear(); this.store.notify(); });

    // Status bar sits at the window bottom — the menu opens upward.
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.min(r.left, window.innerWidth - menu.offsetWidth - 4) + "px";
    menu.style.top = (r.top - menu.offsetHeight - 4) + "px";
    document.addEventListener("mousedown", close);
  }

  render(): HTMLElement {
    const bar = el("div", { class: "statusbar", "data-tour": "statusbar" });
    // `● recalc:` pill — leftmost (the bar's anchor slot, like Excel's
    // Ready/Calculate). A safety indicator, not a mode chip: the off state
    // must be unmissable. Display-only — click jumps to Tools → Options,
    // the deliberate toggle path (same as Excel's Calculation Options).
    const recalcPill = el("span", {
      class: "sb-section sb-recalc", tabindex: "0", role: "button",
      title: "Live recalculation — change via Tools → Options",
    });
    const recalcDot = el("span", { class: "sb-recalc-dot" }, ["●"]);
    const recalcTxt = el("span", {}, [""]);
    recalcPill.appendChild(recalcDot);
    recalcPill.appendChild(recalcTxt);
    // `⚠ N problems` — error ledger readout (engine `error_count` query,
    // view-scan fallback on engines without it). Hidden at zero; click or
    // Enter/Space jumps to the first error cell in the loaded view.
    const errPill = el("span", { class: "sb-section sb-errors", style: { display: "none" }, role: "button", tabindex: "0" }, [""]);
    errPill.addEventListener("click", () => void this.store.jumpToErrorCell());
    errPill.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void this.store.jumpToErrorCell(); }
    });
    const errSep = el("span", { class: "sb-sep", style: { display: "none" } }, ["|"]);
    const sep0 = el("span", { class: "sb-sep" }, ["|"]);
    const focusPath = el("span", { class: "sb-section" }, ["OM Core"]);
    const sep1 = el("span", { class: "sb-sep" }, ["|"]);
    const cellAddr = el("span", { class: "sb-section" }, ["—"]);
    const sep2 = el("span", { class: "sb-sep" }, ["|"]);
    const navMode = el("span", { class: "sb-section" }, ["nav: cell"]);
    const sep3 = el("span", { class: "sb-sep" }, ["|"]);
    const stats = el("span", { class: "sb-section sb-stats", tabindex: "0", role: "button", title: "Selection statistics — click to choose metrics" }, [""]);
    const sep4 = el("span", { class: "sb-sep" }, ["|"]);
    // Workspace file: the name, the full path on hover. In VS Code this and the editor tab are the only
    // places that show which file is open (document.title is not visible there).
    const file = el("span", { class: "sb-section sb-file" }, [""]);
    const dirty = el("span", { class: "sb-section dirty-marker" }, [""]);
    // Right-aligned version chip (a-11-versioning.md §5): `gui {short} · eng
    // {short}` visible; tooltip and click-to-copy list every component's full
    // build string — the most useful data for a bug report.
    const version = el("span", { class: "sb-section sb-version", tabindex: "0", role: "button", title: "" }, [""]);
    // `git` identifies the host app's repo state — om-tools-web's commit on
    // the web (carried in ext_version's -WEB stamp), om-tools' in the
    // extension (ext/gui share that checkout). The webview bundle's own
    // build-string git7 is a fallback only once the host has answered —
    // pre-config on the web it names the wrong repo (om-tools) and flips.
    const git7Of = (build: string) => build.split("-").find((p) => /^[0-9a-f]{7}$/.test(p)) ?? "";
    const srcCommit = () => git7Of(this.store.state.extVersion)
      || (this.store.state.hostInfoLoaded ? git7Of(guiVersion) : "");
    const hostGit = () => this.store.state.hostGitSha
      || (this.store.state.hostInfoLoaded ? guiGitSha : "");
    const fullForms = () => {
      const s = this.store.state;
      return [
        `ext ${s.extVersion || "unknown"}`,
        `gui ${guiVersion}`,
        `tsr ${s.tsRuntimeVersion || "unknown"}`,
        `eng ${s.engineVersion || "unknown"}`,
        ...((s.hostGitSha || srcCommit()) ? [`git ${s.hostGitSha || srcCommit()}`] : []),
      ].join("\n");
    };
    const showVersions = () => {
      const eng = this.store.state.engineVersion;
      const c = srcCommit();
      version.textContent = `gui ${guiVersionShort}${eng ? ` · eng ${shortForm(eng)}` : ""}${c ? ` · git ${c}${hostGit().endsWith("+dirty") ? "+" : ""}` : ""}`;
      version.title = `${fullForms()}\n(click to copy)`;
    };
    const copyVersions = () => {
      navigator.clipboard?.writeText(fullForms()).catch(() => {});
    };
    version.addEventListener("click", copyVersions);
    version.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); copyVersions(); }
    });

    stats.addEventListener("click", () => this.showStatsMenu(stats));
    stats.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.showStatsMenu(stats); }
      else if (e.key === "Escape") document.querySelector(".ctx-menu")?.remove();
    });

    recalcPill.addEventListener("click", () => this.onOpenOptions?.());
    recalcPill.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.onOpenOptions?.(); }
    });

    bar.appendChild(recalcPill);
    bar.appendChild(sep0);
    bar.appendChild(errPill);
    bar.appendChild(errSep);
    bar.appendChild(focusPath);
    bar.appendChild(sep1);
    bar.appendChild(cellAddr);
    bar.appendChild(sep2);
    bar.appendChild(navMode);
    bar.appendChild(sep3);
    bar.appendChild(stats);
    bar.appendChild(sep4);
    bar.appendChild(file);
    bar.appendChild(dirty);
    bar.appendChild(version);

    let lastFlipSeq = this.store.state.calcModeFlipSeq;
    this.store.subscribe(() => {
      const s = this.store.state;
      if (!s.calcModeAvailable) {
        // Legacy, kept for compat — remove when socket engines without
        // get_calculation_mode are dropped. Falls back to the pre-modes
        // dep-tracking display (old zig/Python runtime).
        const dep = s.depTrackingEnabled;
        const pend0 = s.pendingEditsWhileUntracked;
        recalcPill.className = "sb-section sb-recalc" + (dep ? "" : " off");
        recalcTxt.textContent = dep ? " recalc: live" : ` recalc: off${pend0 > 0 ? ` · ${pend0} pending` : ""}`;
        recalcPill.title = dep
          ? "Live recalculation: ON — edits update dependent cells.\nChange via Tools → Options."
          : `Live recalculation: OFF — dependency tracking suspended.\nEdits won't update dependent cells until the next recalculation.\nChange via Tools → Options.`;
      } else {
      const manual = s.calculationMode === "manual";
      const pend = s.calcDirtyCount;
      recalcPill.className = "sb-section sb-recalc" + (manual ? " off" : "");
      recalcTxt.textContent = manual
        ? ` calc: manual${pend > 0 ? ` · ${pend} pending` : ""}`
        : " calc: auto";
      recalcPill.title = manual
        ? `Manual recalculation — cells show last-calculated values.\nRecalculate updates them; ${pend} cells awaiting recalc.\nChange via Tools → Options.`
        : "Automatic recalculation — edits update dependent cells.\nChange via Tools → Options.";
      }
      if (s.calcModeFlipSeq !== lastFlipSeq) {
        lastFlipSeq = s.calcModeFlipSeq;
        recalcPill.classList.remove("flash");
        void recalcPill.offsetWidth;
        recalcPill.classList.add("flash");
      }
      focusPath.textContent = s.focusPath;
      const v = s.activeView;
      if (v && v.selectedRow >= 0 && v.selectedCol >= 0) {
        // Selection indices are visual; header arrays are data-indexed.
        const dr = this.store.dataRowIndex(v, v.selectedRow);
        const dc = this.store.dataColIndex(v, v.selectedCol);
        // plan-39 E9.2: headers are sparse Maps keyed by global leaf index.
        const rh = (dr >= 0 && v.rowHeaders.get(dr)) || `r${v.selectedRow}`;
        const ch = (dc >= 0 && v.colHeaders.get(dc)) || `c${v.selectedCol}`;
        cellAddr.textContent = `${rh} / ${ch}`;
        navMode.textContent = `nav: ${v.selMode}`;
      } else {
        cellAddr.textContent = "—";
        navMode.textContent = "nav: —";
      }
      stats.textContent = this.statsText();
      this.refreshErrors(errPill, errSep);
      // plan-26 r4-J1: the file span carries the save state — "Saving…"
      // while a save is in flight, then "saved HH:MM" once it lands; the ●
      // tracks engine epoch drift when the field exists (else the dirty flag).
      const name = this.store.fileName();
      file.textContent = s.saving ? "Saving…"
        : s.lastSavedAt ? `${name} · saved ${this.hhmm(s.lastSavedAt)}`
        : name;
      file.title = s.filePath || "Not saved to a file yet";
      dirty.textContent = this.store.dirtyNow ? "● unsaved" : "";
      showVersions();
    });
    showVersions();
    this.refreshErrors(errPill, errSep, true);

    return bar;
  }

  // ---- Error ledger pill ----
  private errInflight = false;
  private errAgain = false;
  private errTimer: ReturnType<typeof setTimeout> | null = null;

  /** Poll `error_count` on cell-affecting notifies — soft reasons (selection,
   *  rule-selection, focus, stats, scroll) can never change cell values.
   *  In-flight dedupe + a short trailing debounce keep rapid edit bursts
   *  from flooding the engine without ever dropping the last refresh. */
  private refreshErrors(pill: HTMLElement, sep: HTMLElement, force = false) {
    const reason = this.store.notifyReason;
    // Session restore notifies once per eager loadView — a census poll per
    // pane is a full-workspace scan on the single engine thread; one poll
    // at the end ("restore" notify) suffices.
    if (this.store.isRestoring()) return;
    if (!force && (reason === "selection" || reason === "rule-selection" || reason === "focus" || reason === "stats" || reason === "scroll" || reason === "view-layout" || reason === "problems")) return;
    if (this.errInflight) { this.errAgain = true; return; }
    if (!force) {
      // Trailing debounce: non-force calls never poll directly — they arm
      // one 400ms timer that coalesces the burst and always lands the last
      // refresh (no dropped poll, no flood).
      if (this.errTimer == null) {
        this.errTimer = setTimeout(() => { this.errTimer = null; this.refreshErrors(pill, sep, true); }, 400);
      }
      return;
    }
    if (this.errTimer) { clearTimeout(this.errTimer); this.errTimer = null; }
    this.errInflight = true;
    this.store.api.errorCount().then((res) => {
      this.errInflight = false;
      if (this.errAgain) { this.errAgain = false; this.refreshErrors(pill, sep); return; }
      // Per-cube census → browser/tab badges (its own "problems" notify —
      // the reason is in this poll's skip set, no feedback loop). Engines
      // without by_cube degrade to flagging the focused view when its
      // loaded cells show errors.
      const dv = this.store.viewOf();
      const dh = this.store.firstErrorCell();
      this.store.setProblemCubes(res?.by_cube, dh && dv ? { viewId: dv.viewId, count: dh.count } : null);
      if (res) {
        // Ledger path: N counts root causes (attributed + unattributed),
        // not affected cells — "1 problem (3 rules)": the cause is primary,
        // the affected-rule count shows the repair scope.
        // Ledger path: N counts root causes (attributed + unattributed),
        // not affected cells — "1 problem (3 rules)": the cause is primary,
        // the affected-rule count shows the repair scope.
        const problems = res.roots_count + res.unknown_count;
        const rules = res.affected_rules_count ?? 0;
        const show = problems > 0;
        pill.style.display = show ? "" : "none";
        sep.style.display = show ? "" : "none";
        if (show) {
          const cells = res.error_cells_count;
          pill.textContent = `⚠ ${problems} problem${problems === 1 ? "" : "s"}`
            + (rules > 0 ? ` (${rules} rule${rules === 1 ? "" : "s"})` : "");
          pill.title = `${problems} problem${problems === 1 ? "" : "s"}`
            + (rules > 0 ? ` · ${rules} affected rule${rules === 1 ? "" : "s"}` : "")
            + ` · ${cells} affected cell${cells === 1 ? "" : "s"}`
            + (res.truncated ? " · count truncated" : "")
            + " — jump to first error cell";
        }
      } else {
        // Fallback for engines without `error_count`: count error cells in
        // the loaded view — honest about being view-scoped.
        const hit = dh;
        const show = !!hit;
        pill.style.display = show ? "" : "none";
        sep.style.display = show ? "" : "none";
        if (hit) {
          pill.textContent = `⚠ ${hit.count} problem${hit.count === 1 ? "" : "s"}`;
          pill.title = `${hit.count} error${hit.count === 1 ? "" : "s"} in this view — jump to first error cell`;
        }
      }
    }).catch(() => { this.errInflight = false; });
  }
}
