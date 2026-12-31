/**
 * plan-25 D4 piece 1 — format-pipeline micro benchmark (the A/B harness).
 *
 * Old chain (flag-off / naive): per cell `preset string → normalize →
 * parsePreset → interpret → display` — formatCellValue with the spec on the
 * DTO. New chain: `xfId → table[xfId].format → display` — a compiled-preset
 * closure call. Both run over a synthetic 200k-cell band with K distinct
 * formats (K=8 realistic, K=64 stress); median + p95 ns/cell over R runs.
 * Gate: ≥10× speedup. `bench:format` script bundles + runs it under node.
 */

import { formatCellValue } from "./formatting";
import { FormatTable, type ChannelSpecs } from "./formatPipeline";

const N = 200_000;
const RUNS = 9;

interface Row { label: string; med: number; p95: number; }

function stats(samples: number[]): { med: number; p95: number } {
    const s = [...samples].sort((a, b) => a - b);
    return { med: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] };
}

/** K canonical-distinct format_number specs (combinatorial — always reaches K). */
function distinctSpecs(k: number): string[] {
    const out: string[] = [];
    outer:
    for (const kind of ["number", "currency", "percent", "scientific"])
        for (const decimals of [0, 1, 2, 3, 4, 5])
            for (const group of [false, true])
                for (const negative of ["minus", "parentheses"])
                    for (const zero of ["normal", "dash"]) {
                        out.push(kind === "currency"
                            ? `preset:currency(code=USD; decimals=${decimals}; negative=${negative}; zero=${zero})`
                            : `preset:${kind}(decimals=${decimals}; group=${group}; negative=${negative}; zero=${zero})`);
                        if (out.length >= k) break outer;
                    }
    return out;
}

/** A realistic financial band repeats values hard (zeros, shared months,
 *  recurring rates) — the formatted-string memo exists for exactly this. */
const VALUE_POOL = Array.from({ length: 512 }, (_, i) => (i * 7919) % 100000 - 50000 + (i % 97) / 100);

function run(K: number, pool: number[]): { oldChain: Row; newChain: Row; newMerge: Row } {
    const specs = distinctSpecs(K);
    // Synthetic band: pre-built tuples so neither chain re-allocs per cell.
    const oldCells = Array.from({ length: N }, (_, i) => ({
        value: pool[i % pool.length],
        kind: "number",
        format_number: specs[i % K],
    }));
    const table = new FormatTable();
    const xfIds = specs.map((s) => table.intern({ format_number: s, fill: "#fff", font_color: "#222" })!);
    const entries = table.entries;
    const newCells = Array.from({ length: N }, (_, i) => ({
        value: pool[i % pool.length],
        kind: "number",
        xfId: xfIds[i % K],
    }));
    // Tuple objects for the merge-inclusive measurement (pre-built — a real
    // snap hands the merger a spec tuple; interning is the piece-1 cost).
    const tuples: ChannelSpecs[] = specs.map((s) => ({ format_number: s }));

    const bench = (fn: () => number): number => {
        const t0 = performance.now();
        const sink = fn();
        const dt = performance.now() - t0;
        if (sink === -1) throw new Error("impossible"); // keep the work live
        return (dt * 1e6) / N; // ns/cell
    };

    const oldS: number[] = [], newS: number[] = [], mergeS: number[] = [];
    // Warmup so JIT tiers settle before timing.
    for (let w = 0; w < 2; w++) {
        let acc = 0;
        for (let i = 0; i < N; i++) acc += formatCellValue(oldCells[i].value, oldCells[i], oldCells[i].kind).length;
        for (let i = 0; i < N; i++) acc += entries[newCells[i].xfId].format(newCells[i].value, newCells[i].kind).length;
        for (let i = 0; i < N; i++) acc += (table.intern(tuples[i % K]) ?? 0);
        if (acc === -1) throw new Error("impossible");
    }
    for (let r = 0; r < RUNS; r++) {
        oldS.push(bench(() => {
            let acc = 0;
            for (let i = 0; i < N; i++) acc += formatCellValue(oldCells[i].value, oldCells[i], oldCells[i].kind).length;
            return acc;
        }));
        newS.push(bench(() => {
            let acc = 0;
            for (let i = 0; i < N; i++) acc += entries[newCells[i].xfId].format(newCells[i].value, newCells[i].kind).length;
            return acc;
        }));
        // Full new merge cost incl. intern (pack + map lookup + closure call).
        mergeS.push(bench(() => {
            let acc = 0;
            for (let i = 0; i < N; i++) {
                const id = table.intern(tuples[i % K])!;
                acc += entries[id].format(newCells[i].value, newCells[i].kind).length;
            }
            return acc;
        }));
    }
    return {
        oldChain: { label: `K=${K} old string→parse→interpret`, ...stats(oldS) },
        newChain: { label: `K=${K} xfId→closure`, ...stats(newS) },
        newMerge: { label: `K=${K} tuple→intern→closure (incl. intern)`, ...stats(mergeS) },
    };
}

// ---- CellDTO footprint: six string fields vs xfId + shared table ---------
function memoryProbe(K: number): void {
    const gc = (globalThis as any).gc;
    if (!gc) { console.log("memory probe skipped (run with --expose-gc)"); return; }
    const specs = distinctSpecs(K);
    gc();
    const a0 = process.memoryUsage().heapUsed;
    const oldCells = Array.from({ length: N }, (_, i) => ({
        value: i, display_value: "1.00", kind: "number",
        fill: "#fff2cc", font_color: "#222",
        format_number: specs[i % K], format_text: "", format_null: "", format_error: "",
    }));
    gc();
    const a1 = process.memoryUsage().heapUsed;
    const table = new FormatTable();
    const xfIds = specs.map((s) => table.intern({ format_number: s, fill: "#fff2cc", font_color: "#222" }));
    const newCells = Array.from({ length: N }, (_, i) => ({
        value: i, display_value: "1.00", kind: "number", xfId: xfIds[i % K],
    }));
    gc();
    const a2 = process.memoryUsage().heapUsed;
    console.log(`memory: old ≈${((a1 - a0) / N).toFixed(1)} B/cell  new ≈${((a2 - a1) / N).toFixed(1)} B/cell (K=${K}, ${N} cells, heap delta)`);
    if (oldCells.length + newCells.length === -1) throw new Error("impossible");
}

console.log(`fmt-pipeline micro bench — ${N} cells/band, ${RUNS} runs (median | p95 ns/cell)\n`);
let worst = Infinity;
for (const K of [8, 64]) {
    // Primary band: pool of 512 distinct values — realistic financial-band
    // repetition, exercises the formatted-string memo.
    const r = run(K, VALUE_POOL);
    const speed = r.oldChain.med / r.newChain.med;
    const speedMerge = r.oldChain.med / r.newMerge.med;
    worst = Math.min(worst, speed);
    console.log(`${r.oldChain.label}:  med ${r.oldChain.med.toFixed(1)}  p95 ${r.oldChain.p95.toFixed(1)}`);
    console.log(`${r.newChain.label}:  med ${r.newChain.med.toFixed(1)}  p95 ${r.newChain.p95.toFixed(1)}   → ${speed.toFixed(1)}×`);
    console.log(`${r.newMerge.label}:  med ${r.newMerge.med.toFixed(1)}  p95 ${r.newMerge.p95.toFixed(1)}   → ${speedMerge.toFixed(1)}× (honest: includes per-cell interning)`);
    // Cold control: all-distinct values → every format call computes (the
    // memo-miss path) — the floor for the new chain.
    const coldPool = Array.from({ length: 4096 }, (_, i) => i * 1.37 + 0.01);
    const cold = run(K, coldPool);
    console.log(`  cold K=${K} (distinct values, memo-miss): old med ${cold.oldChain.med.toFixed(1)}  new med ${cold.newChain.med.toFixed(1)}   → ${(cold.oldChain.med / cold.newChain.med).toFixed(1)}×`);
    console.log("");
}
memoryProbe(64);
console.log("");
if (worst < 10) { console.error(`GATE FAIL: worst median speedup ${worst.toFixed(1)}× < 10×`); process.exit(1); }
console.log(`GATE OK: worst median speedup ${worst.toFixed(1)}× ≥ 10×`);
