import type * as Wasm from "../public/engine/svpflow_wasm";
import type { Mask } from "./mask.ts";
import flowCode from "./flow.wgsl?raw";
import fusedCode from "./fused.wgsl?raw";

type Source = { texture: GPUTexture; linear: GPUTexture };
type Group = { key: string; params: Uint8Array<ArrayBuffer>; linear: boolean; n0: number; n1: number; phases: [number, number, number][]; masks: Uint8Array[] };

const FUSED = new Set([1, 2, 11, 13, 23]);
const MAX_PHASES = 256;

const layered = (code: string) => code.slice(code.indexOf("fn sample_at"), code.indexOf("fn scale()"))
  .replaceAll("texture_2d<f32>", "texture_2d_array<f32>").replace(/(textureLoad\(.*), 0\);/g, "$1, layer, 0);").replace(/(sample_at|cubic_sample|field_sample)\(/g, "layer_$1(");

export class FusedBlend {
  private module: GPUShaderModule;
  private layout: GPUBindGroupLayout;
  private pipelines = new Map<string, GPUComputePipeline>();
  private params: GPUBuffer[];
  private blend: GPUBuffer;
  private fields = new Map<string, GPUTexture>();
  private blank: GPUTexture;
  private unmarked: GPUBuffer;
  private marks = new Map<Source, GPUBuffer>();
  private sampler: GPUSampler;
  private filtered: boolean;
  private group: Group | null = null;
  private first = true;
  private image: GPUTexture | null = null;
  private mask = 0;
  private limits = [0, 0, 0];
  private smear: { textures: GPUTexture[]; unpack: GPUComputePipeline; layout: GPUBindGroupLayout; write: GPUBindGroup; read: GPUBindGroup } | null = null;

  static create(device: GPUDevice, code: string, width: number, height: number, sum: GPUBuffer, output: GPUBuffer, sources: Map<number, Source>) {
    if (width % 8 || height % 2) return null;
    return new FusedBlend(device, code, width, height, sum, output, sources);
  }

  private constructor(private device: GPUDevice, code: string, private width: number, private height: number,
    private sum: GPUBuffer, private output: GPUBuffer, private sources: Map<number, Source>) {
    this.module = device.createShaderModule({ code: `${code}\n${layered(code)}\n${fusedCode}\n${flowCode}` });
    const visibility = GPUShaderStage.COMPUTE;
    const texture = (binding: number) => ({ binding, visibility, texture: { sampleType: "unfilterable-float" as const } });
    this.filtered = device.features.has("float32-filterable");
    const sampleType = this.filtered ? "float" as const : "unfilterable-float" as const;
    this.layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility, buffer: { type: "uniform" } }, ...[1, 2].map((binding) => ({ binding, visibility, texture: { sampleType } })), texture(3), texture(4),
      { binding: 5, visibility, sampler: { type: this.filtered ? "filtering" : "non-filtering" } },
      { binding: 6, visibility, buffer: { type: "storage" } }, { binding: 7, visibility, buffer: { type: "uniform" } },
      { binding: 8, visibility, buffer: { type: "storage" } }, texture(9), texture(10), texture(11),
      { binding: 12, visibility, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } },
      { binding: 13, visibility, buffer: { type: "storage" } },
    ] });
    const uniform = (size: number) => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.params = [0, 1, 2].map(() => uniform(96));
    this.blend = uniform(32 + MAX_PHASES * 16);
    this.unmarked = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE });
    this.sampler = device.createSampler(this.filtered ? { minFilter: "linear", magFilter: "linear" } : {});
    this.blank = device.createTexture({ size: [1, 1], format: "rgba32float", usage: GPUTextureUsage.TEXTURE_BINDING });
  }

  setMask(mask: Mask | null) {
    this.unmark();
    this.image?.destroy();
    this.image = null;
    this.mask = !mask ? 0 : "limits" in mask ? 1 : 2;
    if (mask && "limits" in mask) this.limits = mask.limits;
    if (!mask || "limits" in mask) return;
    const size = [this.width, this.height];
    this.image = this.device.createTexture({ size, format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture: this.image }, mask.image, { bytesPerRow: this.width }, size);
  }

  private unmark(gone = (_: Source) => true) {
    for (const [source, buffer] of this.marks) if (gone(source)) { buffer.destroy(); this.marks.delete(source); }
  }

  get masked() { return this.mask > 0; }

  patch(smoother: Wasm.WasmSmoother, frame: number, weight: number, gamma: number) {
    const params = smoother.gpu_params() as Uint8Array<ArrayBuffer>, [n0, n1] = smoother.plan(frame);
    const time = new Int32Array(params.buffer, params.byteOffset, 11)[10];
    this.submit("patched", (plane) => params.slice(plane * 88, plane * 88 + 76), false,
      this.sources.get(n0)!, this.sources.get(n1)!, [this.blank], [[time, 0, weight]], gamma);
  }

  begin() { this.first = true; }

  add(smoother: Wasm.WasmSmoother, frame: number, weight: number, gamma: number): boolean {
    const held = smoother.prepare_gpu(frame);
    if (held >= 0) {
      this.flush(gamma);
      this.hold(held, weight, gamma);
      return true;
    }
    const params = smoother.gpu_params() as Uint8Array<ArrayBuffer>;
    const ints = new Int32Array(params.buffer, params.byteOffset, 19);
    const [algorithm, , , , , , , , , , time, hasSad] = ints;
    if (held !== -1 || !FUSED.has(algorithm) || hasSad || ints[18]) {
      this.flush(gamma);
      return false;
    }
    const [n0, n1] = smoother.plan(frame);
    const key = `${n0},${algorithm}`;
    if (this.group && (this.group.key !== key || this.group.phases.length === MAX_PHASES)) this.flush(gamma);
    if (!this.fields.has(key)) {
      this.fields.set(key, this.field(smoother, smoother.gpu_base()));
      if (algorithm === 23) this.fields.set(`${key},ext`, this.field(smoother, smoother.gpu_ext()));
    }
    this.group ??= { key, params, linear: smoother.gpu_linear(), n0, n1, phases: [], masks: [] };
    this.group.phases.push([time, new Float32Array(params.buffer, params.byteOffset, 18)[17], weight]);
    if (algorithm === 23) this.group.masks.push(smoother.gpu_mask());
    return true;
  }

  private field(smoother: Wasm.WasmSmoother, data: Uint16Array) {
    const [width, height] = smoother.gpu_grid();
    const texture = this.device.createTexture({
      size: [width, height], format: "rgba32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture }, new Float32Array(data), { bytesPerRow: width * 16 }, [width, height]);
    return texture;
  }

  private smearing() {
    if (this.smear) return this.smear;
    const { device, width, height } = this, visibility = GPUShaderStage.COMPUTE, { TEXTURE_BINDING, STORAGE_BINDING } = GPUTextureUsage;
    const textures = [1, 2].map((scale) => device.createTexture({ size: [width / scale, height / scale], format: "rgba8unorm", usage: TEXTURE_BINDING | STORAGE_BINDING }));
    const views = textures.map((texture) => texture.createView()), storageTexture = { access: "write-only" as const, format: "rgba8unorm" as const };
    const writing = device.createBindGroupLayout({ entries: [0, 1].map((binding) => ({ binding, visibility, storageTexture })) });
    const layout = device.createBindGroupLayout({ entries: [{ binding: 2, visibility, texture: {} }, { binding: 3, visibility, texture: {} }, { binding: 4, visibility, sampler: {} }] });
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    return this.smear = {
      textures, layout,
      unpack: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout, writing] }), compute: { module: this.module, entryPoint: "unpack" } }),
      write: device.createBindGroup({ layout: writing, entries: views.map((resource, binding) => ({ binding, resource })) }),
      read: device.createBindGroup({ layout, entries: [...views, sampler].map((resource, i) => ({ binding: i + 2, resource })) }),
    };
  }

  flow(smoother: Wasm.WasmSmoother, frame: number, reach: number) {
    if (smoother.prepare_gpu(frame) !== -1) return;
    const params = smoother.gpu_params() as Uint8Array<ArrayBuffer>, [n0, n1] = smoother.plan(frame);
    const field = this.field(smoother, smoother.gpu_base());
    this.submit("flow", (plane) => params.slice(plane * 88, plane * 88 + 76), false, this.sources.get(n0)!, this.sources.get(n1)!, [field], [[0, 0, reach]], 1);
    field.destroy();
  }

  private stack(masks: Uint8Array[], { width, height }: GPUTexture) {
    const data = new Uint8Array(masks[0].length * masks.length), size = [width, height, masks.length];
    masks.forEach((mask, i) => data.set(mask, i * mask.length));
    const texture = this.device.createTexture({ size, format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture }, data, { bytesPerRow: width * 4, rowsPerImage: height }, size);
    return texture;
  }

  private pipeline(entryPoint: string, ints: Int32Array) {
    const constants = { ALGO: ints[0], CUBIC: ints[13], CUBIC_REF: ints[14], HAS_SAD: 0, LINEAR_LUMA: ints[12], DITHER: 0, MASK: this.mask, FILTER: this.filtered ? 1 : 0 };
    const key = entryPoint + Object.values(constants).join();
    let pipeline = this.pipelines.get(key);
    if (!pipeline) {
      pipeline = this.device.createComputePipeline({
        layout: this.device.createPipelineLayout({ bindGroupLayouts: entryPoint === "flow" ? [this.layout, this.smearing().layout] : [this.layout] }),
        compute: { module: this.module, entryPoint, constants },
      });
      this.pipelines.set(key, pipeline);
    }
    return pipeline;
  }

  private submit(entryPoint: string, params: (plane: number) => Uint8Array<ArrayBuffer>, linear: boolean, current: Source, next: Source,
    [field, ext = field, masks = this.blank]: GPUTexture[], phases: [number, number, number][], gamma: number) {
    const data = new ArrayBuffer(32 + phases.length * 16);
    const ints = new Int32Array(data), floats = new Float32Array(data);
    ints[0] = phases.length;
    ints[1] = this.first ? 1 : 0;
    floats[2] = gamma;
    floats.set(this.limits, 4);
    phases.forEach(([time, sad, weight], i) => { ints[8 + i * 4] = time; floats[9 + i * 4] = sad; floats[10 + i * 4] = weight; });
    this.device.queue.writeBuffer(this.blend, 0, data);
    const luma = this.width * this.height, marking = this.mask === 1 && (entryPoint === "fused" || entryPoint === "patched");
    const fresh = marking && !this.marks.has(current);
    if (fresh) this.marks.set(current, this.device.createBuffer({ size: luma, usage: GPUBufferUsage.STORAGE }));
    const marks = (marking && this.marks.get(current)) || this.unmarked;
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass(), smear = entryPoint === "flow" ? this.smearing() : null;
    for (let plane = 0; plane < 3; plane++) {
      const bytes = new Uint8Array(96);
      bytes.set(params(plane));
      new DataView(bytes.buffer).setUint32(76, plane === 0 ? 0 : luma + (plane - 1) * (luma / 4), true);
      this.device.queue.writeBuffer(this.params[plane], 0, bytes);
      const view = (source: Source) => (plane === 0 && linear ? source.linear : source.texture).createView();
      const group = this.device.createBindGroup({ layout: this.layout, entries: [
        { binding: 0, resource: { buffer: this.params[plane] } }, { binding: 1, resource: view(current) },
        { binding: 2, resource: view(next) }, { binding: 3, resource: field.createView() }, { binding: 4, resource: ext.createView() }, { binding: 5, resource: this.sampler },
        { binding: 6, resource: { buffer: this.output } }, { binding: 7, resource: { buffer: this.blend } },
        { binding: 8, resource: { buffer: this.sum } }, { binding: 9, resource: current.texture.createView() },
        { binding: 10, resource: next.texture.createView() }, { binding: 11, resource: (this.image ?? this.blank).createView() },
        { binding: 12, resource: masks.createView({ dimension: "2d-array" }) }, { binding: 13, resource: { buffer: marks } },
      ] });
      pass.setBindGroup(0, group);
      if (fresh && plane === 0) {
        pass.setPipeline(this.pipeline("mark", new Int32Array(bytes.buffer)));
        pass.dispatchWorkgroups(Math.ceil(this.width / 32), Math.ceil(this.height / 8));
      }
      if (smear && plane === 0) {
        pass.setPipeline(smear.unpack);
        pass.setBindGroup(1, smear.write);
        pass.dispatchWorkgroups(Math.ceil(this.width / 32), Math.ceil(this.height / 8));
      }
      if (smear) pass.setBindGroup(1, smear.read);
      pass.setPipeline(this.pipeline(entryPoint, new Int32Array(bytes.buffer)));
      const scale = plane === 0 ? 1 : 2;
      pass.dispatchWorkgroups(Math.ceil(this.width / scale / 32), Math.ceil(this.height / scale / 8));
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    this.first = false;
  }

  private hold(k: number, weight: number, gamma: number) {
    const source = this.sources.get(k)!;
    const params = (plane: number) => {
      const ints = new Int32Array(24);
      const scale = plane === 0 ? 1 : 2;
      ints[1] = this.width / scale;
      ints[2] = this.height / scale;
      ints[15] = plane === 2 ? this.width / 2 : 0;
      ints[16] = plane === 0 ? 0 : this.height;
      return new Uint8Array(ints.buffer);
    };
    this.submit("hold", params, false, source, source, [this.blank], [[0, 0, weight]], gamma);
  }

  flush(gamma: number): boolean {
    if (this.group) {
      const { key, params, linear, n0, n1, phases, masks } = this.group, field = this.fields.get(key)!;
      const fields = masks.length ? [field, this.fields.get(`${key},ext`)!, this.stack(masks, field)] : [field];
      this.group = null;
      this.submit("fused", (plane) => params.slice(plane * 88, plane * 88 + 76), linear,
        this.sources.get(n0)!, this.sources.get(n1)!, fields, phases, gamma);
      fields[2]?.destroy();
    }
    return this.first;
  }

  started() { this.first = false; }

  forgetBefore(k: number) {
    for (const [key, field] of this.fields) if (parseInt(key) < k) { field.destroy(); this.fields.delete(key); }
    const held = new Set(this.sources.values());
    this.unmark((source) => !held.has(source));
  }

  destroy() {
    this.forgetBefore(Infinity);
    for (const buffer of [...this.params, this.blend, this.unmarked]) buffer.destroy();
    this.blank.destroy();
    this.image?.destroy();
    for (const texture of this.smear?.textures ?? []) texture.destroy();
  }
}
