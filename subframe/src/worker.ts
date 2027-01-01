import {
  BufferTarget, canEncodeVideo, getEncodableVideoCodecs, MkvOutputFormat, MovOutputFormat, Mp4OutputFormat, Output, Quality, StreamTarget,
  VideoSample, VideoSampleSource,
} from "mediabunny";
import { addAudio, openSound, type Sound, type Span } from "./audio.ts";
import { difference, repeatLimit } from "./dedup.ts";
import { Blurrer, Engine, Motion, motionOptions, usesGpu, type Clip } from "./engine.ts";
import { encoderArgs, FFMPEG_CODECS, FfmpegEncoder } from "./ffmpeg.ts";
import type { Colour } from "./i420.ts";
import { maskFor } from "./mask.ts";
import { FrameReader, openSource, type Source } from "./media.ts";
import { PairEncoder } from "./pair.ts";
import { RifeReader } from "./rifereader.ts";
import { encodedSize, matchingBitrate, outputSize, quantizer, rifeStage, speedOf, type Codec, type Settings } from "./settings.ts";
import { Rife } from "./rife.ts";
import type { Rational } from "./blur.ts";

export type ClipInfo = {
  width: number; height: number; fps: Rational; variable: boolean; frames: number; duration: number; audio: boolean; codecs: Codec[]; slow: Codec[];
};
export type Request =
  | { type: "init"; base: string; forceCpu: boolean }
  | { type: "open"; file: File }
  | { type: "preview"; settings: Settings; time: number }
  | { type: "render"; settings: Settings; spans: Span[]; merge: boolean; sounds: Sound[]; volume: number }
  | { type: "sound"; id: number; file: File }
  | { type: "cancel" };
export type Reply =
  | { type: "ready"; gpu: boolean }
  | { type: "opened"; info: ClipInfo }
  | { type: "preview"; source: VideoFrame; blurred: VideoFrame; ms: number; warning?: string }
  | { type: "progress"; done: number; total: number; fps: number; frame?: VideoFrame }
  | { type: "done"; files: Blob[]; seconds: number; warning?: string }
  | { type: "sound"; id: number; seconds?: number; message?: string }
  | { type: "repeats"; share: number }
  | { type: "cancelled" }
  | { type: "error"; during: Request["type"]; message: string };

const reply = (message: Reply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

let engine: Engine;
let source: Source | null = null;
let cancelled = false;
/** Motion of recently previewed frames, kept while only the blend settings change. */
let previewed: { key: string; original: { k: number; data: Uint8Array } | null; motion: Motion; frames: Map<number, Uint8Array>; colour: Colour } | null = null;

const clipOf = (source: Source, settings: Settings): Clip =>
  ({ ...outputSize(source.width, source.height, settings.height), fps: source.fps, frames: source.frames });

const toFrame = (data: BufferSource, clip: Clip, colorSpace: Colour) =>
  new VideoFrame(data, { format: "I420", codedWidth: clip.width, codedHeight: clip.height, timestamp: 0, colorSpace });

async function dedupLimit(source: Source, { width, height, frames }: Clip, settings: Settings) {
  if (!settings.dedup || !settings.repeats) return 0;
  if (source.differences?.height !== height) {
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
    source.differences = { height, values: values.flat() };
  }
  const { limit, share } = repeatLimit(source.differences.values, settings.repeats);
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
  if (!stage) {
    return { clip: base, settings, limit, warning, key: "",
      read: (from: number, to?: number) => new FrameReader(source, width, height, from, to, settings.half) };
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
  previewed = null;
}

async function open(file: File) {
  const opened = await openSource(file);
  dropPreview();
  source?.input.dispose();
  source = opened;
  const { width, height, fps, variable, frames, audio } = opened;
  const codecs = await getEncodableVideoCodecs(["avc", "hevc", "av1", "vp9"], outputSize(width, height, 0)) as Codec[];
  const slow = FFMPEG_CODECS.filter((codec) => !codecs.includes(codec));
  reply({ type: "opened", info: {
    width, height, fps, variable, frames, audio: audio !== null, codecs, slow, duration: (frames * fps.den) / fps.num } });
}

async function preview(wanted: Settings, time: number) {
  if (!source) return;
  const started = performance.now();
  const { clip, settings, limit, read, warning, key: stage } = await prepare(source, wanted);
  const options = motionOptions(engine, clip, settings);
  const key = [clip.width, clip.height, options.supers, options.analyse, options.half !== null, stage].join("|");
  if (previewed && (previewed.key !== key || previewed.frames.size * clip.width * clip.height > 8e7)) dropPreview();
  previewed ??= { key, original: null, motion: new Motion(engine, clip.width, clip.height, clip.frames, options), frames: new Map(), colour: {} };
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
      reader ??= read(k, last);
      frames.set(k, await reader.load(k));
    }
    if (reader) cache.colour = reader.colour;
    const { pixels } = await blurrer.render(n, async (k) => frames.get(k)!);
    const blurred = toFrame(await pixels, clip, cache.colour);
    const original = toFrame((stage ? cache.original!.data : frames.get(still)!) as BufferSource, clip, cache.colour);
    reply({ type: "preview", source: original, blurred, ms: performance.now() - started, warning: warning || undefined }, [original, blurred]);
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

type Sounds = Parameters<typeof addAudio>[6];

async function render({ settings, spans, merge, sounds, volume }: Extract<Request, { type: "render" }>) {
  if (!source) return;
  cancelled = false;
  dropPreview();
  const began = performance.now(), opened: (Awaited<ReturnType<typeof openSound>> & Sound)[] = [];
  try {
    for (const sound of sounds) opened.push({ ...sound, ...(await openSound(sound.file)) });
    const fps = settings.outFps, length = (source.frames * source.fps.den) / source.fps.num / speedOf(settings), last = Math.max(1, Math.round(length * fps));
    const cuts = spans.map(({ from, to }) => {
      const first = Math.min(last - 1, Math.max(0, Math.round(from * fps)));
      return { from: first, to: Math.min(last, Math.max(first + 1, Math.round(to * fps))) };
    });
    const total = cuts.reduce((sum, { from, to }) => sum + to - from, 0), warnings = new Set<string>(), files: Blob[] = [];
    let before = 0;
    for (const group of merge ? [cuts] : cuts.map((cut) => [cut])) {
      const file = await renderFile(settings, group, opened, volume, warnings, (done, frame) => {
        const all = before + done;
        reply({ type: "progress", done: all, total, fps: (all / (performance.now() - began)) * 1000, frame }, frame ? [frame] : []);
      });
      if (!file) return reply({ type: "cancelled" });
      files.push(file);
      before += group.reduce((sum, { from, to }) => sum + to - from, 0);
    }
    reply({ type: "done", files, seconds: (performance.now() - began) / 1000, warning: [...warnings].join(" ") || undefined });
  } finally {
    for (const { input } of opened) input.dispose();
  }
}

async function renderFile(wanted: Settings, cuts: Span[], sounds: Sounds, volume: number, warnings: Set<string>,
  progress: (done: number, frame?: VideoFrame) => void): Promise<Blob | null> {
  const { video: _, ...track } = source!, fps = wanted.outFps, { clip, settings, limit, read, warning } = await prepare(source!, wanted);
  if (warning) warnings.add(warning);
  const motion = new Motion(engine, clip.width, clip.height, clip.frames, motionOptions(engine, clip, settings));
  const blurrer = await Blurrer.create(engine, clip, settings, motion, limit);
  const total = cuts.reduce((sum, { from, to }) => sum + to - from, 0), seconds = total / fps;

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
  const ffmpeg = slow ? new FfmpegEncoder(codec, encoderArgs(settings, fixed, resized ? [width, height] : null), clip.width, clip.height, fps) : null;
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
      const current = reader = read(blurrer.sources(from)[0]), pending: Promise<Uint8Array<ArrayBuffer>>[] = [];
      blurrer.colour = () => current.colour;
      const write = async () => {
        const data = await pending.shift()!;
        if (ffmpeg) await ffmpeg.add(data, current.colour);
        else {
          const sample = new VideoSample(data, {
            format: "I420", codedWidth: clip.width, codedHeight: clip.height, colorSpace: current.colour, timestamp: done / fps, duration: 1 / fps,
          });
          await (pair ?? single!).add(sample);
          sample.close();
        }
        const now = performance.now();
        done++;
        if (now - postedAt < 200 && done < total) return;
        postedAt = now;
        const frame = now - shownAt > 700 ? toFrame(data, clip, current.colour) : undefined;
        if (frame) shownAt = now;
        progress(done, frame);
      };
      for (let n = from; n < to && !cancelled; n++) {
        pending.push((await blurrer.render(n, current.load, motion.ahead)).pixels);
        if (pending.length > 2) await write();
        if (n + 1 < to) {
          const oldest = blurrer.sources(n + 1)[0];
          blurrer.forgetBefore(oldest);
          motion.forgetBefore(oldest);
          current.forgetBefore(oldest);
        }
      }
      while (pending.length && !cancelled) await write();
    }
    if (!cancelled) await (ffmpeg ?? pair)?.finish();
    single?.close();
  };

  let failed = false;
  try {
    const speed = speedOf(settings);
    const audio = await addAudio(output, track.tracks.length ? [track.audio!, ...track.tracks.filter((other) => other !== track.audio)] : [], settings.audio,
      cuts.map(({ from, to }) => ({ from: track.start + (from / fps) * speed, to: track.start + (to / fps) * speed })), speed, volume, sounds, () => cancelled);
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
  return renderFile(wanted, cuts, sounds, volume, warnings, progress);
}

async function check(id: number, file: File) {
  try {
    const { input, track } = await openSound(file);
    reply({ type: "sound", id, seconds: await track.computeDuration() });
    input.dispose();
  } catch (error) {
    reply({ type: "sound", id, message: (error as Error).message });
  }
}

// one job at a time, and only the newest preview matters
const queue: Exclude<Request, { type: "cancel" | "sound" }>[] = [];
let busy = false;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === "cancel") { cancelled = true; return; }
  if (data.type === "sound") return check(data.id, data.file);
  if (data.type === "preview") {
    const stale = queue.findIndex((job) => job.type === "preview");
    if (stale >= 0) queue.splice(stale, 1);
  }
  queue.push(data);
  if (busy) return;
  busy = true;
  for (let job = queue.shift(); job; job = queue.shift()) {
    try {
      if (job.type === "init") {
        engine = await Engine.create(job.base, job.forceCpu);
        reply({ type: "ready", gpu: engine.device !== null });
      } else if (job.type === "open") await open(job.file);
      else if (job.type === "preview") await preview(job.settings, job.time);
      else await render(job);
    } catch (error) {
      console.error(error);
      reply({ type: "error", during: job.type, message: error instanceof Error ? error.message : String(error) });
    }
  }
  busy = false;
};
