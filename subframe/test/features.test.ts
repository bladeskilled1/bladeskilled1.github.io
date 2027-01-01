import assert from "node:assert/strict";
import { test } from "node:test";
import { shrink } from "../src/i420.ts";
import { applyLut, bake, parseCube, validLut } from "../src/lut.ts";
import { convert, toIni } from "../../interpolini-to-subframe/convert.js";
import { cleanView, DEFAULTS, draft, interpRate, light, outputSize, rifeStage, settingsWeights, thin, VIEW, viewHeight } from "../src/settings.ts";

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

test("previews get smaller, keep the blur and stay usable by the GPU", () => {
  const view = { height: 540, fps: 30, bitrate: 5 }, hd = { width: 1920, height: 1080 }, wide = { width: 3440, height: 1440 };
  assert.deepEqual([viewHeight(DEFAULTS, view, hd), viewHeight({ ...DEFAULTS, height: 360 }, view, hd), viewHeight(DEFAULTS, { ...VIEW, height: 0 }, hd)], [540, 360, 0]);
  const size = outputSize(3440, 1440, viewHeight(DEFAULTS, view, wide));
  assert.ok(size.width % 8 === 0 && size.height > 508);
  const made = draft({ ...DEFAULTS, codec: "hevc", ffmpeg: "-x" }, view, hd), rate = { num: 60, den: 1 };
  assert.deepEqual([made.outFps, made.height, made.codec, made.bitrate, made.ffmpeg], [30, 540, "avc", 5, ""]);
  assert.equal(settingsWeights(made, rate).length, settingsWeights(DEFAULTS, rate).length);
  assert.deepEqual(cleanView({ height: 720, fps: "x", bitrate: -1 }), { ...VIEW, height: 720 });
});

test("whole-number downscaling averages blocks", () => {
  const from = Uint8Array.from({ length: 144 }, (_, i) => (i * 37) % 256);
  for (const by of [2, 3]) for (const step of [1, 2]) {
    const width = 12 / by / step, height = 12 / by, to = new Uint8Array(width * height);
    shrink(from, step - 1, 12, step, to, 0, width, height, by);
    to.forEach((value, i) => {
      let sum = 0;
      for (let y = 0; y < by; y++) for (let x = 0; x < by; x++) sum += from[step - 1 + (Math.floor(i / width) * by + y) * 12 + ((i % width) * by + x) * step];
      assert.ok(Math.abs(value - sum / by / by) <= 0.5);
    });
  }
});

test("playback skips source frames and pixels it can't show", () => {
  const clip = { width: 3840, height: 2160, fps: { num: 240, den: 1 }, frames: 1201 }, at = (height: number, shown: number, level = 0, s = DEFAULTS) => light(s, { ...VIEW, height }, clip, shown, level).height;
  assert.deepEqual([at(-1, 464), at(-1, 700), at(-1, 464, 1), at(-1, 464, 2), at(0, 464), at(720, 464)], [540, 720, 540, 216, 0, 720]);
  const made = thin(clip, DEFAULTS, 60), real = thin(clip, { ...DEFAULTS, interpolate: false }, 60);
  assert.deepEqual([made.step, made.clip.frames, made.clip.fps.num / made.clip.fps.den], [4, 301, 60]);
  assert.equal(settingsWeights(real.settings, real.clip.fps).length, settingsWeights({ ...DEFAULTS, interpolate: false }, clip.fps).length);
  assert.equal(thin(clip, { ...DEFAULTS, timeIn: 0.25 }, 60).step, 1);
  assert.equal(thin(clip, DEFAULTS, 0).step, 1);
});
