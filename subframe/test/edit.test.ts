import assert from "node:assert/strict";
import { test } from "node:test";
import { detach, edges, locate, moveSounds, placed, remove, reorder, retime, settle, snapTo, split, trim, videoEnd, type Project, type SoundClip } from "../src/edit.ts";
import { ACTIONS, cleanKeys, combo, find, PRESETS, rebind } from "../src/keys.ts";

const file = new File([], "a.wav");
const sound = (id: number, start: number, length: number, more: Partial<SoundClip> = {}): SoundClip =>
  ({ id, kind: "sound", name: "a", source: 1, file, start, skip: 0, length, volume: 1, fadeIn: 0, fadeOut: 0, lane: 0, follow: false, ...more });
const project = (...sounds: SoundClip[]): Project => ({ clips: [{ id: 1001, kind: "video", name: "v", from: 0, to: 10, volume: 1 }], sounds });
const none = new Set<number>();

test("split keeps the total length and source ranges", () => {
  const next = split(project(sound(1, 1, 4, { skip: 2, fadeIn: 1, fadeOut: 1 })), 2, 3, none);
  assert.deepEqual(next.clips.map(({ from, to }) => [from, to]), [[0, 6], [6, 10]]);
  assert.deepEqual(next.sounds.map(({ start, skip, length, fadeIn, fadeOut }) => [start, skip, length, fadeIn, fadeOut]), [[1, 2, 2, 1, 0], [3, 4, 2, 0, 1]]);
  assert.equal(videoEnd(next, 2), 5);
});
test("split only touches the selection when it is under the playhead", () => {
  const next = split(project(sound(1, 0, 8)), 1, 4, new Set([1]));
  assert.equal(next.clips.length, 1);
  assert.equal(next.sounds.length, 2);
});
test("split on an edge changes nothing", () => { const p = project(); assert.equal(split(p, 1, 0, none), p); });
test("trim moves the source start with the edge", () => {
  const next = trim(project(sound(1, 1, 4, { follow: true })), 2, 2, new Set([1]), "start");
  assert.deepEqual([next.sounds[0].start, next.sounds[0].skip, next.sounds[0].length], [2, 2, 3]);
  assert.equal(next.clips[0].from, 0);
});
test("ripple delete pulls later audio back", () => {
  const cut = split(project(sound(1, 6, 2), sound(2, 1, 1)), 1, 4, new Set([1001])), first = new Set([cut.clips[0].id]);
  assert.deepEqual(remove(cut, 1, first, true).sounds.map(({ start }) => start), [2, 1]);
  assert.deepEqual(remove(cut, 1, first, false).sounds.map(({ start }) => start), [6, 1]);
  assert.equal(remove(project(), 1, new Set([1001]), true).clips.length, 1);
});
test("overlapping audio moves to a free lane and empty lanes close", () => {
  assert.deepEqual(settle(project(sound(1, 0, 4), sound(2, 2, 4)), new Set([2])).sounds.map(({ lane }) => lane), [0, 1]);
  assert.deepEqual(settle(project(sound(1, 0, 4), sound(2, 4, 4, { lane: 3 })), none).sounds.map(({ lane }) => lane), [0, 1]);
});
test("moving stops at the start", () => {
  assert.deepEqual(moveSounds(project(sound(1, 1, 1), sound(2, 3, 1)), new Set([1, 2]), -5).sounds.map(({ start }) => start), [0, 2]);
});
test("reorder, locate and edges follow the sequence", () => {
  const cut = split(project(), 1, 4, none), moved = reorder(cut, cut.clips[1].id, 0);
  assert.deepEqual(placed(moved, 1).map(({ start, end }) => [start, end]), [[0, 6], [6, 10]]);
  assert.equal(locate(moved, 1, 7).source, 1);
  assert.deepEqual(edges(moved, 1), [0, 0, 6, 6, 10]);
});
test("detached audio replaces the clip's own and follows speed", () => {
  const { project: next, ids } = detach(project(), 2, new Set([1001]), file);
  assert.equal(next.clips[0].volume, 0);
  assert.equal(next.sounds[0].length, 5);
  assert.ok(ids.has(next.sounds[0].id));
  assert.equal(retime(next, 2).sounds[0].length, 10);
});
test("snapping picks the nearest point in reach", () => {
  assert.ok(Math.abs(snapTo([1.02, 3], [1, 2.99], 0.05) + 0.01) < 1e-9);
  assert.equal(snapTo([1.2], [1], 0.05), 0);
});
test("presets have no key bound twice", () => {
  for (const [name, keys] of Object.entries(PRESETS)) {
    const all = Object.values(keys).flat();
    assert.equal(new Set(all).size, all.length, `${name}: ${all.filter((key, i) => all.indexOf(key) !== i)}`);
    assert.equal(Object.keys(keys).length, Object.keys(ACTIONS).length);
  }
});
test("key combinations and rebinding", () => {
  const press = (key: string, code: string, more = {}) => combo({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...more });
  assert.equal(press("K", "KeyK", { ctrlKey: true }), "Ctrl+K");
  assert.equal(press("{", "BracketLeft", { altKey: true }), "Alt+[");
  assert.equal(press("End", "Numpad1"), "Num1");
  assert.equal(press("Shift", "ShiftLeft", { shiftKey: true }), "");
  const keys = rebind(PRESETS["VEGAS Pro"], "fit", "S");
  assert.equal(find(keys, "S"), "fit");
  assert.deepEqual(keys.split, []);
  assert.deepEqual(cleanKeys({ preset: "Custom", keys }).keys.fit, ["S"]);
  assert.equal(cleanKeys({ preset: "toString" }).preset, "interpolini");
});
