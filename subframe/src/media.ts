import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type InputAudioTrack, type InputVideoTrack, type VideoSample } from "mediabunny";
import { toRational, type Rational } from "./blur.ts";
import { canHalve, halved } from "./half.ts";
import { BT709, toI420, type Colour } from "./i420.ts";

export type Source = {
  step?: number; shrunk?: boolean; direct?: boolean; fast: VideoSampleSink | null; input: Input; video: InputVideoTrack; audio: InputAudioTrack | null; sink: VideoSampleSink;
  differences: Map<number, number[]>; tracks: InputAudioTrack[]; width: number; height: number; fps: Rational; variable: boolean; frames: number; start: number;
};

export async function openSource(file: File): Promise<Source> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    if (!(await input.canRead())) throw new Error("This file isn't a video format the browser can read. Try MP4, MOV, MKV or WebM.");
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("This file has no video track.");
    if (!(await video.canDecode())) {
      throw new Error(`Your browser can't decode this video (${(await video.getCodec()) ?? "unknown codec"}). Convert it to H.264 first.`);
    }
    const [rate, start, end, width, height, audio, tracks] = await Promise.all([
      video.computeFrameRateMetrics(), video.getFirstTimestamp(), video.computeDuration(),
      video.getDisplayWidth(), video.getDisplayHeight(), input.getPrimaryAudioTrack(), input.getAudioTracks(),
    ]);
    const fps = toRational(rate.bestGuessFrameRate);
    const frames = Math.round(((end - start) * fps.num) / fps.den);
    if (!(frames >= 2)) throw new Error("This video is too short to interpolate.");
    const config = await video.getDecoderConfig();
    const [software, hardware] = await Promise.all((["prefer-software", "prefer-hardware"] as const).map(async (hardwareAcceleration) =>
      config && await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration }).then(({ supported }) => supported, () => false)
        ? new VideoSampleSink(video, { hardwareAcceleration }) : null));
    return {
      differences: new Map(), input, video, audio, tracks, fast: hardware, sink: software ?? new VideoSampleSink(video), width, height, fps, frames, start,
      variable: rate.underlyingFrameRate === null,
    };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

type Converted = { data: Uint8Array<ArrayBuffer>; colour: Colour };
type Job = { resolve(value: Converted): void; reject(error: Error): void };
const jobs = new Map<number, Job>();
let pool: Worker[] = [], nextJob = 0;
const SPARE = 24, spare: ArrayBuffer[] = [];

function convertInPool(sample: VideoSample, width: number, height: number, scale: number, gpu: boolean): Promise<Converted> {
  if (!pool.length) {
    pool = Array.from({ length: Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) >> 2)) }, () => {
      const worker = new Worker(new URL("./converter.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data: { id, data, colour, small, error } }) => {
        const job = jobs.get(id)!;
        jobs.delete(id);
        if (small) halved.set(data, small);
        if (error) job.reject(new Error(error));
        else job.resolve({ data, colour });
      };
      return worker;
    });
  }
  if (spare[0]?.byteLength !== width * height * 1.5) spare.length = 0;
  const id = nextJob++, frame = sample.toVideoFrame(), into = spare.pop();
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve, reject });
    pool[id % pool.length].postMessage({ id, frame, width, height, scale, gpu, into }, into ? [frame, into] : [frame]);
  });
}

const AHEAD = 6;

export async function isDirect(source: Source, width: number, height: number) {
  if (source.direct === undefined) {
    const sample = await source.fast?.getSample(source.start).catch(() => null), { matrix, primaries, transfer, fullRange } = sample?.colorSpace.toJSON() ?? {};
    source.direct = !!sample && "importExternalTexture" in GPUDevice.prototype && (sample.format === "NV12" || sample.format === "I420") && matrix === "bt709" && primaries === "bt709"
      && transfer === "bt709" && !fullRange && sample.rotation === 0 && !sample.flip && sample.squarePixelWidth === sample.visibleRect.width;
    sample?.close();
  }
  return source.direct && source.width === width && source.height === height;
}

/** Decodes forward from one frame, resampled to a constant frame rate. */
export class FrameReader {
  colour: Colour = BT709;
  reuse = false;
  take: ((k: number, frame: VideoFrame) => void) | null = null;
  private decoded = -1;
  private samples: AsyncGenerator<VideoSample | null, void, unknown>;
  private cache = new Map<number, Promise<Uint8Array>>();
  private chain: Promise<{ data: Promise<Uint8Array> } | null> = Promise.resolve(null);
  private next: number;
  private readonly gpu: boolean;

  constructor(source: Source, readonly width: number, readonly height: number, from: number, private to = source.frames - 1,
    private scale = 1) {
    while (this.scale > 1 && !canHalve(width, height, this.scale)) this.scale /= 2;
    this.next = from;
    this.gpu = source.shrunk === true;
    const { fps, start, step = 1 } = source;
    this.samples = source.sink.samplesAtTimestamps((function* () {
      // the middle of the frame, so rounded timestamps cannot land on a neighbour
      for (let k = from; k <= to; k++) yield start + ((k + 0.5 / step) * fps.den) / fps.num;
    })());
  }

  load = async (k: number): Promise<Uint8Array> => {
    if (k < this.next && !this.cache.has(k)) throw new Error(`Frame ${k} was already dropped`);
    while (this.next <= Math.max(k, Math.min(k + AHEAD, this.to))) this.request(this.next++);
    return this.cache.get(k)!;
  };

  keep(k: number, frame: Uint8Array) { this.cache.set(k, Promise.resolve(frame)); }

  private request(k: number) {
    this.chain = this.chain.then(async (previous) => {
      const { value } = await this.samples.next();
      if (value) this.decoded = k;
      return value ? { data: this.convert(value, k) } : previous;
    });
    const frame = this.chain.then((decoded) => {
      if (!decoded) throw new Error("The video could not be decoded at this point.");
      return decoded.data;
    });
    frame.catch(() => {});
    this.cache.set(k, frame);
  }

  private convert(sample: VideoSample, k: number) {
    if (this.take) {
      const frame = sample.toVideoFrame();
      this.colour = frame.colorSpace.toJSON();
      try { this.take(k, frame); } finally {
        frame.close();
        sample.close();
      }
      return Promise.resolve(new Uint8Array(0));
    }
    const plain = sample.rotation === 0 && !sample.flip && sample.squarePixelWidth === sample.visibleRect.width;
    const converted = (plain ? convertInPool(sample, this.width, this.height, this.scale, this.gpu) : toI420(sample, this.width, this.height)).then(({ data, colour }) => {
      this.colour = colour;
      return data;
    }).finally(() => sample.close());
    converted.catch(() => {});
    return converted;
  }

  forgetBefore(k: number) {
    for (const [key, frame] of this.cache) {
      if (key >= k) continue;
      this.cache.delete(key);
      if (this.reuse && key < this.decoded) frame.then(({ buffer }) => { if (spare.length < SPARE) spare.push(buffer as ArrayBuffer); }, () => {});
    }
  }

  async close() {
    await this.chain.then((decoded) => decoded?.data).catch(() => {});
    await this.samples.return();
    spare.length = 0;
  }
}
