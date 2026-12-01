import { DEFAULT_LAYOUT, Store } from "../state";
import { el, clear, attachTooltip } from "../dom";
import { materialIconSvg as msym } from "../menuIcons";
import { Splitter } from "./splitter";
import catalogData from "../../shared/function-catalog/generated/function-catalog.json";

/** The fields the pane reads — the generated JSON's inferred type is a union
 *  of literal record shapes, so a named interface is the cleaner contract. */
interface FnRecord {
  name: string;
  summary?: string;
  syntax?: string;
  arguments?: { name: string; type?: string; required?: boolean; description?: string }[];
  returns?: { type?: string; description?: string };
  classification?: { om?: { operation?: string; subject?: string; determinism?: string } };
  familiar?: { excel?: string; quantrix?: string };
  aliases?: string[];
  also_known_as?: string[];
  formula?: string;
  formula_mathml?: string;
  details?: string;
  details_rendered?: string;
  see_also?: string[];
  examples?: { expression: string; result?: unknown }[];
}

const catalog = catalogData as {
  functions: Record<string, FnRecord>;
  aliasIndex: Record<string, string>;
  knownAsIndex: Record<string, string>;
  vocabularies: { excel: string[] };
};

/** FunctionsPanel — docked tool pane listing the engine function catalog:
 *  Excel-familiar category dropdown, text filter, alphabetical list and a
 *  doc pane for the selection. Enter/double-click inserts `NAME(` into the
 *  rule-editing field (store.insertIntoRuleBar). Quantrix Functions pane —
 *  plan-20261202-functions-pane-minimal. The catalog is build-time static,
 *  so render() builds once and nothing subscribes to the store. */
export class FunctionsPanel {
  /** Alphabetical, case-insensitive — the list and the doc pane both key on name. */
  private static byName = (a: FnRecord, b: FnRecord) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

  /** Haystack per function: every searchable metadata field, lowercased once.
   *  aliasIndex/knownAsIndex keys are folded into their target's haystack so
   *  "avg" finds AVERAGE and "vlookup" finds XLS_VLOOKUP. */
  private static haystack(fn: FnRecord): string {
    const parts: string[] = [fn.name, fn.summary ?? "", fn.syntax ?? ""];
    for (const a of fn.arguments ?? []) parts.push(a.name ?? "", a.description ?? "");
    if (fn.returns) parts.push(fn.returns.description ?? "");
    const cls = fn.classification?.om;
    if (cls) parts.push(cls.operation ?? "", cls.subject ?? "", cls.determinism ?? "");
    const fam = fn.familiar;
    if (fam) parts.push(...Object.values(fam).filter((v): v is string => !!v));
    for (const [alias, target] of Object.entries(catalog.aliasIndex ?? {}))
      if (target === fn.name) parts.push(alias);
    for (const [knownAs, target] of Object.entries(catalog.knownAsIndex ?? {}))
      if (target === fn.name) parts.push(knownAs);
    return parts.join("\u0000").toLowerCase();
  }

  /** List/doc split bounds — exported so sanitizeLayout applies the same floor. */
  static LIST_MIN = 55;
  static DOC_MIN = 160;

  /** Excel-familiar buckets that have ≥1 record, in the catalog's canonical order,
   *  plus "Uncategorized" when records lack a bucket. */
  private static categories(): { value: string; label: string }[] {
    const fns = Object.values(catalog.functions);
    const used = new Set(fns.map((f) => f.familiar?.excel).filter((v): v is string => !!v));
    const cats: { value: string; label: string }[] = [{ value: "", label: "All Functions" }];
    for (const v of catalog.vocabularies.excel) if (used.has(v)) cats.push({ value: v, label: v });
    if (fns.some((f) => !f.familiar?.excel)) cats.push({ value: "\u0000uncat", label: "Uncategorized" });
    return cats;
  }

  constructor(private store: Store) {}

  render(): HTMLElement {
    const fns = Object.values(catalog.functions).sort(FunctionsPanel.byName);
    const hay = new Map(fns.map((f) => [f.name, FunctionsPanel.haystack(f)]));
    let filtered = fns;
    let selected: FnRecord | null = fns[0] ?? null;

    const panel = el("div", { class: "dock" });
    panel.appendChild(el("div", { class: "dock-header" }, ["Functions"]));
    const content = el("div", { class: "dock-content fn-panel" });

    // Category picker: button + .chip-dropdown popup (the page-chip pattern) —
    // a native <select>'s popup renders in the OS accent colour, foreign to the
    // app's own menu palette (--selection hover, --accent checkmark).
    const cats = FunctionsPanel.categories();
    let cat = "";
    const catLabel = () => cats.find((c) => c.value === cat)?.label ?? "All Functions";
    const catBtn = el("button", {
      class: "fn-cat", type: "button", "aria-haspopup": "listbox",
      "aria-expanded": "false", "aria-label": "Category",
    }, [
      el("span", { class: "fn-cat-label" }, [catLabel()]),
      el("span", { class: "fn-cat-chevron", html: msym("keyboard_arrow_down", 14) }),
    ]) as HTMLButtonElement;
    const setCat = (v: string) => {
      cat = v;
      (catBtn.querySelector(".fn-cat-label") as HTMLElement).textContent = catLabel();
      applyFilter();
    };
    const openCatDropdown = () => {
      document.querySelector(".chip-dropdown")?.remove();
      const dd = el("div", { class: "chip-dropdown", role: "listbox", "aria-label": "Category" });
      const items: HTMLElement[] = [];
      const close = (e: MouseEvent) => {
        if (dd.contains(e.target as Node)) return;
        teardown(); dd.remove(); catBtn.setAttribute("aria-expanded", "false");
        if (catBtn.contains(e.target as Node)) e.stopPropagation();
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") { e.stopPropagation(); teardown(); dd.remove(); catBtn.setAttribute("aria-expanded", "false"); catBtn.focus(); }
      };
      const teardown = () => {
        document.removeEventListener("click", close, true);
        document.removeEventListener("keydown", onKey, true);
      };
      for (const c of cats) {
        const item = el("div", {
          class: "cd-item" + (c.value === cat ? " checked" : ""),
          role: "option", "aria-selected": String(c.value === cat), tabindex: "-1",
        }, [c.label]);
        item.addEventListener("click", () => { teardown(); dd.remove(); catBtn.setAttribute("aria-expanded", "false"); setCat(c.value); });
        dd.appendChild(item); items.push(item);
      }
      dd.addEventListener("keydown", (e) => {
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (e.key === "ArrowDown") { e.preventDefault(); items[Math.min(items.length - 1, i + 1)]?.focus(); }
        else if (e.key === "ArrowUp") { e.preventDefault(); items[Math.max(0, i - 1)]?.focus(); }
        else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
        else if (e.key === "End") { e.preventDefault(); items[items.length - 1]?.focus(); }
      });
      const r = catBtn.getBoundingClientRect();
      dd.style.left = r.left + "px";
      dd.style.top = (r.bottom + 2) + "px";
      dd.style.minWidth = r.width + "px";
      document.body.appendChild(dd);
      catBtn.setAttribute("aria-expanded", "true");
      items[Math.max(0, cats.findIndex((c) => c.value === cat))]?.focus();
      setTimeout(() => {
        document.addEventListener("click", close, true);
        document.addEventListener("keydown", onKey, true);
      }, 0);
    };
    catBtn.addEventListener("click", openCatDropdown);
    catBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openCatDropdown(); }
    });

    const filter = el("input", {
      class: "fn-filter", type: "text", placeholder: "Search/Filter",
      role: "combobox", "aria-expanded": "true", "aria-controls": "fn-list",
      "aria-autocomplete": "list", spellcheck: "false",
    }) as HTMLInputElement;
    const clearBtn = el("button", {
      class: "fn-clear", type: "button", "aria-label": "Clear filter",
      html: msym("close", 14), hidden: true,
      onclick: () => { filter.value = ""; clearBtn.hidden = true; applyFilter(); filter.focus(); },
    }) as HTMLButtonElement;
    const filterRow = el("div", { class: "fn-filter-row" }, [filter, clearBtn]);

    const list = el("div", { class: "fn-list", role: "listbox", id: "fn-list", tabindex: "0" });
    attachTooltip(list, "Enter or double-click to insert at the rule-bar caret");

    const doc = el("div", { class: "fn-doc" });
    const body = el("div", { class: "fn-body" });
    content.append(catBtn, filterRow, body);

    // List/doc sash — same Splitter machinery as the shell sashes: drag to
    // resize, below min collapses (click/drag the line re-opens), dblclick
    // resets, arrows work from keyboard. No grip pill — the hairline itself
    // is the handle. Size + collapse persist via layout state.
    const layout = this.store.state.layout;
    const applySplit = (size: number, collapsed: boolean) => {
      layout.fnListWidth = size;
      layout.fnListCollapsed = collapsed;
      list.hidden = collapsed;
      list.style.flexBasis = `${size}px`;
    };
    let splitEl: HTMLElement | null = null;
    const split = new Splitter({
      axis: "x", grow: 1, min: FunctionsPanel.LIST_MIN, defaultSize: layout.fnListWidth,
      max: () => Math.max(FunctionsPanel.LIST_MIN, body.clientWidth - FunctionsPanel.DOC_MIN - (splitEl?.offsetWidth ?? 0)),
      collapsedSize: 0, label: "the function list",
      get: () => ({ size: layout.fnListCollapsed ? layout.fnListWidth : (list.offsetWidth || layout.fnListWidth), collapsed: layout.fnListCollapsed }),
      apply: applySplit,
      commit: () => this.store.saveLayout(),
    });
    splitEl = split.el;
    body.append(list, split.el, doc);
    applySplit(layout.fnListWidth, layout.fnListCollapsed);
    panel.appendChild(content);

    const applyFilter = () => {
      const q = filter.value.trim().toLowerCase();
      filtered = fns.filter((f) =>
        (cat === "" || (cat === "\u0000uncat" ? !f.familiar?.excel : f.familiar?.excel === cat)) &&
        (q === "" || hay.get(f.name)!.includes(q)));
      if (!selected || !filtered.includes(selected)) selected = filtered[0] ?? null;
      rebuildList();
      rebuildDoc();
    };

    const insert = (fn: FnRecord | null) => {
      if (fn) this.store.insertIntoRuleBar?.(fn.name + "(");
    };

    const select = (fn: FnRecord) => { selected = fn; rebuildList(); rebuildDoc(); };

    const rebuildList = () => {
      clear(list);
      if (!filtered.length) {
        list.appendChild(el("div", { class: "muted fn-empty" }, ["No functions match."]));
        return;
      }
      for (const f of filtered) {
        const row = el("div", {
          class: "fn-row", role: "option", id: `fn-opt-${f.name}`,
          "aria-selected": String(f === selected),
          onclick: () => select(f),
          ondblclick: () => { select(f); insert(f); },
        }, [f.name]);
        if (f === selected) { row.classList.add("selected"); row.scrollIntoView({ block: "nearest" }); }
        list.appendChild(row);
      }
      filter.setAttribute("aria-activedescendant", selected ? `fn-opt-${selected.name}` : "");
    };

    const move = (delta: number) => {
      if (!filtered.length) return;
      const i = selected ? filtered.indexOf(selected) : -1;
      select(filtered[Math.min(filtered.length - 1, Math.max(0, i + delta))]);
    };

    // Filter keeps focus while arrows move the list selection; Enter inserts
    // there and in the listbox alike (find-then-insert flow).
    filter.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      else if (e.key === "Home") { e.preventDefault(); if (filtered.length) select(filtered[0]); }
      else if (e.key === "End") { e.preventDefault(); if (filtered.length) select(filtered[filtered.length - 1]); }
      else if (e.key === "Enter") { e.preventDefault(); insert(selected); }
      else if (e.key === "Escape") { e.preventDefault(); filter.value = ""; clearBtn.hidden = true; applyFilter(); }
    });
    filter.addEventListener("input", () => { clearBtn.hidden = filter.value === ""; applyFilter(); });
    list.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      else if (e.key === "Enter") { e.preventDefault(); insert(selected); }
    });

    const rebuildDoc = () => {
      clear(doc);
      if (!selected) {
        doc.appendChild(el("div", { class: "muted fn-doc-empty" }, ["Select a function to see its details."]));
      } else {
        const f = selected;
        doc.appendChild(el("div", { class: "fn-doc-syntax" }, [f.syntax || f.name]));
        if (f.summary) doc.appendChild(el("div", { class: "fn-doc-summary" }, [f.summary]));
        for (const a of f.arguments ?? [])
          doc.appendChild(el("div", { class: "fn-doc-arg" }, [
            el("span", { class: "fn-arg-name" }, [a.name]),
            el("span", { class: "muted" }, [` — ${a.description ?? ""}${a.type ? ` (${a.type})` : ""}`]),
          ]));
        if (f.returns?.description)
          doc.appendChild(el("div", { class: "fn-doc-returns" }, [
            el("span", { class: "fn-arg-name" }, ["returns"]),
            el("span", { class: "muted" }, [` — ${f.returns.description}${f.returns.type ? ` (${f.returns.type})` : ""}`]),
          ]));
        if (f.formula_mathml) doc.appendChild(el("div", { class: "fn-doc-math", html: f.formula_mathml }));
        if (f.details_rendered) doc.appendChild(el("div", { class: "fn-doc-details", html: f.details_rendered }));
        else if (f.details) doc.appendChild(el("div", { class: "fn-doc-details" }, [f.details]));
        if (f.see_also?.length)
          doc.appendChild(el("div", { class: "fn-doc-see-also muted" }, [`See also: ${f.see_also.join(", ")}`]));
        if (f.examples?.length) {
          doc.appendChild(el("div", { class: "fn-doc-label" }, ["Examples:"]));
          for (const ex of f.examples)
            doc.appendChild(el("div", { class: "fn-doc-example" }, [
              el("code", {}, [ex.expression]),
              ex.result !== undefined ? el("span", { class: "muted" }, [` → ${ex.result}`]) : "",
            ]));
        }
      }
      doc.appendChild(el("div", { class: "fn-doc-hint muted" }, ["Enter or double-click to insert at the rule-bar caret"]));
    };

    rebuildList();
    rebuildDoc();
    return panel;
  }
}
