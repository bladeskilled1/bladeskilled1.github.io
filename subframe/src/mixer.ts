import { ALL_FORMATS, AudioSampleSink, BlobSource, CanvasSink, EncodedPacketSink, Input, type InputAudioTrack } from "mediabunny";
import { after, mix, openSound, RATE, soundVoices, voices, type Shape, type Span } from "./audio.ts";
import { PEAKS } from "./peaks.ts";
import type { Settings } from "./settings.ts";

export type MixerRequest =
  | { type: "probe"; source: number; file: File; video: boolean }
  | { type: "play"; id: number; spans: Span[]; sounds: (Shape & { source: number })[]; speed: number; mode: Settings["audio"]; time: number }
  | { type: "more" } | { type: "stop" };
export type MixerReply =
  | { type: "peaks"; source: number; seconds: number; peaks: Uint8Array | null }
  | { type: "thumb"; time: number; image: ImageBitmap }
  | { type: "failed"; source: number; message: string }
  | { type: "block"; id: number; start: number; data: Float32Array<ArrayBuffer> }
  | { type: "silent"; id: number };


const AHEAD = 6, reply = (message: MixerReply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });
const opened = new Map<number, { input: Input; tracks: InputAudioTrack[]; start: number }>();
let playing = 0, credit = 0, wake = () => {};

async function findPeaks(track: InputAudioTrack, source: number, seconds: number) {
  const peaks = new Uint8Array(Math.ceil(seconds * PEAKS) + 1);
  for await (const sample of new AudioSampleSink(track).samples()) {
    if (!opened.has(source)) { sample.close(); return null; }
    const data = new Float32Array(sample.allocationSize({ planeIndex: 0, format: "f32" }) / 4), per = (sample.sampleRate * sample.numberOfChannels) / PEAKS;
    sample.copyTo(data, { planeIndex: 0, format: "f32" });
    const first = sample.timestamp * PEAKS;
    sample.close();
    for (let i = 0; i < data.length; i += 2) {
      const at = (first + i / per) | 0, value = Math.min(255, Math.abs(data[i]) * 255);
      if (value > peaks[at]) peaks[at] = value;
    }
  }
  return peaks;
}

async function thumbs(input: Input, seconds: number) {
  const track = await input.getPrimaryVideoTrack();
  if (!track) return;
  const packets = new EncodedPacketSink(track), height = 48, width = Math.round(((await track.getDisplayWidth()) / (await track.getDisplayHeight())) * height);
  const start = await track.getFirstTimestamp(), times = new Set<number>(), count = Math.min(80, Math.ceil(seconds * 2) + 1);
  for (let i = 0; i < count; i++) {
    const packet = await packets.getKeyPacket(start + (i / count) * seconds);
    if (packet) times.add(packet.timestamp);
  }
  if (seconds < 30 && times.size < count / 2) for (let i = 0; i < count; i++) times.add(start + (i / count) * seconds);
  for await (const made of new CanvasSink(track, { width, height, fit: "fill" }).canvasesAtTimestamps([...times].sort((a, b) => a - b))) {
    if (!made || opened.get(0)?.input !== input) continue;
    const image = (made.canvas as OffscreenCanvas).transferToImageBitmap();
    reply({ type: "thumb", time: made.timestamp - start, image }, [image]);
  }
}

async function probe(source: number, file: File, video: boolean) {
  if (video) {
    for (const { input } of opened.values()) input.dispose();
    opened.clear();
  }
  try {
    if (video) {
      const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS }), primary = await input.getPrimaryAudioTrack();
      const picture = await input.getPrimaryVideoTrack(), start = picture ? await picture.getFirstTimestamp() : 0, seconds = (await input.computeDuration()) - start;
      const all = primary ? [primary, ...(await input.getAudioTracks()).filter((track) => track !== primary)] : [];
      const tracks = (await Promise.all(all.map(async (track) => ((await track.canDecode()) ? track : null)))).filter((track) => track !== null);
      opened.set(source, { input, tracks, start });
      thumbs(input, seconds).catch(() => {});
      const peaks = tracks.length ? await findPeaks(tracks[0], source, seconds + start) : null;
      reply({ type: "peaks", source, seconds, peaks: peaks && start ? peaks.slice(Math.round(start * PEAKS)) : peaks });
      return;
    }
    const { input, track } = await openSound(file), seconds = await track.computeDuration();
    opened.set(source, { input, tracks: [track], start: 0 });
    reply({ type: "peaks", source, seconds, peaks: null });
    reply({ type: "peaks", source, seconds, peaks: await findPeaks(track, source, seconds) });
  } catch (error) {
    reply({ type: "failed", source, message: (error as Error).message });
  }
}

async function play({ id, spans, sounds, speed, mode, time }: Extract<MixerRequest, { type: "play" }>) {
  const clip = opened.get(0), seconds = spans.reduce((sum, { from, to }) => sum + (to - from) / speed, 0) - time;
  const rest = after(spans.map((span) => ({ ...span, from: span.from + (clip?.start ?? 0), to: span.to + (clip?.start ?? 0) })), sounds, speed, time);
  const heard = rest.sounds.flatMap((sound) => {
    const media = opened.get(sound.source);
    return media?.tracks.length ? [{ ...sound, skip: sound.skip + media.start, track: media.tracks[0] }] : [];
  });
  const tracks = mode === "none" || !clip ? [] : mode === "first" ? clip.tracks.slice(0, 1) : clip.tracks;
  const lane = [...(await Promise.all(tracks.map((track) => voices(track, rest.spans, speed)))).flat(), ...await soundVoices(heard, seconds)];
  if (!lane.length) return reply({ type: "silent", id });
  const block = RATE / 4, total = Math.round(seconds * RATE);
  try {
    for (let start = 0; start < total && playing === id; start += block) {
      const data = await mix(lane, start, Math.min(block, total - start));
      while (!credit && playing === id) await new Promise<void>((resolve) => { wake = resolve; });
      if (playing !== id) break;
      credit--;
      reply({ type: "block", id, start: start / RATE, data }, [data.buffer]);
    }
  } finally {
    await Promise.all(lane.map((voice) => voice.close()));
  }
}

self.onmessage = ({ data }: MessageEvent<MixerRequest>) => {
  if (data.type === "probe") probe(data.source, data.file, data.video);
  else if (data.type === "more") { credit++; wake(); }
  else {
    playing = data.type === "play" ? data.id : 0;
    credit = AHEAD;
    wake();
    if (data.type === "play") play(data).catch(() => reply({ type: "silent", id: data.id }));
  }
};
