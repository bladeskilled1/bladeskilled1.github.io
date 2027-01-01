import type * as Wasm from "../public/engine/svpflow_wasm";
import accumulateCode from "./accumulate.wgsl?raw";
import { FusedBlend } from "./fused.ts";
import { blendWindow, type Rational } from "./blur.ts";
import { difference, FINE, retime, RUN } from "./dedup.ts";
import { grade } from "./grade.ts";
import { canHalve, doubleHeader, doubleVectors, halve } from "./half.ts";
import { applyImage, applyStill, loadMask, spread, stillMask, type Mask } from "./mask.ts";
import { blendRate, engineOptions, inputRate, interpRate, maskMode, settingsWeights, speedOf, type Settings } from "./settings.ts";

/** The parts of upstream's webgpu.js that are used here. */
type SmoothGpu = {
  output: GPUBuffer;
  sources: Map<number, { texture: GPUTexture; linear: GPUTexture }>;
  uploadSource(k: number, frame: Uint8Array): void;
  forgetBefore(k: number): void;
  encode(smoother: Wasm.WasmSmoother, frame: number, encoder: GPUCommandEncoder): GPUTexture[];
};

function createMemory(): WebAssembly.Memory {
  for (const maximum of [65536, 32768]) {
    try { return new WebAssembly.Memory({ initial: 18, maximum, shared: true }); } catch {}
  }
  return new WebAssembly.Memory({ initial: 18, maximum: 16384, shared: true });
}

/** Loads source frame `k` as tightly packed I420. */
export type Load = (k: number) => Promise<Uint8Array>;

export class Engine {
  wasm!: typeof Wasm;
  memory!: WebAssembly.Memory;
  device: GPUDevice | null = null;
  private smoothGpu: any;
  private base = "";
  private blender: GpuBlender | null = null;

  static async create(base: string, forceCpu = false): Promise<Engine> {
    const engine = new Engine();
    engine.base = base;
    engine.wasm = await import(/* @vite-ignore */ `${base}svpflow_wasm.js`);
    engine.memory = createMemory();
    await engine.wasm.default({ module_or_path: `${base}svpflow_wasm_bg.wasm`, memory: engine.memory });
    await engine.wasm.initThreadPool(Math.min(16, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)));
    const adapter = forceCpu ? null : await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (adapter) {
      const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
      engine.device = await adapter.requestDevice({ requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
      engine.smoothGpu = (await import(/* @vite-ignore */ `${base}webgpu.js`)).SmoothGpu;
    }
    return engine;
  }

  async blenderFor(width: number, height: number): Promise<GpuBlender | null> {
    if (!this.device) return null;
    if (this.blender?.width !== width || this.blender.height !== height) {
      this.blender?.destroy();
      this.blender = null;
      const smooth = await this.smoothGpu.create(this.device, { width, height });
      this.blender = new GpuBlender(this.device, smooth, width, height);
      await this.blender.fuse(this.base);
    }
    this.blender.forgetBefore(Infinity);
    return this.blender;
  }
}

/** Renders interpolated frames on the GPU and keeps only their running weighted sum. */
class GpuBlender {
  private error: string | null = null;
  private accumulatePass: GPUComputePipeline;
  private resolvePass: GPUComputePipeline;
  private uniform: GPUBuffer;
  private sum: GPUBuffer;
  private group: GPUBindGroup;
  private idle: GPUBuffer[] = [];
  private fused: FusedBlend | null = null;
  private readonly bytes: number;

  constructor(private device: GPUDevice, readonly smooth: SmoothGpu, readonly width: number, readonly height: number) {
    this.bytes = Math.ceil((width * height * 3) / 8) * 4;
    device.onuncapturederror = (event) => { this.error ??= event.error.message; };
    device.lost.then((info) => { this.error ??= `The GPU stopped responding (${info.message || info.reason})`; });
    const module = device.createShaderModule({ code: accumulateCode });
    const layout = device.createBindGroupLayout({
      entries: (["uniform", "storage", "storage"] as const).map((type, binding) => (
        { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
    });
    const pipeline = (entryPoint: string) => device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint },
    });
    this.accumulatePass = pipeline("accumulate");
    this.resolvePass = pipeline("resolve");
    this.uniform = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sum = device.createBuffer({ size: this.bytes * 4, usage: GPUBufferUsage.STORAGE });
    this.group = device.createBindGroup({
      layout, entries: [this.uniform, smooth.output, this.sum].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
  }

  async fuse(base: string) {
    this.fused = await FusedBlend.create(this.device, base, this.width, this.height, this.sum, this.smooth.output, this.smooth.sources);
  }

  setMask(mask: Mask | null) { this.fused?.setMask(mask); }

  forgetBefore(k: number) {
    this.smooth.forgetBefore(k);
    this.fused?.forgetBefore(k);
  }

  private writeParams(weight: number, gamma: number, first: boolean) {
    const params = new ArrayBuffer(32);
    new Uint32Array(params).set([this.bytes / 4, (this.width * this.height) / 4]);
    new Float32Array(params).set([weight, gamma], 2);
    new Uint32Array(params)[4] = first ? 1 : 0;
    this.device.queue.writeBuffer(this.uniform, 0, params);
  }

  private dispatch(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(Math.ceil(this.bytes / 4 / 256));
    pass.end();
  }

  add(smoother: Wasm.WasmSmoother, frame: number, weight: number, gamma: number, first: boolean) {
    if (this.fused) {
      if (first) this.fused.begin();
      if (this.fused.add(smoother, frame, weight, gamma)) return;
      first = this.fused.flush(gamma);
      if (!this.fused.masked) this.fused.started();
    }
    const encoder = this.device.createCommandEncoder();
    const temporary = this.smooth.encode(smoother, frame, encoder);
    if (!this.fused?.masked) {
      this.writeParams(weight, gamma, first);
      this.dispatch(encoder, this.accumulatePass);
    }
    this.device.queue.submit([encoder.finish()]);
    if (this.fused?.masked) this.fused.patch(smoother, frame, weight, gamma);
    for (const texture of temporary) texture.destroy();
  }

  async finish(length: number, gamma: number): Promise<Uint8Array<ArrayBuffer>> {
    this.fused?.flush(gamma);
    this.writeParams(0, gamma, false);
    const readback = this.idle.pop()
      ?? this.device.createBuffer({ size: this.bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = this.device.createCommandEncoder();
    this.dispatch(encoder, this.resolvePass);
    encoder.copyBufferToBuffer(this.smooth.output, 0, readback, 0, this.bytes);
    this.device.queue.submit([encoder.finish()]);
    try {
      await readback.mapAsync(GPUMapMode.READ);
    } catch (error) {
      throw new Error(this.error ?? String(error));
    }
    if (this.error) throw new Error(this.error);
    const result = new Uint8Array(readback.getMappedRange()).slice(0, length);
    readback.unmap();
    this.idle.push(readback);
    return result;
  }

  destroy() {
    this.smooth.forgetBefore(Infinity);
    this.fused?.destroy();
    for (const buffer of [this.uniform, this.sum, ...this.idle]) buffer.destroy();
  }
}

type EngineOptions = ReturnType<typeof engineOptions>;

/** Motion vectors between neighbouring source frames. Only depends on the picture, so previews can reuse it. */
export class Motion {
  readonly builder: Wasm.WasmSuper;
  readonly analyser: Wasm.WasmAnalyser;
  private supers = new Map<number, Wasm.WasmSuperFrame>();
  private vectors = new Map<number, Uint8Array>();
  private small: { builder: Wasm.WasmSuper; analyser: Wasm.WasmAnalyser; header: Int32Array; full: Int32Array } | null = null;

  constructor(engine: Engine, private width: number, private height: number, private frames: number, options: EngineOptions) {
    const { WasmSuper, WasmAnalyser } = engine.wasm;
    if (options.half && canHalve(width, height)) {
      const made: { free(): void }[] = [];
      const keep = <T extends { free(): void }>(made_: T) => { made.push(made_); return made_; };
      try {
        const builder = keep(WasmSuper.with_options(width / 2, height / 2, options.supers));
        const analyser = keep(WasmAnalyser.with_options(builder, options.half.small));
        const fullBuilder = keep(WasmSuper.with_options(width, height, options.half.supers));
        const fullAnalyser = keep(WasmAnalyser.with_options(fullBuilder, options.half.analyse));
        const header = analyser.vector_header(), full = doubleHeader(header);
        if (fullAnalyser.vector_header().every((value, i) => value === full[i])) {
          this.small = { builder, analyser, header, full };
          this.builder = fullBuilder;
          this.analyser = fullAnalyser;
          return;
        }
      } catch {}
      for (const object of made) object.free();
    }
    this.builder = WasmSuper.with_options(width, height, options.supers);
    this.analyser = WasmAnalyser.with_options(this.builder, options.analyse);
  }

  async super(k: number, load: Load) {
    let frame = this.supers.get(k);
    if (!frame) {
      const source = await load(k);
      frame = this.small ? this.small.builder.build(halve(source, this.width, this.height)) : this.builder.build(source);
      this.supers.set(k, frame);
    }
    return frame;
  }

  async between(k: number, load: Load) {
    let vectors = this.vectors.get(k);
    if (!vectors) {
      const current = await this.super(k, load);
      const next = await this.super(Math.min(k + 1, this.frames - 1), load);
      vectors = (this.small?.analyser ?? this.analyser).analyse(current, next);
      if (this.small) doubleVectors(vectors, this.small.header, this.small.full);
      this.vectors.set(k, vectors);
    }
    return vectors;
  }

  forgetBefore(k: number) {
    for (const [key, frame] of this.supers) if (key < k) { frame.free(); this.supers.delete(key); }
    for (const key of this.vectors.keys()) if (key < k) this.vectors.delete(key);
  }

  free() {
    this.forgetBefore(Infinity);
    this.small?.analyser.free();
    this.small?.builder.free();
    this.analyser.free();
    this.builder.free();
  }
}

export type Clip = { width: number; height: number; fps: Rational; frames: number };

export const usesGpu = (engine: Engine, clip: Clip, s: Settings) =>
  engine.device !== null && !(maskMode(s) && clip.width % 8);

export function motionOptions(engine: Engine, clip: Clip, s: Settings, fine = 1) {
  const { num, den } = interpRate(s, clip.fps);
  return engineOptions(s, { num: num * fine, den }, usesGpu(engine, clip, s));
}

/** The most neighbouring pairs the engine's scene detection reads, see `vector_reach` in open-svpflow. */
const REACH = 2;

/** Produces blurred output frames. Frames must be asked for in ascending order. */
export class Blurrer {
  readonly outputFrames: number;
  private readonly subframes: number;
  private readonly weights: number[];
  private readonly rate: Rational;
  private known = new Set<number>();
  private uploaded = new Set<number>();
  private sum: Float32Array | null = null;
  private repeats = new Map<number, boolean>();
  private stills = new Map<number, Uint16Array>();
  private image: Uint16Array | null = null;
  private readonly fine: number;
  private readonly perFrame: number;

  private constructor(private engine: Engine, private clip: Clip, private s: Settings, private motion: Motion,
    private smoother: Wasm.WasmSmoother, private gpu: GpuBlender | null, private mask: Mask | null, private limit: number) {
    this.rate = blendRate(s, clip.fps);
    this.weights = settingsWeights(s, clip.fps);
    const from = inputRate(s, clip.fps), to = interpRate(s, clip.fps);
    this.perFrame = (to.num * from.den) / (to.den * from.num);
    this.fine = limit ? FINE : 1;
    this.subframes = Math.max(1, Math.floor(smoother.output_frames() / this.fine));
    this.outputFrames = Math.max(1, Math.round((clip.frames * clip.fps.den * s.outFps) / (clip.fps.num * speedOf(s))));
  }

  static async create(engine: Engine, clip: Clip, s: Settings, motion: Motion, limit = 0) {
    const fps = inputRate(s, clip.fps);
    const smoother = new engine.wasm.WasmSmoother(motion.analyser, clip.width, clip.height,
      fps.num, fps.den, clip.frames, motionOptions(engine, clip, s, limit ? FINE : 1).smooth);
    try {
      const mode = maskMode(s);
      const mask: Mask | null = mode === 1 ? { limits: [s.maskLimit, s.maskEdge, s.maskTolerance / 100] }
        : mode === 2 ? { image: await loadMask(s.maskImage, clip.width, clip.height, s.maskSoft) } : null;
      const gpu = usesGpu(engine, clip, s) ? await engine.blenderFor(clip.width, clip.height) : null;
      gpu?.setMask(mask);
      return new Blurrer(engine, clip, s, motion, smoother, gpu, mask, limit);
    } catch (error) {
      smoother.free();
      throw error;
    }
  }

  private window(n: number) {
    return blendWindow(n, this.rate, this.s.outFps, this.weights, this.subframes);
  }

  /** Source frames that output frame `n` may read, both ends included. Neither end ever moves back as `n` grows. */
  sources(n: number): [number, number] {
    const window = this.window(n);
    const [first] = this.smoother.plan(window[0][0] * this.fine);
    const [last] = this.smoother.plan(window[window.length - 1][0] * this.fine);
    // The engine looks at up to REACH pairs either side, but only for some phases. Always allowing for
    // them keeps a frame that lands on a source frame from dropping what the frame after it needs.
    const run = this.limit ? RUN : 0;
    return [Math.max(0, first - Math.max(REACH, run + 1)), Math.min(this.clip.frames - 1, last + run + REACH + 1)];
  }

  private async moved(subframe: number, load: Load) {
    if (!this.limit) return subframe;
    const { width, height, frames } = this.clip, position = subframe / this.perFrame;
    const moved = await retime(position, frames, async (k) => {
      if (k < 1 || k >= frames) return false;
      if (!this.repeats.has(k)) this.repeats.set(k, difference(await load(k - 1), await load(k), width, height) < this.limit);
      return this.repeats.get(k)!;
    });
    return moved === position ? subframe * FINE : Math.round(moved * this.perFrame * FINE);
  }

  private async prepare(subframe: number, load: Load) {
    const [n0, n1, start, end] = this.smoother.plan(subframe);
    for (const k of [n0, n1]) {
      if (this.uploaded.has(k)) continue;
      if (this.gpu) this.gpu.smooth.uploadSource(k, await load(k));
      else if (this.smoother.uses_super()) this.smoother.set_super(k, await this.motion.super(k, load));
      else this.smoother.set_source(k, await load(k));
      this.uploaded.add(k);
    }
    for (let k = start; k < end; k++) {
      if (this.known.has(k)) continue;
      this.smoother.set_vectors(k, await this.motion.between(k, load));
      this.known.add(k);
    }
  }

  /** Resolves once the GPU has the work; `pixels` resolves with the I420 frame. */
  async render(n: number, load: Load): Promise<{ pixels: Promise<Uint8Array<ArrayBuffer>> }> {
    const [from, to] = this.sources(n);
    for (let k = from; k <= to; k++) await load(k);
    let first = true;
    for (const [index, weight] of this.window(n)) {
      const subframe = await this.moved(index, load);
      await this.prepare(subframe, load);
      if (this.gpu) this.gpu.add(this.smoother, subframe, weight, this.s.gamma, first);
      else {
        this.smoother.render(subframe);
        if (this.mask) await this.maskOnCpu(subframe, load);
        this.addOnCpu(weight, first);
      }
      first = false;
    }
    const blended = this.gpu ? this.gpu.finish(this.smoother.frame_len(), this.s.gamma) : Promise.resolve(this.resolveOnCpu());
    const pixels = this.s.grading
      ? blended.then((frame) => { grade(frame, this.clip.width, this.clip.height, this.s); return frame; }) : blended;
    // a cancelled render may never look at this
    pixels.catch(() => {});
    return { pixels };
  }

  forgetBefore(k: number) {
    this.gpu?.forgetBefore(k);
    this.smoother.forget_before(k);
    for (const map of [this.stills, this.repeats]) for (const key of map.keys()) if (key < k) map.delete(key);
    for (const set of [this.known, this.uploaded]) for (const key of set) if (key < k) set.delete(key);
  }

  private async maskOnCpu(subframe: number, load: Load) {
    const { width, height } = this.clip, [n0, n1] = this.smoother.plan(subframe);
    const time = subframe / (this.perFrame * this.fine) - n0;
    if (time < 1 / 512 || time > 1) return;
    const a = await load(n0), b = await load(n1);
    const frame = new Uint8Array(this.engine.memory.buffer, this.smoother.output_ptr(), this.smoother.frame_len());
    if ("image" in this.mask!) return applyImage(frame, a, this.image ??= spread(this.mask.image, width, height));
    if (!this.stills.has(n0)) this.stills.set(n0, spread(stillMask(a, b, width, height, this.mask!.limits), width, height));
    applyStill(frame, a, b, this.stills.get(n0)!, Math.round(time * 256) / 256);
  }

  private addOnCpu(weight: number, first: boolean) {
    const length = this.smoother.frame_len();
    const luma = this.clip.width * this.clip.height;
    const frame = new Uint8Array(this.engine.memory.buffer, this.smoother.output_ptr(), length);
    const sum = (this.sum ??= new Float32Array(length));
    if (first) sum.fill(0);
    const curve = Float32Array.from({ length: 256 }, (_, v) => weight * (v / 255) ** this.s.gamma);
    const scale = weight / 255;
    for (let i = 0; i < luma; i++) sum[i] += curve[frame[i]];
    for (let i = luma; i < length; i++) sum[i] += scale * frame[i];
  }

  private resolveOnCpu() {
    const sum = this.sum!;
    const luma = this.clip.width * this.clip.height;
    const out = new Uint8Array(sum.length);
    const inverse = 1 / this.s.gamma;
    for (let i = 0; i < sum.length; i++) {
      const value = inverse !== 1 && i < luma ? sum[i] ** inverse : sum[i];
      out[i] = Math.min(255, value * 255 + 0.5);
    }
    return out;
  }

  free() {
    this.gpu?.forgetBefore(Infinity);
    this.smoother.free();
  }
}
