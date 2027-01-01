import {
  AudioSampleSink, AudioSampleSource, BufferTarget, canEncodeAudio, canEncodeVideo, EncodedAudioPacketSource, EncodedPacketSink,
  getEncodableVideoCodecs, Mp4OutputFormat, Output, Quality, StreamTarget, VideoSample, VideoSampleSource, type AudioCodec,
} from "mediabunny";
import { Blurrer, Engine, Motion, motionOptions, type Clip } from "./engine.ts";
import { FrameReader, openSource, type Colour, type Source } from "./media.ts";
import { matchingBitrate, outputSize, quantizer, type Codec, type Settings } from "./settings.ts";
import type { Rational } from "./blur.ts";

export type ClipInfo = {
  width: number; height: number; fps: Rational; variable: boolean; frames: number; duration: number; audio: boolean; codecs: Codec[];
};
export type Request =
  | { type: "init"; base: string; forceCpu: boolean }
  | { type: "open"; file: File }
  | { type: "preview"; settings: Settings; time: number }
  | { type: "render"; settings: Settings; from: number; to: number }
  | { type: "cancel" };
export type Reply =
  | { type: "ready"; gpu: boolean }
  | { type: "opened"; info: ClipInfo }
  | { type: "preview"; source: VideoFrame; blurred: VideoFrame; ms: number }
  | { type: "progress"; done: number; total: number; fps: number; frame?: VideoFrame }
  | { type: "done"; file: Blob; seconds: number; warning?: string }
  | { type: "cancelled" }
  | { type: "error"; during: Request["type"]; message: string };

const reply = (message: Reply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

let engine: Engine;
let source: Source | null = null;
let cancelled = false;
/** Motion of recently previewed frames, kept while only the blend settings change. */
let previewed: { key: string; motion: Motion; frames: Map<number, Uint8Array>; colour: Colour } | null = null;

const clipOf = (source: Source, settings: Settings): Clip =>
  ({ ...outputSize(source.width, source.height, settings.height), fps: source.fps, frames: source.frames });

const toFrame = (data: BufferSource, clip: Clip, colorSpace: Colour) =>
  new VideoFrame(data, { format: "I420", codedWidth: clip.width, codedHeight: clip.height, timestamp: 0, colorSpace });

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
  reply({ type: "opened", info: {
    width, height, fps, variable, frames, audio: audio !== null, codecs, duration: (frames * fps.den) / fps.num } });
}

async function preview(settings: Settings, time: number) {
  if (!source) return;
  const started = performance.now();
  const clip = clipOf(source, settings);
  const options = motionOptions(engine, clip, settings);
  const key = [clip.width, clip.height, options.supers, options.analyse].join();
  if (previewed && (previewed.key !== key || previewed.frames.size * clip.width * clip.height > 8e7)) dropPreview();
  previewed ??= { key, motion: new Motion(engine, clip.width, clip.height, clip.frames, options), frames: new Map(), colour: {} };
  const { motion, frames } = previewed;

  const blurrer = await Blurrer.create(engine, clip, settings, motion);
  let reader: FrameReader | null = null;
  try {
    const n = Math.min(blurrer.outputFrames - 1, Math.max(0, Math.floor(time * settings.outFps + 1e-6)));
    const still = Math.min(clip.frames - 1, Math.floor(((n / settings.outFps) * clip.fps.num) / clip.fps.den + 1e-6));
    let [first, last] = blurrer.sources(n);
    first = Math.min(first, still);
    last = Math.max(last, still);
    for (let k = first; k <= last; k++) {
      if (frames.has(k)) continue;
      reader ??= new FrameReader(source, clip.width, clip.height, k, last);
      frames.set(k, await reader.load(k));
    }
    if (reader) previewed.colour = reader.colour;
    const { pixels } = await blurrer.render(n, async (k) => frames.get(k)!);
    const blurred = toFrame(await pixels, clip, previewed.colour);
    const original = toFrame(frames.get(still)! as BufferSource, clip, previewed.colour);
    reply({ type: "preview", source: original, blurred, ms: performance.now() - started }, [original, blurred]);
  } finally {
    await reader?.close();
    blurrer.free();
  }
}

/** Writes to the browser's private disk storage, so a long render does not have to fit in memory. */
async function createTarget(): Promise<{ target: StreamTarget | BufferTarget; file: () => Promise<Blob> }> {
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
    return { target, file: async () => new Blob([target.buffer!], { type: "video/mp4" }) };
  }
}

/** Adds the audio track, copied as it is when MP4 can hold it. Returns what to run next to the video, or a warning. */
async function addAudio(output: Output, source: Source, from: number, to: number): Promise<(() => Promise<void>) | string> {
  const track = source.audio!;
  const codec = await track.getCodec();
  if (codec && output.format.getSupportedAudioCodecs().includes(codec)) {
    const packets = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(packets);
    return async () => {
      const sink = new EncodedPacketSink(track);
      const decoderConfig = (await track.getDecoderConfig()) ?? undefined;
      const start = (await sink.getPacket(from)) ?? (await sink.getFirstPacket());
      if (start) {
        for await (const packet of sink.packets(start)) {
          if (cancelled || packet.timestamp >= to) break;
          if (packet.timestamp >= from) await packets.add(packet.clone({ timestamp: packet.timestamp - from }), { decoderConfig });
        }
      }
      packets.close();
    };
  }
  const quality = new Quality("high");
  const numberOfChannels = await track.getNumberOfChannels(), sampleRate = await track.getSampleRate();
  let target: AudioCodec | null = null;
  for (const option of ["aac", "opus"] as const) {
    if (!target && await canEncodeAudio(option, { numberOfChannels, sampleRate, quality })) target = option;
  }
  if (!target || !(await track.canDecode())) return `The audio (${codec ?? "unknown codec"}) couldn't be kept, so this file is silent.`;
  const samples = new AudioSampleSource({ codec: target, quality });
  output.addAudioTrack(samples);
  return async () => {
    for await (const sample of new AudioSampleSink(track).samples(from, to)) {
      if (!cancelled && sample.timestamp >= from) {
        sample.setTimestamp(sample.timestamp - from);
        await samples.add(sample);
      }
      sample.close();
      if (cancelled) break;
    }
    samples.close();
  };
}

async function render(settings: Settings, fromTime: number, toTime: number) {
  if (!source) return;
  cancelled = false;
  dropPreview();
  const began = performance.now();
  const clip = clipOf(source, settings);
  const fps = settings.outFps;
  const motion = new Motion(engine, clip.width, clip.height, clip.frames, motionOptions(engine, clip, settings));
  const blurrer = await Blurrer.create(engine, clip, settings, motion);
  const from = Math.min(blurrer.outputFrames - 1, Math.max(0, Math.round(fromTime * fps)));
  const to = Math.min(blurrer.outputFrames, Math.max(from + 1, Math.round(toTime * fps)));
  const reader = new FrameReader(source, clip.width, clip.height, blurrer.sources(from)[0]);

  const { target, file } = await createTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const { width, height } = clip;
  const cqp = new Quality({ quantizer: quantizer(settings) });
  const exact = !navigator.userAgent.includes("Firefox") && await canEncodeVideo(settings.codec, { width, height, quality: cqp });
  const bitrate = matchingBitrate(settings, width, height);
  const quality = exact ? cqp : new Quality({ bitrate, bitrateMode: "variable" });
  let warning = exact ? undefined : `This browser can't use CQP with this codec, so it aimed for a similar ${Math.round(bitrate / 1e5) / 10} Mbps.`;
  const encoder = new VideoSampleSource({ codec: settings.codec, quality, keyFrameInterval: 2 });
  output.addVideoTrack(encoder, { frameRate: fps });
  let audio: () => Promise<void> = async () => {};
  if (settings.audio && source.audio) {
    const added = await addAudio(output, source, source.start + from / fps, source.start + to / fps);
    if (typeof added === "string") warning = [warning, added].filter(Boolean).join(" ");
    else audio = added;
  }

  const video = async () => {
    const pending: { n: number; pixels: Promise<Uint8Array<ArrayBuffer>> }[] = [];
    let shownAt = 0, postedAt = 0;
    const write = async () => {
      const { n, pixels } = pending.shift()!;
      const data = await pixels;
      const sample = new VideoSample(data, {
        format: "I420", codedWidth: clip.width, codedHeight: clip.height, colorSpace: reader.colour,
        timestamp: (n - from) / fps, duration: 1 / fps,
      });
      await encoder.add(sample);
      sample.close();
      const now = performance.now(), done = n - from + 1;
      if (now - postedAt < 200 && done < to - from) return;
      postedAt = now;
      const frame = now - shownAt > 700 ? toFrame(data, clip, reader.colour) : undefined;
      if (frame) shownAt = now;
      reply({ type: "progress", done, total: to - from, fps: (done / (now - began)) * 1000, frame }, frame ? [frame] : []);
    };
    for (let n = from; n < to && !cancelled; n++) {
      pending.push({ n, pixels: (await blurrer.render(n, reader.load)).pixels });
      if (pending.length > 2) await write();
      if (n + 1 < to) {
        const oldest = blurrer.sources(n + 1)[0];
        blurrer.forgetBefore(oldest);
        motion.forgetBefore(oldest);
        reader.forgetBefore(oldest);
      }
    }
    while (pending.length && !cancelled) await write();
    encoder.close();
  };

  try {
    await output.start();
    await Promise.all([video(), audio()]);
    if (cancelled) {
      await output.cancel();
      reply({ type: "cancelled" });
      return;
    }
    await output.finalize();
    reply({ type: "done", file: await file(), seconds: (performance.now() - began) / 1000, warning });
  } catch (error) {
    // stops the other track too
    cancelled = true;
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    await reader.close().catch(() => {});
    blurrer.free();
    motion.free();
  }
}

// one job at a time, and only the newest preview matters
const queue: Exclude<Request, { type: "cancel" }>[] = [];
let busy = false;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === "cancel") { cancelled = true; return; }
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
      else await render(job.settings, job.from, job.to);
    } catch (error) {
      console.error(error);
      reply({ type: "error", during: job.type, message: error instanceof Error ? error.message : String(error) });
    }
  }
  busy = false;
};
