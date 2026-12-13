---
name: financial-model
description: Build, rebuild, or repair integrated financial models in OM Core using separate statement cubes, explicit formulas, scenarios, DCF valuation, checks, and no wildcard cube mapping unless the user explicitly requests it.
---

# Financial Model Skill

Use this skill for requests to create, rebuild, repair, extend, or explain an OM
Core financial model. It is mandatory for requests involving a profit and loss
statement, balance sheet, cash flow statement, forecast, scenario analysis,
valuation, DCF, or three-statement model.

## Required model architecture

Create separate cubes and views for each major output:

- `ProfitLoss`
- `BalanceSheet`
- `CashFlowStatement`
- `DCFValuation`
- `Checks`
- `Assumptions` — scalar inputs that shouldn't hide inside statement cells
  (growth, WACC seed, asset life, valuation parameters)
- `Depreciation` — the capex tranche schedule, when the model carries
  capex/PP&E (see "Depreciation tranche table")

Do not combine PL, BS, CFS, and valuation in one cube. Do not add a statement
dimension merely to merge statements into one cube.

Use separate line-item dimensions for each statement:

- `ProfitLossItem`
- `BalanceSheetItem`
- `CashFlowItem`
- `DCFMetric`
- `CheckMetric`

Always include:

- a sequential `Year` dimension
- a set-valued `Scenario` dimension
- at least `Base`, `Upside`, and `Downside` scenarios unless the user explicitly
  asks for fewer scenarios
- 2024A and 2025A actual periods unless the user specifies a different history
- forecast periods beginning in 2026E unless the user specifies a different
  forecast start

## Naming rules

Use names without spaces in dimensions, dimension items, cubes, and views.
Examples:

- `ProfitLoss`
- `CashFlowStatement`
- `AccountsReceivable`
- `TotalLiabilitiesAndEquity`

Do not retain a space-containing name by assuming OM Core will display it
nicely. Rename or recreate objects before finalizing.

View names carry a two-digit numeric prefix (`01-`, `02-`, …) so the Views
tree sorts sheets in logical model order — inputs, statements, supporting
schedules, valuation, checks (see the build sequence for the canonical
order). When repairing or extending a model, renumber existing views to
the same scheme.

Names must not start with `#` — `#`-names are reserved for engine error
markers (`#REF!`, `#CIRC!`, `#DIV0!`). Object creation or rename is rejected.

## Slice-first rule construction

OM Core is a multidimensional rule engine, not a spreadsheet. Express one
calculation once over the broadest valid slice instead of repeating it for
every year or scenario.

Prefer compact slice targets by omitting dimensions that should vary freely:

```text
rule ProfitLoss::ProfitLossItem.COGS =
  ProfitLoss::[ProfitLossItem.Revenue] * 0.60
```

There is no need to write `Year.*` or `Scenario.*`. A rule target that does not
mention `Year` or `Scenario` is applied across every item of those dimensions.
Use explicit item selectors only for actual periods, scenario overrides, or
other genuine exceptions:

```text
rule ProfitLoss::ProfitLossItem.Revenue:Scenario.Downside =
  ProfitLoss::ProfitLossItem.Revenue:Scenario.Base * 0.90
```

Do not add slice wildcards for dimensions absent from the target. In
particular, use `ProfitLoss::ProfitLossItem.COGS`, not
`ProfitLoss::ProfitLossItem.COGS:Year.*:Scenario.*`.

Do not use `*.*` or whole-cube wildcard mapping. Do not use wildcard
cross-cube references. Cross-cube references must name both the cube and the
explicit line item, for example:

```text
ProfitLoss::[ProfitLossItem.NetIncome]
```

For recurrence rules, omit all freely varying dimensions from the target and
use a sequential accessor in the RHS:

```text
rule CashFlowStatement::CashFlowItem.BeginningCash =
  CashFlowStatement::CashFlowItem.EndingCash:Year[PREV]
```

Valid sequential accessors are only `[FIRST]`, `[LAST]`, `[PREV]`, `[NEXT]`,
and `[THIS]`. They require a dimension declared with `dim_type: "seq"`:

- `Year[FIRST]`
- `Year[LAST]`
- `Year[PREV]`
- `Year[NEXT]`
- `Year[THIS]`

Never use dot notation for a sequential accessor. These are invalid:

- `Year.PREV`
- `Year.NEXT`
- `Year.THIS`

Also never write relative cells on the LHS:

- `Year[PREV]`
- `Year[NEXT]`
- `Year[THIS]`

For range operations on a sequential dimension, use `start..end` on the RHS or
inside an aggregate:

```text
SUM(CashFlowStatement::CashFlowItem.UFCF:Year.2026E..2030E)
```

For lagged/look-ahead point lookups on a sequential dimension (the Excel
`INDEX(row, COLUMN()-lag)` pattern), use `XLS_INDEX` over an **explicit range** —
never a `.*` wildcard. Wildcards inside `XLS_INDEX`/`INDEX` collapse to a
one-item slice on the embedded (wasm) runtime, so any index > 1 returns
`#EXPRESSION!`:

```text
IF(PosX<1, 0, XLS_INDEX(Revenue::[Month.M1..M120:RevItem.ProgramsLaunchedCum], PosX))
```

Compact shorthand is useful only when cube-relative binding is unambiguous:

```text
ProfitLoss::[ProfitLossItem.Revenue]
```

If the referenced cube differs in dimensions or the context would be ambiguous,
write the full cube-qualified address explicitly.

**There is no first-item fallback.** Every dimension of a referenced cube must
be either pinned in the ref or shared with the rule's cube (context supplies
the current member). A ref that leaves a non-shared dimension unspecified is
unresolvable: `set_rule`, `update_rule`, `update_cell_rule`, and
`apply_rule_batch` reject it with a suggested pin, and any already-stored ref
of that shape evaluates to `#REF!`. This is why the mandated shared
`Year`/`Scenario` architecture matters — cross-cube refs like
`CashFlowStatement::[CashFlowItem.UFCF]` resolve because `Year` and `Scenario`
are shared. When a referenced cube carries dimensions the rule's cube does not
(for example an `Assumptions` cube with its own `InputClass` dimension), pin
them explicitly: `Assumptions::[InputItem.Growth:InputClass.Financial]`.

Bracket shorthand that combines item and sequential selectors is not a recurrence
form. Use a full canonical RHS address such as:

```text
CashFlowStatement::CashFlowItem.EndingCash:Year[PREV]
```

## Dimension item selectors (`%DET` / `%AGG`)

When a dimension has outline groups or aggregate items (created with
`create_group`, `move_items_to_group`, `create_aggregate_item`), two reserved
selectors address item classes structurally. Membership follows the outline,
so a selector never goes stale as items are added, moved, or regrouped:

- `LineItem.%DET` — every detail (non-aggregate) item of the dimension
- `LineItem.%AGG` — every aggregate item (items that hold an `AGGREG_OF`
  edge, i.e. subtotal-style items created with `create_aggregate_item`)

Selectors work both as rule targets and inside RHS aggregations:

```text
rule ProfitLoss::LineItem.%DET = ...
SUM(ProfitLoss::LineItem.%AGG)
```

Constraints:

- A selector target is floating only — anchored (`$`) selector targets are
  rejected.
- `*.%DET`-style wildcard pairing is invalid.
- Selectors cannot appear inside `..` ranges or `$<...>` dynamic bounds.
- A selector in scalar position (not inside `SUM`/`MIN`/`MAX`/`AVG`/`COUNT`)
  is an expression error.
- Any other `%`-name (`%FOO`) is an expression error. Matching is
  case-insensitive: `%det` ≡ `%DET`.
- `SUM(Dim.%DET)` inside a rule that covers a detail item is self-referential
  and evaluates to `#CIRC!`. Put the total on an aggregate item or subtract
  the item explicitly.

## Rebuilding existing models

Before rebuilding or replacing a model:

1. Query cubes, views, dimensions, rules, and workspace summary.
2. Delete the target model's cubes, views, rules, and custom dimensions that
   belong only to that model.
3. Delete stale rules before deleting a cube or dimension — this ordering is
   load-bearing. Deleting a cube, dimension, or item poisons every stored
   rule that references it: only the dead slot becomes a `#REF!` marker and
   the surviving names are preserved (`DeadCube::[D.X]` → `#REF!::[D.X]`,
   `Cube::[D.DeadItem]` → `Cube::[D.#REF!]`, `Cube::DeadDim.Item` →
   `Cube::#REF!.Item`). Rules on other cubes that merely named a shared
   dimension keep working until the dimension itself is deleted.
4. Verify each deleted cube/view no longer appears in workspace queries.
5. Recreate clean objects with space-free names.

Never delete unrelated cubes or dimensions.

When you encounter poisoned rules — or an upgraded model whose old rules
relied on the removed first-item fallback — repair them rather than rewriting:

1. `unresolved_refs` query → `{refs: [...]}` worklist. `kind` is
   `under_specified` (ref leaves a non-shared dimension unpinned),
   `dead_item` (`[Dim.#REF!]`), `dead_dim` (`#REF!.Item`), or `dead_cube`
   (`#REF!::...`). `repairable` flags what the repair command can fix.
2. `repair_unresolved_refs` command → fixes every repairable ref:
   under-specified refs get an explicit pin for the missing dimension
   (first item, preserving the value the old fallback produced);
   `Dim.#REF!` markers get the item slot replaced. Pass `overrides` to
   choose specific items per ref.
3. Re-run `unresolved_refs` — the worklist should be empty except
   unrepairable dead-cube refs (delete and rewrite those rules).

## OM Core command gotchas

- `create_dimension` requires `dim_type` as `"set"` or `"seq"`.
- `create_dimension_item` requires `dim_id`, `name`, and `position`.
- `create_cube` requires `dimension_ids`.
- `create_view` requires `row_dims` and `col_dims`.
- `set_rule` requires `is_anchored` as a boolean. `set_rule`, `update_rule`,
  `update_cell_rule`, and `apply_rule_batch` reject an expression whose RHS
  references a cube dimension that is neither pinned in the ref nor shared
  with the rule's cube — pin it explicitly and retry.
- `attach_dimension_to_cube` refuses when stored rules would become
  unresolvable. The error carries the full impact payload in `error.data`
  (affected refs classified `named`/`context`/`aggregate`/`dynamic`/
  `unresolvable`). Retry with `ref_resolution`: `"pin"` rewrites affected
  rules to name the new dimension explicitly (preserves behavior),
  `"mark"` rewrites them with `#REF!` markers (deliberate breakage to
  repair later), `"leave"` attaches without touching rules (cells go
  `#REF!`). Preview first with the `attach_impact` query.
- Rule targets use `[dimension_name, item_name]` pairs.
- `set_cell_hardvalue_by_addr` addresses start with `at_value`, followed by
  item IDs in cube dimension order.
- `run_recalculation` requires `scope`, normally `"all"`.
- `delete_rule` requires only `rule_id`.
- Rule expressions use dimension names and dot notation, for example
  `ProfitLossItem.Revenue`.
- Cube-qualified RHS references use the documented forms
  `ProfitLoss::[ProfitLossItem.Revenue]` or
  `ProfitLoss::ProfitLossItem.Revenue:Year.2030E`.
- Sequential dimensions use bracket accessors on the RHS:
  `Year[FIRST]`, `Year[PREV]`, `Year[THIS]`, `Year[NEXT]`, `Year[LAST]`.
- Derived formulas must use `is_anchored=false` and target broad slices.
  A formula rule is not a spreadsheet cell copy. Omit dimensions that should
  vary freely instead of writing `Year.*` or `Scenario.*`. Use explicit
  selectors only for a genuine period or scenario exception. Hardcoded actuals
  and assumptions may use hardvalues or explicit input rules; they must not be
  copied into dozens of formula rules.

Use `cell_range` only after reading the view's `view_row_keys` and
`view_col_keys`.

## Bulk loading and batch commands

Populate the model inside a dependency-tracking window, using the batch
commands instead of one call per object. Per-mutation dependent-graph
maintenance becomes an O(1) write, and each batch is one transaction —
one undo entry, one structure event, atomic failure.

Sequence:

1. `set_dependency_tracking` with `enabled: false`.
2. Create and populate: `create_dimension_items_batch`,
   `set_cell_hardvalues_batch_by_addr`, `apply_rule_batch`.
3. `set_dependency_tracking` with `enabled: true`.
4. `run_recalculation` with `scope: "all"` — the recalc force-enables
   tracking during the sweep, so this ordering is safe.

Params:

```text
create_dimension_items_batch:
  {entries: [{dim_id: "...", name: "..."}, ...]}
  — emit entries in display order; position is accepted but ignored.
  Atomic: one bad dim_id or name fails the whole batch.

set_cell_hardvalues_batch_by_addr:
  {cube_id: "...", entries: [{addr: ["at_value", ...item ids in cube dim order], value: ...}, ...]}
  — cube-scoped; cube_id is required alongside entries.

apply_rule_batch:
  {rules: [{cube_id, expression, targets: [[dim_name, item_name]], is_anchored: bool}, ...]}
  — rules with invalid expressions are skipped with a warning, not
  failed; the reply carries {applied: N}. Always compare applied
  against the submitted count and verify with workspace_rules.
```

Cells read inside the tracking-off window may be stale — dirty
propagation is suspended. Verify only after recalculation.

**Why the untracked window must stay read-free.** Every write in
`.disabled` flushes the *entire* cell cache, and reads still lazily
evaluate — so any evaluated read inside the window pays a cold
recompute of everything it touches, and the next write flushes it
again. The window is the fastest path **only for a pure blind bulk
load with zero evaluated reads inside it**. If the build verifies or
reads evaluated cells between phases, each checkpoint costs a
near-full recompute — use the Manual recipe below instead.

**Tracked builds (calculation_mode).** When a build needs tracking
on throughout — or reads evaluated values between phases — use
`set_calculation_mode manual`: dirty-marking still runs per write
but the client auto-recompute is skipped, so each write costs a
graph-mark only, and a mid-build `recompute_dirty` (explicit/user
trigger) refreshes just the dirty subgraph instead of the cold
full recompute an untracked checkpoint pays. Recipe:

1. `set_calculation_mode` with `mode: "manual"` — one-time bootstrap
   publish first if entering from the untracked state.
2. Batch-create/populate as above (tracking stays on).
3. Mid-build verification: `recompute_dirty` (user trigger — engine
   ignores `auto` triggers under Manual), then read evaluated cells.
4. `set_calculation_mode` back to `"automatic"` when the build is
   interactive again — the mode flip fires one catch-up recompute.

Cells read between recalcs under Manual are last-published values —
possibly stale, and never-yet-calculated cells read blank. Verify
only after `recompute_dirty`.

## Formatting

Formatting is semantic and rule-driven, not a spreadsheet presentation pass.
Use channels on the cube's `@` dimension:

- `@.format_number` for number, currency, or percent display
- `@.fill` for background fill
- `@.font_weight` for emphasis
- `@.font_color` for conditional or scenario-specific text

The `@.format_number` channel accepts only `general` or `preset:...`.
Use semicolon-separated preset parameters and `=` assignments:

```text
'preset:number(decimals=0; group=true; negative=parentheses; zero=dash)'
'preset:currency(code=USD; decimals=0; group=true; negative=parentheses; zero=dash)'
'preset:percent(decimals=1)'
```

Do not use raw Excel masks or `pattern:...` in a format rule.

Apply broad formats once by omitting freely varying dimensions:

```text
ProfitLoss::@.format_number:ProfitLossItem.* =
  'preset:number(decimals=0; group=true; negative=parentheses; zero=dash)'

DCFValuation::@.format_number:DCFMetric.WACC =
  'preset:percent(decimals=1)'
```

Do not add broad `@.fill` rules for ordinary line-item dimensions if they would
overwrite hardnumber highlighting. OM Core should continue to show hardcoded
inputs distinctly. Reserve fills for totals, checks, and deliberate scenario
bands. Omit `Year.*` and `Scenario.*` from formatting targets when the format
should apply across every omitted item.

Use compact hierarchy formatting:

- number formats on all statement/DCF cells
- bold font weight on totals and key output lines
- a subtle gray fill on totals
- no fill or border decorations on ordinary detail lines
- percent formatting on WACC, terminal growth, growth, margins, and returns
- stronger emphasis on EnterpriseValue, EquityValue, UFCF, TotalAssets,
  TotalLiabilitiesAndEquity, and NetIncome

Scenario presentation should use the same cells and values for all scenarios.
Do not create separate scenario tabs or duplicate statement sections.

Conditional formatting may use the value channel and a documented palette:

```text
Checks::@.fill:CheckMetric.BalanceSheetCheck =
  IF(Checks::[CheckMetric.BalanceSheetCheck] = 0, "#D9EAD3", "#F4CCCC")
```

When styling selected items or 2030E, name those selectors explicitly. Keep
general formats broad and add more-specific formatting rules afterward so
specificity and rule order produce the intended hierarchy.

## Build sequence

1. Clarify missing requirements only if they materially change the model.
   Reasonable defaults are Base/Upside/Downside, 2024A–2025A actuals,
   2026E–2030E forecast, and DCF valuation.
2. Discover existing workspace objects before creating anything.
3. Suspend dependency tracking (`set_dependency_tracking` false), then
   create years, scenarios, statement line-item dimensions, DCF metrics, and
   check metrics — dimension items via `create_dimension_items_batch`.
4. Create the required cubes (statements, DCF, checks, plus
   `Assumptions`/`Depreciation` when used).
5. Create one view for each cube, named `NN-CubeName` with a two-digit
   numeric prefix so the Views tree sorts sheets in logical order:
   `01-Assumptions` (inputs first, when present), `02-ProfitLoss`,
   `03-BalanceSheet`, `04-CashFlowStatement`, `05-Depreciation` (when
   present), `06-DCFValuation`, `07-Checks`. Number sequentially over the
   cubes actually built — skip, don't leave gaps.
6. Enter only actual and assumption hardcodes with
   `set_cell_hardvalues_batch_by_addr`.
7. Add slice formulas for totals and derived values with
   `apply_rule_batch`. Prefer one rule covering
   all Year and Scenario items by omitting those dimensions from the target,
   over repeated per-year or per-scenario rules.
8. Link statements with explicit cube-qualified formulas only where necessary.
   Carry shared dimensions from context only when the binding is unambiguous.
9. Re-enable dependency tracking (`set_dependency_tracking` true), then run
   recalculation with `scope:"all"`.
10. Add broad number formats and visual hierarchy through `@` channels.
11. Verify every output with `cell_range`.
12. Add or update checks to prove ties and roll-forwards.
13. Recalculate again after any fix.

## Formula integrity

Every statement-specific formula must live in that statement's own cube.

For a standard three-statement model:

### ProfitLoss

- COGS
- GrossProfit
- OperatingExpenses
- EBITDA
- DA
- EBIT
- InterestExpense
- PreTaxIncome
- Taxes
- NetIncome

### BalanceSheet

- Cash
- AccountsReceivable
- Inventory
- NetPPE
- TotalAssets
- AccountsPayable
- Debt
- TotalLiabilities
- ShareholdersEquity
- TotalLiabilitiesAndEquity

### CashFlowStatement

- NetIncome
- DA
- ChangeInNWC
- CashFromOperations
- CapitalExpenditures
- CashFromInvesting
- DebtRepayment
- Dividends
- CashFromFinancing
- NetChangeInCash
- BeginningCash
- EndingCash
- UFCF

### DCFValuation

- ValuationDate
- StubFraction
- WACC
- TerminalGrowth
- DiscountFactor
- PVOfAnnualUFCF
- PVOfUFCF
- PVOfTerminalValue
- EnterpriseValue
- Debt
- Cash
- EquityValue

## DCF completeness

A DCF valuation table must not stop at terminal value and enterprise value.
Populate a complete annual discounted-cash-flow schedule:

- ValuationDate (hardcoded input) and StubFraction (the remaining share of
  the first forecast period — 1.0 when the valuation date is a period start)
- WACC for every forecast year and applicable scenario
- TerminalGrowth at the terminal forecast period
- DiscountFactor for every forecast year — mid-period exponents (below)
- Annual UFCF from the CashFlowStatement — stub-scaled in the first
  forecast period when StubFraction < 1
- PVOfAnnualUFCF for every forecast year
- PVOfUFCF as the sum of the forecast present values — anchored to the
  terminal period by position (`POSMAX`), never by label
- PVOfTerminalValue at the terminal period — same position anchoring
- EnterpriseValue, debt, cash, and equity value
- One `EquityValue` metric evaluated across the `Scenario` dimension. Keep
  `Base`, `Upside`, and `Downside` as scenario members; do not create separate
  `BaseEV`, `UpsideEV`, or `DownsideEV` metrics or repeat them under each
  scenario.

Use an intuitive DCF row order:

1. ValuationDate
2. StubFraction
3. WACC
4. TerminalGrowth
5. EBITMargin
6. RevenueGrowth
7. TerminalRevenueMargin
8. UFCF
9. DiscountFactor
10. PVOfAnnualUFCF
11. PVOfUFCF
12. PVOfTerminalValue
13. EnterpriseValue
14. Debt
15. Cash
16. EquityValue

Financial cash-flow and valuation lines are in USD millions. Format them with
one decimal and thousands grouping, not as per-share or whole-dollar values:

```text
'preset:number(decimals=1; group=true; negative=parentheses; zero=dash)'
```

Format WACC, TerminalGrowth, RevenueGrowth, TerminalRevenueMargin,
EBITMargin, and DiscountFactor as percentages:

```text
'preset:percent(decimals=1)'
```

Every recurrence rule that may evaluate before the first valid predecessor
must guard `PREV`, `NEXT`, `FIRST`, or `LAST` with `POS(...)` and `IF(...)`.
Do not allow a recurrence to escape to 2024A or 2025A unless those periods
are explicitly seeded.

```text
IF(POS(Year)=1,929,
  IF(POS(Year)=2,3141,
     CashFlowStatement::CashFlowItem.EndingCash:Year[PREV]))
```

`POS(Year)` is 1-based. Use it to return a seed or omit the recurrence branch
before evaluating `[PREV]`. This prevents `#REF!` at the beginning of an
ordered dimension.

### Valuation timing — mid-period convention, valuation date, stub

Forecast cash flows are earned continuously, so each period's cash flow is
discounted as received at the period's **midpoint**, not its end — the
mid-period (mid-year) convention. Period-end discounting mechanically
understates value (~4.9% at 10% WACC). Discount factors are computed
directly from exponents, not by chaining:

```text
DF_k = POWER(1 + WACC, -(k - 0.5))     k = forecast-period index, 1..N
```

The valuation date anchors period 1. Record it as `ValuationDate` (a
hardcoded input) and derive `StubFraction` — the remaining share of the
first forecast period (e.g. valuation 30 Sep against a 31 Dec year-end →
0.25). A valuation date on a period start means `StubFraction = 1` and the
formulas reduce to plain mid-year.

With stub fraction `s`:

- the stub period's cash flow is `UFCF × s` — only the unearned remainder
  counts (already-earned cash sits in net debt; for strongly seasonal
  businesses use the sub-period budget share, not linear proration)
- the stub's discount exponent is `s / 2` (midpoint of the stub)
- later period `k` (k ≥ 2): exponent `s + k − 1.5`
- the terminal value sits at the **end** of the last period: exponent
  `s + N − 1` (N = remaining periods incl. the stub year; s=0.25 and five
  periods → 4.25)

One floating rule per output, position-gated (the `POS(Year)<3` guard keeps
actuals at 0; forecast index `k = POS(Year) - 2`):

```text
rule DCFValuation::DCFMetric.DiscountFactor =
  IF(POS(Year) < 3, 0,
    POWER(1 + DCFValuation::[DCFMetric.WACC],
      -(IF(POS(Year) = 3,
         DCFValuation::[DCFMetric.StubFraction] / 2,
         DCFValuation::[DCFMetric.StubFraction] + (POS(Year) - 2) - 1.5))))

rule DCFValuation::DCFMetric.PVOfAnnualUFCF =
  CashFlowStatement::[CashFlowItem.UFCF] *
  IF(POS(Year) = 3, DCFValuation::[DCFMetric.StubFraction], 1) *
  DCFValuation::[DCFMetric.DiscountFactor]
```

### Position-anchored terminal period — never name the last label

Labels change (`2030E` → `2031E`, horizon extensions) — a rule that means
"the last period" must anchor by **position**, never by label. Identify the
terminal period with `POS(Year) = POSMAX(Year)` and read terminal-period
inputs with the `Year[LAST]` accessor; do not pin `Year.2030E` on the LHS
or write `Year.2026E..2030E` literal ranges for terminal outputs. Note that
an omitted shared dimension resolves to the *current member*, not a sum —
aggregate over the forecast horizon with an explicit structural expansion
(`Year.%DET`), which actuals contribute as 0 through the guard. Terminal
metrics are one floating rule each, gated on `POSMAX` — the formula emits 0
at every non-terminal position instead of pinning the target:

```text
rule DCFValuation::DCFMetric.PVOfUFCF =
  IF(POS(Year) = POSMAX(Year),
    SUM(DCFValuation::[DCFMetric.PVOfAnnualUFCF:Year.%DET]), 0)

rule DCFValuation::DCFMetric.PVOfTerminalValue =
  IF(POS(Year) = POSMAX(Year),
    CashFlowStatement::CashFlowItem.UFCF:Year[LAST] *
    (1 + DCFValuation::[DCFMetric.TerminalGrowth]) /
    (DCFValuation::[DCFMetric.WACC] - DCFValuation::[DCFMetric.TerminalGrowth]) *
    POWER(1 + DCFValuation::[DCFMetric.WACC],
      -(DCFValuation::[DCFMetric.StubFraction] + POSMAX(Year) - 2 - 1)), 0)
```

`POSMAX(Year) - 2` is N — the count of forecast periods including the stub
year (here `POS` counts the whole `Year` dimension and positions 1–2 are
actuals; if a model starts the forecast elsewhere, shift the offset).

### Depreciation tranche table — mid-period per capex tranche

Depreciation is a tranche schedule, never a flat rate on accumulated PP&E:
each year's capex is its own tranche with its own half-period convention —
a tranche placed in service during year `t` earns half a year's
depreciation in `t`, full years through `t + L − 1` (L = asset life), and
the remaining half year in `t + L`.

Build a `Depreciation` cube on a `CapexTranche` dimension (one item per
capex year — `T2026E`, `T2027E`, …) × `Year` × `Scenario` with a
`DepMetric` line dimension (`Capex`, `AnnualDep`, `AccumDep`, `NBV`).
Seed each tranche's `Capex` line as a **tranche-constant slice** — one
anchored rule per tranche, tranche pinned and Year floating, pulling that
tranche's spend from the statement (`= CashFlowStatement::[CashFlowItem.Capex:Year.2026E]`
for `CapexTranche.T2026E`, and so on). Filling `Capex` across every year of
the tranche is what lets `AnnualDep` resolve `[DepMetric.Capex]` at any
year position. The spend-year tie lives only in this seed — tranche
definition is where label-pinning belongs. Then one floating position rule
does all the timing. The index spaces differ —
`POS(CapexTranche)` is the tranche's *forecast-period* index (1..N) while
`POS(Year)` counts the whole Year dimension including actuals — so compare
forecast indexes: tranche offset `k = (POS(Year) − 2) − POS(CapexTranche)`
(the `-2` assumes positions 1–2 are actuals; shift it for models that
differ). `k = 0` is the tranche's spend year (half convention), `k = 1..L−1`
are full years, `k = L` catches the remaining half year:

```text
rule Depreciation::DepMetric.AnnualDep =
  Depreciation::[DepMetric.Capex] *
  IF(POS(Year) - 2 < POS(CapexTranche), 0,
    IF(POS(Year) - 2 = POS(CapexTranche),
      0.5 / Assumptions::[InputItem.AssetLife],
      IF(POS(Year) - 2 - POS(CapexTranche) < Assumptions::[InputItem.AssetLife],
        1 / Assumptions::[InputItem.AssetLife],
        IF(POS(Year) - 2 - POS(CapexTranche) = Assumptions::[InputItem.AssetLife],
          0.5 / Assumptions::[InputItem.AssetLife], 0))))
```

`CapexTranche` items must be created 1:1 in forecast-year order
(`T2026E` first …) — the position alignment is what makes
`POS(CapexTranche)` usable as the spend-year index. Statement
`DA` / depreciation lines aggregate over all tranches explicitly (the
tranche dimension is non-shared, so an omitted pin is unresolvable):

```text
rule ProfitLoss::ProfitLossItem.DA =
  SUM(Depreciation::[DepMetric.AnnualDep:CapexTranche.%DET])
```

`NBV` per tranche is `Capex − AccumDep` with `AccumDep` a `Year[PREV]`
recurrence; total `NetPPE` on the balance sheet is the sum over tranches
plus opening NBV — it must agree with `OpeningPPE + ΣCapex − ΣDA` in the
checks cube.

Do not claim a statement is linked or reconciled unless the relevant values were
actually queried and verified.

## Checks cube

The `Checks` cube must include at least:

- `BalanceSheetCheck`
- `CashFlowCheck`
- `NoModelErrors`
- `ValuationCheck`

Use `0` to represent a pass.

Checks should verify:

- `TotalAssets - TotalLiabilitiesAndEquity = 0`
- CFS ending cash agrees with the BS cash balance
- no `#REF`, `#CIRC`, `#DIV0`, `#EXPR`, or `#ERROR` output
- DCF equity value is consistent with enterprise value less debt plus cash
- `StubFraction` lies in (0, 1], and `NetPPE` equals opening PP&E plus
  cumulative capex less cumulative depreciation across all tranches

Checks are formulas or hardcodes only after the underlying statements are
verified. Never return "PASS" while leaving hardcoded or unchecked values.

When repairing checks, trace the filing's own roll-forward arithmetic rather
than suppressing a non-zero result. For example, a 2025A cash-flow bridge must
use:

```text
BeginningCash + NetChangeInCash = EndingCash
17,388 - 3,141 = 14,247
```

Do not replace a failing amount with a plug or alter the check formula merely
to force a zero. Correct the underlying actual or formula, recalculate, and
verify the same check in every scenario.

## Verification

Before finishing:

- Query `cube_list` and `view_list`.
- Confirm every required cube exists (statements, DCF, checks, plus
  `Assumptions`/`Depreciation` when used).
- Recalculate with `scope: "all"`.
- Read representative and terminal-period cells from every view.
- Search returned values for kinds or display values containing `#`.
- Verify the BS assets equal liabilities and equity for every scenario/year.
- Verify CFS beginning cash plus net change in cash equals ending cash.
- Verify UFCF is derived from EBIT, taxes, D&A, capital expenditures, and NWC.
- Verify discount factors use mid-period exponents, the first forecast
  period is stub-scaled when `StubFraction` < 1, and no DCF rule anchors
  the terminal period by label.
- Verify DCF enterprise and equity values reconcile.

Do not describe the model as complete, correct, or fixed if recalculation
completes but the cells have errors or the statements do not tie.
