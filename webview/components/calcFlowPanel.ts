import { Store } from "../state";
import { el, clear } from "../dom";
import { CalcFlowView } from "./calcFlowView";

/** CalcFlowPanel — the standalone `p:flow` dock panel: the shared CalcFlowView
 *  bound to the focused view pane (trace follows `focusedGroup`; a tool pane
 *  can never be focused, so the last view pane wins). Controls live in the
 *  dock-header next to the caption (Assistant-style); the graph fills the
 *  pane so its zoom tools sit truly bottom-left. */
export class CalcFlowPanel {
  private content: HTMLElement | null = null;
  private controls: HTMLElement | null = null;
  private view = new CalcFlowView(this.store, {
    gidFor: () => this.store.state.focusedGroup,
    isActive: () => !!this.content?.offsetParent,   // hidden zone → don't re-render on a late trace
    requestRender: () => this.refresh(),
  });

  constructor(private store: Store) {}

  render(): HTMLElement {
    const panel = el("div", { class: "dock", "data-tour": "flow" });
    this.controls = el("div", { class: "cf-header-controls" });
    panel.appendChild(el("div", { class: "dock-header cf-dock-header" }, [
      el("span", {}, ["Flow"]),
      this.controls,
    ]));
    this.content = el("div", { class: "dock-content cf-panel-content" });
    panel.appendChild(this.content);
    this.store.subscribe(() => this.refresh());
    this.refresh();
    return panel;
  }

  private refresh() {
    if (!this.content || !this.controls) return;
    clear(this.content);
    clear(this.controls);
    if (!this.content.offsetParent) return;   // zone collapsed/hidden — Calculation Flow does not trace cells unseen
    this.view.render(this.content, this.controls);
  }
}
