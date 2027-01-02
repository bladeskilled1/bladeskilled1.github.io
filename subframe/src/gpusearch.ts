import searchCode from "./gpusearch.wgsl?raw";
import shrinkCode from "./shrink.wgsl?raw";

const LAMBDA = 0.0015, SCORE = 15.6, STRIDE = 256, BYTES = 112;

type Picture = { id: number; texture: GPUTexture; views: GPUTextureView[]; groups: GPUBindGroup[] };
type Grid = { cols: number; rows: number; dx: number; dy: number; centre: number; at: number };

export type Pipelines = ReturnType<typeof searchPipelines>;
export function searchPipelines(device: GPUDevice) {
  const visibility = GPUShaderStage.COMPUTE, buffer = (type: GPUBufferBindingType, hasDynamicOffset = false) => ({ visibility, buffer: { type, hasDynamicOffset } });
  const layout = device.createBindGroupLayout({ entries: [buffer("uniform", true), buffer("storage"), { visibility, texture: {} }, { visibility, texture: {} }, { visibility, sampler: {} }, buffer("storage")]
    .map((entry, binding) => ({ binding, ...entry })) });
  const module = device.createShaderModule({ code: searchCode }), small = device.createShaderModule({ code: shrinkCode });
  const pipeline = (entryPoint: string) => device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint } });
  return {
    layout, search: pipeline("search"), pack: pipeline("pack"), sampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
    shrink: [2 / 3, 1].map((SHARE) => device.createRenderPipeline({ layout: "auto", vertex: { module: small }, fragment: { module: small, targets: [{ format: "r8unorm" }], constants: { SHARE } } })),
  };
}

export class GpuSearch {
  private readonly width: number;
  private readonly height: number;
  private readonly levels: number;
  private readonly count: number;
  private passes: { level: number; cols: number; rows: number }[] = [];
  private pictures = new Map<number, Picture>();
  private spare: Picture[] = [];
  private made: Picture[] = [];
  private groups = new Map<string, GPUBindGroup>();
  private idle: GPUBuffer[] = [];
  private buffers: GPUBuffer[] = [];
  private readonly uniform: GPUBuffer;
  private readonly field: GPUBuffer;
  private readonly packed: GPUBuffer;
  private readonly skip: number;
  private freed = false;
  upload: (k: number, frame: Uint8Array) => GPUTexture = () => { throw new Error("The search has no pictures"); };

  constructor(private device: GPUDevice, private pipelines: Pipelines, width: number, height: number, by: number, private header: Int32Array) {
    this.width = width /= by;
    this.height = height /= by;
    const [block, tall, pel, cols, rows] = [2, 3, 4, 11, 12].map((i) => header[i]), dx = (block - header[9]) / by, dy = (tall - header[10]) / by;
    this.count = cols * rows;
    this.levels = Math.max(1, Math.min(6 - Math.log2(by), Math.floor(Math.log2(Math.min(width, height))) - 2));
    this.skip = by === 4 ? 1 : 0;
    const rowsOf: ArrayBuffer[] = [];
    let coarse: Grid = { cols: 1, rows: 1, dx: 8, dy: 8, centre: 4, at: 0 }, side = 1;
    for (let level = this.levels - 1; level >= 0; level--) {
      const w = width >> level, h = height >> level, last = level === 0, n = last ? block / by / 2 : 6, origin = last ? 0 : -2;
      const grid = last ? { cols, rows, dx, dy } : { cols: Math.ceil(w / 8), rows: Math.ceil(h / 8), dx: 8, dy: 8 };
      for (const refine of [0, 1]) {
        const raw = new ArrayBuffer(BYTES), floats = new Float32Array(raw), ints = new Uint32Array(raw);
        floats.set([w, h]);
        ints.set([grid.cols, grid.rows, coarse.cols, coarse.rows], 2);
        floats.set([grid.dx, grid.dy, coarse.dx, coarse.dy, origin, coarse.centre], 6);
        ints.set([n, last ? 2 : 1, coarse.at, side, refine, last ? 1 : 2, 0, this.count], 12);
        floats.set([LAMBDA, by * pel, 255 * Math.sqrt(block) * tall * by ** 0.25 * SCORE], 20);
        rowsOf.push(raw);
        this.passes.push({ level, cols: grid.cols, rows: grid.rows });
        coarse = { ...grid, centre: origin + n, at: side };
        side += grid.cols * grid.rows;
      }
    }
    const buffer = (size: number, usage: number) => {
      const made = device.createBuffer({ size, usage });
      this.buffers.push(made);
      return made;
    };
    this.uniform = buffer(STRIDE * rowsOf.length, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.field = buffer(side * 32, GPUBufferUsage.STORAGE);
    this.packed = buffer(this.count * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    rowsOf.forEach((raw, i) => {
      new Uint32Array(raw)[18] = side;
      device.queue.writeBuffer(this.uniform, i * STRIDE, raw);
    });
  }

  private picture(k: number, frame: Uint8Array) {
    const found = this.pictures.get(k);
    if (found) return found;
    const { device, skip, pipelines: { shrink, sampler } } = this, width = this.width << skip, height = this.height << skip, levels = this.levels + skip;
    let picture = this.spare.pop();
    if (!picture) {
      const texture = device.createTexture({ size: [width, height], format: "r8unorm", mipLevelCount: levels,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
      const views = Array.from({ length: levels }, (_, baseMipLevel) => texture.createView({ baseMipLevel, mipLevelCount: 1 }));
      const groups = views.map((resource) => device.createBindGroup({ layout: shrink[1].getBindGroupLayout(0), entries: [{ binding: 0, resource }, { binding: 1, resource: sampler }] }));
      this.made.push(picture = { id: this.made.length, texture, views, groups });
    }
    const whole = device.createBindGroup({ layout: shrink[0].getBindGroupLayout(0), entries: [{ binding: 0, resource: this.upload(k, frame).createView() }, { binding: 1, resource: sampler }] });
    const encoder = device.createCommandEncoder();
    for (let level = 0; level < levels; level++) {
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: picture.views[level], loadOp: "clear", storeOp: "store" }] });
      pass.setPipeline(shrink[level ? 1 : 0]);
      pass.setBindGroup(0, level ? picture.groups[level - 1] : whole);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
    this.pictures.set(k, picture);
    return picture;
  }

  private group(a: Picture, b: Picture, level: number) {
    const key = [a.id, b.id, level].join();
    let group = this.groups.get(key);
    if (!group) {
      const { uniform, field, packed, pipelines: { layout, sampler } } = this;
      const resources = [{ buffer: uniform, size: BYTES }, { buffer: field }, a.views[level + this.skip], b.views[level + this.skip], sampler, { buffer: packed }];
      this.groups.set(key, group = this.device.createBindGroup({ layout, entries: resources.map((resource, binding) => ({ binding, resource })) }));
    }
    return group;
  }

  async run(ka: number, a: Uint8Array, kb: number, b: Uint8Array) {
    if (this.freed) throw new Error("The search was stopped");
    const { device, passes, pipelines, count } = this, from = this.picture(ka, a), to = this.picture(kb, b), size = count * 16;
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    const dispatch = ({ level, cols, rows }: typeof passes[0], i: number) => {
      pass.setBindGroup(0, this.group(from, to, level), [STRIDE * i]);
      pass.dispatchWorkgroups(Math.ceil(cols / 8), Math.ceil(rows / 8), 2);
    };
    pass.setPipeline(pipelines.search);
    passes.forEach(dispatch);
    pass.setPipeline(pipelines.pack);
    dispatch(passes[passes.length - 1], passes.length - 1);
    pass.end();
    let readback = this.idle.pop();
    if (!readback) this.buffers.push(readback = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
    encoder.copyBufferToBuffer(this.packed, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const vectors = new Int32Array(readback.getMappedRange()), out = new Int32Array(18 + count * 4);
    out.set([16, ...this.header.subarray(0, 15), count * 2 + 1]);
    out.set(vectors.subarray(0, count * 2), 17);
    out[17 + count * 2] = count * 2 + 1;
    out.set(vectors.subarray(count * 2), 18 + count * 2);
    readback.unmap();
    this.idle.push(readback);
    return new Uint8Array(out.buffer);
  }

  forgetBefore(k: number) {
    for (const [key, picture] of this.pictures) {
      if (key >= k) continue;
      this.spare.push(picture);
      this.pictures.delete(key);
    }
  }

  free() {
    this.freed = true;
    for (const { texture } of this.made) texture.destroy();
    for (const buffer of this.buffers) buffer.destroy();
  }
}
