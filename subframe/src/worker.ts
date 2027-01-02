import {
  BufferTarget, canEncodeVideo, getEncodableVideoCodecs, MkvOutputFormat, MovOutputFormat, Mp4OutputFormat, Output, Quality, StreamTarget,
  VideoSample, VideoSampleSource,
} from "mediabunny";
import { addAudio, after, openSound, type Sound, type Span } from "./audio.ts";
import { difference, repeatLimit } from "./dedup.ts";
import { Blurrer, Engine, Motion, flows, motionOptions, searchesOnGpu, usesGpu, type Clip } from "./engine.ts";
import { encoderArgs, FFMPEG_CODECS, FfmpegEncoder, splitArgs } from "./ffmpeg.ts";
import type { Colour } from "./i420.ts";
import { maskFor } from "./mask.ts";
import { FrameReader, isDirect, openSource, type Source } from "./media.ts";
import { PairEncoder } from "./pair.ts";
import { RifeReader } from "./rifereader.ts";
import { DEFAULTS, encodedSize, matchingBitrate, outputSize, quantizer, rifeStage, speedOf, thin, type Codec, type Settings } from "./settings.ts";
import { Rife } from "./rife.ts";
import type { Rational } from "./blur.ts";

export type ClipInfo = {
  width: number; height: number; fps: Rational; variable: boolean; frames: number; duration: number; audio: boolean;
};
export type Request =
  | { type: "init"; base: string; forceCpu: boolean }
  | { type: "open"; file: File }
  | { type: "preview"; settings: Settings; time: number }
  | { type: "render"; settings: Settings; spans: Span[]; merge: boolean; sounds: Sound[] }
  | { type: "play"; id: number; settings: Settings; cuts: Span[]; time: number; blur: boolean; rate: number; needed: number }
  | { type: "tick"; id: number; time: number; used: number }
  | { type: "stop" }
  | { type: "cancel" };
export type Reply =
  | { type: "ready"; gpu: boolean }
  | { type: "opened"; info: ClipInfo }
  | { type: "codecs"; codecs: Codec[]; slow: Codec[] }
  | { type: "preview"; source: VideoFrame; blurred: VideoFrame; ms: number; warning?: string }
  | { type: "progress"; done: number; total: number; fps: number; frame?: VideoFrame }
  | { type: "done"; files: Blob[]; seconds: number; warning?: string }
  | { type: "frame"; id: number; time: number; source: VideoFrame; blurred: VideoFrame | null }
  | { type: "repeats"; share: number }
  | { type: "cancelled" }
  | { type: "error"; during: Request["type"]; message: string };

const reply = (message: Reply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

let engine: Engine;
let source: Source | null = null;
let cancelled = false;
/** Motion of recently previewed frames, kept while only the blend settings change. */
let previewed: { key: string; original: { k: number; data: Uint8Array } | null; motion: Motion; frames: Map<number, Uint8Array>; colour: Colour;
  live: { reader: FrameReader; next: number } | null } | null = null;
const BACK = 12, SKIP = 48;

const clipOf = (source: Source, settings: Settings): Clip =>
  ({ ...outputSize(source.width, source.height, settings.height), fps: source.fps, frames: source.frames });

const toFrame = (data: BufferSource, clip: Clip, colorSpace: Colour) =>
  new VideoFrame(data, { format: "I420", codedWidth: clip.width, codedHeight: clip.height, timestamp: 0, colorSpace });

async function dedupLimit(source: Source, { width, height, frames }: Clip, settings: Settings) {
  if (!settings.dedup || !settings.repeats) return 0;
  if (!source.differences.has(height)) {
    const spots = frames <= 300 ? [[0, frames]] : [1, 3, 5].map((n) => Math.floor((frames * n) / 6) - 50).map((from) => [from, from + 100]);
    const values = await Promise.all(spots.map(async ([from, to]) => {
      const reader = new FrameReader(source, width, height, from, to - 1), found: number[] = [];
      try {
        for (let k = from + 1; k < to; k++) {
          found.push(difference(await reader.load(k - 1), await reader.load(k), width, height));
          reader.forgetBefore(k);
        }
      } finally { await reader.close(); }
      return found;
    }));
    source.differences.set(height, values.flat());
  }
  const { limit, share } = repeatLimit(source.differences.get(height)!, settings.repeats);
  reply({ type: "repeats", share });
  return limit;
}

async function prepare(source: Source, settings: Settings) {
  const base = clipOf(source, settings), { width, height } = base;
  let stage = rifeStage(base, settings), warning = "";
  if (stage && !(engine.device && Rife.canRun(width, height))) {
    settings = { ...settings, engine: "svp", preInterpolate: false };
    stage = null;
    warning = "RIFE needs WebGPU and a width that's a multiple of 8, so SVP was used.";
  }
  const limit = await dedupLimit(source, base, settings);
  if (settings.flowBlur && !flows(engine, base, settings) && settings.flowAmount > 0) warning += `${warning && " "}Flow blur needs WebGPU and a width that's a multiple of 8, so it was left out.`;
  if (!stage) {
    engine.dropRife();
    return { clip: base, settings, limit, warning, key: "",
      read: (from: number, to?: number, direct = false) => new FrameReader(direct ? { ...source, sink: source.fast! } : source, width, height, from, to, searchesOnGpu(engine, base, settings) ? 1 : settings.scale) };
  }
  const { clip } = stage, rife = await engine.rifeFor(width, height), mask = await maskFor(settings, width, height);
  const { masking, maskMethod, maskLimit, maskEdge, maskTolerance, maskImage, maskSoft } = settings;
  return {
    ...stage, limit: 0, warning, key: JSON.stringify([clip.fps, limit, masking, maskMethod, maskLimit, maskEdge, maskTolerance, maskImage, maskSoft]),
    read: (from: number, to = clip.frames - 1) => {
      const [first, last] = RifeReader.range(base, clip, from, to, limit);
      return new RifeReader(new FrameReader(source, width, height, first, last), rife, base, clip, mask, limit);
    },
  };
}

function dropPreview() {
  previewed?.motion.free();
  previewed?.live?.reader.close().catch(() => {});
  previewed = null;
}

async function open(file: File) {
  const opened = await openSource(file);
  dropPreview();
  source?.input.dispose();
  source = opened;
  const { width, height, fps, variable, frames, audio } = opened;
  reply({ type: "opened", info: {
    width, height, fps, variable, frames, audio: audio !== null, duration: (frames * fps.den) / fps.num } });
  getEncodableVideoCodecs(["avc", "hevc", "av1", "vp9"], outputSize(width, height, 0)).catch(() => []).then((found) => {
    if (source === opened) reply({ type: "codecs", codecs: found as Codec[], slow: FFMPEG_CODECS.filter((codec) => !(found as Codec[]).includes(codec)) });
  });
}

async function warm() {
  if (!engine.device) return;
  const clip: Clip = { width: 128, height: 128, fps: { num: 60, den: 1 }, frames: 8 }, frame = new Uint8Array(24576).fill(128);
  const motion = new Motion(engine, 128, 128, 8, motionOptions(engine, clip, DEFAULTS));
  try {
    const blurrer = await Blurrer.create(engine, clip, DEFAULTS, motion);
    try { await (await blurrer.render(3, async () => frame)).pixels; } finally { blurrer.free(); }
  } finally { motion.free(); }
}

function adopt(from: number, { width, height }: Clip) {
  const live = previewed?.live;
  if (!live || live.reader.width !== width || live.reader.height !== height || live.next <= from) return null;
  for (let k = from; k < live.next; k++) if (!previewed!.frames.has(k)) return null;
  for (let k = from; k < live.next; k++) live.reader.keep(k, previewed!.frames.get(k)!);
  previewed!.live = null;
  return live.reader;
}

async function preview(wanted: Settings, time: number) {
  if (!source) return;
  const started = performance.now();
  const { clip, settings, limit, read, warning, key: stage } = await prepare(source, wanted);
  const options = motionOptions(engine, clip, settings);
  const kept = Math.max(24, Math.floor(8e7 / (clip.width * clip.height)));
  const key = [clip.width, clip.height, options.supers, options.analyse, options.shrunk.length, options.onGpu, stage].join("|");
  if (previewed && (previewed.key !== key || (!engine.device && previewed.frames.size > kept))) dropPreview();
  previewed ??= { key, original: null, motion: new Motion(engine, clip.width, clip.height, clip.frames, options), frames: new Map(), colour: {}, live: null };
  const { motion, frames } = previewed;

  const blurrer = await Blurrer.create(engine, clip, settings, motion, limit), cache = previewed;
  blurrer.colour = () => cache.colour;
  let reader: FrameReader | RifeReader | null = null;
  try {
    const n = Math.min(blurrer.outputFrames - 1, Math.max(0, Math.floor(time * settings.outFps + 1e-6)));
    const base = clipOf(source, settings);
    const still = Math.min(base.frames - 1, Math.floor(((n / settings.outFps) * speedOf(settings) * base.fps.num) / base.fps.den + 1e-6));
    let [first, last] = blurrer.sources(n);
    if (!stage) {
      first = Math.min(first, still);
      last = Math.max(last, still);
    } else if (cache.original?.k !== still) {
      const single = new FrameReader(source, clip.width, clip.height, still, still);
      try { cache.original = { k: still, data: await single.load(still) }; } finally { await single.close(); }
    }
    for (let k = first; k <= last; k++) {
      if (frames.has(k)) continue;
      if (!stage) {
        if (!cache.live || k < cache.live.next || k > cache.live.next + SKIP) {
          await cache.live?.reader.close();
          const from = Math.max(0, k - BACK);
          cache.live = { reader: read(from) as FrameReader, next: from };
        }
        const { live } = cache;
        for (; live.next <= k; live.next++) frames.set(live.next, await live.reader.load(live.next));
        live.reader.forgetBefore(live.next);
        cache.colour = live.reader.colour;
        continue;
      }
      reader ??= read(k, last);
      frames.set(k, await reader.load(k));
    }
    if (reader) cache.colour = reader.colour;
    const { pixels } = await blurrer.render(n, async (k) => frames.get(k)!);
    const blurred = toFrame(await pixels, clip, cache.colour);
    const original = toFrame((stage ? cache.original!.data : frames.get(still)!) as BufferSource, clip, cache.colour);
    reply({ type: "preview", source: original, blurred, ms: performance.now() - started, warning: warning || undefined }, [original, blurred]);
    for (const k of [...frames.keys()].sort((a, b) => Math.abs(b - first) - Math.abs(a - first)).slice(0, Math.max(0, frames.size - kept))) frames.delete(k);
    motion.keepOnly(frames);
  } finally {
    await reader?.close();
    blurrer.free();
  }
}

/** Writes to the browser's private disk storage, so a long render does not have to fit in memory. */
async function createTarget(type: string): Promise<{ target: StreamTarget | BufferTarget; file: () => Promise<Blob> }> {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name, handle] of (root as any).entries() as AsyncIterable<[string, FileSystemFileHandle]>) {
      // other tabs may still be using theirs
      if (!name.startsWith("render-") || Date.now() - (await handle.getFile()).lastModified < 864e5) continue;
      await root.removeEntry(name).catch(() => {});
    }
    const handle = await root.getFileHandle(`render-${crypto.randomUUID()}.mp4`, { create: true });
    return { target: new StreamTarget(await handle.createWritable()), file: () => handle.getFile() };
  } catch {
    const target = new BufferTarget();
    return { target, file: async () => new Blob([target.buffer!], { type }) };
  }
}

let pairing = true;

type Sounds = Parameters<typeof addAudio>[5];

function inFrames(source: Source, settings: Settings, spans: Span[]): Span[] {
  const fps = settings.outFps, length = (source.frames * source.fps.den) / source.fps.num / speedOf(settings), last = Math.max(1, Math.round(length * fps));
  return spans.map(({ from, to, volume }) => {
    const first = Math.min(last - 1, Math.max(0, Math.round(from * fps)));
    return { from: first, to: Math.min(last, Math.max(first + 1, Math.round(to * fps))), volume };
  });
}

async function render({ settings, spans, merge, sounds }: Extract<Request, { type: "render" }>) {
  if (!source) return;
  cancelled = false;
  dropPreview();
  const began = performance.now(), media = new Map<File, Awaited<ReturnType<typeof openSound>>>(), opened: Sounds = [];
  try {
    for (const sound of sounds) {
      const from = media.get(sound.file) ?? await openSound(sound.file);
      media.set(sound.file, from);
      opened.push({ ...sound, track: from.track, skip: sound.skip + (sound.follow ? source.start : 0) });
    }
    const cuts = inFrames(source, settings, spans);
    const total = cuts.reduce((sum, { from, to }) => sum + to - from, 0), warnings = new Set<string>(), files: Blob[] = [];
    let before = 0;
    for (const group of merge ? [cuts] : cuts.map((cut) => [cut])) {
      const file = await renderFile(settings, group, after([], opened, 1, before / settings.outFps).sounds, warnings, (done, frame) => {
        const all = before + done;
        reply({ type: "progress", done: all, total, fps: (all / (performance.now() - began)) * 1000, frame }, frame ? [frame] : []);
      });
      if (!file) return reply({ type: "cancelled" });
      files.push(file);
      before += group.reduce((sum, { from, to }) => sum + to - from, 0);
    }
    reply({ type: "done", files, seconds: (performance.now() - began) / 1000, warning: [...warnings].join(" ") || undefined });
  } finally {
    for (const { input } of media.values()) input.dispose();
  }
}

async function renderFile(wanted: Settings, cuts: Span[], sounds: Sounds, warnings: Set<string>,
  progress: (done: number, frame?: VideoFrame) => void): Promise<Blob | null> {
  const { video: _, ...track } = source!, fps = wanted.outFps, { clip, settings, limit, read, warning, key: stage } = await prepare(source!, wanted);
  if (warning) warnings.add(warning);
  const motion = new Motion(engine, clip.width, clip.height, clip.frames, motionOptions(engine, clip, settings));
  const blurrer = await Blurrer.create(engine, clip, settings, motion, limit);
  const total = cuts.reduce((sum, { from, to }) => sum + to - from, 0), seconds = total / fps;
  const direct = settings.decodeOn === "gpu" && !limit && blurrer.take !== null && (searchesOnGpu(engine, clip, settings) || !(settings.interpolate || flows(engine, clip, settings)))
    && !stage && await isDirect(source!, clip.width, clip.height);

  const format = { mp4: new Mp4OutputFormat(), mov: new MovOutputFormat(), mkv: new MkvOutputFormat() }[settings.container];
  const { target, file } = await createTarget(format.mimeType);
  const output = new Output({ format, target });
  const { width, height } = encodedSize(track.width, track.height, settings.height);
  const hardwareAcceleration = settings.encoder, { codec } = settings;
  const sounding = sounds.length > 0 || (settings.audio !== "none" && track.audio !== null);
  const fixed = Math.round(settings.rateMode === "size" ? Math.max(1e5, (settings.size * 7.8e6) / seconds - (sounding ? 192e3 : 0)) : settings.bitrate * 1e6);
  const slow = settings.ffmpeg.trim() !== "" || !(await getEncodableVideoCodecs([codec], { width, height })).length;
  let quality = new Quality({ bitrate: fixed, bitrateMode: settings.rateMode === "cbr" ? "constant" : "variable" });
  let paired = false;
  if (engine.device && !usesGpu(engine, clip, settings)) warnings.add("Masking ran on the CPU because the width isn't a multiple of 8.");
  if (slow && !FFMPEG_CODECS.includes(codec)) throw new Error("FFmpeg has no AV1 encoder here. Clear the FFmpeg options or pick another codec.");
  if (settings.rateMode === "cq" && !slow) {
    const cqp = new Quality({ quantizer: quantizer(settings) });
    const exact = !navigator.userAgent.includes("Firefox")
      && await canEncodeVideo(codec, { width, height, quality: cqp, hardwareAcceleration });
    const bitrate = matchingBitrate(settings, width, height);
    quality = exact ? cqp : new Quality({ bitrate, bitrateMode: "variable" });
    paired = pairing && exact && engine.device !== null && seconds > settings.keyframe;
    if (!exact) warnings.add(`This browser can't use CQ with this codec, so it aimed for a similar ${Math.round(bitrate / 1e5) / 10} Mbps.`);
  }
  const resized = height > clip.height;
  const encoding = {
    codec, quality, keyFrameInterval: settings.keyframe, hardwareAcceleration,
    ...(resized && { transform: { width, height, fit: "fill" as const } }),
  };
  const memory = ((navigator as { deviceMemory?: number }).deviceMemory ?? 4) * 8e7;
  const options = slow ? encoderArgs(settings, fixed, resized ? [width, height] : null) : [], group = Math.max(1, Math.round(settings.keyframe * fps));
  const held = group * clip.width * clip.height * 1.5, lanes = navigator.hardwareConcurrency >= 12 && held < memory ? 3 : 2;
  const split = slow && total > group * 1.25 && held < memory * 2 ? splitArgs(codec, options, settings.ffmpeg, group) : null;
  const ffmpeg = slow ? new FfmpegEncoder(codec, options, clip.width, clip.height, fps, split && { args: split, group, lanes }) : null;
  const pair = paired ? new PairEncoder(encoding, settings.keyframe, Math.max(8, Math.floor(memory / (clip.width * clip.height * 1.5)))) : null;
  const single = pair || ffmpeg ? null : new VideoSampleSource(encoding);
  output.addVideoTrack(ffmpeg?.source ?? pair?.source ?? single!, { frameRate: fps });
  let reader: FrameReader | RifeReader | null = null;

  const video = async () => {
    let shownAt = 0, postedAt = 0, done = 0;
    for (const { from, to } of cuts) {
      if (cancelled) break;
      if (reader) {
        await reader.close();
        blurrer.restart();
      }
      const current = reader = read(blurrer.sources(from)[0], undefined, direct), pending: Promise<Uint8Array<ArrayBuffer> | VideoFrame>[] = [];
      const wrap = ffmpeg ? undefined : (data: Uint8Array<ArrayBuffer>) => toFrame(data, clip, current.colour);
      if (current instanceof FrameReader) {
        current.reuse = !direct;
        if (direct) current.take = blurrer.take;
      }
      blurrer.colour = () => current.colour;
      const write = async () => {
        const data = await pending.shift()!, now = performance.now(), at = done++;
        const due = now - postedAt >= 200 || done >= total, showing = due && now - shownAt > 700;
        const frame = !showing ? undefined : data instanceof VideoFrame ? data.clone() : toFrame(data, clip, current.colour);
        if (data instanceof VideoFrame) {
          const sample = new VideoSample(data, { timestamp: at / fps, duration: 1 / fps });
          await (pair ?? single!).add(sample).finally(() => sample.close());
        } else {
          await ffmpeg!.add(data, current.colour);
          blurrer.reuse(data);
        }
        if (!due) return;
        postedAt = now;
        if (frame) shownAt = now;
        progress(done, frame);
      };
      for (let n = from; n < to && !cancelled; n++) {
        pending.push((await blurrer.render<Uint8Array<ArrayBuffer> | VideoFrame>(n, current.load, direct ? 20 : motion.ahead, wrap)).pixels);
        if (pending.length > (direct ? 4 : 2)) await write();
        if (n + 1 < to) {
          const oldest = blurrer.sources(n + 1)[0];
          blurrer.forgetBefore(oldest);
          motion.forgetBefore(oldest);
          current.forgetBefore(oldest);
        }
      }
      while (pending.length && !cancelled) await write();
      for (const left of pending) left.then((data) => { if (data instanceof VideoFrame) data.close(); }, () => {});
    }
    if (!cancelled) await (ffmpeg ?? pair)?.finish();
    single?.close();
  };

  let failed = false;
  try {
    const speed = speedOf(settings);
    const audio = await addAudio(output, track.tracks.length ? [track.audio!, ...track.tracks.filter((other) => other !== track.audio)] : [], settings.audio,
      cuts.map(({ from, to, volume }) => ({ volume, from: track.start + (from / fps) * speed, to: track.start + (to / fps) * speed })), speed, sounds, () => cancelled);
    audio.warnings.forEach((text) => warnings.add(text));
    await output.start();
    await Promise.all([video(), ...audio.jobs.map((job) => job())]);
    if (cancelled) {
      await output.cancel();
      return null;
    }
    await output.finalize();
    return await file();
  } catch (error) {
    const stopped = cancelled;
    cancelled = true;
    await output.cancel().catch(() => {});
    if (!pair || stopped) throw error;
    pairing = false;
    failed = true;
  } finally {
    ffmpeg?.cancel();
    await pair?.cancel();
    await (reader as FrameReader | RifeReader | null)?.close().catch(() => {});
    blurrer.free();
    motion.free();
  }
  if (!failed) return null;
  cancelled = false;
  return renderFile(wanted, cuts, sounds, warnings, progress);
}

let stopped = false, clock = 0, waiting = 0, wake = () => {};
const AHEAD = 10;

async function play({ id, settings: wanted, cuts: spans, time, blur, rate, needed }: Extract<Request, { type: "play" }>) {
  if (!source || stopped || queue.length) return;
  const going = () => !stopped && !queue.length, fps = wanted.outFps, cuts = inFrames(source, wanted, spans), pace = Math.max(1, fps / rate);
  const thinned = thin(source, wanted, needed), { step } = thinned, shrunk = needed > 0 && (needed < 60 || navigator.userAgent.includes("Firefox")) && source.fast !== null && outputSize(source.width, source.height, wanted.height).height < source.height;
  const used: Source = step > 1 || shrunk ? { ...thinned.clip, step, shrunk, sink: (shrunk && source.fast) || source.sink, differences: new Map() } : source;
  const base = clipOf(used, wanted), { clip, settings, limit, read, key: stage } = blur ? await prepare(used, thinned.settings)
    : { clip: base, settings: wanted, limit: 0, key: "", read: (from: number) => new FrameReader(used, base.width, base.height, from) };
  const motion = blur ? new Motion(engine, clip.width, clip.height, clip.frames, motionOptions(engine, clip, settings)) : null;
  const blurrer = motion && await Blurrer.create(engine, clip, settings, motion, limit);
  const still = (n: number) => Math.min(clip.frames - 1, Math.floor(((n / fps) * speedOf(settings) * clip.fps.num) / clip.fps.den + 1e-6));
  let reader: FrameReader | RifeReader | null = null, before = 0, cost = 0;
  clock = time;
  waiting = 0;
  type Made = { at: number; source: Uint8Array; pixels: Promise<Uint8Array<ArrayBuffer>> | null };
  const pending: Made[] = [];
  const write = async (colour: Colour) => {
    const { at, source, pixels } = pending.shift()!, data = await pixels;
    while (waiting >= AHEAD && going()) await new Promise<void>((resolve) => { wake = resolve; });
    if (!going()) return;
    waiting++;
    const original = toFrame(source as BufferSource, clip, colour), blurred = data && toFrame(data, clip, colour);
    reply({ type: "frame", id, time: at, source: original, blurred }, blurred ? [original, blurred] : [original]);
  };
  try {
    for (const { from, to } of cuts) {
      let n = from + Math.max(0, Math.round(time * fps) - before), exact = n;
      if (n < to && going()) {
        if (reader) {
          await reader.close();
          blurrer?.restart();
        }
        const oldest = blurrer ? blurrer.sources(n)[0] : still(n), current = reader = (stage || step > 1 ? null : adopt(oldest, clip)) ?? read(oldest);
        if (blurrer) blurrer.colour = () => current.colour;
        let began = performance.now();
        while (n < to && going()) {
          const [first, last] = blurrer?.sources(n) ?? [still(n), still(n)];
          blurrer?.forgetBefore(first);
          motion?.forgetBefore(first);
          current.forgetBefore(first);
          const pixels = blurrer && (await blurrer.render(n, current.load, motion!.ahead)).pixels, k = Math.min(last, Math.max(first, still(n)));
          const original = await (current instanceof RifeReader ? current.original(k) : current.load(k));
          pending.push({ at: (before + n - from) / fps, source: original, pixels });
          if (pending.length > 2) await write(current.colour);
          const now = performance.now();
          cost = cost * 0.8 + (now - began) * 0.0002;
          began = now;
          const at = before + n - from;
          exact += clock * fps > at ? Math.max(pace, Math.ceil((clock + cost * 4) * fps) - at) : pace;
          n = Math.round(exact);
        }
        while (pending.length && going()) await write(current.colour);
      }
      before += to - from;
    }
  } finally {
    await reader?.close().catch(() => {});
    blurrer?.free();
    motion?.free();
  }
}

// one job at a time, and only the newest preview matters
const queue: Exclude<Request, { type: "cancel" | "tick" | "stop" }>[] = [];
let busy = false;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === "cancel") { cancelled = true; return; }
  if (data.type === "tick") {
    clock = Math.max(clock, data.time);
    waiting -= data.used;
    return wake();
  }
  if (data.type === "stop") {
    stopped = true;
    const index = queue.findIndex((job) => job.type === "play");
    if (index >= 0) queue.splice(index, 1);
    return wake();
  }
  if (data.type === "play") stopped = false;
  if (data.type === "preview") {
    const stale = queue.findIndex((job) => job.type === "preview");
    if (stale >= 0) queue.splice(stale, 1);
  }
  queue.push(data);
  wake();
  if (busy) return;
  busy = true;
  for (let job = queue.shift(); job; job = queue.shift()) {
    try {
      if (job.type === "init") {
        engine = await Engine.create(job.base, job.forceCpu);
        reply({ type: "ready", gpu: engine.device !== null });
        await warm().catch(() => {});
      } else if (job.type === "open") await open(job.file);
      else if (job.type === "preview") await preview(job.settings, job.time);
      else if (job.type === "play") await play(job);
      else await render(job);
    } catch (error) {
      console.error(error);
      reply({ type: "error", during: job.type, message: error instanceof Error ? error.message : String(error) });
    }
  }
  busy = false;
};
