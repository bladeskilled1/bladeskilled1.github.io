import type { Colour } from "./i420.ts";
import type { Settings } from "./settings.ts";

type Sample = (r: number, g: number, b: number) => [number, number, number];
export type Baked = { size: number; data: Float32Array };
const BAKED = 33;

function sampler(size: number, data: ArrayLike<number>, scale: number): Sample {
  return (...rgb) => {
    const at = rgb.map((v) => Math.min(1, Math.max(0, v)) * (size - 1));
    const low = at.map((v) => Math.min(size - 2, Math.floor(v))), t = at.map((v, i) => v - low[i]);
    const strides = [1, size, size * size], order = [0, 1, 2].sort((a, b) => t[b] - t[a]);
    let index = low[0] + low[1] * size + low[2] * size * size, weight = 1 - t[order[0]];
    const out: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 4; i++) {
      for (let c = 0; c < 3; c++) out[c] += weight * data[index * 3 + c] * scale;
      if (i < 3) { index += strides[order[i]]; weight = t[order[i]] - (i < 2 ? t[order[i + 1]] : 0); }
    }
    return out;
  };
}

export function parseCube(text: string, name: string) {
  let size = 0;
  const data: number[] = [];
  for (const line of text.split(/\r?\n/).map((line) => line.trim())) {
    if (line.startsWith("LUT_3D_SIZE")) size = Number(line.slice(11));
    else if (/^[\d.-]/.test(line)) data.push(...line.split(/\s+/).slice(0, 3).map(Number));
  }
  if (!(size >= 2 && size <= 256) || data.length !== size ** 3 * 3 || !data.every(Number.isFinite)) throw new Error("not a 3D cube LUT");
  const kept = Math.min(BAKED, size), sample = sampler(size, data, 1), bytes = new Uint8Array(kept ** 3 * 6), view = new DataView(bytes.buffer);
  for (let i = 0; i < kept ** 3; i++) {
    sample(...([i % kept, Math.floor(i / kept) % kept, Math.floor(i / kept / kept)].map((v) => v / (kept - 1)) as [number, number, number]))
      .forEach((v, c) => view.setUint16(i * 6 + c * 2, Math.round(Math.min(1, Math.max(0, v)) * 65535), true));
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `${name.replace(/[|\r\n]/g, "").trim() || "LUT"}|${kept}|${btoa(binary)}`;
}

export function validLut(value: unknown) {
  if (value === "") return true;
  const [, size, data] = typeof value === "string" ? value.match(/^[^|\r\n]+\|(\d+)\|([\w+/]+=*)$/) ?? [] : [];
  return Number(size) >= 2 && Number(size) <= BAKED && data.length === Math.ceil((Number(size) ** 3 * 6) / 3) * 4;
}

export function bake(s: Settings, colour: Colour): Baked {
  const [, count, text] = s.lut.split("|"), view = new DataView(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer);
  const values = Float32Array.from({ length: view.byteLength / 2 }, (_, i) => view.getUint16(i * 2, true) / 65535);
  const sample = sampler(Number(count), values, 1);
  const [kr, kb] = colour.matrix === "smpte170m" || colour.matrix === "bt470bg" ? [0.299, 0.114]
    : (colour.matrix as string) === "bt2020-ncl" ? [0.2627, 0.0593] : [0.2126, 0.0722], kg = 1 - kr - kb;
  const [black, luma, chroma] = colour.fullRange ? [0, 255, 255] : [16, 219, 224];
  const angle = (s.hue * Math.PI) / 180, cos = Math.cos(angle) * s.saturation, sin = Math.sin(angle) * s.saturation;
  const [low, high] = s.coring ? [16, 235] : [0, 255], clamp = (v: number, a = 0, b = 255) => Math.min(b, Math.max(a, v)) / 255;
  const data = new Float32Array(BAKED ** 3 * 4);
  for (let i = 0; i < BAKED ** 3; i++) {
    const [y0, u0, v0] = [i % BAKED, Math.floor(i / BAKED) % BAKED, Math.floor(i / BAKED / BAKED)].map((v) => (v * 255) / (BAKED - 1));
    const y = (clamp((y0 - 16) * s.contrast + 16 + (s.brightness - 1) * 219) * 255 - black) / luma;
    const u = ((u0 - 128) * cos - (v0 - 128) * sin) / chroma, v = ((u0 - 128) * sin + (v0 - 128) * cos) / chroma;
    const red = y + 2 * (1 - kr) * v, blue = y + 2 * (1 - kb) * u;
    const plain = [red, (y - kr * red - kb * blue) / kg, blue] as const, [r, g, b] = sample(...plain).map((v, c) => plain[c] + (v - plain[c]) * s.lutOpacity), l = kr * r + kg * g + kb * b;
    data.set([clamp(black + luma * l, low, high), clamp(128 + (chroma * (b - l)) / (2 * (1 - kb))), clamp(128 + (chroma * (r - l)) / (2 * (1 - kr))), 1], i * 4);
  }
  return { size: BAKED, data };
}

export function applyLut(frame: Uint8Array, width: number, height: number, { size, data }: Baked) {
  const luma = width * height, half = width / 2, scale = (size - 1) / 255;
  const at = (y: number, u: number, v: number, c: number) => {
    const [fy, fu, fv] = [y * scale, u * scale, v * scale], iy = Math.min(size - 2, fy | 0), iu = Math.min(size - 2, fu | 0), iv = Math.min(size - 2, fv | 0);
    const [ty, tu, tv] = [fy - iy, fu - iu, fv - iv], base = ((iv * size + iu) * size + iy) * 4 + c, U = size * 4, V = U * size;
    const row = (o: number) => data[o] + (data[o + 4] - data[o]) * ty, face = (o: number) => row(o) + (row(o + U) - row(o)) * tu;
    return (face(base) + (face(base + V) - face(base)) * tv) * 255;
  };
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const c = luma + (y / 2) * half + x / 2, u = frame[c], v = frame[c + luma / 4];
      let sum = 0;
      for (const i of [y * width + x, y * width + x + 1, (y + 1) * width + x, (y + 1) * width + x + 1]) {
        sum += frame[i];
        frame[i] = at(frame[i], u, v, 0) + 0.5;
      }
      frame[c] = at(sum / 4, u, v, 1) + 0.5;
      frame[c + luma / 4] = at(sum / 4, u, v, 2) + 0.5;
    }
  }
}

const CODE = `
override W: u32; override H: u32;
@group(0) @binding(0) var<storage, read_write> frame: array<u32>;
@group(0) @binding(1) var lut: texture_3d<f32>;
@group(0) @binding(2) var linear: sampler;
fn look(y: f32, uv: vec2f) -> vec3f {
  let size = f32(textureDimensions(lut).x);
  return textureSampleLevel(lut, linear, (vec3f(y, uv) * (size - 1.0) + 0.5) / size, 0.0).xyz;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= W / 8 || id.y >= H / 2) { return; }
  let c = W * H / 4 + id.y * W / 8 + id.x;
  let u = unpack4x8unorm(frame[c]);
  let v = unpack4x8unorm(frame[c + W * H / 16]);
  var mean = vec4f(0.0);
  for (var i = 0u; i < 4; i++) {
    let at = (id.y * 2 + i / 2) * W / 4 + id.x * 2 + i % 2;
    var word = unpack4x8unorm(frame[at]);
    for (var k = 0u; k < 4; k++) {
      let from_chroma = i % 2 * 2 + k / 2;
      mean[from_chroma] += word[k] / 4.0;
      word[k] = look(word[k], vec2f(u[from_chroma], v[from_chroma])).x;
    }
    frame[at] = pack4x8unorm(word);
  }
  var nu = vec4f(0.0);
  var nv = vec4f(0.0);
  for (var k = 0; k < 4; k++) {
    let made = look(mean[k], vec2f(u[k], v[k]));
    nu[k] = made.y;
    nv[k] = made.z;
  }
  frame[c] = pack4x8unorm(nu);
  frame[c + W * H / 16] = pack4x8unorm(nv);
}`;

export class GpuLut {
  private pipeline: GPUComputePipeline;
  private texture: GPUTexture;
  private group: GPUBindGroup;
  private tiles: [number, number];

  constructor(device: GPUDevice, frame: GPUBuffer, width: number, height: number, { size, data }: Baked) {
    this.tiles = [Math.ceil(width / 64), Math.ceil(height / 16)];
    this.pipeline = device.createComputePipeline({ layout: "auto",
      compute: { module: device.createShaderModule({ code: CODE }), constants: { W: width, H: height } } });
    this.texture = device.createTexture({ size: [size, size, size], dimension: "3d", format: "rgb10a2unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const words = Uint32Array.from({ length: size ** 3 }, (_, i) => [0, 1, 2].reduce((word, c) => word | (Math.round(data[i * 4 + c] * 1023) << (c * 10)), 0));
    device.queue.writeTexture({ texture: this.texture }, words, { bytesPerRow: size * 4, rowsPerImage: size }, [size, size, size]);
    this.group = device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: frame } }, { binding: 1, resource: this.texture.createView() },
      { binding: 2, resource: device.createSampler({ magFilter: "linear", minFilter: "linear" }) }] });
  }

  encode(encoder: GPUCommandEncoder) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(...this.tiles);
    pass.end();
  }

  destroy() { this.texture.destroy(); }
}
