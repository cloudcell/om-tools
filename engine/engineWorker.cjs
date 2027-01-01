"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/engineWorker.ts
var import_worker_threads = require("worker_threads");
var fs = __toESM(require("fs"));

// src/omEngine.ts
var enc = new TextEncoder();
var dec = new TextDecoder();
async function createOmEngine(wasmBytes, logSink, pushSink) {
  let memory;
  const env = {
    omz_host_now_ns: () => BigInt(Math.floor(performance.now() * 1e6)),
    omz_host_local_ms: () => Date.now() - (/* @__PURE__ */ new Date()).getTimezoneOffset() * 6e4,
    omz_host_log: (ptr, len) => {
      const line = dec.decode(new Uint8Array(memory.buffer, Number(ptr), Number(len)));
      (logSink ?? ((l) => console.log("[om_engine]", l)))(line);
    },
    omz_host_push: (ptr, len) => {
      try {
        pushSink?.(new Uint8Array(memory.buffer, Number(ptr), Number(len)).slice());
      } catch {
      }
    }
  };
  const result = await WebAssembly.instantiate(wasmBytes, { env });
  const instance = result.instance;
  memory = instance.exports.memory;
  const x = instance.exports;
  let probe, is64;
  try {
    probe = x.omz_wasm_alloc(4n);
    is64 = true;
  } catch {
    probe = x.omz_wasm_alloc(4);
    is64 = false;
  }
  const asPtr = is64 ? (p) => BigInt(p) : (p) => Number(p) >>> 0;
  const asUsize = is64 ? (n) => BigInt(n) : (n) => Number(n) >>> 0;
  const asNum = (p) => Number(p);
  x.omz_wasm_free(probe, is64 ? 4n : 4);
  const u32 = (ptr) => new DataView(memory.buffer, ptr, 4).getUint32(0, true);
  function alloc(size) {
    const p = asNum(x.omz_wasm_alloc(asUsize(size)));
    if (!p) throw new Error("omz_wasm_alloc failed");
    return p;
  }
  function free(ptr, size) {
    x.omz_wasm_free(asPtr(ptr), asUsize(size));
  }
  function allocStr(s) {
    const bytes = enc.encode(s);
    const p = alloc(bytes.length || 1);
    new Uint8Array(memory.buffer, p, bytes.length).set(bytes);
    return { p, len: bytes.length };
  }
  function alignUp(ptr, align) {
    return Math.ceil(ptr / align) * align;
  }
  const LIMITS_SIZE = is64 ? 40 : 24, LAYOUT_SIZE = is64 ? 48 : 24;
  const LIM = is64 ? { max_expression_bytes: 8, max_tokens: 16, max_nodes: 20, max_parse_depth: 24, state_bytes: 32 } : { max_expression_bytes: 4, max_tokens: 8, max_nodes: 12, max_parse_depth: 16, state_bytes: 20 };
  const LAY = is64 ? { total_bytes: 8, alignment: 40 } : { total_bytes: 4, alignment: 20 };
  const getUsize = (dv, off) => is64 ? Number(dv.getBigUint64(off, true)) : dv.getUint32(off, true);
  const setUsize = (dv, off, n) => {
    is64 ? dv.setBigUint64(off, BigInt(n), true) : dv.setUint32(off, n >>> 0, true);
  };
  const limitsPtr = alloc(LIMITS_SIZE);
  const layoutPtr = alloc(LAYOUT_SIZE);
  check(x.omz_engine_limits_default(asPtr(limitsPtr)), "limits_default");
  function setStateBytes(n) {
    setUsize(new DataView(memory.buffer, limitsPtr, LIMITS_SIZE), LIM.state_bytes, n);
  }
  function limits() {
    const v = new DataView(memory.buffer, limitsPtr, LIMITS_SIZE);
    return {
      max_expression_bytes: getUsize(v, LIM.max_expression_bytes),
      max_tokens: v.getUint32(LIM.max_tokens, true),
      max_nodes: v.getUint32(LIM.max_nodes, true),
      max_parse_depth: v.getUint32(LIM.max_parse_depth, true),
      state_bytes: getUsize(v, LIM.state_bytes)
    };
  }
  let enginePtr = 0;
  function create(limitsOverride) {
    if (limitsOverride) {
      const v = new DataView(memory.buffer, limitsPtr, LIMITS_SIZE);
      const src = { ...limits(), ...limitsOverride };
      setUsize(v, LIM.max_expression_bytes, src.max_expression_bytes);
      v.setUint32(LIM.max_tokens, src.max_tokens >>> 0, true);
      v.setUint32(LIM.max_nodes, src.max_nodes >>> 0, true);
      v.setUint32(LIM.max_parse_depth, src.max_parse_depth >>> 0, true);
      setUsize(v, LIM.state_bytes, src.state_bytes);
    }
    check(x.omz_engine_layout_for_limits(asPtr(limitsPtr), asPtr(layoutPtr)), "layout_for_limits");
    const lv = new DataView(memory.buffer, layoutPtr, LAYOUT_SIZE);
    const totalBytes = getUsize(lv, LAY.total_bytes), align = getUsize(lv, LAY.alignment);
    const raw = alloc(totalBytes + align);
    const buf = alignUp(raw, align);
    const out = alloc(4);
    check(x.omz_engine_create(asPtr(buf), asUsize(totalBytes), asPtr(limitsPtr), asPtr(out)), "engine_create");
    enginePtr = u32(out);
    free(out, 4);
    return enginePtr;
  }
  function check(status, what) {
    if (status !== 0) throw new Error(`omz ${what} failed: status ${status}`);
  }
  function evaluate(expr) {
    const { p, len } = allocStr(expr);
    const out = alloc(64);
    const outLen = alloc(4);
    const st = x.omz_engine_evaluate(asPtr(enginePtr), asPtr(p), asUsize(len), asPtr(out), asUsize(64), asPtr(outLen));
    const n = u32(outLen);
    const res = st === 0 ? dec.decode(new Uint8Array(memory.buffer, out, n)) : `status ${st}`;
    free(p, len);
    free(out, 64);
    free(outLen, 4);
    return res;
  }
  function loadWorkspace(bytes) {
    const p = alloc(bytes.length || 1);
    new Uint8Array(memory.buffer, p, bytes.length).set(bytes);
    try {
      check(x.omz_engine_load_workspace(asPtr(enginePtr), asPtr(p), asUsize(bytes.length)), "load_workspace");
    } finally {
      free(p, bytes.length || 1);
    }
  }
  function destroy() {
    if (enginePtr) check(x.omz_engine_destroy(asPtr(enginePtr)), "engine_destroy");
    enginePtr = 0;
  }
  let serverPtr = 0;
  function serverCreate(stateBytes = 8 << 20, scratchBytes = 2 << 20) {
    serverPtr = asNum(x.omz_server_create(asUsize(stateBytes), asUsize(scratchBytes)));
    if (!serverPtr) throw new Error("omz_server_create failed");
    return serverPtr;
  }
  const RPC_OUT_INITIAL = 4 * 1024 * 1024;
  const RPC_OUT_MAX = 64 * 1024 * 1024;
  function rpc(reqBytes) {
    const reqPtr = alloc(reqBytes.length || 1);
    new Uint8Array(memory.buffer, reqPtr, reqBytes.length).set(reqBytes);
    let cap = RPC_OUT_INITIAL;
    try {
      while (true) {
        const outPtr = alloc(cap);
        const lenPtr = alloc(4);
        try {
          const st = x.omz_rpc(asPtr(serverPtr), asPtr(reqPtr), asUsize(reqBytes.length), asPtr(outPtr), asUsize(cap), asPtr(lenPtr));
          const n = u32(lenPtr);
          if (st === -13) {
            const need = n || cap * 2;
            if (need > RPC_OUT_MAX) throw new Error(`omz_rpc output_too_small (need ${need}, max ${RPC_OUT_MAX})`);
            cap = Math.max(need, cap * 2);
            continue;
          }
          if (st !== 0) throw new Error(`omz_rpc failed: status ${st}`);
          return new Uint8Array(memory.buffer, outPtr, n).slice();
        } finally {
          free(outPtr, cap);
          free(lenPtr, 4);
        }
      }
    } finally {
      free(reqPtr, reqBytes.length || 1);
    }
  }
  function serverDestroy() {
    if (serverPtr) check(x.omz_server_destroy(asPtr(serverPtr)), "server_destroy");
    serverPtr = 0;
  }
  return { memory, exports: x, limits, setStateBytes, create, evaluate, loadWorkspace, destroy, serverCreate, rpc, serverDestroy };
}

// src/msgpack.ts
var te = new TextEncoder();
var td = new TextDecoder();
function encode(v, out = []) {
  if (v === null || v === void 0) {
    out.push(192);
  } else if (v === false) {
    out.push(194);
  } else if (v === true) {
    out.push(195);
  } else if (typeof v === "number") {
    if (Number.isSafeInteger(v)) {
      if (v >= 0 && v < 128) {
        out.push(v);
      } else if (v >= -32 && v < 0) {
        out.push(v & 255);
      } else if (v >= 0 && v < 256) {
        out.push(204, v);
      } else if (v >= 0 && v < 65536) {
        out.push(205, v >> 8, v & 255);
      } else if (v >= 0 && v < 4294967296) {
        out.push(206, v >>> 24, v >>> 16 & 255, v >>> 8 & 255, v & 255);
      } else if (v >= 0) {
        const b = new DataView(new ArrayBuffer(8));
        b.setBigUint64(0, BigInt(v));
        out.push(207, ...new Uint8Array(b.buffer));
      } else if (v >= -128) {
        const b = new DataView(new ArrayBuffer(1));
        b.setInt8(0, v);
        out.push(208, ...new Uint8Array(b.buffer));
      } else if (v >= -32768) {
        const b = new DataView(new ArrayBuffer(2));
        b.setInt16(0, v);
        out.push(209, ...new Uint8Array(b.buffer));
      } else if (v >= -2147483648) {
        const b = new DataView(new ArrayBuffer(4));
        b.setInt32(0, v);
        out.push(210, ...new Uint8Array(b.buffer));
      } else {
        const b = new DataView(new ArrayBuffer(8));
        b.setBigInt64(0, BigInt(v));
        out.push(211, ...new Uint8Array(b.buffer));
      }
    } else {
      const b = new DataView(new ArrayBuffer(8));
      b.setFloat64(0, v);
      out.push(203, ...new Uint8Array(b.buffer));
    }
  } else if (typeof v === "string") {
    const s = te.encode(v);
    if (s.length < 32) {
      out.push(160 | s.length);
    } else if (s.length < 256) {
      out.push(217, s.length);
    } else if (s.length < 65536) {
      out.push(218, s.length >> 8, s.length & 255);
    } else {
      out.push(219, s.length >>> 24 & 255, s.length >>> 16 & 255, s.length >>> 8 & 255, s.length & 255);
    }
    for (let i = 0; i < s.length; i++) out.push(s[i]);
  } else if (v instanceof Uint8Array) {
    const n = v.length;
    if (n < 256) {
      out.push(196, n);
    } else if (n < 65536) {
      out.push(197, n >> 8, n & 255);
    } else {
      out.push(198, n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255);
    }
    for (let i = 0; i < n; i++) out.push(v[i]);
  } else if (Array.isArray(v)) {
    if (v.length < 16) {
      out.push(144 | v.length);
    } else if (v.length < 65536) {
      out.push(220, v.length >> 8, v.length & 255);
    } else {
      out.push(221, v.length >>> 24 & 255, v.length >>> 16 & 255, v.length >>> 8 & 255, v.length & 255);
    }
    for (const e of v) encode(e, out);
  } else if (typeof v === "object") {
    const ks = Object.keys(v);
    if (ks.length < 16) {
      out.push(128 | ks.length);
    } else if (ks.length < 65536) {
      out.push(222, ks.length >> 8, ks.length & 255);
    } else {
      out.push(223, ks.length >>> 24 & 255, ks.length >>> 16 & 255, ks.length >>> 8 & 255, ks.length & 255);
    }
    for (const k of ks) {
      encode(k, out);
      encode(v[k], out);
    }
  } else {
    throw new Error(`msgpack: cannot encode ${typeof v}`);
  }
  return out;
}
function encodeBytes(v) {
  return new Uint8Array(encode(v));
}
function decode(buf, pos = { i: 0 }) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const b = u8[pos.i++];
  if (b < 128) return b;
  if (b >= 224) return b - 256;
  if ((b & 224) === 160) {
    const n = b & 31;
    const s = td.decode(u8.subarray(pos.i, pos.i + n));
    pos.i += n;
    return s;
  }
  if ((b & 240) === 144) {
    const n = b & 15;
    return Array.from({ length: n }, () => decode(u8, pos));
  }
  if ((b & 240) === 128) {
    const n = b & 15;
    const o = {};
    for (let i = 0; i < n; i++) o[decode(u8, pos)] = decode(u8, pos);
    return o;
  }
  switch (b) {
    case 192:
      return null;
    case 194:
      return false;
    case 195:
      return true;
    case 202: {
      const v = dv.getFloat32(pos.i);
      pos.i += 4;
      return v;
    }
    case 203: {
      const v = dv.getFloat64(pos.i);
      pos.i += 8;
      return v;
    }
    case 204:
      return u8[pos.i++];
    case 205: {
      const v = dv.getUint16(pos.i);
      pos.i += 2;
      return v;
    }
    case 206: {
      const v = dv.getUint32(pos.i);
      pos.i += 4;
      return v;
    }
    // Int tags decode to the nearest double — exact only within ±(2^53-1)
    // (same domain boundary as the encode-side isSafeInteger gate). Beyond
    // that the value rounds, mirroring the engine's own @floatFromInt.
    case 207: {
      const v = Number(dv.getBigUint64(pos.i));
      pos.i += 8;
      return v;
    }
    case 208: {
      const v = dv.getInt8(pos.i);
      pos.i += 1;
      return v;
    }
    case 209: {
      const v = dv.getInt16(pos.i);
      pos.i += 2;
      return v;
    }
    case 210: {
      const v = dv.getInt32(pos.i);
      pos.i += 4;
      return v;
    }
    case 211: {
      const v = Number(dv.getBigInt64(pos.i));
      pos.i += 8;
      return v;
    }
    case 217: {
      const n = u8[pos.i++];
      const s = td.decode(u8.subarray(pos.i, pos.i + n));
      pos.i += n;
      return s;
    }
    case 218: {
      const n = dv.getUint16(pos.i);
      pos.i += 2;
      const s = td.decode(u8.subarray(pos.i, pos.i + n));
      pos.i += n;
      return s;
    }
    case 219: {
      const n = dv.getUint32(pos.i);
      pos.i += 4;
      const s = td.decode(u8.subarray(pos.i, pos.i + n));
      pos.i += n;
      return s;
    }
    case 220: {
      const n = dv.getUint16(pos.i);
      pos.i += 2;
      return Array.from({ length: n }, () => decode(u8, pos));
    }
    case 221: {
      const n = dv.getUint32(pos.i);
      pos.i += 4;
      return Array.from({ length: n }, () => decode(u8, pos));
    }
    case 222: {
      const n = dv.getUint16(pos.i);
      pos.i += 2;
      const o = {};
      for (let i = 0; i < n; i++) o[decode(u8, pos)] = decode(u8, pos);
      return o;
    }
    case 223: {
      const n = dv.getUint32(pos.i);
      pos.i += 4;
      const o = {};
      for (let i = 0; i < n; i++) o[decode(u8, pos)] = decode(u8, pos);
      return o;
    }
    case 196: {
      const n = u8[pos.i++];
      const r = u8.slice(pos.i, pos.i + n);
      pos.i += n;
      return r;
    }
    case 197: {
      const n = dv.getUint16(pos.i);
      pos.i += 2;
      const r = u8.slice(pos.i, pos.i + n);
      pos.i += n;
      return r;
    }
    case 198: {
      const n = dv.getUint32(pos.i);
      pos.i += 4;
      const r = u8.slice(pos.i, pos.i + n);
      pos.i += n;
      return r;
    }
  }
  throw new Error(`msgpack: unknown byte 0x${b.toString(16)} at ${pos.i - 1}`);
}
function decodeFrames(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let off = 0;
  while (off + 4 <= bytes.length) {
    const n = dv.getUint32(off, false);
    const payload = bytes.subarray(off + 4, off + 4 + n);
    try {
      out.push(decode(payload));
    } catch {
    }
    off += 4 + n;
  }
  return out;
}

// src/channelRle.ts
var RLE_ELIDED = -1;
function encodeChannelRuns(results, base, nCells) {
  const palIndex = /* @__PURE__ */ new Map();
  const palette = [];
  const runs = [];
  for (let i = 0; i < nCells; i++) {
    const res = results[base + i];
    const v = res && typeof res === "object" ? res.value ?? null : res;
    let idx;
    if (v === null || v === void 0) {
      idx = RLE_ELIDED;
    } else {
      let p = palIndex.get(v);
      if (p === void 0) {
        p = palette.length;
        palette.push(v);
        palIndex.set(v, p);
      }
      idx = p;
    }
    const last = runs[runs.length - 1];
    if (last && last[0] === idx) last[1] += 1;
    else runs.push([idx, 1]);
  }
  return { palette, runs };
}
function encodeSparseChannelRuns(pairs, nCells) {
  const palIndex = /* @__PURE__ */ new Map();
  const palette = [];
  const runs = [];
  const pushRun = (idx, n) => {
    const last = runs[runs.length - 1];
    if (last && last[0] === idx) last[1] += n;
    else runs.push([idx, n]);
  };
  let cursor = 0;
  for (const [i, v] of pairs) {
    if (i > cursor) pushRun(RLE_ELIDED, i - cursor);
    let idx = RLE_ELIDED;
    if (v !== null && v !== void 0) {
      let p = palIndex.get(v);
      if (p === void 0) {
        p = palette.length;
        palette.push(v);
        palIndex.set(v, p);
      }
      idx = p;
    }
    pushRun(idx, 1);
    cursor = i + 1;
  }
  if (cursor < nCells) pushRun(RLE_ELIDED, nCells - cursor);
  return { palette, runs };
}

// src/omSnapshotJson.ts
var te2 = new TextEncoder();
var ORDER = [
  "id",
  "name",
  "dimensions",
  "cubes",
  "rules",
  "rule_order",
  "views",
  "views_order",
  "udfs",
  "saved_default_view_id"
];
function orderedWorkspace(snap) {
  const ws = { ...snap?.workspace ?? snap };
  delete ws.graph;
  const ordered = {};
  for (const k of ORDER) if (k in ws) ordered[k] = ws[k];
  for (const k of Object.keys(ws)) if (!(k in ordered)) ordered[k] = ws[k];
  return ordered;
}
function snapshotEnvelope(snap) {
  return { schema_version: 17, workspace: orderedWorkspace(snap) };
}
var INDENT = "  ";
var NONJSON = (v) => v === void 0 || typeof v === "function" || typeof v === "symbol";
function resolve(v, key) {
  if (v != null && (typeof v === "object" || typeof v === "function") && typeof v.toJSON === "function")
    return v.toJSON(key);
  return v;
}
function* jsonToStringSlices(root, sliceChars = 1 << 20) {
  let parts = [];
  let n = 0;
  const put = (s) => {
    parts.push(s);
    n += s.length;
  };
  const indents = ["", INDENT];
  const indent = (d) => {
    while (indents.length <= d) indents.push(indents[indents.length - 1] + INDENT);
    return indents[d];
  };
  const stack = [];
  const containers = /* @__PURE__ */ new Set();
  const emit = (v0, key, depth) => {
    let v = resolve(v0, key);
    if (v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
    if (v === null || typeof v !== "object") {
      put(NONJSON(v) ? "null" : JSON.stringify(v));
      return;
    }
    if (containers.has(v)) throw new TypeError("Converting circular structure to JSON");
    if (Array.isArray(v)) {
      if (v.length === 0) {
        put("[]");
        return;
      }
      put("[\n");
      containers.add(v);
      stack.push({ obj: null, arr: v, keys: null, i: 0, depth });
    } else {
      const keys = Object.keys(v).filter((k) => !NONJSON(resolve(v[k], k)));
      if (keys.length === 0) {
        put("{}");
        return;
      }
      put("{\n");
      containers.add(v);
      stack.push({ obj: v, arr: null, keys, i: 0, depth });
    }
  };
  emit(root, "", 0);
  while (stack.length) {
    const f = stack[stack.length - 1];
    const len = f.keys ? f.keys.length : f.arr.length;
    if (f.i < len) {
      if (f.i) put(",\n");
      put(indent(f.depth + 1));
      let v, key;
      if (f.keys) {
        key = f.keys[f.i];
        put(JSON.stringify(key));
        put(": ");
        v = f.obj[key];
      } else {
        key = String(f.i);
        v = f.arr[f.i];
      }
      f.i++;
      emit(v, key, f.depth + 1);
    } else {
      put("\n");
      put(indent(f.depth));
      put(f.keys ? "}" : "]");
      containers.delete(f.keys ? f.obj : f.arr);
      stack.pop();
    }
    if (n >= sliceChars) {
      yield parts.join("");
      parts = [];
      n = 0;
    }
  }
  if (n) yield parts.join("");
}
function* snapshotToJsonSlices(map, sliceChars = 1 << 20) {
  for (const s of jsonToStringSlices(snapshotEnvelope(map), sliceChars)) yield te2.encode(s);
}
function snapshotToJsonString(map) {
  let out = "";
  for (const s of jsonToStringSlices(snapshotEnvelope(map), 1 << 20)) out += s;
  return out;
}

// src/crc32.ts
var TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(u8) {
  let c = 4294967295;
  for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 255] ^ c >>> 8;
  return (c ^ 4294967295) >>> 0;
}

// src/engineSession.ts
function createEngineSession(om, hooks) {
  const log2 = hooks.log ?? (() => {
  });
  let wsCache = null;
  let wsTicket = 0;
  let wsInflight = null;
  let reqSeq = 0;
  let userTxDepth = 0;
  async function zrpc(method, kwargs = {}, args = null, quiet = false) {
    const req = { id: `w${reqSeq++}`, method, kwargs };
    if (args) req.args = args;
    if (quiet) globalThis.__omQuietRpc = (globalThis.__omQuietRpc ?? 0) + 1;
    const trackEval = method === "evaluate_cells" && !quiet;
    if (trackEval) firstRender.inflight++;
    let frames;
    try {
      frames = decodeFrames(om.rpc(encodeBytes(req)));
    } finally {
      if (quiet) globalThis.__omQuietRpc--;
      if (trackEval) {
        firstRender.inflight = Math.max(0, firstRender.inflight - 1);
        firstRender.lastAt = Date.now();
      }
    }
    if (hooks.onProgress && !quiet) {
      for (const f of frames) if (f?.progress) hooks.onProgress(f.progress);
    }
    const r = frames.find((f) => f && f.id === req.id) ?? frames[frames.length - 1] ?? {};
    if (r.error && !quiet) log2(`${method} error: ${JSON.stringify(r.error)}`);
    return r;
  }
  async function rpcResult(method, kwargs = {}, args = null, quiet = false) {
    const r = await zrpc(method, kwargs, args, quiet);
    if (r.error) throw new Error(typeof r.error === "string" ? r.error : JSON.stringify(r.error));
    return r.result;
  }
  async function getWs(force = false, quiet = false) {
    if (wsCache && !force) return wsCache;
    if (!wsInflight) {
      const ticket = wsTicket;
      wsInflight = rpcResult("get_workspace", {}, null, quiet).then((r) => {
        if (wsTicket === ticket) wsCache = r ?? {};
        return r ?? {};
      }).finally(() => {
        if (wsTicket === ticket) wsInflight = null;
      });
    }
    return wsInflight;
  }
  const afterMutation = async () => {
    wsCache = null;
    wsTicket++;
    wsInflight = null;
    const r = await zrpc("recompute_dirty", { trigger: "auto" }, null, true).catch(() => null);
    if (r && String(r.error).includes("DependencyTrackingDisabled")) {
      const b = await zrpc("bootstrap_dep_graph").catch(() => null);
      if (b && !b.error) await zrpc("recompute_dirty", { trigger: "auto" }, null, true).catch(() => {
      });
    }
  };
  const FILL_EVAL = {
    maxEvalMs: 80,
    // client budget; the engine clamps to fill_eval_budget_ms (r7-F15)
    yieldMs: 6
    // event-loop gap between continuation slices
  };
  function denseBlockToRuns(values) {
    const palIndex = /* @__PURE__ */ new Map();
    const palette = [];
    const runs = [];
    for (const v of values) {
      let idx = -1;
      if (v !== null && v !== void 0) {
        let p = palIndex.get(v);
        if (p === void 0) {
          p = palette.length;
          palette.push(v);
          palIndex.set(v, p);
        }
        idx = p;
      }
      const last = runs[runs.length - 1];
      if (last && last[0] === idx) last[1] += 1;
      else runs.push([idx, 1]);
    }
    return { palette, runs };
  }
  function mergeChannelRleBlock(acc, block) {
    if (block == null) return acc;
    if (acc == null) {
      if (Array.isArray(block.dense)) return { dense: block.dense.slice() };
      return {
        palette: (block.palette ?? []).slice(),
        runs: (block.runs ?? []).map((r) => [r[0], r[1]])
      };
    }
    if (Array.isArray(acc.dense) && Array.isArray(block.dense)) {
      acc.dense.push(...block.dense);
      return acc;
    }
    const merged = Array.isArray(acc.dense) ? denseBlockToRuns(acc.dense) : { palette: acc.palette ?? [], runs: acc.runs ?? [] };
    const palIndex = /* @__PURE__ */ new Map();
    merged.palette.forEach((v, i) => palIndex.set(v, i));
    const remapValue = (v) => {
      if (v === null || v === void 0) return -1;
      let p = palIndex.get(v);
      if (p === void 0) {
        p = merged.palette.length;
        merged.palette.push(v);
        palIndex.set(v, p);
      }
      return p;
    };
    const pushRun = (idx, n) => {
      const last = merged.runs[merged.runs.length - 1];
      if (last && last[0] === idx) last[1] += n;
      else merged.runs.push([idx, n]);
    };
    if (Array.isArray(block.dense)) {
      for (const v of block.dense) pushRun(remapValue(v), 1);
    } else {
      const idxMap = (block.palette ?? []).map(remapValue);
      for (const [pi, n] of block.runs ?? [])
        pushRun(pi < 0 ? -1 : idxMap[pi] ?? -1, n);
    }
    return merged;
  }
  async function evalCellsOnce(cubeId, keys, chanItems, quiet, wantRle = false) {
    const opts = { max_eval_ms: FILL_EVAL.maxEvalMs };
    if (wantRle && chanItems != null && chanItems.length > 0) opts.channels_rle = true;
    const r = await zrpc("evaluate_cells", {}, [cubeId, keys, chanItems ?? null, opts], quiet);
    const res = r?.result;
    if (r?.error || res == null || Array.isArray(res))
      return {
        cells: Array.isArray(res) ? res : [],
        channels: null,
        channelsRle: null,
        truncated: false,
        nextKeyIndex: Array.isArray(res) ? res.length : 0,
        enveloped: false,
        error: r?.error ?? null
      };
    const cells = Array.isArray(res.cells) ? res.cells : [];
    return {
      cells,
      channels: res.channels && typeof res.channels === "object" ? res.channels : null,
      channelsRle: res.channels_rle && typeof res.channels_rle === "object" ? res.channels_rle : null,
      truncated: res.truncated === true,
      nextKeyIndex: typeof res.next_key_index === "number" ? res.next_key_index : cells.length,
      enveloped: true,
      error: null
    };
  }
  async function evalCellsFilled(cubeId, keys, chanItems, quiet, wantRle = false) {
    const snapTicket = wsTicket, snapGen = prewarmGen;
    const cells = [];
    let channels = null;
    let channelsRle = null;
    let served = 0;
    for (; ; ) {
      const part = await evalCellsOnce(cubeId, served === 0 ? keys : keys.slice(served), chanItems, served === 0 ? quiet : true, wantRle);
      if (part.error && served > 0)
        throw new Error(`evaluate_cells continuation: ${typeof part.error === "string" ? part.error : JSON.stringify(part.error)}`);
      if (!part.enveloped) {
        if (served === 0) return { cells: part.cells, channels: part.channels, channelsRle: null, enveloped: false };
        cells.push(...part.cells);
        break;
      }
      cells.push(...part.cells);
      if (part.channelsRle) {
        channelsRle ??= {};
        for (const [at, block] of Object.entries(part.channelsRle))
          channelsRle[at] = mergeChannelRleBlock(channelsRle[at], block);
      }
      if (part.channels) {
        channels ??= {};
        for (const [at, pairs] of Object.entries(part.channels))
          for (const [i, v] of pairs ?? []) (channels[at] ??= []).push([i + served, v]);
      }
      if (!part.truncated) break;
      if (!(part.nextKeyIndex > 0) || served + part.nextKeyIndex >= keys.length) break;
      if (wsTicket !== snapTicket || prewarmGen !== snapGen) break;
      served += part.nextKeyIndex;
      await new Promise((r) => setTimeout(r, FILL_EVAL.yieldMs));
    }
    return { cells, channels, channelsRle, enveloped: true };
  }
  let prewarmGen = 0;
  let inflightUserRpc = 0;
  let hydrateDerivedAvail = true;
  const firstRender = { inflight: 0, lastAt: 0 };
  const PREWARM = {
    perViewCells: 3e4,
    // budget per view per page-combo
    totalCells: 25e4,
    // global budget across all views
    targetMs: 25,
    // engine-time target per evaluate_cells slice
    yieldMs: 6,
    // event-loop gap between slices
    rowH: 26,
    // px→row hint for saved scroll offsets
    maxPageCombos: 8,
    // page-dim combinations warmed per view (P4)
    renderIdleMs: 400,
    // idle gap after the last render-path evaluate_cells
    renderWaitMaxMs: 6e4,
    // gate cap — a view-less model must still warm
    drainMs: 80,
    // plan-31 P4: engine-time budget per hydrate_derived poll
    drainMaxPolls: 200,
    // ~12s of quiet polling — a wedged pending state can't starve the remaining views
    drainAllMaxMs: 3e4,
    // plan-32 P2: drain-all sweep wall cap — a pathological stash can't churn forever
    drainAllMaxCells: 2e6
    // plan-32 P2: drain-all sweep cell cap
  };
  function schedulePrewarm() {
    const gen = ++prewarmGen;
    firstRender.lastAt = 0;
    firstRender.inflight = 0;
    setTimeout(() => {
      void prewarmViews(gen).catch(() => {
      });
    }, 0);
  }
  async function waitForFirstRender(gen) {
    const t0 = Date.now();
    while (gen === prewarmGen) {
      const busy = firstRender.inflight > 0 || inflightUserRpc > 0;
      const idle = Date.now() - firstRender.lastAt >= PREWARM.renderIdleMs;
      if (firstRender.lastAt > 0 && !busy && idle) return true;
      if (Date.now() - t0 >= PREWARM.renderWaitMaxMs) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }
  async function prewarmViews(gen) {
    if (globalThis.__omPrewarmDisabled) return;
    if (!await waitForFirstRender(gen)) return;
    const sess = hooks.sessionViewOrder?.() ?? null;
    const grp = sess?.groups?.[sess?.focusedGroup] ?? Object.values(sess?.groups ?? {})[0];
    const ordered = [];
    if (grp?.activeTab) ordered.push(grp.activeTab);
    for (const t of grp?.tabs ?? []) if (!ordered.includes(t)) ordered.push(t);
    const listed = (await QUERIES.view_list({}).catch(() => null))?.views ?? [];
    for (const v of listed) if (!ordered.includes(v.id)) ordered.push(v.id);
    const ws = await getWs(false, true);
    let warmed = 0;
    const drainedCubes = /* @__PURE__ */ new Map();
    globalThis.__omPrewarm = { warmed, done: false };
    const activeTabOf = () => {
      const s2 = hooks.sessionViewOrder?.() ?? null;
      const g2 = s2?.groups?.[s2?.focusedGroup] ?? Object.values(s2?.groups ?? {})[0];
      return g2?.activeTab ?? null;
    };
    outer:
      for (let oi = 0; oi < ordered.length; oi++) {
        const vid = ordered[oi];
        if (gen !== prewarmGen || warmed >= PREWARM.totalCells) break;
        const vd = await rpcResult("require_view", { view_id: vid }, null, true).catch(() => null);
        if (!vd?.cube_id) continue;
        if (hydrateDerivedAvail && !drainedCubes.has(vd.cube_id)) {
          for (let polls = 0; gen === prewarmGen && polls < PREWARM.drainMaxPolls; polls++) {
            if (inflightUserRpc > 0 || userTxDepth > 0) {
              await new Promise((r) => setTimeout(r, 60));
              continue;
            }
            const d = await zrpc("hydrate_derived", {}, [vd.cube_id, PREWARM.drainMs], true).catch(() => null);
            if (!d || d.error) {
              hydrateDerivedAvail = false;
              break;
            }
            const res = d.result ?? {};
            if (!(res.pending_cubes ?? []).includes(vd.cube_id)) {
              drainedCubes.set(vd.cube_id, Number(res.cells_done ?? 0));
              break;
            }
          }
        }
        if ((drainedCubes.get(vd.cube_id) ?? 0) > 0) {
          warmed += drainedCubes.get(vd.cube_id) ?? 0;
          globalThis.__omPrewarm.warmed = warmed;
          continue;
        }
        const [rk, ck] = await Promise.all([
          rpcResult("view_row_keys", { view_id: vid }, null, true).catch(() => null),
          rpcResult("view_col_keys", { view_id: vid }, null, true).catch(() => null)
        ]);
        const rows = Array.isArray(rk) ? rk : rk?.keys ?? [];
        const cols = Array.isArray(ck) ? ck : ck?.keys ?? [];
        if (!rows.length || !cols.length) continue;
        const chips = sess?.views?.[vid]?.chips ?? {};
        const baseSel = { ...await pageSelMap(vid, vd.page_dim_ids ?? [], true).catch(() => ({})), ...chips };
        const sv = sess?.views?.[vid];
        const r0 = Math.max(0, Math.min(
          rows.length - 1,
          sv?.selection?.row ?? Math.floor((sv?.scroll?.top ?? 0) / PREWARM.rowH)
        ));
        const rowBudget = Math.max(8, Math.ceil(PREWARM.perViewCells / cols.length));
        const pageDims = vd.page_dim_ids ?? [];
        const take = Math.max(1, Math.ceil(Math.pow(PREWARM.maxPageCombos, 1 / Math.max(1, pageDims.length))));
        const perDim = pageDims.map((d) => {
          const ids = itemsOf((ws.dimensions ?? {})[d] ?? {}).map((it) => it.id);
          return (ids.length ? ids : [baseSel[d] ?? ""]).slice(0, take);
        });
        let combos = [[]];
        for (const ids of perDim) {
          const next = [];
          for (const c of combos)
            for (const id of ids)
              next.push([...c, id]);
          combos = next;
        }
        const cur = pageDims.map((d) => baseSel[d] ?? "");
        const curIdx = combos.findIndex((c) => c.every((v, i2) => v === cur[i2]));
        if (curIdx > 0) combos.unshift(combos.splice(curIdx, 1)[0]);
        for (const combo of combos) {
          const sel = { ...baseSel };
          pageDims.forEach((d, i2) => {
            sel[d] = combo[i2];
          });
          const addrKeys = [];
          for (let r = r0; r < Math.min(rows.length, r0 + rowBudget); r++)
            for (const c of cols)
              addrKeys.push(viewAddrKey(ws, vd, rows[r], c, null, sel));
          if (!addrKeys.length) continue;
          let batch = 16, i = 0;
          while (i < addrKeys.length) {
            if (gen !== prewarmGen || warmed >= PREWARM.totalCells) break outer;
            if (inflightUserRpc > 0) {
              await new Promise((r) => setTimeout(r, 60));
              continue;
            }
            const n = Math.min(batch, addrKeys.length - i);
            const t0 = performance.now();
            const part = await evalCellsOnce(vd.cube_id, addrKeys.slice(i, i + n), null, true).catch(() => null);
            const servedSlice = part ? Math.max(1, Math.min(n, part.nextKeyIndex)) : n;
            const dt = performance.now() - t0;
            i += servedSlice;
            warmed += servedSlice;
            globalThis.__omPrewarm.warmed = warmed;
            batch = Math.max(1, Math.min(512, Math.round(n * (PREWARM.targetMs / Math.max(dt, 1)))));
            await new Promise((r) => setTimeout(r, PREWARM.yieldMs));
          }
        }
        const at = activeTabOf();
        if (at) {
          const k = ordered.indexOf(at, oi + 1);
          if (k > 0) {
            ordered.splice(k, 1);
            ordered.splice(oi + 1, 0, at);
          }
        }
      }
    if (hydrateDerivedAvail && gen === prewarmGen) {
      const t0 = Date.now();
      const sweptCells = /* @__PURE__ */ new Map();
      let swept = 0;
      while (gen === prewarmGen && Date.now() - t0 < PREWARM.drainAllMaxMs && swept < PREWARM.drainAllMaxCells) {
        if (inflightUserRpc > 0 || userTxDepth > 0) {
          await new Promise((r) => setTimeout(r, 60));
          continue;
        }
        const d = await zrpc("hydrate_derived", {}, null, true).catch(() => null);
        const res = d?.result;
        if (!d || d.error || !res || res.error) {
          hydrateDerivedAvail = false;
          break;
        }
        const cur = Number(res.cells_done ?? 0);
        const prev = sweptCells.get(res.cube_id) ?? 0;
        if (typeof res.cube_id === "string" && cur > prev) {
          swept += cur - prev;
          sweptCells.set(res.cube_id, cur);
        }
        if (res.done === true && !(res.pending_cubes ?? []).length) break;
      }
    }
    globalThis.__omPrewarm = { warmed, done: true };
  }
  async function itemNameResolver() {
    const ws = await getWs();
    const names = /* @__PURE__ */ new Map();
    for (const d of Object.values(ws.dimensions ?? {}))
      for (const it of itemsOf(d)) names.set(it.id, it.name);
    return (kid) => names.get(kid) ?? kid;
  }
  function itemsOf(dim) {
    const arr = dim?.items ?? [];
    return arr.map((i) => typeof i === "string" ? { id: i, name: i } : { id: i.id ?? i.name, name: i.name ?? i.id });
  }
  function viewportCellKey(rowKey, colKey) {
    return JSON.stringify(rowKey) + "\uF8FF" + JSON.stringify(colKey);
  }
  const EVENT_TOPICS = {
    run_recalculation: ["event.calculation.finished", "event.cube.changed"],
    save_workspace: ["event.workspace.saved"],
    load_workspace: ["event.workspace.loaded"],
    create_new_workspace: ["event.workspace.created"],
    delete_view: ["event.view.deleted"],
    delete_cube: ["event.cube.deleted"],
    undo: ["event.workspace.changed"],
    redo: ["event.workspace.changed"],
    set_selection: ["event.selection.changed"],
    move_selection: ["event.selection.changed"],
    set_active_view: ["event.active_view.changed"],
    clear_dimension_outline: ["event.dimension.structure_changed"],
    set_dimension_outline: ["event.dimension.structure_changed"],
    set_dimension_item_order: ["event.dimension.structure_changed"],
    create_group: ["event.dimension.structure_changed"],
    delete_group: ["event.dimension.structure_changed"],
    delete_group_node: ["event.dimension.structure_changed"],
    move_nodes: ["event.dimension.structure_changed"],
    move_items_to_group: ["event.dimension.structure_changed"],
    ungroup_items: ["event.dimension.structure_changed"],
    rename_group_node: ["event.dimension.structure_changed"],
    place_item_nodes: ["event.dimension.structure_changed"],
    create_dimension_item: ["event.dimension.structure_changed"],
    create_dimension_items_batch: ["event.dimension.structure_changed"],
    delete_dimension_items: ["event.dimension.structure_changed"],
    create_checkpoint: ["event.workspace.checkpoint_created"],
    restore_checkpoint: ["event.workspace.changed"]
  };
  function domainOf(cid) {
    if (cid.includes("dimension")) return "dimension";
    if (cid.includes("cube") || cid.includes("cell") || cid.includes("rule") || cid.includes("recalc") || cid === "set_range_values") return "cube";
    if (cid.includes("view")) return "view";
    return "workspace";
  }
  const VERB = { create: "created", delete: "deleted", rename: "renamed", set: "changed", update: "changed", undo: "changed", redo: "changed", clear: "changed", run: "changed", move: "changed", attach: "changed", detach: "changed", place: "changed", ensure: "changed", ungroup: "changed", batch: "changed" };
  function verbOf(cid) {
    return VERB[cid.split("_")[0]] ?? "changed";
  }
  function defaultTopics(cid) {
    return [`event.${domainOf(cid)}.${verbOf(cid)}`];
  }
  function eventTopicsFor(cid) {
    return EVENT_TOPICS[cid] ?? defaultTopics(cid);
  }
  const QUERIES = {
    // Live workspace bytes for .omz bundle capture — same payload save_workspace writes.
    async serialize_workspace(p) {
      const snap = await workspaceSnapshot(p?.include_derived !== false);
      return { json: snapshotToJsonString(snap), epoch: snapEpoch(snap), chunk_refs: snap?.chunk_refs };
    },
    // plan-26 S1: slices variant — Uint8Array pieces concatenating to the
    // identical model.json bytes, never materializing the full string
    // (multi-GB models hit V8's string cap). {slices, epoch, chunk_refs} —
    // epoch + chunk_refs let the caller pin a same-epoch
    // serialize_derived_chunks pull (r8-F1 torn-bundle fix).
    async serialize_workspace_slices(p) {
      const snap = await workspaceSnapshot(p?.include_derived !== false);
      const slices = [...snapshotToJsonSlices(snap)].map((s) => Buffer.from(s).toString("base64"));
      return { slices, epoch: snapEpoch(snap), chunk_refs: snap?.chunk_refs };
    },
    // camelCase query ids = the webview api.ts contract names
    // (api.serializeWorkspaceSlices()/workspaceEpoch() call straight through).
    async serializeWorkspaceSlices(p) {
      return QUERIES.serialize_workspace_slices(p);
    },
    // plan-26 S2: dependency_metrics' workspace_epoch → number|null
    // (null on engines predating the field — consumers disable the
    // no-op-save gate). Session tracks no save state; last_saved_epoch
    // lives in the webview.
    async workspace_epoch() {
      return await workspaceEpoch();
    },
    async workspaceEpoch() {
      return await workspaceEpoch();
    },
    // plan-20 P3 + plan-26 r8-F1: derived_values/ chunk capture for the
    // .omz bundle — {cube_id: base64} or absent on old engines /
    // chunkless workspaces. Callers may pin {chunk_refs, epoch} (from
    // serialize_workspace_slices' reply) so the pulls verify against the
    // model member's own snapshot manifest.
    async serialize_derived_chunks(p) {
      const pinned = p?.chunk_refs ? { chunk_refs: p.chunk_refs, epoch: typeof p.epoch === "number" ? p.epoch : null } : void 0;
      const r = await serializeDerivedChunks(pinned).catch((e) => {
        log2(`serialize_derived_chunks: ${e?.message ?? e}`);
        return null;
      });
      return { derived_chunks: r?.derived_chunks, epoch: r?.epoch ?? null };
    },
    // Deleted-identity ledger ferry (error-source MVP): the client packs
    // these bytes as the tombstones.json .omz member. Engines without
    // the RPCs throw → caller drops the member (best-effort persistence).
    async serialize_tombstones() {
      const r = await zrpc("serialize_tombstones", {});
      if (r.error) throw new Error(`serialize_tombstones: ${r.error}`);
      return r.result ?? { tombstones: [] };
    },
    async engine_version() {
      return await rpcResult("version").catch(() => null) ?? null;
    },
    async runtime_version() {
      return typeof TS_RUNTIME_BUILD !== "undefined" ? TS_RUNTIME_BUILD : null;
    },
    async workspace_summary() {
      const ws = await getWs();
      return {
        saved_default_view_id: ws.saved_default_view_id ?? null,
        // plan-25 D4 piece 3: revision-keyed resolution-map cache —
        // the live workspace publication counter rides the workspace
        // dto (zig ws_stream emit; absent → null → client caches
        // always miss).
        eval_workspace_revision: ws.eval_workspace_revision ?? null,
        // plan-26 S2: monotonic save-gate counter rides the dto
        // (zig ws_stream emit; absent → null → gate disabled).
        workspace_epoch: ws.workspace_epoch ?? null,
        dimension_ids: Object.keys(ws.dimensions ?? {}).sort((a, b) => a === "@" ? -1 : b === "@" ? 1 : 0),
        cube_ids: Object.keys(ws.cubes ?? {}),
        view_ids: Object.keys(ws.views ?? {})
      };
    },
    async dimension_list() {
      const ws = await getWs();
      const entries = Object.entries(ws.dimensions ?? {}).sort(([a], [b]) => a === "@" ? -1 : b === "@" ? 1 : 0);
      return { dimensions: entries.map(([id, d]) => ({ id, name: d.name ?? id, items: (d.items ?? []).length, item_list: itemsOf(d) })) };
    },
    async cube_list() {
      const ws = await getWs();
      return { cubes: Object.entries(ws.cubes ?? {}).map(([id, c]) => ({ id, name: c.name ?? id, dimensions: (c.dimension_ids ?? c.dimensions ?? []).length })) };
    },
    async view_list() {
      const ws = await getWs();
      return { views: Object.entries(ws.views ?? {}).map(([id, v]) => ({ id, name: v.name ?? id, cube_id: v.cube_id })) };
    },
    async dimension_detail(p) {
      const ws = await getWs();
      const d = (ws.dimensions ?? {})[p.dim_id];
      if (!d) throw new Error(`dimension ${p.dim_id} not found`);
      const outline = await rpcResult("dimension_outline", { dim_id: p.dim_id }).catch(() => []);
      return { id: p.dim_id, name: d.name ?? p.dim_id, dim_type: d.dim_type ?? d.kind ?? "set", items: itemsOf(d), outline: Array.isArray(outline) ? outline : [] };
    },
    async cube_detail(p) {
      const ws = await getWs();
      const c = (ws.cubes ?? {})[p.cube_id] ?? {};
      return { id: p.cube_id, name: c.name ?? p.cube_id, dimension_ids: c.dimension_ids ?? c.dimensions ?? [] };
    },
    async view_detail(p) {
      const v = await rpcResult("require_view", { view_id: p.view_id }, null, p?.quiet === true);
      return { ...v, layout: { rows: v.row_dim_ids ?? [], cols: v.col_dim_ids ?? [], page: v.page_dim_ids ?? [] } };
    },
    async page_selection(p) {
      const res = await rpcResult("page_selection", { view_id: p.view_id, dim_id: p.dim_id }).catch(() => null);
      let item_id = res?.item_id ?? null;
      if (item_id == null) {
        if (p.dim_id === "@") {
          item_id = "at_value";
        } else {
          const ws = await getWs();
          const its = itemsOf((ws.dimensions ?? {})[p.dim_id] ?? {});
          item_id = its.length ? its[0].id : null;
        }
      }
      return { type: "page_selection", view_id: p.view_id, dim_id: p.dim_id, item_id };
    },
    async view_row_keys(p) {
      if (typeof p?.view_id !== "string") return { keys: [] };
      return { keys: await rpcResult("view_row_keys", { view_id: p.view_id }) ?? [] };
    },
    async view_col_keys(p) {
      if (typeof p?.view_id !== "string") return { keys: [] };
      return { keys: await rpcResult("view_col_keys", { view_id: p.view_id }) ?? [] };
    },
    async view_row_header(p) {
      const keys = await rpcResult("view_row_keys", { view_id: p.view_id }) ?? [];
      const key = keys[p.section] ?? [];
      const ws = await getWs();
      const names = key.map((kid) => {
        for (const d of Object.values(ws.dimensions ?? {})) {
          const it = itemsOf(d).find((i) => i.id === kid);
          if (it) return it.name;
        }
        return kid;
      });
      return { header: names.join(" / ") };
    },
    async view_col_header(p) {
      const h = await rpcResult("view_col_header", { view_id: p.view_id, col_index: p.section });
      return { header: typeof h === "string" ? h : h?.header ?? "" };
    },
    // Batched variants — one keys RPC + client-side name resolution for
    // the whole axis. The per-section forms cost an RPC each and the
    // engine rebuilds the key list per call (O(n²) on wide views).
    async view_row_headers(p) {
      if (typeof p?.view_id !== "string") return { headers: [] };
      const keys = await rpcResult("view_row_keys", { view_id: p.view_id }) ?? [];
      const nameOf = await itemNameResolver();
      return { headers: keys.map((k) => (Array.isArray(k) ? k : []).map(nameOf).join(" / ")) };
    },
    async view_col_headers(p) {
      if (typeof p?.view_id !== "string") return { headers: [] };
      const keys = await rpcResult("view_col_keys", { view_id: p.view_id }) ?? [];
      const nameOf = await itemNameResolver();
      return { headers: keys.map((k) => (Array.isArray(k) ? k : []).map(nameOf).join(" | ")) };
    },
    async cell_range(p) {
      const rows = p.row_keys ?? [], cols = p.col_keys ?? [];
      const quiet = p?.quiet === true;
      const vd = p.view_detail ?? await QUERIES.view_detail(p).catch(() => ({}));
      const ws = await getWs(false, quiet);
      const callerSel = p.page_selections ?? {};
      const missingSel = (vd.page_dim_ids ?? []).filter((d) => callerSel[d] == null);
      const pageSel = { ...missingSel.length ? await pageSelMap(p.view_id, missingSel, quiet) : {}, ...callerSel };
      const addrFor = (() => {
        const cube = (ws.cubes ?? {})[vd.cube_id] ?? {};
        const dimOrder = cube.dimension_ids ?? cube.dimensions ?? [];
        const rowDims = vd.row_dim_ids ?? [], colDims = vd.col_dim_ids ?? [];
        const fns = dimOrder.map((d) => {
          if (d === "@") return (rk, ck, at) => at;
          const ri = rowDims.indexOf(d);
          if (ri >= 0) return (rk) => rk[ri] ?? "";
          const ci = colDims.indexOf(d);
          if (ci >= 0) return (rk, ck) => ck[ci] ?? "";
          const its = pageSel[d] ?? itemsOf((ws.dimensions ?? {})[d] ?? {})[0]?.id ?? "";
          return () => its;
        });
        const baseAt = pageSel["@"] ?? "at_value";
        return (rowKey, colKey, at = baseAt) => fns.map((f) => f(rowKey, colKey, at)).join("|");
      })();
      const addrKeys = [];
      for (let r = 0; r < rows.length; r++)
        for (let c = 0; c < cols.length; c++)
          addrKeys.push(addrFor(rows[r], cols[c]));
      const chanNames = Array.isArray(p.channels) ? p.channels : null;
      const wantRle = p.channels_rle === true && chanNames != null && chanNames.length > 0;
      const chanItems = chanNames ? chanNames.map((ch) => ch.startsWith("at_") ? ch : `at_${ch}`) : null;
      let ev = await evalCellsFilled(vd.cube_id, addrKeys, chanItems, quiet, wantRle);
      let sparseChans = null;
      let engineRle = null;
      let results = ev.cells;
      if (chanItems && ev.enveloped) {
        sparseChans = ev.channels ?? {};
        engineRle = wantRle ? ev.channelsRle ?? null : null;
      } else if (chanItems) {
        const chanKeys = [];
        for (const atItem of chanItems)
          for (let r = 0; r < rows.length; r++)
            for (let c = 0; c < cols.length; c++)
              chanKeys.push(addrFor(rows[r], cols[c], atItem));
        ev = await evalCellsFilled(vd.cube_id, [...addrKeys, ...chanKeys], null, quiet);
        results = ev.cells;
      }
      const nCells = rows.length * cols.length;
      const channels = {};
      const channelsRle = {};
      (chanNames ?? []).forEach((ch, bi) => {
        if (engineRle) {
          const block = engineRle[chanItems[bi]];
          if (block != null) {
            channelsRle[ch] = block;
            return;
          }
        }
        if (sparseChans) {
          const pairs = sparseChans[chanItems[bi]] ?? [];
          if (wantRle) {
            channelsRle[ch] = encodeSparseChannelRuns(pairs, nCells);
            return;
          }
          const map2 = {};
          for (const [i, v] of pairs) {
            if (v !== null && v !== void 0)
              map2[viewportCellKey(rows[Math.floor(i / cols.length)], cols[i % cols.length])] = v;
          }
          channels[ch] = map2;
          return;
        }
        const base = nCells * (1 + bi);
        if (wantRle) {
          channelsRle[ch] = encodeChannelRuns(results, base, nCells);
          return;
        }
        const map = {};
        for (let i = 0; i < nCells; i++) {
          const res = results[base + i];
          const v = res && typeof res === "object" ? res.value ?? null : res;
          if (v !== null && v !== void 0)
            map[viewportCellKey(rows[Math.floor(i / cols.length)], cols[i % cols.length])] = v;
        }
        channels[ch] = map;
      });
      const cubeData = (ws.cubes ?? {})[vd.cube_id]?.data ?? {};
      const storedFlags = addrKeys.map((ak) => cubeData[ak] == null ? null : cubeData[ak]?.hardcoded === true);
      const cells = [];
      for (let r = 0; r < rows.length; r++) {
        for (let c = 0; c < cols.length; c++) {
          const i = r * cols.length + c;
          const stored = storedFlags[i] !== null;
          const res = results[i];
          const value = res && typeof res === "object" ? res.value ?? null : res;
          const empty = value === null || value === void 0;
          const tagged = res != null && typeof res === "object" ? res.source : void 0;
          const ruleCovered = tagged === "rule" || tagged === "cell_rule" || tagged === "override";
          const fallback = stored && storedFlags[i] ? "override" : ruleCovered ? "rule" : empty ? "empty" : stored ? "input" : "rule";
          const source = tagged ?? fallback;
          cells.push({
            view_id: p.view_id,
            cube_id: vd.cube_id ?? "",
            row_key: rows[r],
            col_key: cols[c],
            addr: addrKeys[i].split("|"),
            value: empty ? null : value,
            display_value: empty ? "" : String(value),
            kind: empty ? "empty" : res?._type === "error" ? "error" : typeof value === "number" ? "number" : "text",
            explain: { source, rule_body: res?.rule_expression ?? null, rule_id: res?.rule_id ?? null, error: null, depends: null, error_source: res?.error_source ?? null }
          });
        }
      }
      return {
        view_id: p.view_id,
        cube_id: vd.cube_id ?? "",
        row_start: 0,
        col_start: 0,
        row_end: rows.length,
        col_end: cols.length,
        cells,
        row_keys: rows,
        col_keys: cols,
        ...chanNames ? wantRle ? { channels_rle: channelsRle } : { channels } : {},
        // plan-25 D4 piece 3: revision tag for the cache key.
        eval_workspace_revision: ws.eval_workspace_revision ?? null
      };
    },
    // Webview vocabulary view_rule_coverage → zig rule_coverage (DM4 —
    // cell_range isn't a zig RPC either). Old engines without the RPC
    // throw → the webview falls back to the client-side classifier.
    async view_rule_coverage(p) {
      const res = await rpcResult("rule_coverage", {
        view_id: p.view_id,
        rule_id: p.rule_id,
        row_keys: p.row_keys ?? [],
        col_keys: p.col_keys ?? []
      });
      return { statuses: res?.statuses ?? [] };
    },
    async cell_detail(p) {
      const [rk, ck] = await Promise.all([
        rpcResult("view_row_keys", { view_id: p.view_id }),
        rpcResult("view_col_keys", { view_id: p.view_id })
      ]);
      const r = (rk ?? []).findIndex((k) => JSON.stringify(k) === JSON.stringify(p.row_key));
      const c = (ck ?? []).findIndex((k) => JSON.stringify(k) === JSON.stringify(p.col_key));
      if (r < 0 || c < 0 || typeof p?.view_id !== "string") return { value: null };
      const v = await rpcResult("cell_value_for_view_rc", { view_id: p.view_id, row: r, col: c }).catch(() => null);
      return v ?? { value: null };
    },
    async cell_rule() {
      return { rule: null };
    },
    async diagnostics_calculation_flow(p) {
      return (await zrpc("trace_calculation_flow", p)).result ?? {};
    },
    async diagnostics_circular_references(p) {
      return (await zrpc("trace_circular_references", p)).result ?? {};
    },
    async diagnostics_dependency_metrics() {
      return (await zrpc("dependency_metrics")).result ?? {};
    },
    // Legacy compat route — superseded by calculation_mode_state.
    async diagnostics_dependency_tracking_state() {
      return (await zrpc("get_dep_tracking")).result ?? {};
    },
    async calculation_mode_state() {
      return (await zrpc("get_calculation_mode")).result ?? {};
    },
    async diagnostics_dirty_count() {
      return (await zrpc("dirty_count")).result ?? { count: 0 };
    },
    async diagnostics_engine_backend() {
      return { backend: "zig/wasm", mode: "embedded" };
    },
    async diagnostics_multithread_config() {
      return { enabled: false, threads: 1 };
    },
    async diagnostics_rule_eval_profile() {
      return (await zrpc("rule_eval_profile")).result ?? {};
    },
    async workspace_rules() {
      const ws = await getWs();
      const rules = Object.entries(ws.rules ?? {}).map(([id, r]) => ({
        id,
        cube_id: r.cube_id ?? "",
        expression: r.expression ?? r.body ?? "",
        targets: r.targets ?? [],
        addr_mask: r.addr_mask ?? [],
        is_anchored: !!r.is_anchored
      }));
      return { type: "list", rules, rule_order: ws.rule_order ?? [], cube_ids: Object.keys(ws.cubes ?? {}) };
    },
    async cube_rule_counts(p) {
      return (await zrpc("rule_counts_for_cube", { cube_id: p.cube_id })).result ?? { cell_rules: 0, rules: 0 };
    },
    // Status-pill backing (error-source MVP): roots/cells/unknown counts.
    // Engines without the RPC throw → caller treats null as "unknown".
    async error_count() {
      return (await zrpc("error_count", {})).result ?? null;
    },
    // Explicitness (D3/D11): pending zig RPCs — clean engine error until they land.
    async unresolved_refs() {
      return (await zrpc("unresolved_refs")).result ?? { refs: [] };
    },
    async attach_impact(p) {
      return (await zrpc("attach_impact", { cube_id: p.cube_id, dim_id: p.dim_id })).result ?? { refs: [], counts: {} };
    },
    async undo_state() {
      const [cu, cr, ud, rd] = await Promise.all([
        zrpc("can_undo"),
        zrpc("can_redo"),
        zrpc("get_undo_description"),
        zrpc("get_redo_description")
      ]);
      const b = (v) => v === true || v?.can === true || v?.result === true;
      return { can_undo: b(cu.result), can_redo: b(cr.result), undo_description: ud.result?.description ?? "", redo_description: rd.result?.description ?? "" };
    },
    async selection_stats(p) {
      const zeroed = { total_count: 0, count: 0, counta: 0, sum: 0, avg: 0, min: null, max: null, sampled: false };
      if (!p.view_id || !p.mode) return zeroed;
      try {
        const vd = await QUERIES.view_detail(p).catch(() => ({}));
        const ws = await getWs();
        const sel = { ...await pageSelMap(p.view_id, vd.page_dim_ids ?? []), ...p.page_selections ?? {} };
        const needRows = p.mode === "col" || p.mode === "all";
        const needCols = p.mode === "row" || p.mode === "all";
        const allRows = needRows ? await rpcResult("view_row_keys", { view_id: p.view_id }) ?? [] : [];
        const allCols = needCols ? await rpcResult("view_col_keys", { view_id: p.view_id }) ?? [] : [];
        const pairs = [];
        if (p.mode === "cell" && Array.isArray(p.cell_keys)) pairs.push(...p.cell_keys);
        else if (p.mode === "row" && Array.isArray(p.row_keys)) for (const rk of p.row_keys) for (const ck of allCols) pairs.push([rk, ck]);
        else if (p.mode === "col" && Array.isArray(p.col_keys)) for (const rk of allRows) for (const ck of p.col_keys) pairs.push([rk, ck]);
        else if (p.mode === "all") for (const rk of allRows) for (const ck of allCols) pairs.push([rk, ck]);
        const MAX_PAIRS = 1e5;
        const totalCount = pairs.length;
        const sampled = totalCount > MAX_PAIRS;
        if (sampled) pairs.length = MAX_PAIRS;
        const addrKeys = pairs.map(([rk, ck]) => viewAddrKey(ws, vd, rk, ck, null, sel));
        const results = (await evalCellsFilled(vd.cube_id, addrKeys, null, false).catch(() => null))?.cells ?? [];
        let count = 0, counta = 0, sum = 0, min = null, max = null;
        for (let i = 0; i < pairs.length; i++) {
          const res = results[i];
          const value = res && typeof res === "object" ? res.value ?? null : res;
          if (value === null || value === void 0 || value === "") continue;
          counta++;
          const num = Number(value);
          if (!isNaN(num)) {
            count++;
            sum += num;
            if (min === null || num < min) min = num;
            if (max === null || num > max) max = num;
          }
        }
        return { total_count: totalCount, count, counta, sum, avg: count ? sum / count : 0, min, max, sampled };
      } catch {
        return zeroed;
      }
    },
    async selection_current() {
      return { row: null, col: null, row_key: [], col_key: [] };
    },
    async active_view_current() {
      return { view_id: null };
    },
    async grid_viewport_snapshot(p) {
      const rows = p.row_keys ?? [], cols = p.col_keys ?? [];
      const quiet = p?.quiet === true;
      const wantRle = p.channels_rle === true && Array.isArray(p.channels) && p.channels.length > 0;
      const vd = await QUERIES.view_detail(p).catch(() => ({}));
      const ws = await getWs(false, quiet);
      const callerSel = p.page_selections ?? {};
      const missingSel = (vd.page_dim_ids ?? []).filter((d) => callerSel[d] == null);
      const sel = { ...missingSel.length ? await pageSelMap(p.view_id, missingSel, quiet) : {}, ...callerSel };
      const nCells = rows.length * cols.length;
      const channels = {};
      const channelsRle = {};
      const chans = (p.channels ?? []).map((ch) => ch.startsWith("at_") ? ch : `at_${ch}`);
      if (chans.length >= 2 && nCells > 0) {
        const baseKeys = [];
        for (const r of rows) for (const c of cols)
          baseKeys.push(viewAddrKey(ws, vd, r, c, "at_value", sel));
        const ev = await evalCellsFilled(vd.cube_id, baseKeys, chans, quiet, wantRle);
        if (ev.enveloped && (ev.channels || wantRle && ev.channelsRle)) {
          (p.channels ?? []).forEach((ch, bi) => {
            const rleBlock = wantRle ? ev.channelsRle?.[chans[bi]] : null;
            if (rleBlock != null) {
              channelsRle[ch] = rleBlock;
              return;
            }
            const pairs = ev.channels?.[chans[bi]] ?? [];
            if (wantRle) {
              channelsRle[ch] = encodeSparseChannelRuns(pairs, nCells);
              return;
            }
            const map = {};
            for (const [i, v] of pairs) {
              if (v !== null && v !== void 0)
                map[viewportCellKey(rows[Math.floor(i / cols.length)], cols[i % cols.length])] = v;
            }
            channels[ch] = map;
          });
          return {
            view_id: p.view_id,
            cube_id: vd.cube_id ?? "",
            ...wantRle ? { channels_rle: channelsRle } : { channels },
            item_formats: {},
            group_formats: {},
            user_override_addrs: [],
            eval_workspace_revision: ws.eval_workspace_revision ?? null
          };
        }
      }
      for (const ch of p.channels ?? []) {
        const atItem = ch.startsWith("at_") ? ch : `at_${ch}`;
        const keys = [];
        for (const r of rows) for (const c of cols)
          keys.push(viewAddrKey(ws, vd, r, c, atItem, sel));
        const ev = await evalCellsFilled(vd.cube_id, keys, null, quiet);
        if (wantRle) {
          channelsRle[ch] = encodeChannelRuns(ev.cells, 0, nCells);
          continue;
        }
        const map = {};
        ev.cells.forEach((res, i) => {
          const v = res && typeof res === "object" ? res.value ?? null : res;
          if (v !== null && v !== void 0)
            map[viewportCellKey(rows[Math.floor(i / cols.length)], cols[i % cols.length])] = v;
        });
        channels[ch] = map;
      }
      return {
        view_id: p.view_id,
        cube_id: vd.cube_id ?? "",
        ...wantRle ? { channels_rle: channelsRle } : { channels },
        item_formats: {},
        group_formats: {},
        user_override_addrs: [],
        eval_workspace_revision: ws.eval_workspace_revision ?? null
      };
    },
    async timeline_snapshots() {
      return { snapshots: [] };
    },
    async outline_tree(p) {
      return (await zrpc("dimension_outline", { dim_id: p.dim_id })).result ?? { nodes: [] };
    },
    async dimension_effective_order(p) {
      return (await zrpc("dimension_effective_order", { dim_id: p.dim_id })).result;
    },
    async dimension_deletion_impact(p) {
      return (await zrpc("analyze_dim_deletion", { dim_id: p.dim_id, item_ids: p.item_ids })).result ?? {};
    },
    async dimension_item_deletion_impact(p) {
      return (await zrpc("analyze_item_deletion", { dim_id: p.dim_id, item_ids: p.item_ids })).result ?? {};
    },
    async cube_detach_impact(p) {
      return (await zrpc("analyze_detach", { cube_id: p.cube_id, dim_id: p.dim_id })).result ?? {};
    },
    async rule_detail(p) {
      return (await zrpc("find_rule", { cube_id: p.cube_id, rule_id: p.rule_id })).result ?? { rule: null };
    },
    async rule_target_resolve(p) {
      try {
        return { type: "rule_target_resolve", cube_id: p.cube_id, targets: parseRuleTarget(p.lhs ?? ""), error: null };
      } catch (e) {
        return { type: "rule_target_resolve", cube_id: p.cube_id, targets: null, error: String(e?.message || e) };
      }
    },
    async cell_channel_values(p) {
      const vd = await QUERIES.view_detail(p).catch(() => ({}));
      const ws = await getWs();
      const sel = { ...await pageSelMap(p.view_id, vd.page_dim_ids ?? []), ...p.page_selections ?? {} };
      const chData = {};
      for (const ch of p.channels ?? []) {
        const atItem = ch.startsWith("at_") ? ch : `at_${ch}`;
        const key = viewAddrKey(ws, vd, p.row_key ?? [], p.col_key ?? [], atItem, sel);
        const ev = await evalCellsFilled(vd.cube_id, [key], null, false);
        const res = ev.cells[0];
        const v = res && typeof res === "object" ? res.value ?? null : res;
        chData[ch] = v ?? null;
      }
      return { view_id: p.view_id, cube_id: vd.cube_id ?? "", channels: chData };
    }
  };
  const PASSTHRU = /* @__PURE__ */ new Set([
    "create_dimension",
    "create_dimension_item",
    "create_dimension_items_batch",
    "rename_dimension",
    "rename_dimension_item",
    "delete_dimension",
    "delete_dimension_items",
    "create_cube",
    "rename_cube",
    "delete_cube",
    "set_cell_hardvalue",
    "set_cell_hardvalue_by_addr",
    "clear_cell_hardvalue",
    "batch_set_cell_hardvalues_by_addr",
    "set_rule",
    "update_rule",
    "delete_rule",
    "delete_rule_anchored",
    "set_rule_order",
    "set_rule_anchored",
    "update_cell_rule",
    "apply_rule_batch",
    "undo",
    "redo",
    "set_view_axes",
    "set_view_layout",
    "move_view_dimension",
    "set_view_col_width",
    "set_view_row_header_width",
    "set_page_item_id",
    "set_dimension_item_order",
    "create_group",
    "delete_group",
    "delete_group_node",
    "move_nodes",
    "move_items_to_group",
    "ungroup_items",
    "rename_group_node",
    "place_item_nodes",
    "create_aggregate_item",
    "ensure_group_in_graph",
    "delete_view",
    "rename_view",
    "create_view",
    "create_default_view",
    "create_new_workspace",
    "repair_unresolved_refs"
  ]);
  const RENAME = {
    run_recalculation: "recalculate_all",
    set_dependency_tracking: "set_dep_tracking",
    // legacy compat — superseded by set_calculation_mode
    set_calculation_mode: "set_calculation_mode",
    clear_cache: "clear_caches",
    attach_dimension_to_cube: "attach_dimension",
    detach_dimension_from_cube: "detach_dimension",
    set_range_values: "set_range",
    set_dimension_outline: "dimension_outline",
    set_cell_hardvalues_batch_by_addr: "batch_set_cell_hardvalues_by_addr"
  };
  const ADDR_ARRAY_METHODS = /* @__PURE__ */ new Set(["set_rule_anchored", "set_rule_anchored_by_addr", "delete_rule_anchored", "find_anchored_rule"]);
  const STUB_OK = /* @__PURE__ */ new Set([
    "set_selection",
    "move_selection",
    "set_active_view",
    "set_property",
    "set_engine",
    "set_multithread_recompute",
    "cancel_operation",
    "clear_profiler_snapshot",
    "create_checkpoint",
    "restore_checkpoint",
    "rename_checkpoint",
    "delete_checkpoint"
  ]);
  async function workspaceSnapshot(includeDerived = true) {
    return await rpcResult("get_workspace_snapshot", includeDerived ? void 0 : { include_derived: false });
  }
  function snapEpoch(snap) {
    const e = snap?.workspace_epoch;
    return typeof e === "number" && Number.isFinite(e) ? e : null;
  }
  async function workspaceSnapshotJson(includeDerived = true) {
    return snapshotToJsonString(await workspaceSnapshot(includeDerived));
  }
  async function workspaceSnapshotSlices(includeDerived = true) {
    const snap = await workspaceSnapshot(includeDerived);
    return { slices: [...snapshotToJsonSlices(snap)], epoch: snapEpoch(snap), chunk_refs: snap?.chunk_refs };
  }
  async function workspaceEpoch() {
    const r = await rpcResult("dependency_metrics").catch(() => null);
    return snapEpoch(r);
  }
  function chunksToB64(chunks) {
    const out = {};
    for (const [cube, v] of Object.entries(chunks ?? {})) {
      const u8 = v instanceof Uint8Array ? v : null;
      if (u8 && u8.length) out[cube] = Buffer.from(u8).toString("base64");
    }
    return out;
  }
  async function serializeDerivedChunks(pinned) {
    const pullVerified = async (refs, epoch) => {
      const out = {};
      for (const cube of Object.keys(refs ?? {})) {
        const r = await rpcResult("get_workspace_snapshot", { chunks_filter: [cube], workspace: false }).catch(() => null);
        const c = r?.derived_chunks?.[cube];
        const ref = refs[cube] ?? {};
        const pe = snapEpoch(r);
        const ok = c instanceof Uint8Array && c.length > 0 && (typeof ref.size !== "number" || c.length === ref.size) && (typeof ref.crc32 !== "number" || crc32(c) === ref.crc32 >>> 0) && (epoch == null || pe == null || pe === epoch);
        if (!ok)
          throw new Error(`serialize_derived_chunks: chunk '${cube}' failed chunk_refs verification (size/crc32/epoch) \u2014 concurrent mutation tore the snapshot`);
        out[cube] = Buffer.from(c).toString("base64");
      }
      return out;
    };
    if (pinned?.chunk_refs)
      return { derived_chunks: await pullVerified(pinned.chunk_refs, pinned.epoch ?? null), epoch: pinned.epoch ?? null };
    const snap = await rpcResult("get_workspace_snapshot", { workspace: false });
    if (snap?.derived_chunks) return { derived_chunks: chunksToB64(snap.derived_chunks), epoch: snapEpoch(snap) };
    if (!snap?.chunk_refs) return { epoch: snapEpoch(snap) };
    const first = await pullVerified(snap.chunk_refs, snapEpoch(snap)).catch((e) => e);
    if (!(first instanceof Error))
      return { derived_chunks: Object.keys(first).length ? first : void 0, epoch: snapEpoch(snap) };
    const re = await rpcResult("get_workspace_snapshot", { workspace: false });
    if (re?.derived_chunks) return { derived_chunks: chunksToB64(re.derived_chunks), epoch: snapEpoch(re) };
    if (!re?.chunk_refs) return { epoch: snapEpoch(re) };
    const second = await pullVerified(re.chunk_refs, snapEpoch(re));
    return { derived_chunks: Object.keys(second).length ? second : void 0, epoch: snapEpoch(re) };
  }
  function b64ToChunks(b64map) {
    const out = {};
    for (const [cube, v] of Object.entries(b64map ?? {}))
      if (typeof v === "string" && v) out[cube] = new Uint8Array(Buffer.from(v, "base64"));
    return out;
  }
  async function handleCommand(command_id, params) {
    if (STUB_OK.has(command_id)) return { ok: true };
    if (command_id === "save_workspace") {
      const bytes = new TextEncoder().encode(await workspaceSnapshotJson());
      await hooks.saveWorkspace(params?.path ?? "workspace.json", bytes);
      return { ok: true };
    }
    if (command_id === "load_workspace") {
      prewarmGen++;
      userTxDepth = 0;
      const buf = await hooks.loadWorkspaceBytes(params?.path ?? "");
      let bytes = buf;
      try {
        const obj = JSON.parse(new TextDecoder().decode(buf));
        bytes = encodeBytes(obj);
      } catch {
      }
      const chunks = b64ToChunks(params?.derived_chunks);
      if (Object.keys(chunks).length) {
        try {
          let obj = null;
          try {
            obj = JSON.parse(new TextDecoder().decode(buf));
          } catch {
            obj = decode(buf);
          }
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            obj.derived_chunks = chunks;
            bytes = encodeBytes(obj);
          }
        } catch {
        }
      }
      const r2 = await zrpc("load_workspace_msgpack", {}, [bytes]);
      if (r2.error) throw new Error(`load_workspace: ${r2.error}`);
      wsCache = null;
      wsTicket++;
      wsInflight = null;
      await afterMutation();
      schedulePrewarm();
      return { ok: true };
    }
    if (command_id === "load_tombstones") {
      const tmb = params?.payload?.tombstones ?? params?.tombstones ?? [];
      const r2 = await zrpc("load_tombstones", { tombstones: tmb });
      if (r2.error) throw new Error(`load_tombstones: ${r2.error}`);
      return { ok: true };
    }
    if (command_id === "run_excel_import") {
      throw new Error("run_excel_import: not supported by the embedded engine");
    }
    if (command_id === "clear_dimension_outline") {
      const r2 = await zrpc("dimension_outline", { dim_id: params?.dim_id, outline: [] });
      if (r2.error) throw new Error(typeof r2.error === "string" ? r2.error : JSON.stringify(r2.error));
      await afterMutation();
      return { data: { affected: 1, property: "dimension_outline", dim_id: params?.dim_id }, _events: r2.result?.events };
    }
    if (command_id === "create_new_workspace") {
      prewarmGen++;
      userTxDepth = 0;
    }
    if (command_id.startsWith("tx_")) {
      const r2 = await zrpc(command_id);
      if (r2.error) throw new Error(typeof r2.error === "string" ? r2.error : JSON.stringify(r2.error));
      if (command_id === "tx_begin") userTxDepth = 1;
      else if (command_id === "tx_commit" || command_id === "tx_rollback") {
        userTxDepth = 0;
        await afterMutation();
      }
      return { data: true };
    }
    let method = command_id === "run_recalculation" ? params?.scope === "all" ? "recalculate_all" : "recompute_dirty" : RENAME[command_id] ?? (PASSTHRU.has(command_id) ? command_id : null);
    if (!method) throw new Error(`unsupported command: ${command_id}`);
    const kw = { ...params ?? {} };
    if (method === "recompute_dirty") {
      delete kw.scope;
      kw.trigger = kw.trigger ?? "user";
      kw.return_values = false;
    }
    if (kw.row_dims && !kw.row_dim_ids) {
      kw.row_dim_ids = kw.row_dims;
      delete kw.row_dims;
    }
    if (kw.col_dims && !kw.col_dim_ids) {
      kw.col_dim_ids = kw.col_dims;
      delete kw.col_dims;
    }
    if (kw.page_dims && !kw.page_dim_ids) {
      kw.page_dim_ids = kw.page_dims;
      delete kw.page_dims;
    }
    if (kw.cell_ref && kw.view_id) {
      const ref = kw.cell_ref;
      const vd = await QUERIES.view_detail({ view_id: kw.view_id }).catch(() => ({}));
      if (!vd.cube_id) throw new Error(`${command_id}: view ${kw.view_id} not found`);
      const ws = await getWs();
      const sels = await pageSelMap(kw.view_id, vd.page_dim_ids);
      const channel = ref.channel ? ref.channel.startsWith("at_") ? ref.channel : `at_${ref.channel}` : null;
      const addrKey = viewAddrKey(ws, vd, ref.row_key ?? [], ref.col_key ?? [], channel, sels);
      kw.cube_id = vd.cube_id;
      kw.addr_key = addrKey;
      kw.addr = addrKey.split("|");
      delete kw.cell_ref;
      delete kw.view_id;
    }
    if (command_id === "update_cell_rule" && kw.addr) {
      const found = await rpcResult("find_anchored_rule", { cube_id: kw.cube_id, addr: kw.addr }).catch(() => null);
      const rid = found?.id ?? found?.rule_id ?? found?.rule?.id;
      if (rid) {
        kw.rule_id = rid;
        delete kw.addr;
        delete kw.addr_key;
        delete kw.cube_id;
      } else {
        method = "set_rule_anchored";
        delete kw.addr_key;
      }
    }
    if (Array.isArray(kw.addr) && !ADDR_ARRAY_METHODS.has(method)) {
      kw.addr_key = kw.addr.join("|");
      delete kw.addr;
    }
    if (method === "batch_set_cell_hardvalues_by_addr" && Array.isArray(kw.entries)) {
      kw.entries = kw.entries.map((e) => Array.isArray(e?.addr) ? { addr_key: e.addr.join("|"), value: e.value } : e);
    }
    const r = await zrpc(method, kw);
    if (r.error) throw new Error(typeof r.error === "string" ? r.error : JSON.stringify(r.error));
    if (userTxDepth === 0) await afterMutation();
    const res = r.result;
    const data = res && typeof res === "object" && "data" in res ? res.data : res;
    return { data, _events: res?.events };
  }
  const SEQ_KEYWORDS = /* @__PURE__ */ new Set(["THIS", "PREV", "NEXT", "FIRST", "LAST"]);
  function validateDynamicBound(expr) {
    if (expr.includes(".."))
      throw new Error(`Dynamic bound $<${expr}> must resolve to a single cell; range syntax not allowed in dynamic bounds`);
    if (expr.includes("*") && /[.\[,]\s*\*\s*(?:[,\]]|$)/.test(expr))
      throw new Error(`Dynamic bound $<${expr}> must resolve to a single cell; wildcard not allowed in dynamic bounds`);
  }
  function parseRefSegment(segment) {
    let seg = segment.trim();
    if (!seg) throw new Error("Empty cell ref segment");
    if (seg === "*.*" || seg === "[*.*]") return ["*", "*"];
    const sheetPos = seg.indexOf("::");
    if (sheetPos !== -1) {
      const specials = [".", "$<", ".."].map((m) => seg.indexOf(m)).filter((i) => i !== -1);
      const firstSpecial = specials.length ? Math.min(...specials) : -1;
      if (firstSpecial === -1 || sheetPos < firstSpecial) seg = seg.split("::").slice(1).join("::").trim();
    }
    const rangePos = seg.indexOf(".."), dynPos = seg.indexOf("$<");
    if (dynPos !== -1) {
      const endDyn = seg.indexOf(">", dynPos);
      if (endDyn !== -1) validateDynamicBound(seg.slice(dynPos + 2, endDyn));
    }
    const limit = rangePos !== -1 || dynPos !== -1 ? Math.min(...[rangePos, dynPos].filter((pp) => pp !== -1)) : seg.length;
    const bracketSep = seg.lastIndexOf("[", limit - 1);
    if (bracketSep !== -1 && seg.trimEnd().endsWith("]")) {
      const closePos = seg.lastIndexOf("]");
      const dimName2 = seg.slice(0, bracketSep).trim();
      const itemName2 = seg.slice(bracketSep + 1, closePos).trim();
      if (!dimName2 || !itemName2) throw new Error(`Bad cell ref syntax: [${segment}]`);
      if (!SEQ_KEYWORDS.has(itemName2.toUpperCase()))
        throw new Error(`Invalid bracketed item reference [${segment}]. Brackets after a dimension name are reserved for sequential accessors (${[...SEQ_KEYWORDS].sort().join(", ")}). Use ${dimName2}.${itemName2} for regular item references.`);
      return [dimName2, itemName2];
    }
    let sep = seg.lastIndexOf(".", limit - 1);
    if (sep === -1) sep = seg.lastIndexOf(".");
    if (sep === -1) {
      const dimName2 = seg.trim();
      if (!dimName2) throw new Error(`Bad cell ref syntax: [${segment}]`);
      return [dimName2, ""];
    }
    const dimName = seg.slice(0, sep).trim(), itemName = seg.slice(sep + 1).trim();
    if (!dimName || !itemName) throw new Error(`Bad cell ref syntax: [${segment}]`);
    return [dimName, itemName];
  }
  function parseRuleTarget(lhs) {
    const text = lhs.trim();
    if (!text) throw new Error("Empty rule target");
    if (text.startsWith("@.") && !text.includes(":")) {
      const channel = text.slice(2).trim();
      if (channel) return [["@", channel]];
      throw new Error(`Invalid @ dimension target: ${text}`);
    }
    if (text.includes("::") && text.endsWith("::*")) return [["*", "*"]];
    if (text === "*") return [["*", "*"]];
    if (text.includes(":") && text.includes(".") && !text.startsWith("[")) {
      const parts = text.split(/\s*:\s*/).map((pp) => pp.trim()).filter(Boolean);
      if (parts.length > 1 && parts.every((pp) => pp.includes("[") && pp.includes("]") || pp.includes(".")))
        return parts.map(parseRefSegment);
    }
    if (text.startsWith("[") && text.endsWith("]")) {
      const inner = text.slice(1, -1).trim();
      const segments = inner.split(",").map((s) => s.trim()).filter(Boolean);
      if (!segments.length) throw new Error("Empty rule target list []");
      return segments.map(parseRefSegment);
    }
    return [parseRefSegment(text)];
  }
  function viewAddrKey(ws, vd, rowKey, colKey, channel = null, pageSelections = null) {
    const cube = (ws.cubes ?? {})[vd.cube_id] ?? {};
    const dimOrder = cube.dimension_ids ?? cube.dimensions ?? [];
    const rowDims = vd.row_dim_ids ?? [], colDims = vd.col_dim_ids ?? [];
    const pageItem = (dimId) => {
      if (pageSelections?.[dimId]) return pageSelections[dimId];
      const its = itemsOf((ws.dimensions ?? {})[dimId] ?? {});
      return its.length ? its[0].id : "";
    };
    const atItem = channel ?? pageSelections?.["@"] ?? "at_value";
    return dimOrder.map((d) => {
      if (d === "@") return atItem;
      const ri = rowDims.indexOf(d);
      if (ri >= 0) return rowKey[ri] ?? "";
      const ci = colDims.indexOf(d);
      if (ci >= 0) return colKey[ci] ?? "";
      return pageItem(d);
    }).join("|");
  }
  async function pageSelMap(viewId, pageDimIds, quiet = false) {
    const map = {};
    await Promise.all((pageDimIds ?? []).map(async (d) => {
      const res = await rpcResult("page_selection", { view_id: viewId, dim_id: d }, null, quiet).catch(() => null);
      if (res?.item_id != null) map[d] = res.item_id;
    }));
    return map;
  }
  return {
    zrpc,
    rpcResult,
    serializeWorkspaceSlices: (includeDerived = true) => workspaceSnapshotSlices(includeDerived),
    workspaceEpoch,
    async query(queryId, params) {
      inflightUserRpc++;
      try {
        const q = QUERIES[queryId];
        if (!q) throw new Error(`unsupported query: ${queryId}`);
        return await q(params || {});
      } finally {
        inflightUserRpc--;
      }
    },
    async command(commandId, params) {
      inflightUserRpc++;
      try {
        const r = await handleCommand(commandId, params || {});
        if (!commandId.startsWith("tx_")) {
          hooks.onEvent(`command.${commandId}.succeeded`, { command_id: commandId });
          for (const t of eventTopicsFor(commandId)) hooks.onEvent(t, { command_id: commandId });
        }
        const engineEvents = r?._events;
        if (Array.isArray(engineEvents) && engineEvents.length)
          log2(`engine events[${engineEvents.length}]: ${engineEvents.map((e) => e?.event_id).join(",")}`);
        return "data" in r ? r.data : r;
      } finally {
        inflightUserRpc--;
      }
    }
  };
}

// src/serialize.ts
function createSerializer() {
  let tail = Promise.resolve();
  return function serialize(task) {
    const run = tail.then(task);
    tail = run.catch(() => {
    });
    return run;
  };
}

// src/engineWorker.ts
var log = (...a) => console.error("[engine-worker]", ...a);
async function main() {
  const { wasmPath, stateBytes, scratchBytes } = import_worker_threads.workerData;
  const om = await createOmEngine(
    new Uint8Array(fs.readFileSync(wasmPath)),
    (line) => console.error(`[om_engine] ${line}`),
    // plan-20 P3: live progress pushes — omz_host_push hands the raw
    // msgpack push payload mid-RPC; decode → event push to the host.
    (payload) => {
      if (globalThis.__omQuietRpc) return;
      try {
        const v = decode(payload);
        if (v && typeof v === "object" && v.progress)
          import_worker_threads.parentPort.postMessage({ event: { topic: "event.engine.progress", data: v.progress } });
      } catch {
      }
    }
  );
  om.serverCreate(stateBytes ?? 8 << 20, scratchBytes ?? 2 << 20);
  const session = createEngineSession(om, {
    saveWorkspace: async (p, bytes) => {
      fs.writeFileSync(p, Buffer.from(bytes));
    },
    loadWorkspaceBytes: async (p) => new Uint8Array(fs.readFileSync(p)),
    onEvent: (topic, data) => import_worker_threads.parentPort.postMessage({ event: { topic, data } }),
    // Reply-buffer push frames (native path + wasm end-of-call copy) —
    // same event; consumers render the latest value so dups are fine.
    onProgress: (p) => import_worker_threads.parentPort.postMessage({ event: { topic: "event.engine.progress", data: p } }),
    log
  });
  await session.zrpc("set_recalc_mechanism", { mechanism: "auto" }).catch(() => {
  });
  const serialize = createSerializer();
  const sessionId = `embedded-${Date.now().toString(36)}`;
  import_worker_threads.parentPort.postMessage({ ready: true });
  import_worker_threads.parentPort.on("message", (msg) => {
    const { id, kind } = msg;
    serialize(async () => {
      try {
        switch (kind) {
          case "ping": {
            const r = await session.zrpc("ping");
            import_worker_threads.parentPort.postMessage({ id, ok: !r.error, data: r.result ?? { pong: true } });
            return;
          }
          case "openSession":
            import_worker_threads.parentPort.postMessage({ id, ok: true, data: { session_id: sessionId } });
            return;
          case "query": {
            const data = await session.query(msg.query_id, msg.params || {});
            import_worker_threads.parentPort.postMessage({ id, ok: true, data });
            return;
          }
          case "command": {
            const data = await session.command(msg.command_id, msg.params || {});
            import_worker_threads.parentPort.postMessage({ id, ok: true, data });
            return;
          }
          default:
            import_worker_threads.parentPort.postMessage({ id, ok: false, error: `unknown kind: ${kind}` });
        }
      } catch (e) {
        import_worker_threads.parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
      }
    }).catch(() => {
    });
  });
}
main().catch((e) => {
  import_worker_threads.parentPort.postMessage({ fatal: String(e?.message || e) });
});
