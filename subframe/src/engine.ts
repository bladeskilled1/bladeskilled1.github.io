import type * as Wasm from "../public/engine/svpflow_wasm";
import accumulateCode from "./accumulate.wgsl?raw";
import { FusedBlend } from "./fused.ts";
import { blendWindow, type Rational } from "./blur.ts";
import { difference, FINE, retime, RUN } from "./dedup.ts";
import { GpuSearch, searchPipelines, type Pipelines } from "./gpusearch.ts";
import { grade } from "./grade.ts";
import { canHalve, doubleHeader, halve, halved } from "./half.ts";
import { BT709, type Colour } from "./i420.ts";
import { applyLut, bake, GpuLut, type Baked } from "./lut.ts";
import { applyImage, applyStill, maskFor, spread, stillMask, type Mask } from "./mask.ts";
import { Rife } from "./rife.ts";
import { SearchPool, type Search } from "./search.ts";
import { Uploader, type Uploaded } from "./upload.ts";
import { blendRate, engineOptions, inputRate, interpRate, maskMode, settingsWeights, speedOf, type Settings } from "./settings.ts";

/** The parts of upstream's webgpu.js that are used here. */
type SmoothGpu = {
  output: GPUBuffer;
  sources: Map<number, Uploaded>;
  prepass: GPUComputePipeline;
  prepassLayout: GPUBindGroupLayout;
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
  pool!: SearchPool;
  private smoothGpu: any;
  private shader = "";
  private base = "";
  private blenders: GpuBlender[] = [];
  private rife: Rife | null = null;
  private searching: Pipelines | null = null;

  get gpuSearch() { return this.searching ??= searchPipelines(this.device!); }

  static async create(base: string, forceCpu = false): Promise<Engine> {
    const engine = new Engine();
    engine.base = base;
    engine.wasm = await import(/* @vite-ignore */ `${base}svpflow_wasm.js`);
    engine.memory = createMemory();
    engine.pool = new SearchPool(base);
    await engine.wasm.default({ module_or_path: `${base}svpflow_wasm_bg.wasm`, memory: engine.memory });
    await engine.wasm.initThreadPool(Math.min(16, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)));
    const adapter = forceCpu ? null : await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (adapter) {
      const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
      engine.device = await adapter.requestDevice({ requiredFeatures: adapter.features.has("float32-filterable") ? ["float32-filterable"] : [], requiredLimits: { maxBufferSize, maxStorageBufferBindingSize } });
      [engine.smoothGpu, engine.shader] = await Promise.all([
        import(/* @vite-ignore */ `${base}webgpu.js`).then(({ SmoothGpu }) => SmoothGpu), fetch(`${base}smooth.wgsl`).then((response) => response.text())]);
    }
    return engine;
  }

  async rifeFor(width: number, height: number) {
    if (this.rife?.width !== width || this.rife.height !== height) {
      this.dropRife();
      this.rife = await Rife.create(this.device!, `${this.base}../rife/`, width, height);
    }
    return this.rife;
  }

  dropRife() {
    this.rife?.destroy();
    this.rife = null;
  }

  async blenderFor(width: number, height: number): Promise<GpuBlender | null> {
    if (!this.device) return null;
    let blender = this.blenders.find((made) => made.width === width && made.height === height);
    if (!blender) {
      while (this.blenders.length > 1) this.blenders.pop()!.destroy();
      blender = new GpuBlender(this.device, new this.smoothGpu(this.device, this.shader, { width, height }), width, height);
      blender.fuse(this.shader);
    }
    this.blenders = [blender, ...this.blenders.filter((other) => other !== blender)];
    blender.watch();
    blender.forgetBefore(Infinity);
    return blender;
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
  readonly spare: Uint8Array<ArrayBuffer>[] = [];
  private fused: FusedBlend | null = null;
  private lut: GpuLut | null = null;
  private readonly bytes: number;
  readonly uploads: Uploader;

  constructor(private device: GPUDevice, readonly smooth: SmoothGpu, readonly width: number, readonly height: number) {
    this.bytes = Math.ceil((width * height * 3) / 8) * 4;
    this.uploads = new Uploader(device, smooth, width, height);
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

  watch() { this.device.onuncapturederror = (event) => { this.error ??= event.error.message; }; }

  fuse(shader: string) {
    this.fused = FusedBlend.create(this.device, shader, this.width, this.height, this.sum, this.smooth.output, this.smooth.sources);
  }

  flow(smoother: Wasm.WasmSmoother, frame: number, reach: number) { this.fused!.flow(smoother, frame, reach); }

  setMask(mask: Mask | null) { this.fused?.setMask(mask); }

  setLut(baked: Baked | null) {
    this.lut?.destroy();
    this.lut = baked && new GpuLut(this.device, this.smooth.output, this.width, this.height, baked);
  }

  forgetBefore(k: number) {
    this.uploads.forgetBefore(k);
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

  take = (k: number, frame: VideoFrame) => this.uploads.take(k, frame);

  get canFlow() { return this.fused !== null; }

  copy = (data: Frame): Frame => {
    const result = this.spare.pop() ?? new Uint8Array(data.length);
    result.set(data);
    return result;
  };

  async finish<T>(length: number, gamma: number, wrap: (data: Frame) => T, flow?: () => void): Promise<T> {
    this.fused?.flush(gamma);
    this.writeParams(0, gamma, false);
    const readback = this.idle.pop()
      ?? this.device.createBuffer({ size: this.bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    let encoder = this.device.createCommandEncoder();
    this.dispatch(encoder, this.resolvePass);
    if (flow) {
      this.device.queue.submit([encoder.finish()]);
      flow();
      encoder = this.device.createCommandEncoder();
    }
    this.lut?.encode(encoder);
    encoder.copyBufferToBuffer(this.smooth.output, 0, readback, 0, this.bytes);
    this.device.queue.submit([encoder.finish()]);
    try {
      await readback.mapAsync(GPUMapMode.READ);
    } catch (error) {
      throw new Error(this.error ?? String(error));
    }
    if (this.error) throw new Error(this.error);
    const result = wrap(new Uint8Array(readback.getMappedRange(), 0, length));
    readback.unmap();
    this.idle.push(readback);
    return result;
  }

  destroy() {
    this.uploads.destroy();
    this.fused?.destroy();
    this.lut?.destroy();
    for (const buffer of [this.uniform, this.sum, ...this.idle]) buffer.destroy();
  }
}

type Frame = Uint8Array<ArrayBuffer>;
type EngineOptions = ReturnType<typeof engineOptions>;

/** Motion vectors between neighbouring source frames. Only depends on the picture, so previews can reuse it. */
export class Motion {
  readonly builder!: Wasm.WasmSuper;
  readonly analyser!: Wasm.WasmAnalyser;
  private supers = new Map<number, Wasm.WasmSuperFrame>();
  private vectors = new Map<number, Promise<Uint8Array>>();
  private copies = new WeakMap<Uint8Array, Uint8Array>();
  private by = 1;
  private gpu: GpuSearch | null = null;
  private readonly session: number;
  private readonly pool: SearchPool;

  constructor(engine: Engine, private width: number, private height: number, private frames: number, options: EngineOptions) {
    const { WasmSuper, WasmAnalyser } = engine.wasm;
    this.pool = engine.pool;
    const make = (width: number, height: number, supers: string, analyse: string) => {
      const builder = WasmSuper.with_options(width, height, supers);
      try {
        return { builder, analyser: WasmAnalyser.with_options(builder, analyse) };
      } catch (error) {
        builder.free();
        throw error;
      }
    };
    const free = (made: ReturnType<typeof make>) => { made.analyser.free(); made.builder.free(); };
    let search: Search = { width, height, supers: options.supers, analyse: options.analyse };
    for (const { by, supers, small: analyse, analyse: whole } of options.shrunk) {
      if (this.by > 1 || !canHalve(width, height, by)) continue;
      try {
        const small = { width: width / by, height: height / by, supers: options.supers, analyse };
        const probe = make(small.width, small.height, small.supers, small.analyse);
        const header = probe.analyser.vector_header(), full = doubleHeader(header, by);
        free(probe);
        const made = make(width, height, supers, whole);
        if (made.analyser.vector_header().every((value, i) => value === full[i])) {
          this.by = by;
          ({ builder: this.builder, analyser: this.analyser } = made);
          search = { ...small, by, header, full };
        } else free(made);
      } catch {}
    }
    if (this.by === 1) ({ builder: this.builder, analyser: this.analyser } = make(width, height, options.supers, options.analyse));
    this.session = options.onGpu ? -1 : this.pool.open(search);
    if (options.onGpu) this.gpu = new GpuSearch(engine.device!, engine.gpuSearch, width, height, this.by, this.analyser.vector_header());
  }

  set uploader(uploads: Uploader) { if (this.gpu) this.gpu.upload = (k, frame) => uploads.add(k, frame); }

  get ahead() { return this.pool.size + 2; }

  async super(k: number, load: Load) {
    let frame = this.supers.get(k);
    if (!frame) {
      frame = this.builder.build(await load(k));
      this.supers.set(k, frame);
    }
    return frame;
  }

  private shared(frame: Uint8Array) {
    const { by, width, height } = this, cache = by > 1 ? halved : this.copies;
    let copy = cache.get(frame);
    if (copy?.length !== (width * height * 1.5) / (by * by)) {
      if (by > 1) copy = halve(frame, width, height, by);
      else (copy = new Uint8Array(new SharedArrayBuffer(frame.length))).set(frame);
      cache.set(frame, copy);
    }
    return copy;
  }

  between(k: number, load: Load) {
    let vectors = this.vectors.get(k);
    if (!vectors) {
      const next = Math.min(k + 1, this.frames - 1);
      vectors = Promise.all([load(k), load(next)]).then(([a, b]) => (this.gpu
        ? this.gpu.run(k, a, next, b) : this.pool.run(this.session, this.shared(a), this.shared(b))));
      vectors.catch(() => {});
      this.vectors.set(k, vectors);
    }
    return vectors;
  }

  forgetBefore(k: number) {
    for (const [key, frame] of this.supers) if (key < k) { frame.free(); this.supers.delete(key); }
    for (const key of this.vectors.keys()) if (key < k) this.vectors.delete(key);
    this.gpu?.forgetBefore(k);
  }

  keepOnly(held: { has(k: number): boolean }) {
    for (const [key, frame] of this.supers) if (!held.has(key)) { frame.free(); this.supers.delete(key); }
    for (const key of this.vectors.keys()) if (!held.has(key)) this.vectors.delete(key);
    this.gpu?.forgetBefore(Infinity);
  }

  free() {
    this.forgetBefore(Infinity);
    this.gpu?.free();
    this.pool.close(this.session);
    this.analyser.free();
    this.builder.free();
  }
}

export type Clip = { width: number; height: number; fps: Rational; frames: number };

export const usesGpu = (engine: Engine, clip: Clip, s: Settings) =>
  engine.device !== null && !(maskMode(s) && clip.width % 8);

export const searchesOnGpu = (engine: Engine, clip: Clip, s: Settings) => s.searchOn === "gpu" && usesGpu(engine, clip, s);

export const flows = (engine: Engine, clip: Clip, s: Settings) => s.flowBlur && s.flowAmount > 0 && engine.device !== null && clip.width % 8 === 0;

export function motionOptions(engine: Engine, clip: Clip, s: Settings, fine = 1) {
  const { num, den } = interpRate(s, clip.fps);
  return engineOptions(s, { num: num * fine, den }, usesGpu(engine, clip, s), searchesOnGpu(engine, clip, s));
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
  private lut: Baked | null = null;
  private readonly moving: boolean;
  private readonly flow: boolean;
  colour: () => Colour = () => BT709;

  private constructor(private engine: Engine, private clip: Clip, private s: Settings, private motion: Motion,
    private smoother: Wasm.WasmSmoother, private gpu: GpuBlender | null, private mask: Mask | null, private limit: number) {
    this.rate = blendRate(s, clip.fps);
    this.weights = settingsWeights(s, clip.fps);
    const from = inputRate(s, clip.fps), to = interpRate(s, clip.fps);
    this.perFrame = (to.num * from.den) / (to.den * from.num);
    this.flow = gpu !== null && gpu.canFlow && flows(engine, clip, s);
    this.fine = limit || this.flow ? FINE : 1;
    this.moving = s.interpolate || limit > 0 || this.flow;
    this.subframes = Math.max(1, Math.floor(smoother.output_frames() / this.fine));
    this.outputFrames = Math.max(1, Math.round((clip.frames * clip.fps.den * s.outFps) / (clip.fps.num * speedOf(s))));
  }

  static async create(engine: Engine, clip: Clip, s: Settings, motion: Motion, limit = 0) {
    const fps = inputRate(s, clip.fps);
    const smoother = new engine.wasm.WasmSmoother(motion.analyser, clip.width, clip.height,
      fps.num, fps.den, clip.frames, motionOptions(engine, clip, s, limit || flows(engine, clip, s) ? FINE : 1).smooth);
    try {
      const mask = await maskFor(s, clip.width, clip.height);
      const gpu = usesGpu(engine, clip, s) ? await engine.blenderFor(clip.width, clip.height) : null;
      gpu?.setMask(mask);
      if (gpu) motion.uploader = gpu.uploads;
      gpu?.setLut(null);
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
    const [last, next] = this.smoother.plan(window[window.length - 1][0] * this.fine);
    if (!this.moving) return [first, next];
    // The engine looks at up to REACH pairs either side, but only for some phases. Always allowing for
    // them keeps a frame that lands on a source frame from dropping what the frame after it needs.
    const run = this.limit ? RUN : 0;
    return [Math.max(0, first - Math.max(REACH, run + 1)), Math.min(this.clip.frames - 1, last + run + REACH + 1)];
  }

  private retimed(position: number, load: Load) {
    const { width, height, frames } = this.clip;
    return retime(position, frames, async (k) => {
      if (k < 1 || k >= frames) return false;
      if (!this.repeats.has(k)) this.repeats.set(k, difference(await load(k - 1), await load(k), width, height) < this.limit);
      return this.repeats.get(k)!;
    });
  }

  private async flowing(n: number, load: Load): Promise<[number, number]> {
    const { num, den } = this.rate, { s, perFrame } = this, { frames } = this.clip, perOutput = num / den / s.outFps;
    let position = Math.min(frames - 1.5, (n * perOutput) / perFrame), slope = 1;
    if (this.limit) {
      const from = Math.floor(position) + Math.min(0.9, position % 1), [a, b] = [await this.retimed(from, load), await this.retimed(from + 0.05, load)];
      slope = Math.min(1, Math.abs(b - a) * 20);
      position = a;
    }
    const reach = (s.flowAmount / 200) * (s.flowOrder === "after" ? perOutput : 1) * (slope / perFrame);
    return [Math.floor((Math.min(frames - 2, Math.floor(position + 1e-6)) + 0.5) * perFrame * this.fine), reach];
  }

  private async moved(subframe: number, load: Load) {
    if (!this.limit) return subframe * this.fine;
    const position = subframe / this.perFrame, moved = await this.retimed(position, load);
    return moved === position ? subframe * FINE : Math.round(moved * this.perFrame * FINE);
  }

  private async prepare(subframe: number, load: Load) {
    const [n0, n1, start, end] = this.smoother.plan(subframe);
    for (const k of [n0, n1]) {
      if (this.uploaded.has(k)) continue;
      if (this.gpu) this.gpu.uploads.add(k, await load(k));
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
  async render<T = Frame>(n: number, load: Load, ahead = 0, wrap?: (data: Frame) => T): Promise<{ pixels: Promise<T> }> {
    const [from, to] = this.sources(n);
    await Promise.all(Array.from({ length: to - from + 1 }, (_, i) => load(from + i)));
    const window = this.window(n), last = this.smoother.plan(window[window.length - 1][0] * this.fine)[1] + ahead;
    for (let k = this.smoother.plan(window[0][0] * this.fine)[0]; this.moving && k < Math.min(last, this.clip.frames); k++) this.motion.between(k, load);
    let first = true;
    for (const [index, weight] of window) {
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
    const { width, height } = this.clip, onGpu = this.gpu !== null && width % 8 === 0;
    if (this.s.grading && this.s.lut && !this.lut) {
      this.lut = bake(this.s, this.colour());
      if (onGpu) this.gpu!.setLut(this.lut);
    }
    let flow: (() => void) | undefined;
    if (this.flow) {
      const [frame, reach] = await this.flowing(n, load);
      await this.prepare(frame, load);
      flow = () => this.gpu!.flow(this.smoother, frame, reach);
    }
    const graded = this.s.grading && !(this.lut && onGpu), finished = wrap ?? ((data: Frame) => data as T);
    const whole = (data: Frame) => {
      if (graded && this.lut) applyLut(data, width, height, this.lut);
      else if (graded) grade(data, width, height, this.s);
      return finished(data);
    };
    const pixels = this.gpu ? this.gpu.finish(this.smoother.frame_len(), this.s.gamma, wrap && !graded ? wrap : (data) => whole(this.gpu!.copy(data)), flow)
      : Promise.resolve(whole(this.resolveOnCpu()));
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

  get take() { return this.gpu?.take ?? null; }

  reuse(frame: Uint8Array<ArrayBuffer>) { this.gpu?.spare.push(frame); }

  restart() {
    this.forgetBefore(this.clip.frames + 1);
    this.motion.forgetBefore(Infinity);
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
