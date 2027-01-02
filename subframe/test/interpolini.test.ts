import assert from "node:assert/strict";
import { test } from "node:test";
import { convert as back, toIni } from "../../interpolini-to-subframe/convert.js";
import { convert, cube } from "../../subframe-to-interpolini/convert.js";
import { parseCube } from "../src/lut.ts";
import { DEFAULTS } from "../src/settings.ts";

const lut = parseCube("LUT_3D_SIZE 2\n" + Array.from({ length: 8 }, (_, i) => `${1 - (i & 1)} ${(i >> 1) & 1} ${i >> 2}`).join("\n"), "Flip");

test("recipes reach interpolini and come back the same", () => {
  const settings = { ...DEFAULTS, dedup: true, repeats: 70, masking: true, maskLimit: 6, preInterpolate: true, preTimes: 3, engine: "rife" as const, interpFps: 480,
    speed: "medium" as const, algo: 23 as const, scale: 1 as const, outFps: 30, blur: 1.5, weighting: "custom" as const, custom: "1, 2.5", gamma: 2.2, grading: true, hue: -20,
    codec: "hevc" as const, rateMode: "size" as const, size: 25, container: "mkv" as const, audio: "mix" as const, height: 2160, ffmpeg: "-preset slow", encoder: "prefer-software" as const };
  for (const text of [toIni(settings), JSON.stringify(settings)]) {
    const { ini, files } = convert(text);
    assert.deepEqual(back(ini).settings, settings);
    assert.equal(files.length, 0);
  }
});

test("what interpolini lacks is explained, and pictures and LUTs become files", () => {
  const { ini, notes, files } = convert(toIni({ ...DEFAULTS, flowBlur: true, codec: "vp9", rateMode: "cbr", timeIn: 0.5, height: 720, audio: "none",
    masking: true, maskMethod: "image", maskImage: "data:image/png;base64,AAAA", lut, lutOpacity: 0.5, grading: true }));
  assert.deepEqual(files.map(({ name }) => name), ["subframe-mask.png", "Flip.cube"]);
  assert.match(ini, /^image: subframe-mask$/m);
  assert.match(ini, /^lut: Flip.cube$/m);
  for (const word of ["flow blur", "vp9", "bitrate", "0.5x", "720", "none"]) assert.ok(notes.some((note) => note.includes(word)), word);
  assert.equal(parseCube(cube(lut), "Flip"), lut);
  assert.equal(cube(lut, 0.5).split("\n")[1], "0.5 0 0");
  const quarter = convert(toIni({ ...DEFAULTS, scale: 4, searchOn: "gpu" }));
  assert.match(quarter.ini, /^half size: yes$/m);
  assert.ok(quarter.notes.some((note) => note.includes("quarter")));
  assert.ok(quarter.notes.some((note) => note.includes("GPU")));
  assert.match(convert('{"half":false,"algo":2}').ini, /^half size: no$/m);
  for (const bad of ["", "hello", "{}", "{"]) assert.throws(() => convert(bad));
});
