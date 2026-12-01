// Regression: the IncrementalCache handler JSON round-trip must preserve Node
// Buffers (and Maps). Next stores APP_PAGE `rscData` as a Buffer; a plain
// JSON round-trip turned it into {type:"Buffer",data:[…]}, so serving the
// static RSC failed with `pipeTo is not a function` (E180) because
// RenderResult.fromStatic's readable getter only streams real Buffers.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeReviver,
  encodeReplacer,
} from "@brrrd/adapter/incremental-cache-handler";

function roundTrip(value) {
  const text = JSON.stringify({ value }, encodeReplacer);
  return JSON.parse(text, decodeReviver).value;
}

test("Buffer round-trips as a real Buffer (not {type:'Buffer'})", () => {
  const rscData = Buffer.from("RSC payload ÿ\0bytes", "utf8");
  const out = roundTrip({ kind: "APP_PAGE", rscData });
  assert.ok(Buffer.isBuffer(out.rscData), "rscData must survive as a Buffer");
  assert.deepEqual(out.rscData, rscData);
});

test("Map (segmentData) round-trips, including nested Buffers", () => {
  const segmentData = new Map([
    ["/a", Buffer.from([1, 2, 3])],
    ["/b", Buffer.from([4, 5, 6])],
  ]);
  const out = roundTrip({ segmentData });
  assert.ok(out.segmentData instanceof Map);
  assert.ok(Buffer.isBuffer(out.segmentData.get("/a")));
  assert.deepEqual(out.segmentData.get("/b"), Buffer.from([4, 5, 6]));
});

test("plain JSON values are untouched", () => {
  const out = roundTrip({ status: 200, headers: { a: "b" }, postponed: null });
  assert.deepEqual(out, { status: 200, headers: { a: "b" }, postponed: null });
});
