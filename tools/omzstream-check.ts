/* .omz streaming-writer parity test (plan-26 S1 / r7-F2 / r11-F2).
 * Pure-layer coverage — runs under node with no DOM:
 *   - makeBundleStream unzips to the SAME member set/order/bytes as
 *     makeBundle for the same inputs (member-identical parity; the archive
 *     bytes differ structurally: bit-3 data descriptors).
 *   - Deflate parity mechanics: identical archive bytes across arbitrary
 *     slice partitionings of the model member (no mid-stream flush).
 *   - Data-descriptor structure: bit-3 flag, deferred crc/sizes, PK\x07\x08.
 *   - readBundle round-trip on a streamed archive.
 * Synthetic fixtures only — no client model data (repo rule).
 * Run: esbuild --bundle --platform=node + node (npm run test:omzstream).
 */
import {
  makeBundle, makeBundleStream, unzip, readBundle,
  BUNDLE_MODEL_MEMBER, BUNDLE_MANIFEST_MEMBER, BUNDLE_SESSION_MEMBER,
  BUNDLE_VIEWPREFS_MEMBER, BUNDLE_TOMBSTONES_MEMBER, BUNDLE_DERIVED_PREFIX,
} from "../shared/omz";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => { if (cond) { pass++; console.log("ok", name); } else { fail++; console.log("FAIL", name); } };
const te = new TextEncoder();

async function collect(it: AsyncGenerator<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of it) { parts.push(c); n += c.length; }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

async function main() {
  // Synthetic workspace-shaped fixture — no real model data.
  const modelText = JSON.stringify({ schema_version: 17, workspace: { id: "w-check", cubes: [{ id: "c1" }] } }, null, 2).repeat(64);
  const modelBytes = te.encode(modelText); // ~tens of KB — slices below cut it unevenly
  const sessionJson = JSON.stringify({ schema: "om.session/1", model: { bundle: "model.json" }, groups: {} }, null, 2);
  const vpJson = JSON.stringify({ schema: "om.viewprefs/1", views: { v1: { presentation: "outline", levelIndent: { "1": 2 } } } });
  const tmbJson = JSON.stringify({ tombstones: [{ id: "t1", kind: "item" }] });
  const derived = {
    cubeB: new Uint8Array(2048).fill(0x5a),
    cubeA: new Uint8Array([9, 8, 7, 6, 5]),
  };

  const mono = await makeBundle(modelBytes, sessionJson, vpJson, tmbJson, derived);

  // Uneven slicing: 1B, 7B, 64KiB-ish, tail — exercises multi-slice crc/deflate.
  const slices: Uint8Array[] = [];
  let i = 0;
  for (const step of [1, 7, 64 * 1024, 3]) {
    slices.push(modelBytes.subarray(i, Math.min(i + step, modelBytes.length)));
    i = Math.min(i + step, modelBytes.length);
  }
  if (i < modelBytes.length) slices.push(modelBytes.subarray(i));

  const streamed = await collect(makeBundleStream(slices, sessionJson, vpJson, tmbJson, derived));
  const streamedWhole = await collect(makeBundleStream([modelBytes], sessionJson, vpJson, tmbJson, derived));

  // 1) Member parity vs the monolithic writer.
  const mMono = await unzip(mono);
  const mStream = await unzip(streamed);
  ok([...mMono.keys()].join("|") === [...mStream.keys()].join("|"), "member set + order identical to makeBundle");
  ok([...mMono.keys()][0] === BUNDLE_MANIFEST_MEMBER && [...mMono.keys()][1] === BUNDLE_MODEL_MEMBER && [...mMono.keys()][2] === BUNDLE_SESSION_MEMBER, "manifest/model/session lead the archive");
  let allEq = true;
  for (const [k, v] of mMono) if (!eq(v, mStream.get(k)!)) allEq = false;
  ok(allEq, "every member byte-identical after inflate (post-decompress parity)");
  ok(eq(mMono.get(BUNDLE_VIEWPREFS_MEMBER)!, mStream.get(BUNDLE_VIEWPREFS_MEMBER)!)
    && eq(mMono.get(BUNDLE_TOMBSTONES_MEMBER)!, mStream.get(BUNDLE_TOMBSTONES_MEMBER)!)
    && eq(mMono.get(`${BUNDLE_DERIVED_PREFIX}cubeA.bin`)!, mStream.get(`${BUNDLE_DERIVED_PREFIX}cubeA.bin`)!), "optional members present and identical");

  // 2) Deflate parity mechanics: slice partitioning must not change bytes.
  ok(eq(streamed, streamedWhole), "archive bytes identical across model slice partitionings (no mid-flush)");

  // 3) Data-descriptor structure.
  const dv = new DataView(streamed.buffer, streamed.byteOffset, streamed.byteLength);
  ok(dv.getUint32(0, true) === 0x04034b50, "local header signature");
  ok((dv.getUint16(6, true) & 0x08) !== 0, "local header bit-3 (data descriptor) flag set");
  ok(dv.getUint32(14, true) === 0 && dv.getUint32(18, true) === 0 && dv.getUint32(22, true) === 0, "local header defers crc/csize/usize");
  let descAt = -1;
  for (let j = 30; j < Math.min(streamed.length, 4096); j++) {
    if (dv.getUint32(j, true) === 0x08074b50) { descAt = j; break; }
  }
  ok(descAt > 0, "PK\\x07\\x08 data descriptor follows member data");

  // 4) readBundle round-trip on the streamed archive.
  const b = await readBundle(streamed);
  ok(!!b.modelBytes && eq(b.modelBytes, modelBytes), "readBundle: model member round-trips");
  ok(b.sessionText === sessionJson, "readBundle: session member round-trips");
  ok(b.viewprefsText === vpJson, "readBundle: viewprefs round-trips");
  ok(b.tombstonesText === tmbJson, "readBundle: tombstones round-trips");
  ok(eq(b.derivedChunks.cubeA, derived.cubeA) && eq(b.derivedChunks.cubeB, derived.cubeB), "readBundle: derived chunks round-trip");
  ok(b.manifest?.schema === "om.bundle/1", "readBundle: manifest schema");

  // 5) Async-iterable (generator) model source → identical archive bytes.
  const genSlices = async function* () { for (const s of slices) yield s; };
  const streamedGen = await collect(makeBundleStream(genSlices(), sessionJson, vpJson, tmbJson, derived));
  ok(eq(streamedGen, streamedWhole), "async-generator model source produces identical archive");

  // 6) Minimal bundle (no viewprefs/tombstones/derived) member parity.
  const monoMin = await makeBundle(modelBytes, sessionJson);
  const streamMin = await collect(makeBundleStream([modelBytes], sessionJson));
  const minMono = await unzip(monoMin);
  const minStream = await unzip(streamMin);
  ok([...minMono.keys()].join("|") === [...minStream.keys()].join("|"), "minimal bundle member parity");
  ok(eq(minStream.get(BUNDLE_MODEL_MEMBER)!, modelBytes), "minimal bundle model bytes");

  // 7) Streamed central dir reports real sizes — unzip already validated
  // usize; check a central entry's flag/csize consistency too.
  const eocd = streamed.length - 22;
  const cdOff = dv.getUint32(eocd + 16, true);
  ok(dv.getUint32(cdOff, true) === 0x02014b50, "central directory present after streamed members");
  ok((dv.getUint16(cdOff + 8, true) & 0x08) !== 0, "central entry carries bit-3 flag");
  ok(dv.getUint32(cdOff + 16, true) !== 0, "central entry carries real crc");

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
void main();
