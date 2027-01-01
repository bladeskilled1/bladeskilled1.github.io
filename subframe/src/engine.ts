import type * as Wasm from "../public/engine/svpflow_wasm";
import accumulateCode from "./accumulate.wgsl?raw";
import { blendWindow, type Rational } from "./blur.ts";
import { engineOptions, interpRate, settingsWeights, type Settings } from "./settings.ts";

/** The parts of upstream's webgpu.js that are used here. */
type SmoothGpu = {
  output: GPUBuffer;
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
  private blender: GpuBlender | null = null;

  static async create(base: string, forceCpu = false): Promise<Engine> {
    const engine = new Engine();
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
    }
    this.blender.smooth.forgetBefore(Infinity);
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

  private dispatch(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(Math.ceil(this.bytes / 4 / 256));
    pass.end();
  }

  add(smoother: Wasm.WasmSmoother, frame: number, weight: number, gamma: number, first: boolean) {
    const params = new ArrayBuffer(32);
    new Uint32Array(params).set([this.bytes / 4, (this.width * this.height) / 4]);
    new Float32Array(params).set([weight, gamma], 2);
    new Uint32Array(params)[4] = first ? 1 : 0;
    this.device.queue.writeBuffer(this.uniform, 0, params);
    const encoder = this.device.createCommandEncoder();
    const temporary = this.smooth.encode(smoother, frame, encoder);
    this.dispatch(encoder, this.accumulatePass);
    this.device.queue.submit([encoder.finish()]);
    for (const texture of temporary) texture.destroy();
  }

  async finish(length: number): Promise<Uint8Array<ArrayBuffer>> {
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
    for (const buffer of [this.uniform, this.sum, ...this.idle]) buffer.destroy();
  }
}

/** Motion vectors between neighbouring source frames. Only depends on the picture, so previews can reuse it. */
export class Motion {
  readonly builder: Wasm.WasmSuper;
  readonly analyser: Wasm.WasmAnalyser;
  private supers = new Map<number, Wasm.WasmSuperFrame>();
  private vectors = new Map<number, Uint8Array>();

  constructor(engine: Engine, width: number, height: number, private frames: number, options: { supers: string; analyse: string }) {
    this.builder = engine.wasm.WasmSuper.with_options(width, height, options.supers);
    this.analyser = engine.wasm.WasmAnalyser.with_options(this.builder, options.analyse);
  }

  async super(k: number, load: Load) {
    let frame = this.supers.get(k);
    if (!frame) this.supers.set(k, (frame = this.builder.build(await load(k))));
    return frame;
  }

  async between(k: number, load: Load) {
    let vectors = this.vectors.get(k);
    if (!vectors) {
      const current = await this.super(k, load);
      const next = await this.super(Math.min(k + 1, this.frames - 1), load);
      this.vectors.set(k, (vectors = this.analyser.analyse(current, next)));
    }
    return vectors;
  }

  forgetBefore(k: number) {
    for (const [key, frame] of this.supers) if (key < k) { frame.free(); this.supers.delete(key); }
    for (const key of this.vectors.keys()) if (key < k) this.vectors.delete(key);
  }

  free() {
    this.forgetBefore(Infinity);
    this.analyser.free();
    this.builder.free();
  }
}

export type Clip = { width: number; height: number; fps: Rational; frames: number };

export const motionOptions = (engine: Engine, clip: Clip, s: Settings) =>
  engineOptions(s, interpRate(s, clip.fps), engine.device !== null);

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

  private constructor(private engine: Engine, private clip: Clip, private s: Settings, private motion: Motion,
    private smoother: Wasm.WasmSmoother, private gpu: GpuBlender | null) {
    this.rate = interpRate(s, clip.fps);
    this.weights = settingsWeights(s, clip.fps);
    this.subframes = smoother.output_frames();
    this.outputFrames = Math.max(1, Math.round((clip.frames * clip.fps.den * s.outFps) / clip.fps.num));
  }

  static async create(engine: Engine, clip: Clip, s: Settings, motion: Motion) {
    const smoother = new engine.wasm.WasmSmoother(motion.analyser, clip.width, clip.height,
      clip.fps.num, clip.fps.den, clip.frames, motionOptions(engine, clip, s).smooth);
    return new Blurrer(engine, clip, s, motion, smoother, await engine.blenderFor(clip.width, clip.height));
  }

  private window(n: number) {
    return blendWindow(n, this.rate, this.s.outFps, this.weights, this.subframes);
  }

  /** Source frames that output frame `n` may read, both ends included. Neither end ever moves back as `n` grows. */
  sources(n: number): [number, number] {
    const window = this.window(n);
    const [first] = this.smoother.plan(window[0][0]);
    const [last] = this.smoother.plan(window[window.length - 1][0]);
    // The engine looks at up to REACH pairs either side, but only for some phases. Always allowing for
    // them keeps a frame that lands on a source frame from dropping what the frame after it needs.
    return [Math.max(0, first - REACH), Math.min(this.clip.frames - 1, last + REACH + 1)];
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
    for (const [subframe, weight] of this.window(n)) {
      await this.prepare(subframe, load);
      if (this.gpu) this.gpu.add(this.smoother, subframe, weight, this.s.gamma, first);
      else this.addOnCpu(subframe, weight, first);
      first = false;
    }
    const pixels = this.gpu ? this.gpu.finish(this.smoother.frame_len()) : Promise.resolve(this.resolveOnCpu());
    // a cancelled render may never look at this
    pixels.catch(() => {});
    return { pixels };
  }

  forgetBefore(k: number) {
    this.gpu?.smooth.forgetBefore(k);
    this.smoother.forget_before(k);
    for (const set of [this.known, this.uploaded]) for (const key of set) if (key < k) set.delete(key);
  }

  private addOnCpu(subframe: number, weight: number, first: boolean) {
    this.smoother.render(subframe);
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
    this.gpu?.smooth.forgetBefore(Infinity);
    this.smoother.free();
  }
}
