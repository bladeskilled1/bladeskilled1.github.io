import type { Mask } from "./mask.ts";
import code from "./rife.wgsl?raw";

const SCALES = [8, 4, 2, 1], CHANNELS = [192, 128, 96, 64];
type Pass = { pipeline: GPUComputePipeline; group: GPUBindGroup; images: boolean; top?: number; mask: number; size: [number, number, number] };

const BAND = 6e6, STEP = 256;
const TILE = [[1 / 4, 0, 0], [-1 / 6, -1 / 6, -1 / 6], [-1 / 6, 1 / 6, -1 / 6], [1 / 24, 1 / 12, 1 / 6], [1 / 24, -1 / 12, 1 / 6], [0, 0, 1]];

const halves = () => Float32Array.from({ length: 65536 }, (_, bits) => {
  const sign = bits & 0x8000 ? -1 : 1, exponent = (bits >> 10) & 31, fraction = bits & 1023;
  return sign * (exponent ? 2 ** (exponent - 15) * (1 + fraction / 1024) : 2 ** -14 * (fraction / 1024));
});

export class Rife {
  private frames = new Map<number, GPUTexture[]>();
  private mask: Mask | null = null;
  private held: GPUTexture;
  private passes: Pass[] = [];
  private buffers: GPUBuffer[] = [];
  private load!: GPUComputePipeline;
  private output!: GPUBuffer;
  private imageLayout: GPUBindGroupLayout;
  private sampler: GPUSampler;
  private time: GPUBuffer;
  private tops!: GPUBindGroup;
  private idle: GPUBuffer[] = [];
  private readonly padded: [number, number];
  private readonly bytes: number;

  static canRun = (width: number, height: number) => width % 8 === 0 && height % 2 === 0;

  static async create(device: GPUDevice, base: string, width: number, height: number) {
    const response = await fetch(`${base}flownet.bin`);
    if (!response.ok) throw new Error("The RIFE model couldn't be loaded.");
    const rife = new Rife(device, width, height);
    device.pushErrorScope("out-of-memory");
    try {
      await rife.build(await response.arrayBuffer());
      if (await device.popErrorScope()) throw new Error("The GPU doesn't have enough memory for RIFE at this size. Lower the resolution.");
      return rife;
    } catch (error) {
      rife.destroy();
      throw error;
    }
  }

  private constructor(private device: GPUDevice, readonly width: number, readonly height: number) {
    this.padded = [Math.ceil(width / 32) * 32, Math.ceil(height / 32) * 32];
    this.bytes = (width * height * 3) / 2;
    const visibility = GPUShaderStage.COMPUTE;
    this.imageLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility, texture: {} }, { binding: 1, visibility, texture: {} },
      { binding: 2, visibility, sampler: {} }, { binding: 3, visibility, buffer: {} },
      ...[5, 6, 7].map((binding) => ({ binding, visibility, texture: {} })),
    ] });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.held = this.still(1, 1);
    this.time = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  private still(width: number, height: number) {
    return this.device.createTexture({ size: [width, height], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  }

  setMask(mask: Mask | null) {
    this.mask = mask;
    this.held.destroy();
    const [width, height] = mask && "image" in mask ? [this.width, this.height] : [1, 1];
    this.held = this.still(width, height);
    if (mask && "image" in mask) this.device.queue.writeTexture({ texture: this.held }, mask.image, { bytesPerRow: width }, [width, height]);
  }

  private buffer(size: number, data?: ArrayBufferView<ArrayBuffer>, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST) {
    const buffer = this.device.createBuffer({ size, usage });
    if (data) this.device.queue.writeBuffer(buffer, 0, data);
    this.buffers.push(buffer);
    return buffer;
  }

  private async build(model: ArrayBuffer) {
    const { device, width, height } = this, [W, H] = this.padded, unhalf = halves();
    const module = device.createShaderModule({ code: code });
    let at = 0;
    const read = (ins: number, outs: number, taps: number) => {
      const raw = new Uint16Array(model, at + 4, ins * outs * taps), bias = new Float32Array(outs);
      at += 4 + Math.ceil(raw.length / 2) * 4;
      bias.set(new Float32Array(model, at, outs));
      at += outs * 4;
      return { raw, bias };
    };
    const pack = (length: number, fill: (put: (i: number, bits: number) => void) => void) => {
      const data = new Float32Array(length);
      fill((i, bits) => { data[i] = unhalf[bits]; });
      return this.buffer(data.byteLength, data);
    };
    const pipelines = new Map<string, { layout: GPUBindGroupLayout; pipeline: Promise<GPUComputePipeline> }>();
    const topLayout = device.createBindGroupLayout({ entries: [{ binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { hasDynamicOffset: true } }] });
    const tops = this.buffer(STEP * Math.ceil(H / 128), undefined, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    for (let i = 0; i * STEP < tops.size; i++) device.queue.writeBuffer(tops, i * STEP, new Int32Array([i * 8]));
    this.tops = device.createBindGroup({ layout: topLayout, entries: [{ binding: 4, resource: { buffer: tops, size: 4 } }] });
    const waiting: Promise<Pass>[] = [];
    const add = (entryPoint: string, constants: Record<string, number>, bindings: [number, GPUBuffer][], images: boolean, size: [number, number, number], top?: number, mask = 0) => {
      const visibility = GPUShaderStage.COMPUTE, key = JSON.stringify([entryPoint, constants]);
      let made = pipelines.get(key);
      if (!made) {
        const layout = device.createBindGroupLayout({ entries: bindings.map(([binding]) => (
          { binding, visibility, buffer: { type: binding < 3 ? "read-only-storage" as const : "storage" as const } })) });
        pipelines.set(key, made = { layout, pipeline: device.createComputePipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: images ? [layout, this.imageLayout] : top === undefined ? [layout] : [layout, topLayout] }),
          compute: { module, entryPoint, constants },
        }) });
      }
      const group = device.createBindGroup({ layout: made.layout, entries: bindings.map(([binding, buffer]) => ({ binding, resource: { buffer } })) });
      waiting.push(made.pipeline.then((pipeline) => ({ pipeline, group, images, size, top, mask })));
    };
    const flow = this.buffer(W * H * 16), blend = this.buffer(W * H * 4);
    const start = this.buffer(W * H * 24), middle = this.buffer(W * H * 16), change = start;
    const features = [0, 1].map(() => this.buffer(W * H * 8));
    const bands = SCALES.map((SCALE, block) => {
      const across = Math.ceil(W / SCALE / 16), down = Math.ceil(H / SCALE / 16), row = 72 * CHANNELS[block] * across;
      const rows = Math.min(Math.ceil(down / 8), Math.max(1, Math.floor(BAND / row / 8))) * 8;
      return { across, down, rows, bytes: row * rows };
    });
    const [tiles, products] = [0, 1].map(() => this.buffer(Math.max(...bands.map(({ bytes }) => bytes))));

    SCALES.forEach((SCALE, block) => {
      const FIRST = block === 0 ? 1 : 0, c = CHANNELS[block], inputs = FIRST ? 7 : 12;
      const w = W / SCALE, h = H / SCALE, fw = w / 4, fh = h / 4;
      add("gather", { IW: W, IH: H, OW: w, OH: h, SCALE, FIRST }, [[3, start], [4, flow], [5, blend]], true, [w / 8, h / 8, 1]);
      const halve = (ins: number, outs: number, from: GPUBuffer, to: GPUBuffer, IW: number, IH: number) => {
        const { raw, bias } = read(ins, outs, 9), IN = Math.ceil(ins / 4), OUT = outs / 4, OW = IW / 2, OH = IH / 2;
        const weights = pack(IN * OUT * 9 * 16, (put) => {
          for (let o = 0, i = 0; o < outs; o++) for (let n = 0; n < ins; n++) for (let k = 0; k < 9; k++) {
            put((((o >> 2) * IN + (n >> 2)) * 9 + k) * 16 + (n & 3) * 4 + (o & 3), raw[i++]);
          }
        });
        add("convolve", { IN, OUT, IW, IH, OW, OH, STRIDE: 2 },
          [[0, from], [1, weights], [2, this.buffer(outs * 4, bias)], [3, to]], false, [OUT, OW / 8, OH / 8]);
      };
      halve(inputs, c / 2, start, middle, w, h);
      halve(c / 2, c, middle, features[0], w / 2, h / 2);
      const { across, down, rows } = bands[block], quarter = c / 4, tile = new Float32Array(18);
      for (let i = 0; i < 8; i++) {
        const { raw, bias } = read(c, c, 9), data = new Float32Array(36 * c * c);
        for (let o = 0, at = 0; o < c; o++) for (let n = 0; n < c; n++, at += 9) {
          const place = ((o >> 2) * quarter + (n >> 2)) * 16 + (n & 3) * 4 + (o & 3);
          for (let y = 0; y < 3; y++) for (let x = 0; x < 6; x++) {
            const k = at + y * 3, g = TILE[x];
            tile[y * 6 + x] = g[0] * unhalf[raw[k]] + g[1] * unhalf[raw[k + 1]] + g[2] * unhalf[raw[k + 2]];
          }
          for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) {
            const g = TILE[y];
            data[(y * 6 + x) * c * c + place] = g[0] * tile[x] + g[1] * tile[6 + x] + g[2] * tile[12 + x];
          }
        }
        const sizes = { IN: quarter, OUT: quarter, IW: fw, IH: fh, ACROSS: across, DOWN: down, ROWS: rows };
        const bindings: [number, GPUBuffer][] = [[0, features[i % 2]], [1, this.buffer(data.byteLength, data)], [2, this.buffer(c * 4, bias)],
          [3, features[(i + 1) % 2]], [7, tiles], [8, products]];
        for (let top = 0; top < down; top += rows) {
          add("forward", sizes, bindings, false, [quarter, across / 8, rows / 8], top);
          add("multiply", sizes, bindings, false, [quarter / 4, (across * rows) / 64, 36], top);
          add("inverse", sizes, bindings, false, [quarter, across / 8, rows / 8], top);
        }
      }
      const { raw, bias } = read(c, 24, 16), IN = c / 4, padded = new Float32Array(32);
      const weights = pack(16 * IN * 5 * 16, (put) => {
        for (let o = 0, i = 0; o < 24; o++) for (let n = 0; n < c; n++) for (let k = 0; k < 16; k++, i++) {
          const channel = o >> 2, place = ((k * IN + (n >> 2)) * 5) * 16 + (n & 3) * 4;
          if (channel < 4) put(place + (o & 3) * 16 + channel, raw[i]);
          else if (channel === 4) put(place + 64 + (o & 3), raw[i]);
        }
      });
      bias.forEach((value, o) => { padded[(o & 3) * 8 + (o >> 2)] = value; });
      add("expand", { IN, IW: fw, IH: fh, OW: w, OH: h }, [[0, features[0]], [1, weights], [2, this.buffer(128, padded)], [3, change]], false, [4, (fw + 1) / 8, (fh + 1) / 8]);
      add("refine", { IW: w, IH: h, OW: W, OH: H, SCALE, FIRST }, [[0, change], [4, flow], [5, blend]], false, [W / 8, H / 8, 1]);
    });
    this.output = this.buffer(Math.ceil(this.bytes / 4) * 4);
    const last: [number, GPUBuffer][] = [[4, flow], [5, blend], [6, this.output]], sizes = { IW: W, IH: H, OW: width, OH: height };
    add("store", sizes, last, true, [width / 32, height / 8, 1]);
    add("colour", sizes, last, true, [width / 64, height / 16, 1]);
    const marks: [number, GPUBuffer] = [9, this.buffer(width * height)], all: [number, GPUBuffer][] = [[6, this.output], marks];
    add("mark", sizes, [marks], true, [width / 32, height / 8, 1], undefined, 1);
    for (const mask of [1, 2]) {
      add("keep", { ...sizes, IMAGE: mask - 1 }, all, true, [width / 32, height / 8, 1], undefined, mask);
      add("keep_colour", { ...sizes, IMAGE: mask - 1 }, all, true, [width / 64, height / 16, 1], undefined, mask);
    }
    this.passes = await Promise.all(waiting);
    this.load = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "load", constants: { IW: width, IH: height } } });
  }

  private image(k: number, frame: Uint8Array) {
    const found = this.frames.get(k);
    if (found) return found;
    const { device, width, height } = this, luma = width * height, [W, H] = this.padded;
    const planes = this.still(width, height * 1.5);
    const data = frame as Uint8Array<ArrayBuffer>, half = { bytesPerRow: width / 2 }, size = [width / 2, height / 2];
    device.queue.writeTexture({ texture: planes }, data, { bytesPerRow: width }, [width, height]);
    device.queue.writeTexture({ texture: planes, origin: [0, height] }, data.subarray(luma), half, size);
    device.queue.writeTexture({ texture: planes, origin: [width / 2, height] }, data.subarray(luma * 1.25), half, size);
    const image = device.createTexture({ size: [W, H], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(this.load);
    pass.setBindGroup(2, device.createBindGroup({ layout: this.load.getBindGroupLayout(2), entries: [
      { binding: 0, resource: planes.createView() }, { binding: 1, resource: image.createView() }] }));
    pass.dispatchWorkgroups(W / 8, H / 8);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const made = [image, planes];
    this.frames.set(k, made);
    return made;
  }

  async between(k: number, a: Uint8Array, b: Uint8Array, time: number): Promise<Uint8Array<ArrayBuffer>> {
    const { device, mask } = this, [first, rawA] = this.image(k, a), [second, rawB] = this.image(k + 1, b), method = mask ? ("image" in mask ? 2 : 1) : 0;
    device.queue.writeBuffer(this.time, 0, new Float32Array([time, ...(mask && "limits" in mask ? mask.limits : [0, 0, 0])]));
    const images = device.createBindGroup({ layout: this.imageLayout, entries: [
      { binding: 0, resource: first.createView() }, { binding: 1, resource: second.createView() },
      { binding: 2, resource: this.sampler }, { binding: 3, resource: { buffer: this.time } },
      ...[rawA, rawB, this.held].map((texture, i) => ({ binding: 5 + i, resource: texture.createView() }))] });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    for (const { pipeline, group, images: uses, top, mask: needs, size } of this.passes) {
      if (needs && needs !== method) continue;
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      if (uses) pass.setBindGroup(1, images);
      else if (top !== undefined) pass.setBindGroup(1, this.tops, [top * (STEP / 8)]);
      pass.dispatchWorkgroups(...size.map(Math.ceil) as [number, number, number]);
    }
    pass.end();
    const readback = this.idle.pop() ?? device.createBuffer({ size: this.output.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyBufferToBuffer(this.output, 0, readback, 0, this.output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const made = new Uint8Array(readback.getMappedRange()).slice(0, this.bytes);
    readback.unmap();
    this.idle.push(readback);
    return made;
  }

  forgetBefore(k: number) {
    for (const [key, textures] of this.frames) if (key < k) { for (const texture of textures) texture.destroy(); this.frames.delete(key); }
  }

  destroy() {
    this.forgetBefore(Infinity);
    this.held.destroy();
    for (const buffer of [...this.buffers, ...this.idle, this.time]) buffer.destroy();
  }
}
