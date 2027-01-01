import { EncodedVideoPacketSource, MkvOutputFormat, NullTarget, Output, VideoSampleSource, type EncodedPacket, type VideoEncodingConfig, type VideoSample } from "mediabunny";

type Lane = { source: VideoSampleSource; output: Output; chain: Promise<void> };
type Group = { added: number; written: number; packets: [EncodedPacket, EncodedVideoChunkMetadata | undefined][] };

export class PairEncoder {
  readonly source: EncodedVideoPacketSource;
  private lanes: Lane[];
  private groups: Group[] = [];
  private current = 0;
  private held = 0;
  private finished = false;
  private error: unknown = null;
  private wake = () => {};
  private chain = Promise.resolve();
  private description: string | null = null;

  constructor(options: VideoEncodingConfig, private interval: number, private limit: number) {
    this.source = new EncodedVideoPacketSource(options.codec);
    this.lanes = [0, 1].map(() => {
      const source = new VideoSampleSource({ ...options, onEncodedPacket: (packet, meta) => this.encoded(packet, meta) });
      const output = new Output({ format: new MkvOutputFormat(), target: new NullTarget() });
      output.addVideoTrack(source);
      return { source, output, chain: output.start() };
    });
  }

  private groupOf = (timestamp: number) => Math.floor(timestamp / this.interval + 1e-4);

  private fail = (error: unknown) => { this.error ??= error; this.wake(); };

  private encoded(packet: EncodedPacket, meta?: EncodedVideoChunkMetadata) {
    if (meta?.decoderConfig) {
      const { codec, description } = meta.decoderConfig;
      const key = `${codec} ${description ? new Uint8Array(ArrayBuffer.isView(description) ? description.buffer : description as ArrayBuffer) : ""}`;
      this.description ??= key;
      if (key !== this.description) return this.fail(new Error("The two encoders don't match."));
    }
    this.groups[this.groupOf(packet.timestamp)].packets.push([packet, meta]);
    this.held--;
    this.drain();
    this.wake();
  }

  private drain() {
    for (let group = this.groups[this.current]; group; group = this.groups[this.current]) {
      for (const [packet, meta] of group.packets.splice(0)) {
        group.written++;
        this.chain = this.chain.then(() => this.source.add(packet, meta));
        this.chain.catch(this.fail);
      }
      if (group.written < group.added || (this.current === this.groups.length - 1 && !this.finished)) return;
      this.current++;
    }
  }

  async add(sample: VideoSample) {
    while (this.held >= this.limit && !this.error) await new Promise<void>((resolve) => { this.wake = resolve; });
    if (this.error) throw this.error;
    const index = this.groupOf(sample.timestamp), lane = this.lanes[index % 2], keyFrame = !this.groups[index];
    const group = (this.groups[index] ??= { added: 0, written: 0, packets: [] });
    group.added++;
    this.held++;
    const copy = sample.clone();
    lane.chain = lane.chain.then(() => lane.source.add(copy, { keyFrame })).finally(() => copy.close());
    lane.chain.catch(this.fail);
  }

  async finish() {
    await Promise.all(this.lanes.map(async ({ chain, output }) => { await chain; await output.finalize(); }));
    this.finished = true;
    this.drain();
    await this.chain;
    if (this.error) throw this.error;
    this.source.close();
  }

  async cancel() {
    await Promise.all(this.lanes.map(({ output }) => output.cancel().catch(() => {})));
  }
}
