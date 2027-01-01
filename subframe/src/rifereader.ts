import { difference, retime, RUN } from "./dedup.ts";
import type { Clip, Load } from "./engine.ts";
import { applyImage, applyStill, spread, stillMask, type Mask } from "./mask.ts";
import type { FrameReader } from "./media.ts";
import type { Rife } from "./rife.ts";

const LANES = 3;
const same = (a: Uint8Array, b: Uint8Array) => a === b || a.every((value, i) => value === b[i]);

export class RifeReader {
  private made = new Map<number, Promise<Uint8Array>>();
  private repeats = new Map<number, boolean>();
  private stills = new Map<number, Uint16Array>();
  private image: Uint16Array | null = null;
  private lanes: Promise<unknown>[] = Array(LANES).fill(Promise.resolve());
  private turn = 0;

  static range(source: Clip, clip: Clip, from: number, to: number, limit: number): [number, number] {
    const step = RifeReader.step(source, clip), run = limit ? RUN + 1 : 0;
    return [Math.min(source.frames - 1, Math.max(0, Math.floor(from * step + 1e-6) - run)), Math.min(source.frames - 1, Math.floor(to * step + 1e-6) + 1 + run)];
  }

  private static step = (source: Clip, clip: Clip) => (source.fps.num * clip.fps.den) / (source.fps.den * clip.fps.num);

  constructor(private reader: FrameReader, private rife: Rife, private source: Clip, private clip: Clip, private mask: Mask | null, private limit: number) {}

  get colour() { return this.reader.colour; }

  load: Load = (n) => {
    let frame = this.made.get(n);
    if (!frame) {
      frame = this.make(n);
      frame.catch(() => {});
      this.made.set(n, frame);
    }
    return frame;
  };

  original: Load = (n) => this.reader.load(Math.min(this.source.frames - 1, Math.floor(n * RifeReader.step(this.source, this.clip) + 1e-6)));

  private repeat = async (k: number) => {
    const { width, height, frames } = this.source;
    if (k < 1 || k >= frames) return false;
    if (!this.repeats.has(k)) this.repeats.set(k, difference(await this.reader.load(k - 1), await this.reader.load(k), width, height) < this.limit);
    return this.repeats.get(k)!;
  };

  private async make(n: number) {
    const { width, height, frames } = this.source;
    let position = n * RifeReader.step(this.source, this.clip);
    if (this.limit) position = await retime(position, frames, this.repeat);
    const k = Math.floor(position + 1e-6), time = position - k;
    if (time < 1e-4 || k >= frames - 1) return this.reader.load(Math.min(k, frames - 1));
    const [a, b] = await Promise.all([this.reader.load(k), this.reader.load(k + 1)]);
    if (same(a, b)) return a;
    const lane = this.turn++ % LANES, made = this.lanes[lane].then(() => this.rife.between(k, a, b, time));
    this.lanes[lane] = made.catch(() => {});
    const out = await made;
    if (this.mask && "image" in this.mask) applyImage(out, a, this.image ??= spread(this.mask.image, width, height));
    else if (this.mask) {
      if (!this.stills.has(k)) this.stills.set(k, spread(stillMask(a, b, width, height, this.mask.limits), width, height));
      applyStill(out, a, b, this.stills.get(k)!, Math.round(time * 256) / 256);
    }
    return out;
  }

  forgetBefore(n: number) {
    for (const key of this.made.keys()) if (key < n) this.made.delete(key);
    const [k] = RifeReader.range(this.source, this.clip, n, n, this.limit);
    for (const map of [this.repeats, this.stills]) for (const key of map.keys()) if (key < k) map.delete(key);
    this.reader.forgetBefore(k);
    this.rife.forgetBefore(k);
  }

  async close() {
    await Promise.all([...this.made.values()].map((frame) => frame.catch(() => {})));
    this.rife.forgetBefore(Infinity);
    await this.reader.close();
  }
}
