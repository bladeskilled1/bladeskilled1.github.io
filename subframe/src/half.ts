const CODE = "AGFzbQEAAAABCAFgBH9/f38AAwIBAAUDAQABBxICBm1lbW9yeQIABWhhbHZlAAAKmgEBlwEBBH8DQEEAIQQgACABaiEGIAMhBQNAIAUgACAEav0ABAD9fSAEIAZq/QAEAP19/Y4B/QwCAAIAAgACAAIAAgACAAIA/Y4BQQL9jQH9DAAAAAAAAAAAAAAAAAAAAAD9Zv1bAwAAIAVBCGohBSAEQRBqIgQgAUkNAAsgASAGaiEAIAMgAUEBdmohAyAHQQJqIgcgAkkNAAsL";
let wasm: { memory: WebAssembly.Memory; halve(from: number, width: number, height: number, to: number): void } | null = null;

export const halved = new WeakMap<Uint8Array, Uint8Array>();

export function halve(frame: Uint8Array, width: number, height: number, by = 2) {
  wasm ??= new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(atob(CODE), (c) => c.charCodeAt(0)))).exports as NonNullable<typeof wasm>;
  const { memory } = wasm, missing = frame.length * 1.5 + 64 - memory.buffer.byteLength;
  if (missing > 0) memory.grow(Math.ceil(missing / 65536));
  const bytes = new Uint8Array(memory.buffer);
  bytes.set(frame);
  let from = 0, to = frame.length, size = to;
  for (; by > 1; by /= 2, width /= 2, height /= 2) {
    const luma = width * height;
    wasm.halve(from, width, height, to);
    for (const at of [luma, luma * 1.25]) wasm.halve(from + at, width / 2, height / 2, to + at / 4);
    from = to;
    to += size /= 4;
  }
  const out = new Uint8Array(new SharedArrayBuffer(size));
  out.set(bytes.subarray(from, to));
  return out;
}

export const canHalve = (width: number, height: number, by = 2) => width % (8 * by) === 0 && height % (2 * by) === 0;

export function doubleHeader(header: Int32Array, by = 2) {
  const out = Int32Array.from(header);
  for (const i of [2, 3, 7, 8, 9, 10]) out[i] *= by;
  out[4] = 1;
  return out;
}

export function doubleVectors(payload: Uint8Array, header: Int32Array, full: Int32Array, scale = 2) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (let i = 0; i < 15; i++) view.setInt32(4 + i * 4, full[i], true);
  const count = header[11] * header[12], by = scale / header[4], area = scale * scale;
  const limit = (v: number) => Math.min(0x7fff, Math.max(-0x7fff, v * by));
  for (let region = 64; region + 4 + 8 * count <= payload.length; region += 4 + 8 * count) {
    for (let at = region + 4, end = at + 8 * count; at < end; at += 8) {
      const vector = view.getInt32(at, true), score = view.getUint32(at + 4, true);
      const y = (vector << 16) >> 16, x = (vector - y) >> 16;
      view.setInt32(at, ((limit(x) << 16) + limit(y)) | 0, true);
      view.setUint32(at + 4, ((score & 0xff000000) | Math.min((score & 0xffffff) * area, 0xffffff)) >>> 0, true);
    }
  }
  return payload;
}
