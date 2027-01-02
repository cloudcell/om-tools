/** `.omz` bundle — a zip containing `model.json` + `session.omsession.json` (+ a
 *  `manifest.json` naming the roles), so a complete shareable workspace is a single
 *  file. Pure TS, no imports: runs in the webview (browser), the extension host
 *  (node ≥18) and node test scripts — CompressionStream/DecompressionStream and
 *  Blob/Response streams exist in all three.
 *
 *  Codec scope is deliberately minimal: members are method 0 (stored) or 8
 *  (deflate-raw) — everything else throws. Writing uses deflate when
 *  CompressionStream exists, stored otherwise. */

export const BUNDLE_SCHEMA = "om.bundle/1";
/** Session descriptors are small UI state; a giant member is not a session. */
export const MAX_SESSION_TEXT_BYTES = 8 * 1024 * 1024;
export const BUNDLE_EXT = ".omz";
export const BUNDLE_MODEL_MEMBER = "model.json";
export const BUNDLE_SESSION_MEMBER = "session.omsession.json";
export const BUNDLE_MANIFEST_MEMBER = "manifest.json";
export const BUNDLE_VIEWPREFS_MEMBER = "viewprefs.json";
export const BUNDLE_TOMBSTONES_MEMBER = "tombstones.json";
// plan-20: warm-load payload — one msgpack chunk per cube (om-engine
// derived_chunk format). Old readers ignore unknown members.
export const BUNDLE_DERIVED_PREFIX = "derived_values/";

export function isZip(u8: Uint8Array): boolean {
  return u8.length > 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
}

// ── CRC32 ──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
/** Running crc32 — `crc32Acc(0xffffffff, …)` per slice, finalize with
 *  `acc ^ 0xffffffff`. The streaming writer needs it: a member's crc is only
 *  known after its last byte passes through. */
function crc32Acc(c: number, u8: Uint8Array): number {
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return c;
}
function crc32(u8: Uint8Array): number {
  return (crc32Acc(0xffffffff, u8) ^ 0xffffffff) >>> 0;
}

async function pump(u8: Uint8Array, ts: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const stream = new Blob([u8 as BlobPart]).stream().pipeThrough(ts as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const inflateRaw = (u8: Uint8Array) => pump(u8, new DecompressionStream("deflate-raw"));
const deflateRaw = (u8: Uint8Array) => pump(u8, new CompressionStream("deflate-raw"));
const hasDeflate = () => typeof CompressionStream === "function" && typeof DecompressionStream === "function";

/** Byte slices → byte slices through CompressionStream("deflate-raw"). No
 *  mid-stream flush — output bytes are identical to `deflateRaw(concat(src))`
 *  (the parity requirement that lets streamed and monolithic bundles carry
 *  the same compressed member data). */
async function* deflateSlices(src: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const ts = new CompressionStream("deflate-raw");
  const writer = ts.writable.getWriter();
  const reader = ts.readable.getReader();
  const feed = (async () => {
    try {
      for await (const c of src) await writer.write(c as BufferSource);
      await writer.close();
    } catch (e) {
      try { await writer.abort(e); } catch { /* reader reports it */ }
      throw e;
    }
  })();
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      if (r.value && r.value.length) yield r.value;
    }
  } finally {
    // Propagate a source-side failure (generator throw) to the consumer.
    await feed;
  }
}

/** Uniform consumption for members that arrive either materialized
 *  (Iterable — a one-element array) or streamed (AsyncIterable). */
async function* asAsync(it: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  if (Symbol.asyncIterator in (it as AsyncIterable<Uint8Array>)) {
    for await (const c of it as AsyncIterable<Uint8Array>) yield c;
  } else {
    for (const c of it as Iterable<Uint8Array>) yield c;
  }
}

// ── read ──
interface CentralEntry { name: string; method: number; csize: number; usize: number; lho: number }

// Import-boundary caps (a-08-0d D.3.3): a hostile .omz must not be able to
// declare or inflate beyond these. Bundles carry 3 members; 64 is generous.
// Member/total sized ~8x above the measured 32 MB per-cube derived chunk at
// 4M cells (plan-20 P0) — a zip-bomb guard, not a model-size limit.
export const ZIP_MAX_ENTRIES = 64;
export const ZIP_MAX_MEMBER_BYTES = 256 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

export async function unzip(u8: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (!isZip(u8)) throw new Error("not a zip file");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // End Of Central Directory — scan the last 64KiB for PK\x05\x06.
  let eocd = -1;
  const scanFrom = Math.max(0, u8.length - 0xffff - 22);
  for (let i = u8.length - 22; i >= scanFrom; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: end-of-central-directory not found");
  const count = dv.getUint16(eocd + 10, true);
  if (count > ZIP_MAX_ENTRIES) throw new Error(`zip: too many entries (${count} > ${ZIP_MAX_ENTRIES})`);
  let off = dv.getUint32(eocd + 16, true);
  const td = new TextDecoder();
  const entries: CentralEntry[] = [];
  let totalUsize = 0;
  for (let i = 0; i < count; i++) {
    if (off + 46 > u8.length || dv.getUint32(off, true) !== 0x02014b50) throw new Error("zip: bad central directory");
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const usize = dv.getUint32(off + 24, true);
    const namelen = dv.getUint16(off + 28, true);
    const extralen = dv.getUint16(off + 30, true);
    const commentlen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    if (usize > ZIP_MAX_MEMBER_BYTES) throw new Error(`zip: member too large (${usize} bytes)`);
    totalUsize += usize;
    if (totalUsize > ZIP_MAX_TOTAL_BYTES) throw new Error(`zip: archive too large (${totalUsize} bytes uncompressed)`);
    entries.push({ name: td.decode(u8.subarray(off + 46, off + 46 + namelen)), method, csize, usize, lho });
    off += 46 + namelen + extralen + commentlen;
  }
  const out = new Map<string, Uint8Array>();
  for (const e of entries) {
    if (e.lho + 30 > u8.length || dv.getUint32(e.lho, true) !== 0x04034b50) throw new Error(`zip: bad local header for ${e.name}`);
    const namelen = dv.getUint16(e.lho + 26, true);
    const extralen = dv.getUint16(e.lho + 28, true);
    const dataEnd = e.lho + 30 + namelen + extralen + e.csize;
    if (dataEnd > u8.length) throw new Error(`zip: truncated member data for ${e.name}`);
    const data = u8.subarray(e.lho + 30 + namelen + extralen, dataEnd);
    let bytes: Uint8Array;
    if (e.method === 0) bytes = data.slice();
    else if (e.method === 8) bytes = await inflateRaw(data);
    else throw new Error(`zip: unsupported compression method ${e.method} for ${e.name}`);
    if (bytes.length !== e.usize) throw new Error(`zip: size mismatch for ${e.name} (${bytes.length} != ${e.usize})`);
    out.set(e.name, bytes);
  }
  return out;
}

// ── write ──
export async function makeZip(entries: [string, Uint8Array][]): Promise<Uint8Array> {
  // Write-side enforcement mirrors unzip's parse bounds — a bundle that
  // would fail its own reader must fail loudly here instead of
  // persisting an unopenable file.
  let totalRaw = 0;
  for (const [name, raw] of entries) {
    if (raw.length > ZIP_MAX_MEMBER_BYTES) throw new Error(`zip: member too large (${name}: ${raw.length} bytes)`);
    totalRaw += raw.length;
    if (totalRaw > ZIP_MAX_TOTAL_BYTES) throw new Error(`zip: archive too large (${totalRaw} bytes uncompressed)`);
  }
  if (entries.length > ZIP_MAX_ENTRIES) throw new Error(`zip: too many entries (${entries.length} > ${ZIP_MAX_ENTRIES})`);
  const te = new TextEncoder();
  const method = hasDeflate() ? 8 : 0;
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const put = (u8: Uint8Array) => { parts.push(u8); offset += u8.length; };
  const le16 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
  const le32 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
  for (const [name, raw] of entries) {
    const nameBytes = te.encode(name);
    if (nameBytes.length > 0xffff) throw new Error(`zip: member name too long: ${name}`);
    const data = method === 8 ? await deflateRaw(raw) : raw;
    const crc = crc32(raw);
    const localOff = offset;
    put(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));       // local header sig
    put(le16(20));                                       // version needed
    put(le16(0x0800));                                   // flags: UTF-8 names
    put(le16(method));
    put(le16(0)); put(le16(0));                          // mod time/date
    put(le32(crc)); put(le32(data.length)); put(le32(raw.length));
    put(le16(nameBytes.length)); put(le16(0));           // name, extra len
    put(nameBytes); put(data);
    central.push(
      new Uint8Array([0x50, 0x4b, 0x01, 0x02]),          // central sig
      le16(20), le16(20),                                // version made by / needed
      le16(0x0800), le16(method), le16(0), le16(0),
      le32(crc), le32(data.length), le32(raw.length),
      le16(nameBytes.length), le16(0), le16(0), le16(0), le16(0),
      le32(0), le32(localOff), nameBytes,
    );
  }
  const cdOff = offset;
  let cdLen = 0;
  for (const c of central) { parts.push(c); offset += c.length; cdLen += c.length; }
  parts.push(
    new Uint8Array([0x50, 0x4b, 0x05, 0x06]),            // EOCD sig
    le16(0), le16(0), le16(entries.length), le16(entries.length),
    le32(cdLen), le32(cdOff), le16(0),
  );
  offset += 22;
  const out = new Uint8Array(offset);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

/** Streaming variant of `makeZip` — members arrive as byte-slice iterables
 *  and the archive is yielded out piecewise, so neither the model member nor
 *  the whole zip ever materializes in one buffer (plan-26 S1: the monolithic
 *  path triple-materializes a multi-GB model).
 *
 *  Because a member's crc + sizes are known only after its last slice, local
 *  headers carry bit-3 ("data descriptor follows", flag 0x0808) and a
 *  `PK\x07\x08` descriptor after the member data; the central directory —
 *  still fully in memory — holds the real values, so `unzip` (which reads
 *  csize/usize from central) needs no changes. Member set, order, names,
 *  methods and compressed bytes are identical to `makeZip`'s for the same
 *  input (parity-pinned by tools/omzstream-check.ts).
 *
 *  Bound enforcement mirrors makeZip but lands where the data is: the
 *  per-member and archive totals trip mid-stream and abort the write — the
 *  chunked-write host then discards its temp file, so an over-cap member can
 *  never leave a partial archive behind. */
export async function* makeZipStream(members: [string, Iterable<Uint8Array> | AsyncIterable<Uint8Array>][]): AsyncGenerator<Uint8Array> {
  if (members.length > ZIP_MAX_ENTRIES) throw new Error(`zip: too many entries (${members.length} > ${ZIP_MAX_ENTRIES})`);
  const te = new TextEncoder();
  const method = hasDeflate() ? 8 : 0;
  const central: Uint8Array[] = [];
  let offset = 0;
  let totalRaw = 0;
  const le16 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
  const le32 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
  for (const [name, src] of members) {
    const nameBytes = te.encode(name);
    if (nameBytes.length > 0xffff) throw new Error(`zip: member name too long: ${name}`);
    const localOff = offset;
    const head: Uint8Array[] = [
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),            // local header sig
      le16(20),                                            // version needed
      le16(0x0808),                                        // flags: UTF-8 names + bit-3 data descriptor
      le16(method),
      le16(0), le16(0),                                    // mod time/date
      le32(0), le32(0), le32(0),                           // crc/csize/usize — in the descriptor after the data
      le16(nameBytes.length), le16(0),                     // name, extra len
      nameBytes,
    ];
    for (const h of head) { yield h; offset += h.length; }
    let crc = 0xffffffff;
    let csize = 0, usize = 0;
    // crc + uncompressed size accumulate over RAW slices (counted here so the
    // compressor's chunking can't skew them); csize counts emitted bytes.
    const counted = (async function* () {
      for await (const c of asAsync(src)) {
        crc = crc32Acc(crc, c);
        usize += c.length;
        totalRaw += c.length;
        if (usize > ZIP_MAX_MEMBER_BYTES) throw new Error(`zip: member too large (${name}: >${ZIP_MAX_MEMBER_BYTES} bytes)`);
        if (totalRaw > ZIP_MAX_TOTAL_BYTES) throw new Error(`zip: archive too large (>${ZIP_MAX_TOTAL_BYTES} bytes uncompressed)`);
        yield c;
      }
    })();
    const data = method === 8 ? deflateSlices(counted) : counted;
    for await (const piece of data) { csize += piece.length; offset += piece.length; yield piece; }
    crc = (crc ^ 0xffffffff) >>> 0;
    // Data descriptor: signature + crc + csize + usize.
    const desc: Uint8Array[] = [
      new Uint8Array([0x50, 0x4b, 0x07, 0x08]),
      le32(crc), le32(csize), le32(usize),
    ];
    for (const d of desc) { yield d; offset += d.length; }
    central.push(
      new Uint8Array([0x50, 0x4b, 0x01, 0x02]),            // central sig
      le16(20), le16(20),                                  // version made by / needed
      le16(0x0808), le16(method), le16(0), le16(0),
      le32(crc), le32(csize), le32(usize),
      le16(nameBytes.length), le16(0), le16(0), le16(0), le16(0),
      le32(0), le32(localOff), nameBytes,
    );
  }
  const cdOff = offset;
  let cdLen = 0;
  for (const c of central) { yield c; offset += c.length; cdLen += c.length; }
  const eocd: Uint8Array[] = [
    new Uint8Array([0x50, 0x4b, 0x05, 0x06]),              // EOCD sig
    le16(0), le16(0), le16(members.length), le16(members.length),
    le32(cdLen), le32(cdOff), le16(0),
  ];
  for (const t of eocd) yield t;
}

// ── bundle ──
export interface BundleContents {
  manifest: { schema?: string; model?: string; session?: string; viewprefs?: string; tombstones?: string } | null;
  modelBytes: Uint8Array | null;
  sessionText: string | null;
  viewprefsText: string | null;
  tombstonesText: string | null;
  /** Derived-value chunks, keyed by cube id (derived_values/<cube>.bin). */
  derivedChunks: Record<string, Uint8Array>;
  members: string[];
}

/** Extract the model + session members of an .omz. Member names come from the
 *  manifest when present, else by convention: model = `model.json` (or the first
 *  .json that isn't the session/manifest), session = `*.omsession.json`
 *  (or `session.json`). Tolerant like the rest of the session layer. */
export async function readBundle(u8: Uint8Array): Promise<BundleContents> {
  const files = await unzip(u8);
  const td = new TextDecoder();
  let manifest: BundleContents["manifest"] = null;
  const mBytes = files.get(BUNDLE_MANIFEST_MEMBER);
  if (mBytes) { try { manifest = JSON.parse(td.decode(mBytes)); } catch {} }
  const pickModel = () => {
    const name = manifest?.model;
    if (name && files.has(name)) return files.get(name)!;
    if (files.has(BUNDLE_MODEL_MEMBER)) return files.get(BUNDLE_MODEL_MEMBER)!;
    for (const [n, b] of files) if (/\.json$/i.test(n) && n !== BUNDLE_MANIFEST_MEMBER && !/\.omsession\.json$/i.test(n)) return b;
    return null;
  };
  const pickSession = () => {
    const name = manifest?.session;
    const b = (name && files.get(name)) ?? files.get(BUNDLE_SESSION_MEMBER)
      ?? [...files.entries()].find(([n]) => /\.omsession\.json$/i.test(n))?.[1];
    return b && b.length <= MAX_SESSION_TEXT_BYTES ? td.decode(b) : null;
  };
  const pickViewPrefs = () => {
    const name = manifest?.viewprefs;
    const b = (name && files.get(name)) ?? files.get(BUNDLE_VIEWPREFS_MEMBER);
    return b && b.length <= MAX_SESSION_TEXT_BYTES ? td.decode(b) : null;
  };
  // Deleted-identity ledger (error-source tracking) — engine data, not
  // session state: small JSON, same size bound as viewprefs.
  const pickTombstones = () => {
    const name = manifest?.tombstones;
    const b = (name && files.get(name)) ?? files.get(BUNDLE_TOMBSTONES_MEMBER);
    return b && b.length <= MAX_SESSION_TEXT_BYTES ? td.decode(b) : null;
  };
  // plan-20: derived_values/<cube>.bin members — the warm-load payload.
  const derivedChunks: Record<string, Uint8Array> = {};
  for (const [n, b] of files)
    if (n.startsWith(BUNDLE_DERIVED_PREFIX) && n.endsWith(".bin") && b.length)
      derivedChunks[n.slice(BUNDLE_DERIVED_PREFIX.length, -4)] = b;
  return { manifest, modelBytes: pickModel(), sessionText: pickSession(), viewprefsText: pickViewPrefs(), tombstonesText: pickTombstones(), derivedChunks, members: [...files.keys()] };
}

/** Shared bundle member planning — manifest contents and the sorted
 *  derived-chunk admit list, computed identically for `makeBundle` and
 *  `makeBundleStream` so both produce the same member set and order.
 *
 *  `modelByteLength` feeds only the derived-chunk admission bound: for a
 *  streamed model whose length isn't known upfront pass 0 — the cap is a
 *  zip-bomb guard, not an integrity check (the streamed save's model member
 *  is bounded separately as it flows). */
function bundleMemberPlan(modelByteLength: number, sessionJson: string, viewprefsJson?: string | null, tombstonesJson?: string | null, derivedChunks?: Record<string, Uint8Array> | null) {
  const te = new TextEncoder();
  const manifestObj: Record<string, any> = { schema: BUNDLE_SCHEMA, model: BUNDLE_MODEL_MEMBER, session: BUNDLE_SESSION_MEMBER };
  if (viewprefsJson) manifestObj.viewprefs = BUNDLE_VIEWPREFS_MEMBER;
  if (tombstonesJson) manifestObj.tombstones = BUNDLE_TOMBSTONES_MEMBER;
  // Derived chunks are a disposable cache: a member over the zip bound
  // is dropped (the cube just cold-paths on next load) — never a save
  // failure and never an unreadable bundle. Same for the archive-total
  // bound: accept chunks until hard members + accepted chunks approach
  // the cap.
  const hardBytes = modelByteLength + te.encode(sessionJson).length
    + (viewprefsJson ? te.encode(viewprefsJson).length : 0)
    + (tombstonesJson ? te.encode(tombstonesJson).length : 0)
    + 256; // manifest headroom
  let chunkBytes = 0;
  const cubes = Object.keys(derivedChunks ?? {})
    .filter((c) => {
      const b = derivedChunks![c];
      if (!b?.length) return false;
      if (b.length > ZIP_MAX_MEMBER_BYTES) return false;
      if (hardBytes + chunkBytes + b.length > ZIP_MAX_TOTAL_BYTES) return false;
      chunkBytes += b.length;
      return true;
    })
    .sort();
  if (cubes.length) manifestObj.derived_values = cubes.map((c) => `${BUNDLE_DERIVED_PREFIX}${c}.bin`);
  return { manifestBytes: te.encode(JSON.stringify(manifestObj)), cubes };
}

/** Wrap model bytes + a session descriptor into a single .omz. The session's
 *  `model` field should be `{bundle: "model.json"}` — the caller sets it. */
export async function makeBundle(modelBytes: Uint8Array, sessionJson: string, viewprefsJson?: string | null, tombstonesJson?: string | null, derivedChunks?: Record<string, Uint8Array> | null): Promise<Uint8Array> {
  const te = new TextEncoder();
  const { manifestBytes, cubes } = bundleMemberPlan(modelBytes.length, sessionJson, viewprefsJson, tombstonesJson, derivedChunks);
  const members: [string, Uint8Array][] = [
    [BUNDLE_MANIFEST_MEMBER, manifestBytes],
    [BUNDLE_MODEL_MEMBER, modelBytes],
    [BUNDLE_SESSION_MEMBER, te.encode(sessionJson)],
  ];
  if (viewprefsJson) members.push([BUNDLE_VIEWPREFS_MEMBER, te.encode(viewprefsJson)]);
  if (tombstonesJson) members.push([BUNDLE_TOMBSTONES_MEMBER, te.encode(tombstonesJson)]);
  for (const c of cubes) members.push([`${BUNDLE_DERIVED_PREFIX}${c}.bin`, derivedChunks![c]]);
  return makeZip(members);
}

/** Streamed `makeBundle`: same member set and order, but the model member
 *  arrives as slices (the worker-side encode's output) and the archive is
 *  yielded piecewise — multi-GB bundles never materialize in one buffer.
 *  Archive bytes differ structurally (bit-3 data descriptors); member names,
 *  order, and contents are identical — unzip(stream) == unzip(monolith),
 *  parity-pinned by tools/omzstream-check.ts.
 *
 *  `modelSlices` as an Array also reports its total length upfront (for the
 *  derived-chunk admission bound); a bare generator counts as 0 there — see
 *  bundleMemberPlan. */
export async function* makeBundleStream(modelSlices: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, sessionJson: string, viewprefsJson?: string | null, tombstonesJson?: string | null, derivedChunks?: Record<string, Uint8Array> | null): AsyncGenerator<Uint8Array> {
  const te = new TextEncoder();
  const modelLen = Array.isArray(modelSlices)
    ? (modelSlices as Uint8Array[]).reduce((n, s) => n + s.length, 0)
    : 0;
  const { manifestBytes, cubes } = bundleMemberPlan(modelLen, sessionJson, viewprefsJson, tombstonesJson, derivedChunks);
  const members: [string, Iterable<Uint8Array> | AsyncIterable<Uint8Array>][] = [
    [BUNDLE_MANIFEST_MEMBER, [manifestBytes]],
    [BUNDLE_MODEL_MEMBER, modelSlices],
    [BUNDLE_SESSION_MEMBER, [te.encode(sessionJson)]],
  ];
  if (viewprefsJson) members.push([BUNDLE_VIEWPREFS_MEMBER, [te.encode(viewprefsJson)]]);
  if (tombstonesJson) members.push([BUNDLE_TOMBSTONES_MEMBER, [te.encode(tombstonesJson)]]);
  for (const c of cubes) members.push([`${BUNDLE_DERIVED_PREFIX}${c}.bin`, [derivedChunks![c]]]);
  yield* makeZipStream(members);
}
