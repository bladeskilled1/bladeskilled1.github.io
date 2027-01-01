import code from "./rife.wgsl?raw";

const SCALES = [8, 4, 2, 1], CHANNELS = [192, 128, 96, 64];
type Pass = { pipeline: GPUComputePipeline; group: GPUBindGroup; images: boolean; size: [number, number, number] };

const unhalf = (bits: number) => {
  const sign = bits & 0x8000 ? -1 : 1, exponent = (bits >> 10) & 31, fraction = bits & 1023;
  return sign * (exponent ? 2 ** (exponent - 15) * (1 + fraction / 1024) : 2 ** -14 * (fraction / 1024));
};

export class Rife {
  private frames = new Map<number, GPUTexture>();
  private passes: Pass[] = [];
  private buffers: GPUBuffer[] = [];
  private load!: GPUComputePipeline;
  private output!: GPUBuffer;
  private imageLayout: GPUBindGroupLayout;
  private sampler: GPUSampler;
  private time: GPUBuffer;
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
    ] });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.time = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  private buffer(size: number, data?: ArrayBufferView<ArrayBuffer>) {
    const buffer = this.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    if (data) this.device.queue.writeBuffer(buffer, 0, data);
    this.buffers.push(buffer);
    return buffer;
  }

  private async build(model: ArrayBuffer) {
    const { device, width, height } = this, [W, H] = this.padded;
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
      fill((i, bits) => { data[i] = unhalf(bits); });
      return this.buffer(data.byteLength, data);
    };
    const waiting: Promise<Pass>[] = [];
    const add = (entryPoint: string, constants: Record<string, number>, bindings: [number, GPUBuffer][], images: boolean, size: [number, number, number]) => {
      const visibility = GPUShaderStage.COMPUTE;
      const layout = device.createBindGroupLayout({ entries: bindings.map(([binding]) => (
        { binding, visibility, buffer: { type: binding < 3 ? "read-only-storage" as const : "storage" as const } })) });
      const group = device.createBindGroup({ layout, entries: bindings.map(([binding, buffer]) => ({ binding, resource: { buffer } })) });
      waiting.push(device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: images ? [layout, this.imageLayout] : [layout] }),
        compute: { module, entryPoint, constants },
      }).then((pipeline) => ({ pipeline, group, images, size })));
    };
    const flow = this.buffer(W * H * 16), blend = this.buffer(W * H * 4);

    SCALES.forEach((SCALE, block) => {
      const FIRST = block === 0 ? 1 : 0, c = CHANNELS[block], inputs = FIRST ? 7 : 12;
      const w = W / SCALE, h = H / SCALE, fw = w / 4, fh = h / 4;
      const start = this.buffer(w * h * 3 * 16), middle = this.buffer((w / 2) * (h / 2) * (c / 2) * 4);
      const features = [0, 1].map(() => this.buffer(fw * fh * c * 4)), change = this.buffer(w * h * 2 * 16);
      add("gather", { IW: W, IH: H, OW: w, OH: h, SCALE, FIRST }, [[3, start], [4, flow], [5, blend]], true, [w / 8, h / 8, 1]);
      const conv = (ins: number, outs: number, STRIDE: number, from: GPUBuffer, to: GPUBuffer, IW: number, IH: number) => {
        const { raw, bias } = read(ins, outs, 9), IN = Math.ceil(ins / 4), OUT = outs / 4, OW = IW / STRIDE, OH = IH / STRIDE;
        const weights = pack(IN * OUT * 9 * 16, (put) => {
          for (let o = 0, i = 0; o < outs; o++) for (let n = 0; n < ins; n++) for (let k = 0; k < 9; k++) {
            put((((o >> 2) * IN + (n >> 2)) * 9 + k) * 16 + (n & 3) * 4 + (o & 3), raw[i++]);
          }
        });
        add("convolve", { IN, OUT, IW, IH, OW, OH, STRIDE, RESIDUAL: STRIDE === 1 ? 1 : 0 },
          [[0, from], [1, weights], [2, this.buffer(outs * 4, bias)], [3, to]], false, [OUT, OW / 8, OH / 8]);
      };
      conv(inputs, c / 2, 2, start, middle, w, h);
      conv(c / 2, c, 2, middle, features[0], w / 2, h / 2);
      for (let i = 0; i < 8; i++) conv(c, c, 1, features[i % 2], features[(i + 1) % 2], fw, fh);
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
    this.passes = await Promise.all(waiting);
    this.load = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "load", constants: { IW: width, IH: height } } });
  }

  private image(k: number, frame: Uint8Array) {
    let image = this.frames.get(k);
    if (image) return image;
    const { device, width, height } = this, luma = width * height, [W, H] = this.padded;
    const planes = device.createTexture({ size: [width, height * 1.5], format: "r8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const data = frame as Uint8Array<ArrayBuffer>, half = { bytesPerRow: width / 2 }, size = [width / 2, height / 2];
    device.queue.writeTexture({ texture: planes }, data, { bytesPerRow: width }, [width, height]);
    device.queue.writeTexture({ texture: planes, origin: [0, height] }, data.subarray(luma), half, size);
    device.queue.writeTexture({ texture: planes, origin: [width / 2, height] }, data.subarray(luma * 1.25), half, size);
    image = device.createTexture({ size: [W, H], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(this.load);
    pass.setBindGroup(2, device.createBindGroup({ layout: this.load.getBindGroupLayout(2), entries: [
      { binding: 0, resource: planes.createView() }, { binding: 1, resource: image.createView() }] }));
    pass.dispatchWorkgroups(W / 8, H / 8);
    pass.end();
    device.queue.submit([encoder.finish()]);
    planes.destroy();
    this.frames.set(k, image);
    return image;
  }

  async between(k: number, a: Uint8Array, b: Uint8Array, time: number): Promise<Uint8Array<ArrayBuffer>> {
    const { device } = this, first = this.image(k, a), second = this.image(k + 1, b);
    device.queue.writeBuffer(this.time, 0, new Float32Array([time]));
    const images = device.createBindGroup({ layout: this.imageLayout, entries: [
      { binding: 0, resource: first.createView() }, { binding: 1, resource: second.createView() },
      { binding: 2, resource: this.sampler }, { binding: 3, resource: { buffer: this.time } }] });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    for (const { pipeline, group, images: uses, size } of this.passes) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      if (uses) pass.setBindGroup(1, images);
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
    for (const [key, texture] of this.frames) if (key < k) { texture.destroy(); this.frames.delete(key); }
  }

  destroy() {
    this.forgetBefore(Infinity);
    for (const buffer of [...this.buffers, ...this.idle, this.time]) buffer.destroy();
  }
}
