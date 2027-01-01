import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type InputAudioTrack, type InputVideoTrack, type VideoSample } from "mediabunny";
import { toRational, type Rational } from "./blur.ts";

export type Source = {
  input: Input; video: InputVideoTrack; audio: InputAudioTrack | null; sink: VideoSampleSink;
  width: number; height: number; fps: Rational; variable: boolean; frames: number; start: number;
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
    const [rate, start, end, width, height, audio] = await Promise.all([
      video.computeFrameRateMetrics(), video.getFirstTimestamp(), video.computeDuration(),
      video.getDisplayWidth(), video.getDisplayHeight(), input.getPrimaryAudioTrack(),
    ]);
    const fps = toRational(rate.bestGuessFrameRate);
    const frames = Math.round(((end - start) * fps.num) / fps.den);
    if (!(frames >= 2)) throw new Error("This video is too short to interpolate.");
    return {
      input, video, audio, sink: new VideoSampleSink(video), width, height, fps, frames, start,
      variable: rate.underlyingFrameRate === null,
    };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

export type Colour = VideoColorSpaceInit;
const BT709: Colour = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false };

let canvas: OffscreenCanvas | null = null;

/** Tightly packed I420 at the requested size, and the colours it is in. */
async function toI420(sample: VideoSample, width: number, height: number): Promise<{ data: Uint8Array<ArrayBuffer>; colour: Colour }> {
  const luma = width * height, chroma = luma / 4;
  const { visibleRect: rect, format } = sample;
  const direct = (format === "I420" || format === "NV12") && sample.rotation === 0 && !sample.flip
    && rect.left % 2 === 0 && rect.top % 2 === 0
    // odd sizes lose their last row or column
    && rect.width - (rect.width % 2) === width && rect.height - (rect.height % 2) === height
    && sample.squarePixelWidth === rect.width;
  const data = new Uint8Array(luma + chroma * 2);
  if (direct) {
    const crop = { x: rect.left, y: rect.top, width, height };
    const colour = sample.colorSpace.toJSON();
    if (format === "I420") {
      await sample.copyTo(data, { rect: crop, layout: [
        { offset: 0, stride: width }, { offset: luma, stride: width / 2 }, { offset: luma + chroma, stride: width / 2 }] });
      return { data, colour };
    }
    const packed = new Uint8Array(luma + chroma * 2);
    await sample.copyTo(packed, { rect: crop, layout: [{ offset: 0, stride: width }, { offset: luma, stride: width }] });
    data.set(packed.subarray(0, luma));
    for (let i = 0, from = luma; i < chroma; i++, from += 2) {
      data[luma + i] = packed[from];
      data[luma + chroma + i] = packed[from + 1];
    }
    return { data, colour };
  }

  // scaled, rotated, 10-bit and RGB frames go through a canvas
  if (canvas?.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true, alpha: false })!;
  context.imageSmoothingQuality = "high";
  sample.draw(context, 0, 0, width, height);
  const rgba = context.getImageData(0, 0, width, height).data;
  for (let i = 0, p = 0; i < luma; i++, p += 4) {
    data[i] = 16.5 + 0.18259 * rgba[p] + 0.61423 * rgba[p + 1] + 0.06201 * rgba[p + 2];
  }
  const row = width * 4;
  for (let y = 0, i = luma; y < height; y += 2) {
    for (let x = 0, p = y * row; x < width; x += 2, p += 8, i++) {
      const r = (rgba[p] + rgba[p + 4] + rgba[p + row] + rgba[p + row + 4]) / 4;
      const g = (rgba[p + 1] + rgba[p + 5] + rgba[p + row + 1] + rgba[p + row + 5]) / 4;
      const b = (rgba[p + 2] + rgba[p + 6] + rgba[p + row + 2] + rgba[p + row + 6]) / 4;
      data[i] = 128.5 - 0.10064 * r - 0.33857 * g + 0.43922 * b;
      data[i + chroma] = 128.5 + 0.43922 * r - 0.39894 * g - 0.04027 * b;
    }
  }
  return { data, colour: BT709 };
}

/** Decodes forward from one frame, resampled to a constant frame rate. */
export class FrameReader {
  colour: Colour = BT709;
  private samples: AsyncGenerator<VideoSample | null, void, unknown>;
  private cache = new Map<number, Uint8Array>();
  private last: VideoSample | null = null;
  private next: number;

  constructor(source: Source, private width: number, private height: number, from: number, to = source.frames - 1) {
    this.next = from;
    const { fps, start } = source;
    this.samples = source.sink.samplesAtTimestamps((function* () {
      // the middle of the frame, so rounded timestamps cannot land on a neighbour
      for (let k = from; k <= to; k++) yield start + ((k + 0.5) * fps.den) / fps.num;
    })());
  }

  load = async (k: number): Promise<Uint8Array> => {
    const cached = this.cache.get(k);
    if (cached) return cached;
    if (k < this.next) throw new Error(`Frame ${k} was already dropped`);
    while (this.next <= k) {
      const { value } = await this.samples.next();
      this.next++;
      if (value) {
        this.last?.close();
        this.last = value;
      }
    }
    if (!this.last) throw new Error("The video could not be decoded at this point.");
    const { data, colour } = await toI420(this.last, this.width, this.height);
    this.colour = colour;
    this.cache.set(k, data);
    return data;
  };

  forgetBefore(k: number) {
    for (const key of this.cache.keys()) if (key < k) this.cache.delete(key);
  }

  async close() {
    this.last?.close();
    this.last = null;
    await this.samples.return();
  }
}
