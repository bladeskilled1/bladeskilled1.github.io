import assert from "node:assert/strict";
import { test } from "node:test";
import { convert, toIni } from "../../interpolini-to-subframe/convert.js";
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
    ...DEFAULTS, interpolate: false, interpFps: 480, speed: "medium", algo: 23, outFps: 30, blur: 1.5, gamma: 2,
    weighting: "custom", custom: "1, 2.5, 4", codec: "hevc", cqp: 18 });
});

test("multiples, limits and bad values", () => {
  assert.equal(settings("[interpolation]\nfps: 4x", 120).interpFps, 480);
  assert.deepEqual((({ preInterpolate, preTimes }) => [preInterpolate, preTimes])(settings("[pre-interpolation]\nenabled: yes\nfps: 240", 60)), [true, 4]);
  assert.equal(settings("[pre-interpolation]\nenabled: yes\nfps: 2x\n[interpolation]\nfps: 4x", 60).interpFps, 480);
  const off = settings("[blending]\nenabled: no\n[interpolation]\nfps: 240");
  assert.deepEqual([off.blending, off.interpFps], [false, 240]);
  const high = convert("[blending]\nintensity: 9\ngamma: 8\nfps: 1000\n[output]\nquality: 99");
  assert.deepEqual([high.settings.blur, high.settings.gamma, high.settings.outFps, high.settings.cqp], [4, 8, 480, 20]);
  assert.equal(high.notes.length, 3);
  for (const bad of ["", "hello", '{"blur": 1}']) assert.throws(() => convert(bad));
});

test("ini files survive a round trip, and smoothie's sections are read", () => {
  const all = { ...DEFAULTS, dedup: true, repeats: 80, masking: true, maskMethod: "image" as const, maskLimit: 6,
    maskImage: "data:image/png;base64,AAAA", maskSoft: 4, speed: "fast" as const, tuning: "weak" as const, blockSize: 32 as const, scale: 4 as const, searchOn: "gpu" as const, decodeOn: "gpu" as const, blending: false,
    weighting: "custom" as const, custom: "0, 2.5, 4", gamma: 2.2, timeIn: 0.5, timeOut: 2, grading: true, brightness: 1.1, hue: -20,
    coring: true, height: 2160, codec: "vp9" as const, rateMode: "cbr" as const, bitrate: 62.5, size: 25, keyframe: 1,
    encoder: "prefer-software" as const, container: "mkv" as const, audio: "mix" as const,
    engine: "rife" as const, preTimes: 3, lut: `Warm: 1|2|${"A".repeat(64)}`, ffmpeg: "-preset slow -x265-params aq-mode=3:rd=4" };
  assert.deepEqual(convert(toIni(all)), { settings: all, notes: [] });
  const smoothie = settings("[frame blending]\nfps: 30\nbright blend: yes\nweighting: gaussian;std_dev=1\n[color grading]\nenabled: yes\nhue: 350\n[output]\ncontainer: .MP4");
  assert.deepEqual([smoothie.outFps, smoothie.gamma, smoothie.weighting, smoothie.grading, smoothie.hue], [30, 2.2, "gaussian", true, -10]);
});
