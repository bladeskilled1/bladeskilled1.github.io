import videoCode from "./video.wgsl?raw";

type Linear = { prepass: GPUComputePipeline; prepassLayout: GPUBindGroupLayout };
export type Uploaded = { texture: GPUTexture; readonly linear: GPUTexture; frame: Uint8Array | null };

const MOST = 16;

export class Uploader {
  readonly sources: Map<number, Uploaded>;
  private textures: GPUTexture[] = [];
  private linears: GPUTexture[] = [];
  private made = new Map<number, GPUTexture>();
  private ready: GPUBuffer[] = [];
  private buffers: GPUBuffer[] = [];
  private readonly planes: { at: number; offset: number; stride: number; width: number; height: number; origin: [number, number] }[];
  private readonly size: number;
  private planar: GPURenderPipeline | null = null;

  constructor(private device: GPUDevice, private smooth: Linear & { sources: Map<number, Uploaded> }, private width: number, private height: number) {
    this.sources = smooth.sources;
    const luma = width * height, pad = (bytes: number) => Math.ceil(bytes / 256) * 256, stride = pad(width), half = pad(width / 2);
    this.planes = [
      { at: 0, offset: 0, stride, width, height, origin: [0, 0] },
      { at: luma, offset: stride * height, stride: half, width: width / 2, height: height / 2, origin: [0, height] },
      { at: luma * 1.25, offset: stride * height + (half * height) / 2, stride: half, width: width / 2, height: height / 2, origin: [width / 2, height] },
    ];
    this.size = stride * height + half * height;
  }

  private staging() {
    const buffer = this.ready.pop();
    if (buffer || this.buffers.length >= MOST) return buffer;
    const made = this.device.createBuffer({ size: this.size, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC, mappedAtCreation: true });
    this.buffers.push(made);
    return made;
  }

  private blank() {
    return this.textures.pop() ?? this.device.createTexture({ size: [this.width, this.height * 1.5], format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  }

  private hold(k: number, texture: GPUTexture, frame: Uint8Array | null) {
    const linear = () => this.linear(k, texture);
    this.sources.set(k, { texture, frame, get linear() { return linear(); } });
    return texture;
  }

  take(k: number, source: VideoFrame) {
    if (this.sources.has(k)) return;
    const { device } = this, texture = this.blank();
    if (!this.planar) {
      const module = device.createShaderModule({ code: videoCode });
      this.planar = device.createRenderPipeline({ layout: "auto", vertex: { module }, fragment: { module, targets: [{ format: "r8unorm" }] } });
    }
    const encoder = device.createCommandEncoder(), pass = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(this.planar);
    pass.setBindGroup(0, device.createBindGroup({ layout: this.planar.getBindGroupLayout(0), entries: [{ binding: 0, resource: device.importExternalTexture({ source }) }] }));
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    this.hold(k, texture, null);
  }

  add(k: number, frame: Uint8Array) {
    const held = this.sources.get(k);
    if (held) return held.texture;
    if (!frame.length) throw new Error(`Frame ${k} is no longer on the GPU`);
    const { device } = this, { queue } = device, texture = this.blank();
    const buffer = this.staging();
    if (buffer) {
      const mapped = new Uint8Array(buffer.getMappedRange()), encoder = device.createCommandEncoder();
      for (const { at, offset, stride, width, height, origin } of this.planes) {
        if (stride === width) mapped.set(frame.subarray(at, at + width * height), offset);
        else for (let y = 0; y < height; y++) mapped.set(frame.subarray(at + y * width, at + (y + 1) * width), offset + y * stride);
        encoder.copyBufferToTexture({ buffer, offset, bytesPerRow: stride }, { texture, origin }, [width, height]);
      }
      buffer.unmap();
      queue.submit([encoder.finish()]);
      buffer.mapAsync(GPUMapMode.WRITE).then(() => this.ready.push(buffer), () => {});
    } else {
      for (const { at, width, height, origin } of this.planes) {
        queue.writeTexture({ texture, origin }, frame.subarray(at, at + width * height) as Uint8Array<ArrayBuffer>, { bytesPerRow: width }, [width, height]);
      }
    }
    return this.hold(k, texture, frame);
  }

  private linear(k: number, from: GPUTexture) {
    let texture = this.made.get(k);
    if (texture) return texture;
    const { device, width, height } = this, { prepass, prepassLayout } = this.smooth;
    texture = this.linears.pop() ?? device.createTexture({ size: [width, height], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    this.made.set(k, texture);
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(prepass);
    pass.setBindGroup(1, device.createBindGroup({ layout: prepassLayout, entries: [from, texture].map((used, binding) => ({ binding, resource: used.createView() })) }));
    pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16));
    pass.end();
    device.queue.submit([encoder.finish()]);
    return texture;
  }

  forgetBefore(k: number) {
    for (const [key, { texture }] of this.sources) {
      if (key >= k) continue;
      this.textures.push(texture);
      const linear = this.made.get(key);
      if (linear) this.linears.push(linear);
      this.made.delete(key);
      this.sources.delete(key);
    }
  }

  destroy() {
    this.forgetBefore(Infinity);
    for (const used of [...this.textures, ...this.linears, ...this.buffers]) used.destroy();
  }
}
