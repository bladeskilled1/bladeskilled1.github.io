import { ALL_FORMATS, EncodedPacketSink, EncodedVideoPacketSource, Input, ReadableStreamSource, type EncodedPacket } from "mediabunny";
import type { Colour } from "./i420.ts";
import type { Codec, Settings } from "./settings.ts";

const LIBRARIES: Partial<Record<Codec, string[]>> = {
  avc: ["-c:v", "libx264", "-preset", "veryfast"], hevc: ["-c:v", "libx265", "-preset", "ultrafast"],
  vp9: ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1"],
};
export const FFMPEG_CODECS = Object.keys(LIBRARIES) as Codec[];

export function splitOptions(text: string) {
  const words = [...text.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(([word]) => word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
  return words[0]?.startsWith("-") ? words : words.map((word, i) => (i % 2 ? word : `-${word}`));
}

export function encoderArgs(s: Settings, bitrate: number, resized: [number, number] | null) {
  const rate = s.rateMode === "cq" ? ["-crf", String(s.codec === "vp9" ? Math.round((s.cqp * 63) / 51) : s.cqp), ...(s.codec === "vp9" ? ["-b:v", "0"] : [])]
    : ["-b:v", String(bitrate), ...(s.rateMode === "cbr" ? ["-minrate", String(bitrate), "-maxrate", String(bitrate), "-bufsize", String(bitrate)] : [])];
  return [...LIBRARIES[s.codec]!, "-pix_fmt", "yuv420p", "-g", String(Math.max(1, Math.round(s.keyframe * s.outFps))), ...rate,
    ...(resized ? ["-s", resized.join("x")] : []), ...splitOptions(s.ffmpeg)];
}

export class FfmpegEncoder {
  readonly source: EncodedVideoPacketSource;
  private worker: Worker | null = null;
  private ring!: Uint8Array;
  private state = new Int32Array(new SharedArrayBuffer(8));
  private slots = 0;
  private free = 0;
  private error: Error | null = null;
  private wake = () => {};
  private finished: Promise<void> = Promise.resolve();

  constructor(private codec: Codec, private args: string[], private width: number, private height: number, private fps: number) {
    this.source = new EncodedVideoPacketSource(codec);
  }

  private fail = (error: unknown) => { this.error ??= error instanceof Error ? error : new Error(String(error)); this.wake(); };

  private start(size: number, colour: Colour) {
    this.slots = this.free = Math.max(3, Math.min(8, Math.floor(5e7 / size)));
    this.ring = new Uint8Array(new SharedArrayBuffer(size * this.slots));
    this.worker = new Worker(new URL("./ffworker.ts", import.meta.url), { type: "module" });
    let chunks!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { chunks = controller; } });
    const ended = new Promise<void>((resolve, reject) => {
      const stop = (message: string) => { const error = new Error(`FFmpeg: ${message}`); chunks.error(error); this.fail(error); reject(error); };
      this.worker!.onmessage = ({ data }) => {
        if (data.free) { this.free++; this.wake(); }
        else if (data.data) chunks.enqueue(data.data);
        else if (data.done) { chunks.close(); resolve(); }
        else stop(data.error);
      };
      this.worker!.onerror = (event) => stop(event.message || "it couldn't start.");
    });
    this.finished = Promise.all([ended, this.copy(stream)]).then(() => {});
    this.finished.catch(this.fail);
    const name = (value: string | null | undefined) => (value && value !== "rgb" ? value.replace("-ncl", "nc") : "bt709");
    const tags = ["-color_range", colour.fullRange ? "pc" : "tv", "-colorspace", name(colour.matrix), "-color_primaries", name(colour.primaries),
      "-color_trc", name(colour.transfer)];
    this.worker.postMessage({
      frames: this.ring.buffer, state: this.state.buffer, slots: this.slots,
      args: ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${this.width}x${this.height}`, "-r", String(this.fps), ...tags, "-i", "/in",
        "-an", ...tags, ...this.args, "-f", "mp4", "-movflags", "empty_moov+frag_keyframe+default_base_moof", "-y", "/out"],
    });
  }

  private async copy(stream: ReadableStream<Uint8Array>) {
    const input = new Input({ source: new ReadableStreamSource(stream, { handleUnhandledError: this.fail }), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("FFmpeg made no video.");
    if ((await track.getCodec()) !== this.codec) throw new Error("The FFmpeg options pick another codec. Choose it under Codec instead.");
    const decoderConfig = (await track.getDecoderConfig()) ?? undefined;
    let first: EncodedPacket | null = null;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      first ??= packet;
      await this.source.add(packet.clone({ timestamp: Math.max(0, packet.timestamp - first.timestamp) }), { decoderConfig });
    }
    input.dispose();
  }

  async add(data: Uint8Array, colour: Colour) {
    if (!this.worker) this.start(data.length, colour);
    while (!this.free && !this.error) await new Promise<void>((resolve) => { this.wake = resolve; });
    if (this.error) throw this.error;
    this.free--;
    this.ring.set(data, (this.state[0] % this.slots) * data.length);
    Atomics.add(this.state, 0, 1);
    Atomics.notify(this.state, 0);
  }

  async finish() {
    Atomics.store(this.state, 1, 1);
    Atomics.notify(this.state, 0);
    await this.finished;
    this.source.close();
  }

  cancel() { this.worker?.terminate(); }
}
