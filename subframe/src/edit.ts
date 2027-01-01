export type VideoClip = { id: number; kind: "video"; name: string; from: number; to: number; volume: number };
export type SoundClip = {
  id: number; kind: "sound"; name: string; source: number; file: File; start: number; skip: number; length: number;
  volume: number; fadeIn: number; fadeOut: number; lane: number; follow: boolean;
};
export type Item = VideoClip | SoundClip;
export type Project = { clips: VideoClip[]; sounds: SoundClip[] };
export type Placed = { clip: VideoClip; start: number; end: number };

const EDGE = 1e-6;
let last = 0;
export const newId = () => ++last;

export function placed({ clips }: Project, speed: number): Placed[] {
  let at = 0;
  return clips.map((clip) => ({ clip, start: at, end: (at += (clip.to - clip.from) / speed) }));
}
export const videoEnd = (p: Project, speed: number) => p.clips.reduce((sum, { from, to }) => sum + (to - from) / speed, 0);
export const soundSpeed = (sound: SoundClip, speed: number) => (sound.follow ? speed : 1);

export function locate(p: Project, speed: number, time: number) {
  const all = placed(p, speed), at = all.find(({ end }) => time < end - EDGE) ?? all[all.length - 1];
  return { ...at, source: Math.min(at.clip.to, at.clip.from + Math.max(0, time - at.start) * speed) };
}

const within = (time: number, start: number, end: number) => time > start + EDGE && time < end - EDGE;
function under(p: Project, speed: number, time: number, selected: Set<number>) {
  const ids = [...placed(p, speed).filter(({ start, end }) => within(time, start, end)).map(({ clip }) => clip.id),
    ...p.sounds.filter(({ start, length }) => within(time, start, start + length)).map(({ id }) => id)];
  const chosen = ids.filter((id) => selected.has(id));
  return new Set(chosen.length ? chosen : ids);
}

const cutStart = (sound: SoundClip, by: number, speed: number): SoundClip =>
  ({ ...sound, start: sound.start + by, skip: sound.skip + by * soundSpeed(sound, speed), length: sound.length - by, fadeIn: Math.min(sound.fadeIn, sound.length - by) });
const cutEnd = (sound: SoundClip, length: number): SoundClip => ({ ...sound, length, fadeOut: Math.min(sound.fadeOut, length) });

export function split(p: Project, speed: number, time: number, selected: Set<number>): Project {
  const ids = under(p, speed, time, selected);
  if (!ids.size) return p;
  return {
    clips: placed(p, speed).flatMap(({ clip, start }) => {
      if (!ids.has(clip.id)) return clip;
      const middle = clip.from + (time - start) * speed;
      return [{ ...clip, to: middle }, { ...clip, id: newId(), from: middle }];
    }),
    sounds: p.sounds.flatMap((sound) => {
      if (!ids.has(sound.id)) return sound;
      const by = time - sound.start;
      return [{ ...cutEnd(sound, by), fadeOut: 0 }, { ...cutStart(sound, by, speed), id: newId(), fadeIn: 0 }];
    }),
  };
}

export function trim(p: Project, speed: number, time: number, selected: Set<number>, edge: "start" | "end"): Project {
  const ids = under(p, speed, time, selected);
  if (!ids.size) return p;
  return {
    clips: placed(p, speed).map(({ clip, start }) => {
      const middle = clip.from + (time - start) * speed;
      return !ids.has(clip.id) ? clip : edge === "start" ? { ...clip, from: middle } : { ...clip, to: middle };
    }),
    sounds: p.sounds.map((sound) => !ids.has(sound.id) ? sound
      : edge === "start" ? cutStart(sound, time - sound.start, speed) : cutEnd(sound, time - sound.start)),
  };
}

export function remove(p: Project, speed: number, ids: Set<number>, ripple: boolean): Project {
  const clips = p.clips.filter(({ id }) => !ids.has(id));
  const gaps = ripple ? [...placed(p, speed).filter(({ clip }) => clips.length && ids.has(clip.id)).map(({ start, end }) => ({ start, length: end - start })),
    ...p.sounds.filter(({ id }) => ids.has(id))] : [];
  return {
    clips: clips.length ? clips : p.clips,
    sounds: p.sounds.filter(({ id }) => !ids.has(id)).map((sound) => ({ ...sound,
      start: Math.max(0, sound.start - gaps.reduce((sum, { start, length }) => sum + (start + length <= sound.start + EDGE ? length : 0), 0)) })),
  };
}

export const moveSounds = (p: Project, ids: Set<number>, by: number, lanes = 0): Project => {
  const moving = p.sounds.filter(({ id }) => ids.has(id));
  const shift = Math.max(by, -Math.min(...moving.map(({ start }) => start))), down = Math.max(lanes, -Math.min(...moving.map(({ lane }) => lane)));
  return { ...p, sounds: p.sounds.map((sound) => (ids.has(sound.id) ? { ...sound, start: sound.start + shift, lane: sound.lane + down } : sound)) };
};

export function reorder(p: Project, id: number, index: number): Project {
  const clip = p.clips.find((other) => other.id === id)!, clips = p.clips.filter((other) => other !== clip);
  clips.splice(index, 0, clip);
  return { ...p, clips };
}

export function settle(p: Project, ids: Set<number>): Project {
  const fixed = p.sounds.filter(({ id }) => !ids.has(id)), lanes = new Map<number, number>();
  for (const sound of p.sounds.filter(({ id }) => ids.has(id))) {
    let { lane } = sound;
    while (fixed.some((other) => (lanes.get(other.id) ?? other.lane) === lane && other.start < sound.start + sound.length - EDGE && sound.start < other.start + other.length - EDGE)) lane++;
    lanes.set(sound.id, lane);
    fixed.push(sound);
  }
  const used = [...new Set(p.sounds.map(({ id, lane }) => lanes.get(id) ?? lane))].sort((a, b) => a - b);
  return { ...p, sounds: p.sounds.map((sound) => ({ ...sound, lane: used.indexOf(lanes.get(sound.id) ?? sound.lane) })) };
}

export function detach(p: Project, speed: number, ids: Set<number>, file: File): { project: Project; ids: Set<number> } {
  const sounds = placed(p, speed).filter(({ clip }) => ids.has(clip.id) && clip.volume > 0).map(({ clip, start, end }): SoundClip => ({
    id: newId(), kind: "sound", name: clip.name, source: 0, file, start, skip: clip.from, length: end - start, volume: clip.volume, fadeIn: 0, fadeOut: 0, lane: 0, follow: true }));
  const made = new Set(sounds.map(({ id }) => id));
  return { ids: made, project: settle({ clips: p.clips.map((clip) => (ids.has(clip.id) ? { ...clip, volume: 0 } : clip)), sounds: [...p.sounds, ...sounds] }, made) };
}

export const retime = (p: Project, ratio: number): Project => ({ ...p, sounds: p.sounds.map((sound) => (!sound.follow ? sound : {
  ...sound, start: sound.start * ratio, length: sound.length * ratio, fadeIn: sound.fadeIn * ratio, fadeOut: sound.fadeOut * ratio })) });

export const edges = (p: Project, speed: number, except: Set<number> = new Set()) => [0,
  ...placed(p, speed).filter(({ clip }) => !except.has(clip.id)).flatMap(({ start, end }) => [start, end]),
  ...p.sounds.filter(({ id }) => !except.has(id)).flatMap(({ start, length }) => [start, start + length])];

export function snapTo(times: number[], points: number[], reach: number) {
  let best = 0, distance = reach;
  for (const time of times) for (const point of points) if (Math.abs(point - time) < distance) { distance = Math.abs(point - time); best = point - time; }
  return best;
}
