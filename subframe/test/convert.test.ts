import assert from "node:assert/strict";
import { test } from "node:test";
import { convert } from "../../interpolini-to-subframe/convert.js";
import { DEFAULTS, parseSettings } from "../src/settings.ts";

const settings = (ini: string, fps?: number) => {
  const result = convert(ini, fps).settings;
  assert.deepEqual(parseSettings(JSON.stringify(result)), result);
  return result;
};

test("interpolini's defaults are Subframe's", () => {
  assert.deepEqual(settings("[blending]\nfps: 60"), DEFAULTS);
});

test("every shared setting is carried over", () => {
  assert.deepEqual(settings(`\uFEFF; comment\r\n[Interpolation]\r\nenabled: no\r\nfps: 480\r\nspeed: medium\r\nalgorithm: 23
[blending]\nfps: 30\nintensity: 1.5\ngamma: 2\nweighting: [1, 2.5, 4]\n[output]\ncodec: hevc\nquality: 18`), {
    ...DEFAULTS, interpolate: false, interpFps: 480, quality: "finest", algo: 23, outFps: 30, blur: 1.5, gamma: 2,
    weighting: "custom", custom: "1, 2.5, 4", codec: "hevc", cqp: 18 });
});

test("multiples, limits and bad values", () => {
  assert.equal(settings("[interpolation]\nfps: 4x", 120).interpFps, 480);
  assert.equal(settings("[pre-interpolation]\nenabled: yes\nfps: 2x\n[interpolation]\nfps: 4x", 60).interpFps, 480);
  const off = settings("[blending]\nenabled: no\n[interpolation]\nfps: 240");
  assert.deepEqual([off.blur, off.outFps], [0, 240]);
  const high = convert("[blending]\nintensity: 9\ngamma: 8\nfps: 1000\n[output]\nquality: 99");
  assert.deepEqual([high.settings.blur, high.settings.gamma, high.settings.outFps, high.settings.cqp], [4, 3, 480, 20]);
  assert.equal(high.notes.length, 5);
  for (const bad of ["", "hello", '{"blur": 1}']) assert.throws(() => convert(bad));
});
