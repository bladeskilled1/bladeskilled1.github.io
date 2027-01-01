import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLut, bake, parseCube, validLut } from "../src/lut.ts";
import { convert, toIni } from "../../interpolini-to-subframe/convert.js";
import { DEFAULTS, interpRate, rifeStage } from "../src/settings.ts";

const cube = (size: number, map: (rgb: number[]) => number[]) => `TITLE "x"\nLUT_3D_SIZE ${size}\n` + Array.from({ length: size ** 3 }, (_, i) =>
  map([i % size, Math.floor(i / size) % size, Math.floor(i / size / size)].map((v) => v / (size - 1))).join(" ")).join("\n");

test("LUTs are read, checked and applied", () => {
  const same = parseCube(cube(65, (rgb) => rgb), "a|b");
  assert.ok(validLut(same) && same.startsWith("ab|33|") && validLut(""));
  for (const bad of ["x", "a|33|AAAA", "a|99|AAAA", 4]) assert.ok(!validLut(bad));
  for (const bad of ["", "LUT_3D_SIZE 4\n0 0 0", "LUT_1D_SIZE 2\n0 0 0\n1 1 1"]) assert.throws(() => parseCube(bad, "x"));
  const frame = Uint8Array.from([60, 120, 180, 200, 100, 100, 100, 100, 120, 130, 125, 140]), original = frame.slice();
  applyLut(frame, 4, 2, bake({ ...DEFAULTS, lut: same }, { matrix: "bt709" }));
  frame.forEach((value, i) => assert.ok(Math.abs(value - original[i]) <= 1, `${i}: ${value} ${original[i]}`));
  const gray = bake({ ...DEFAULTS, lut: parseCube(cube(17, ([r, g, b]) => Array(3).fill(0.2126 * r + 0.7152 * g + 0.0722 * b)), "gray") }, { matrix: "bt709" });
  applyLut(original, 4, 2, gray);
  assert.ok(original.slice(8).every((value) => Math.abs(value - 128) <= 1));
});

test("RIFE stages keep the length and the final rate", () => {
  const clip = { fps: { num: 60000, den: 1001 }, frames: 600 };
  assert.equal(rifeStage(clip, DEFAULTS), null);
  const pre = rifeStage(clip, { ...DEFAULTS, preInterpolate: true, preTimes: 4, masking: true })!;
  assert.deepEqual([pre.clip.fps.num / pre.clip.fps.den, pre.clip.frames, pre.settings.masking], [240000 / 1001, 2400, true]);
  const full = rifeStage(clip, { ...DEFAULTS, engine: "rife", interpFps: 480, timeIn: 0.5, preInterpolate: true })!;
  const rate = interpRate(full.settings, full.clip.fps);
  assert.equal(rate.num / rate.den, 480);
  assert.equal(full.clip.frames, 9609);
});

test("flow blur and LUT opacity survive a config round trip", () => {
  const { settings } = convert(toIni({ ...DEFAULTS, flowBlur: true, flowAmount: 80, flowOrder: "before", lutOpacity: 0.4, lut: parseCube(cube(2, (rgb) => rgb), "x") }));
  assert.deepEqual([settings.flowBlur, settings.flowAmount, settings.flowOrder, settings.lutOpacity], [true, 80, "before", 0.4]);
  const smoothie = convert("[flowblur]\nenabled: yes\nmasking: no\namount: 125\ndo blending: after\n[miscellaneous]\nplay ding: yes\n");
  assert.deepEqual([smoothie.settings.flowBlur, smoothie.settings.flowAmount, smoothie.settings.ding, smoothie.notes], [true, 125, true, []]);
});

test("LUT opacity mixes with the original", () => {
  const lut = parseCube(cube(2, () => [0, 0, 0]), "black"), at = (lutOpacity: number) => bake({ ...DEFAULTS, lut, lutOpacity }, { matrix: "bt709" });
  const middle = (16 * 33 * 33 + 16 * 33 + 20) * 4, [none, half, full] = [0, 0.5, 1].map((opacity) => at(opacity).data[middle]);
  assert.ok(Math.abs(none - 20 / 32) < 0.01 && Math.abs(full - 16 / 255) < 0.01 && Math.abs(half - (none + full) / 2) < 0.01);
});
