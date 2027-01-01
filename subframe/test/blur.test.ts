import assert from "node:assert/strict";
import { test } from "node:test";
import { blendWindow, centre, parseCustom, toRational, weights, WEIGHTINGS } from "../src/blur.ts";
import { DEFAULTS, engineOptions, matchingBitrate, outputSize, parseSettings, quantizer, settingsWeights } from "../src/settings.ts";

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("every shape is odd, normalised and non-negative", () => {
  for (const shape of WEIGHTINGS) for (const ratio of [2, 4.004, 8, 15.5, 16, 32]) for (const amount of [0.3, 1, 2.5]) {
    const w = weights(ratio, amount, shape, [1, 2, 5]);
    assert.equal(w.length % 2, 1);
    assert.ok(w.every((v) => v >= 0));
    close(w.reduce((a, b) => a + b, 0), 1);
  }
});

test("shapes lean the way their names say", () => {
  const ends = (shape: (typeof WEIGHTINGS)[number]) => { const w = weights(16, 1, shape, [1, 2, 5]); return [w[0], w[8], w[16]]; };
  const [a0, , a2] = ends("ascending"); assert.ok(a0 < a2);
  const [d0, , d2] = ends("descending"); assert.ok(d0 > d2);
  for (const shape of ["gaussian_sym", "pyramid"] as const) { const [l, m, r] = ends(shape); close(l, r); assert.ok(m > l); }
  const [v0, v1, v2] = ends("vegas"); close(v0 * 2, v1); close(v0, v2);
  const [c0, c1, c2] = ends("custom"); close(c0 * 2, c1); close(c0 * 5, c2);
});

test("no blur is a single frame", () => {
  assert.deepEqual(weights(16, 0, "equal"), [1]);
  assert.deepEqual(weights(1, 1, "gaussian"), [1]);
});

test("windows are centred, and collapse onto the clip's edges without losing weight", () => {
  const rate = { num: 960, den: 1 }, w = weights(16, 1, "equal");
  assert.equal(centre(10, rate, 60), 160);
  const middle = blendWindow(10, rate, 60, w, 1000).map(([k]) => k);
  assert.deepEqual([middle[0], middle.at(-1), middle.length], [152, 168, 17]);
  for (const n of [0, 62]) {
    const edge = blendWindow(n, rate, 60, w, 1000);
    assert.ok(edge.every(([k]) => k >= 0 && k < 1000));
    close(edge.reduce((sum, [, weight]) => sum + weight, 0), 1);
  }
});

test("frame rates become exact fractions", () => {
  assert.deepEqual(toRational(60), { num: 60, den: 1 });
  assert.deepEqual(toRational(23.976), { num: 24000, den: 1001 });
  assert.deepEqual(toRational(59.94), { num: 60000, den: 1001 });
  assert.deepEqual(toRational(12.5), { num: 12500, den: 1000 });
});

test("custom weights are checked", () => {
  assert.deepEqual(parseCustom("1, 2 5"), [1, 2, 5]);
  for (const bad of ["", "a", "-1, 2", "0, 0"]) assert.equal(parseCustom(bad), null);
});

test("settings", () => {
  assert.equal(settingsWeights(DEFAULTS, { num: 60, den: 1 }).length, 17);
  assert.equal(settingsWeights({ ...DEFAULTS, interpolate: false }, { num: 240, den: 1 }).length, 5);
  assert.deepEqual(outputSize(1920, 1080, 720), { width: 1280, height: 720 });
  assert.deepEqual(outputSize(1279, 721, 0), { width: 1278, height: 720 });
  assert.match(engineOptions(DEFAULTS, { num: 960, den: 1 }, false).analyse, /overlap:2/);
});

test("configs survive a round trip, and bad values fall back to defaults", () => {
  const custom = { ...DEFAULTS, blur: 1.5, cqp: 16, codec: "av1" as const };
  assert.deepEqual(parseSettings(JSON.stringify(custom)), custom);
  assert.deepEqual(parseSettings('{"blur":0.5,"cqp":99,"outFps":"60","codec":"x"}'), { ...DEFAULTS, blur: 0.5 });
  for (const bad of ["", "null", "[]", "{}"]) assert.throws(() => parseSettings(bad));
});

test("CQP maps onto each encoder's scale, and onto a bitrate", () => {
  assert.equal(quantizer({ ...DEFAULTS, cqp: 51 }), 51);
  assert.equal(quantizer({ ...DEFAULTS, cqp: 51, codec: "av1" }), 255);
  const rate = (cqp: number) => matchingBitrate({ ...DEFAULTS, cqp }, 1920, 1080);
  close(rate(20), 49766400);
  assert.ok(rate(14) > rate(20) && rate(20) > rate(26));
});

test("the scene cut check counts clean blocks, or clean footage is never interpolated", () => {
  assert.match(engineOptions(DEFAULTS, { num: 960, den: 1 }, true).smooth, /limits:\{zero:0\}/);
});
