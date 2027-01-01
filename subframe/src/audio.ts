import {
  ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, canEncodeAudio, EncodedAudioPacketSource, EncodedPacketSink,
  Input, Quality, type AudioCodec, type InputAudioTrack, type Output,
} from "mediabunny";
import type { Settings } from "./settings.ts";

export type Shape = { start: number; skip: number; length: number; speed: number; volume: number; fadeIn: number; fadeOut: number; played?: number };
export type Sound = Shape & { file: File; follow: boolean };
export type Span = { from: number; to: number; volume?: number };
export type Heard = Shape & { track: InputAudioTrack };
export const RATE = 48000;
const BLOCK = RATE / 2, PHASES = 256;

export function after<T extends Shape>(spans: Span[], sounds: T[], speed: number, time: number) {
  let at = 0;
  return {
    spans: spans.flatMap((span) => {
      const start = at, length = (span.to - span.from) / speed;
      at += length;
      return at <= time ? [] : [{ ...span, from: span.from + Math.max(0, time - start) * speed }];
    }),
    sounds: sounds.filter(({ start, length }) => start + length > time).map((sound) => {
      const played = Math.max(0, time - sound.start);
      return { ...sound, start: Math.max(0, sound.start - time), skip: sound.skip + played * sound.speed, length: sound.length - played, played };
    }),
  };
}

export async function openSound(file: File) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryAudioTrack().catch(() => null);
  if (track && await track.canDecode()) return { input, track };
  input.dispose();
  throw new Error(`This browser can't read the audio in ${file.name}.`);
}

export function kernel(step: number) {
  const cutoff = Math.min(1, 1 / step), half = Math.min(96, Math.ceil(16 / cutoff)), table = new Float32Array((PHASES + 1) * half * 2);
  for (let phase = 0; phase <= PHASES; phase++) {
    const row = table.subarray(phase * half * 2, (phase + 1) * half * 2);
    let sum = 0;
    for (let i = 0; i < row.length; i++) {
      const x = i - half + 1 - phase / PHASES, angle = Math.PI * x * cutoff;
      sum += row[i] = Math.abs(x) >= half ? 0 : (angle ? Math.sin(angle) / angle : 1) * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
    }
    for (let i = 0; i < row.length; i++) row[i] /= sum;
  }
  return { half, table };
}

export function toStereo(data: Float32Array, channels: number) {
  if (channels === 2) return data;
  const frames = data.length / channels, out = new Float32Array(frames * 2), side = Math.SQRT1_2;
  for (let i = 0, at = 0; i < frames; i++, at += channels) {
    const centre = channels === 1 ? data[at] : channels > 4 || channels === 3 ? data[at + 2] * side : 0, back = channels > 4 ? at + channels - 2 : at + 2;
    const rear = channels > 3;
    out[i * 2] = centre + (channels > 1 ? data[at] : 0) + (rear ? data[back] * side : 0);
    out[i * 2 + 1] = centre + (channels > 1 ? data[at + 1] : 0) + (rear ? data[back + 1] * side : 0);
  }
  return out;
}

class Voice {
  private samples: AsyncGenerator<AudioSample, void, unknown>;
  private data = new Float32Array(0);
  private first = 0;
  private end = 0;
  private done = false;
  private base: number;
  private step: number;
  private filter: ReturnType<typeof kernel> | null;
  private begin: number;
  private total: number;

  private closed = false;

  constructor(track: InputAudioTrack, private rate: number, { from, to }: Span, at: number, speed: number, private gain: number,
    private fade: { in: number; out: number; played: number } | null = null) {
    this.step = (rate * speed) / RATE;
    this.filter = this.step === 1 ? null : kernel(this.step);
    this.base = this.filter ? from * rate : Math.round(from * rate);
    this.begin = Math.round(at * RATE);
    this.total = Math.round(((to - from) / speed) * RATE);
    this.first = this.end = Math.floor(this.base) - 200;
    this.samples = new AudioSampleSink(track).samples(Math.max(0, from - 0.01), to + 0.01);
  }

  private async fill(start: number, end: number) {
    const keep = Math.min(this.end, Math.max(this.first, start));
    this.data.copyWithin(0, (keep - this.first) * 2, (this.end - this.first) * 2);
    this.first = keep;
    while (this.end < end && !this.done) {
      const { value: sample, done } = await this.samples.next();
      if (done || !sample) { this.done = true; return; }
      const raw = new Float32Array(sample.allocationSize({ planeIndex: 0, format: "f32" }) / 4);
      sample.copyTo(raw, { planeIndex: 0, format: "f32" });
      const stereo = toStereo(raw, sample.numberOfChannels), stamped = Math.round(sample.timestamp * this.rate);
      sample.close();
      const at = Math.abs(stamped - this.end) < this.rate / 100 ? this.end : stamped, skip = Math.max(0, this.first - at);
      const last = at + stereo.length / 2, needed = (last - this.first) * 2;
      if (last <= this.first) continue;
      if (needed > this.data.length) {
        const grown = new Float32Array(Math.max(needed, this.data.length * 2));
        grown.set(this.data.subarray(0, (this.end - this.first) * 2));
        this.data = grown;
      }
      if (at > this.end) this.data.fill(0, (this.end - this.first) * 2, (at - this.first) * 2);
      this.data.set(stereo.subarray(skip * 2), (at + skip - this.first) * 2);
      this.end = Math.max(this.end, last);
    }
  }

  async mix(out: Float32Array, start: number) {
    const from = Math.max(0, this.begin - start), to = Math.min(out.length / 2, this.begin + this.total - start);
    if (to <= from) {
      if (start >= this.begin + this.total && !this.closed) await this.close();
      return;
    }
    const place = (i: number) => this.base + (start + i - this.begin) * this.step, half = this.filter?.half ?? 0;
    await this.fill(Math.floor(place(from)) - half, Math.ceil(place(to)) + half + 1);
    const { data, first, fade } = this, count = this.end - first;
    let { gain } = this;
    for (let i = from; i < to; i++) {
      const position = place(i) - first, at = Math.floor(position);
      if (fade) {
        const done = start + i - this.begin, left = this.total - done;
        gain = this.gain * Math.min(1, fade.in ? (done + fade.played) / fade.in : 1, fade.out ? left / fade.out : 1);
      }
      if (!this.filter) {
        if (at >= 0 && at < count) { out[i * 2] += data[at * 2] * gain; out[i * 2 + 1] += data[at * 2 + 1] * gain; }
        continue;
      }
      const row = Math.round((position - at) * PHASES) * half * 2, { table } = this.filter;
      let left = 0, right = 0;
      for (let k = Math.max(0, half - 1 - at), last = Math.min(half * 2, count - at + half - 1); k < last; k++) {
        const weight = table[row + k], from = (at + k - half + 1) * 2;
        left += data[from] * weight;
        right += data[from + 1] * weight;
      }
      out[i * 2] += left * gain;
      out[i * 2 + 1] += right * gain;
    }
  }

  async close() {
    this.closed = true;
    await this.samples.return();
  }
}

function copy(output: Output, track: InputAudioTrack, codec: AudioCodec, { from, to }: Span, stopped: () => boolean) {
  const packets = new EncodedAudioPacketSource(codec);
  output.addAudioTrack(packets);
  return async () => {
    const sink = new EncodedPacketSink(track), decoderConfig = (await track.getDecoderConfig()) ?? undefined;
    const start = (await sink.getPacket(from)) ?? (await sink.getFirstPacket());
    if (start) {
      for await (const packet of sink.packets(start)) {
        if (stopped() || packet.timestamp >= to) break;
        if (packet.timestamp >= from) await packets.add(packet.clone({ timestamp: packet.timestamp - from }), { decoderConfig });
      }
    }
    packets.close();
  };
}

export async function voices(track: InputAudioTrack, spans: Span[], speed: number) {
  const rate = await track.getSampleRate();
  let at = 0;
  return spans.flatMap((span) => {
    const start = at;
    at += (span.to - span.from) / speed;
    return span.volume === 0 ? [] : [new Voice(track, rate, span, start, speed, span.volume ?? 1)];
  });
}

export const soundVoices = (sounds: Heard[], seconds: number) => Promise.all(sounds.filter(({ start, volume }) => start < seconds && volume > 0)
  .map(async ({ track, start, skip, length, speed, volume, fadeIn, fadeOut, played = 0 }) => {
    const kept = Math.min(length, seconds - start);
    return new Voice(track, await track.getSampleRate(), { from: skip, to: skip + kept * speed }, start, speed, volume,
      fadeIn || fadeOut ? { in: fadeIn * RATE, out: fadeOut * RATE, played: played * RATE } : null);
  }));

export async function mix(lane: Voice[], start: number, length: number) {
  const data = new Float32Array(length * 2);
  for (const voice of lane) await voice.mix(data, start);
  for (let i = 0; i < data.length; i++) data[i] = Math.min(1, Math.max(-1, data[i]));
  return data;
}

export async function addAudio(output: Output, tracks: InputAudioTrack[], mode: Settings["audio"], spans: Span[], speed: number,
  sounds: Heard[], stopped: () => boolean) {
  const jobs: (() => Promise<void>)[] = [], warnings: string[] = [], allowed = output.format.getSupportedAudioCodecs();
  const seconds = spans.reduce((sum, { from, to }) => sum + (to - from) / speed, 0), added = await soundVoices(sounds, seconds);
  const plain = spans.length === 1 && speed === 1 && (spans[0].volume ?? 1) === 1;
  const clip = mode === "none" || spans.every(({ volume }) => volume === 0) ? [] : mode === "first" ? tracks.slice(0, 1) : tracks;
  const groups = mode === "separate" ? clip.map((track) => [track]) : clip.length ? [clip] : [];
  const lanes: Voice[][] = [];
  for (const group of groups) {
    const codec = await group[0].getCodec();
    if (group.length === 1 && plain && (!added.length || mode === "separate") && codec && allowed.includes(codec)) {
      jobs.push(copy(output, group[0], codec, spans[0], stopped));
      continue;
    }
    const lane: Voice[] = [];
    for (const track of group) {
      if (await track.canDecode()) lane.push(...await voices(track, spans, speed));
      else warnings.push(`The clip's audio (${(await track.getCodec()) ?? "unknown codec"}) couldn't be read, so it was left out.`);
    }
    if (lane.length) lanes.push(lane);
  }
  if (added.length) {
    if (mode === "separate" || !lanes.length) lanes.push(added);
    else lanes[0].push(...added);
  }
  if (!lanes.length) return { jobs, warnings };
  const quality = new Quality("high");
  let codec: AudioCodec = "pcm-s16";
  for (const option of ["opus", "aac"] as const) {
    if (allowed.includes(option) && await canEncodeAudio(option, { numberOfChannels: 2, sampleRate: RATE, quality })) codec = option;
  }
  if (!allowed.includes(codec)) return { jobs, warnings: [...warnings, "This browser can't encode audio for this container, so this file is silent. Try MKV."] };
  for (const lane of lanes) {
    const target = new AudioSampleSource(codec === "pcm-s16" ? { codec } : { codec, quality });
    output.addAudioTrack(target);
    jobs.push(async () => {
      const total = Math.round(seconds * RATE);
      for (let start = 0; start < total && !stopped(); start += BLOCK) {
        const data = await mix(lane, start, Math.min(BLOCK, total - start));
        const sample = new AudioSample({ data, format: "f32", numberOfChannels: 2, sampleRate: RATE, timestamp: start / RATE });
        await target.add(sample);
        sample.close();
      }
      await Promise.all(lane.map((voice) => voice.close()));
      target.close();
    });
  }
  return { jobs, warnings };
}
