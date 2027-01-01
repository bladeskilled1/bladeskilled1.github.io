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

const SPLITTABLE = new Set(["-preset", "-tune", "-crf", "-qp", "-profile:v", "-level", "-x264-params", "-x265-params", "-g", "-bf", "-refs", "-b:v", "-minrate",
  "-maxrate", "-bufsize", "-threads", "-deadline", "-cpu-used", "-row-mt", "-tile-columns"]);

export function splitArgs(codec: Codec, args: string[], custom: string, group: number) {
  if (!splitOptions(custom).every((word, i) => i % 2 || SPLITTABLE.has(word))) return null;
  const out = [...args, "-force_key_frames", `expr:gte(n,n_forced*${group})`];
  if (codec === "vp9") return out;
  out.push("-forced-idr", "1");
  if (codec === "avc") return out;
  const at = out.lastIndexOf("-x265-params");
  if (at < 0) out.push("-x265-params", "open-gop=0");
  else out[at + 1] += ":open-gop=0";
  return out;
}

export const placeInGroups = (n: number, lane: number, lanes: number, group: number) => {
  const index = Math.floor(n / group);
  return lanes === 1 ? { group: index, frame: n } : { group: index * lanes + lane, frame: (index * lanes + lane) * group + (n % group) };
};

class Lane {
  free: number;
  private ring: Uint8Array;
  private state = new Int32Array(new SharedArrayBuffer(8));
  private worker = new Worker(new URL("./ffworker.ts", import.meta.url), { type: "module" });
  readonly finished: Promise<void>;

  constructor(private codec: Codec, args: string[], private size: number, private slots: number, private wake: () => void,
    private packet: (packet: EncodedPacket, config: VideoDecoderConfig | undefined) => Promise<void>, private fail: (error: unknown) => void) {
    this.free = slots;
    this.ring = new Uint8Array(new SharedArrayBuffer(size * slots));
    let chunks!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { chunks = controller; } });
    const ended = new Promise<void>((resolve, reject) => {
      const stop = (message: string) => { const error = new Error(`FFmpeg: ${message}`); chunks.error(error); this.fail(error); reject(error); };
      this.worker.onmessage = ({ data }) => {
        if (data.free) { this.free++; this.wake(); }
        else if (data.data) chunks.enqueue(data.data);
        else if (data.done) { chunks.close(); resolve(); }
        else stop(data.error);
      };
      this.worker.onerror = (event) => stop(event.message || "it couldn't start.");
    });
    this.finished = Promise.all([ended, this.copy(stream)]).then(() => {});
    this.finished.catch(this.fail);
    this.worker.postMessage({ frames: this.ring.buffer, state: this.state.buffer, slots, args });
  }

  private async copy(stream: ReadableStream<Uint8Array>) {
    const input = new Input({ source: new ReadableStreamSource(stream, { handleUnhandledError: this.fail }), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("FFmpeg made no video.");
    if ((await track.getCodec()) !== this.codec) throw new Error("The FFmpeg options pick another codec. Choose it under Codec instead.");
    const config = (await track.getDecoderConfig()) ?? undefined;
    let first: EncodedPacket | null = null;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      first ??= packet;
      await this.packet(packet.clone({ timestamp: Math.max(0, packet.timestamp - first.timestamp) }), config);
    }
    input.dispose();
  }

  add(data: Uint8Array) {
    this.free--;
    this.ring.set(data, (this.state[0] % this.slots) * this.size);
    Atomics.add(this.state, 0, 1);
    Atomics.notify(this.state, 0);
  }

  finish() {
    Atomics.store(this.state, 1, 1);
    Atomics.notify(this.state, 0);
    return this.finished;
  }

  cancel() { this.worker.terminate(); }
}

type Waiting = { written: number; packets: [EncodedPacket, VideoDecoderConfig | undefined][] };

export class FfmpegEncoder {
  readonly source: EncodedVideoPacketSource;
  private lanes: Lane[] = [];
  private groups: Waiting[] = [];
  private current = 0;
  private added = 0;
  private error: Error | null = null;
  private wake = () => {};
  private chain = Promise.resolve();
  private description: string | null = null;
  private readonly group: number;
  private readonly count: number;

  constructor(private codec: Codec, private args: string[], private width: number, private height: number, private fps: number, split: { args: string[]; group: number; lanes: number } | null) {
    this.source = new EncodedVideoPacketSource(codec);
    this.group = split?.group ?? Infinity;
    this.count = split?.lanes ?? 1;
    if (split) this.args = split.args;
  }

  private fail = (error: unknown) => { this.error ??= error instanceof Error ? error : new Error(String(error)); this.wake(); };

  private lane(index: number, size: number, colour: Colour) {
    const name = (value: string | null | undefined) => (value && value !== "rgb" ? value.replace("-ncl", "nc") : "bt709");
    const tags = ["-color_range", colour.fullRange ? "pc" : "tv", "-colorspace", name(colour.matrix), "-color_primaries", name(colour.primaries),
      "-color_trc", name(colour.transfer)];
    const slots = this.count > 1 ? Math.ceil((this.group * (this.count - 1)) / this.count) + 4 : Math.max(3, Math.min(8, Math.floor(5e7 / size)));
    return new Lane(this.codec, ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${this.width}x${this.height}`, "-r", String(this.fps), ...tags, "-i", "/in",
      "-an", ...tags, ...this.args, "-f", "mp4", "-movflags", "empty_moov+frag_keyframe+default_base_moof", "-y", "/out"],
      size, slots, () => this.wake(), (packet, config) => this.encoded(index, packet, config), this.fail);
  }

  private async encoded(lane: number, packet: EncodedPacket, config: VideoDecoderConfig | undefined) {
    const { description } = config ?? {};
    const key = description ? String(ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description as ArrayBuffer)) : "";
    this.description ??= key;
    if (key !== this.description) throw new Error("FFmpeg made two parts that don't match.");
    const { group, frame } = placeInGroups(Math.round(packet.timestamp * this.fps), lane, this.count, this.group);
    (this.groups[group] ??= { written: 0, packets: [] }).packets.push([this.count > 1 ? packet.clone({ timestamp: frame / this.fps }) : packet, config]);
    for (let next = this.groups[this.current]; next; next = this.groups[this.current]) {
      for (const [ready, decoderConfig] of next.packets.splice(0)) {
        next.written++;
        this.chain = this.chain.then(() => this.source.add(ready, { decoderConfig }));
        this.chain.catch(this.fail);
      }
      if (next.written < this.group) break;
      delete this.groups[this.current++];
    }
    await this.chain;
  }

  async add(data: Uint8Array, colour: Colour) {
    const index = Math.floor(this.added++ / this.group) % this.count, lane = (this.lanes[index] ??= this.lane(index, data.length, colour));
    while (!lane.free && !this.error) await new Promise<void>((resolve) => { this.wake = resolve; });
    if (this.error) throw this.error;
    lane.add(data);
  }

  async finish() {
    await Promise.all(this.lanes.map((lane) => lane.finish()));
    await this.chain;
    if (this.error) throw this.error;
    this.source.close();
  }

  cancel() { for (const lane of this.lanes) lane.cancel(); }
}
