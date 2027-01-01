import type { Shape, Span } from "./audio.ts";
import type { MixerReply, MixerRequest } from "./mixer.ts";
import type { Settings } from "./settings.ts";
import type { Request } from "./worker.ts";

type Shown = { time: number; source: VideoFrame; blurred: VideoFrame | null };
export type Scene = { settings: Settings; cuts: Span[]; spans: Span[]; sounds: (Shape & { source: number })[]; speed: number; seconds: number; blur: boolean; fps: number; needed: number };

export class Player {
  playing = false;
  rate = 1;
  shown = 0;
  private id = 0;
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private level = 1;
  private frames: Shown[] = [];
  private blocks: { start: number; data: Float32Array<ArrayBuffer> }[] = [];
  private voices = new Set<AudioBufferSourceNode>();
  private heard = false;
  private from = 0;
  private seconds = 0;
  private began: number | null = null;
  private byAudio = false;
  private ticked = 0;
  private asked = 0;

  constructor(private engine: (message: Request) => void, private mixer: (message: MixerRequest) => void,
    private show: (frame: Shown) => void, private moved: (time: number) => void, private ended: () => void) {}

  set volume(value: number) { this.level = value; if (this.gain) this.gain.gain.value = value; }

  async play(scene: Scene, from: number, rate = 1) {
    this.stop();
    const id = ++this.id;
    Object.assign(this, { playing: true, rate, from, seconds: scene.seconds, began: null, heard: false, shown: 0, ticked: 0, asked: performance.now() });
    if (!this.context) {
      this.context = new AudioContext({ sampleRate: 48000 });
      this.gain = this.context.createGain();
      this.gain.gain.value = this.level;
      this.gain.connect(this.context.destination);
    }
    const { settings, cuts, spans, sounds, speed, blur, fps, needed } = scene;
    this.engine({ type: "play", id, settings, cuts, time: from, blur, rate: fps, needed });
    this.mixer({ type: "play", id, spans, sounds, speed, mode: settings.audio, time: from });
    await Promise.race([this.context.resume(), new Promise((resolve) => setTimeout(resolve, 400))]);
    if (id === this.id && this.playing) requestAnimationFrame(this.step);
  }

  private now = () => (this.byAudio ? this.context!.currentTime - (this.context!.outputLatency || 0) : performance.now() / 1000);
  get time() { return this.began === null ? this.from : Math.min(this.seconds, this.from + Math.max(0, this.now() - this.began) * this.rate); }

  private step = () => {
    if (!this.playing) return;
    if (this.began === null && this.heard && (this.frames.length >= 6 || (this.frames.length && performance.now() - this.asked > 500))) {
      this.byAudio = this.context!.state === "running";
      this.began = this.byAudio ? this.context!.currentTime + 0.03 : this.now();
      for (const block of this.blocks.splice(0)) this.schedule(block);
    }
    const { time } = this;
    let used = 0, next: Shown | null = null;
    while (this.frames.length && this.frames[0].time <= time + 1e-4) {
      next?.source.close();
      next?.blurred?.close();
      next = this.frames.shift()!;
      used++;
    }
    if (next) { this.shown++; this.show(next); }
    if (used || performance.now() - this.ticked > 100) {
      this.ticked = performance.now();
      this.engine({ type: "tick", id: this.id, time: this.began === null ? 0 : time, used });
    }
    this.moved(time);
    if (this.began !== null && time >= this.seconds - 1e-3) {
      this.stop();
      this.ended();
    } else requestAnimationFrame(this.step);
  };

  private schedule({ start, data }: { start: number; data: Float32Array<ArrayBuffer> }) {
    const length = data.length / 2, buffer = this.context!.createBuffer(2, length, 48000), at = this.began! + start / this.rate, { currentTime } = this.context!;
    for (const channel of [0, 1]) {
      const out = buffer.getChannelData(channel);
      for (let i = 0; i < length; i++) out[i] = data[i * 2 + channel];
    }
    const voice = this.context!.createBufferSource();
    voice.buffer = buffer;
    voice.playbackRate.value = this.rate;
    voice.connect(this.gain!);
    voice.onended = () => { this.voices.delete(voice); if (this.playing) this.mixer({ type: "more" }); };
    this.voices.add(voice);
    voice.start(Math.max(at, currentTime), Math.max(0, currentTime - at) * this.rate);
  }

  frame(id: number, frame: Shown) {
    if (id === this.id && this.playing) this.frames.push(frame);
    else { frame.source.close(); frame.blurred?.close(); }
  }

  block(reply: MixerReply) {
    if (!("id" in reply) || reply.id !== this.id || !this.playing) return;
    this.heard = true;
    if (reply.type !== "block") return;
    if (this.began === null) this.blocks.push(reply);
    else if (this.byAudio) this.schedule(reply);
    else this.mixer({ type: "more" });
  }

  stop() {
    if (!this.playing) return;
    this.playing = false;
    this.engine({ type: "stop" });
    this.mixer({ type: "stop" });
    for (const voice of this.voices) { voice.onended = null; voice.stop(); }
    this.voices.clear();
    for (const { source, blurred } of this.frames.splice(0)) { source.close(); blurred?.close(); }
    this.blocks = [];
  }
}
