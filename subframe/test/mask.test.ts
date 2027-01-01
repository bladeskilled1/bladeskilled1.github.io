import assert from "node:assert/strict";
import { test } from "node:test";
import { repeatLimit, retime } from "../src/dedup.ts";
import { applyImage, applyStill, soften, spread, stillMask } from "../src/mask.ts";

test("still pixels are kept, moving ones are not", () => {
  const width = 8, height = 4, size = 48;
  const a = new Uint8Array(size).fill(100), b = a.map((v, i) => (i % 8 < 4 || i >= 32 ? v : 200));
  const still = stillMask(a, b, width, height, [4.5, 5, 0.3]);
  assert.deepEqual([...still.subarray(0, 8)], [1, 1, 1, 1, 0, 0, 0, 0]);
  const out = new Uint8Array(size).fill(7);
  applyStill(out, a, b, spread(still, width, height), 0.5);
  assert.deepEqual([out[0], out[7], out[32], out[35]], [100, 7, 100, 7]);
});

test("black mask areas hold the source", () => {
  const image = new Uint8Array(32).fill(255);
  for (const i of [0, 1, 8, 9]) image[i] = 0;
  const out = new Uint8Array(48).fill(50);
  applyImage(out, new Uint8Array(48).fill(200), spread(image, 8, 4));
  assert.deepEqual([out[0], out[2], out[32], out[33]], [200, 50, 200, 50]);
  assert.equal(soften(image, 8, 4, 0), image);
});

test("repeats are told apart from motion, and none are found without any", () => {
  const found = repeatLimit([0, 5, 0.01, 6, 0, 7, 0.02, 5], 100);
  assert.equal(found.share, 0.5);
  assert.ok(found.limit > 0.02 && found.limit < 5);
  assert.equal(repeatLimit([4, 5, 6, 7], 100).limit, 0);
});

test("motion is spread over a repeat", async () => {
  const at = (position: number) => retime(position, 10, async (k) => k === 3);
  assert.deepEqual([await at(1.5), await at(2), await at(2.5), await at(3), await at(3.5), await at(4)], [1.5, 3, 3.25, 3.5, 3.75, 4]);
});
