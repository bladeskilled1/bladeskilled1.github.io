function halvePlane(from: Uint8Array, offset: number, width: number, height: number, to: Uint8Array, at: number) {
  const source = new Uint32Array(from.buffer, from.byteOffset + offset, (width * height) / 4);
  const target = new Uint16Array(to.buffer, at, (width * height) / 8);
  const row = width / 4;
  for (let y = 0, out = 0; y < height; y += 2) {
    for (let i = y * row, end = i + row; i < end; i++) {
      const a = source[i], b = source[i + row];
      const sum = (a & 0xff00ff) + ((a >>> 8) & 0xff00ff) + (b & 0xff00ff) + ((b >>> 8) & 0xff00ff) + 0x20002;
      const mean = (sum >>> 2) & 0xff00ff;
      target[out++] = mean | (mean >>> 8);
    }
  }
}

export const halved = new WeakMap<Uint8Array, Uint8Array>();

export function halve(frame: Uint8Array, width: number, height: number, by = 2): Uint8Array<SharedArrayBuffer> {
  const luma = width * height, out = new Uint8Array(new SharedArrayBuffer((luma * 3) / 8));
  halvePlane(frame, 0, width, height, out, 0);
  halvePlane(frame, luma, width / 2, height / 2, out, luma / 4);
  halvePlane(frame, luma * 1.25, width / 2, height / 2, out, (luma * 5) / 16);
  return by > 2 ? halve(out, width / 2, height / 2, by / 2) : out;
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
