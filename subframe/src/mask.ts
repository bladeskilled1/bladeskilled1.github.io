import { maskMode, type Settings } from "./settings.ts";

export type Mask = { limits: [number, number, number] } | { image: Uint8Array<ArrayBuffer> };

export function stillMask(a: Uint8Array, b: Uint8Array, width: number, height: number, [limit, edge, tolerance]: number[]) {
  const same = new Uint8Array(width * height), still = new Uint8Array(width * height);
  for (let y = 0, i = 0; y < height; y++) {
    const below = y + 1 < height ? width : 0;
    for (let x = 0; x < width; x++, i++) {
      if (Math.abs(a[i] - b[i]) <= limit) { same[i] = 1; continue; }
      const right = x + 1 < width ? 1 : 0;
      const da = a[i] - (a[i] + a[i + right] + a[i + below] + a[i + below + right]) / 4;
      const db = b[i] - (b[i] + b[i + right] + b[i + below] + b[i + below + right]) / 4;
      const strength = Math.max(Math.abs(da), Math.abs(db));
      if (strength > edge && Math.abs(da - db) <= tolerance * strength) same[i] = 1;
    }
  }
  for (let y = 0, i = 0; y < height; y++) {
    const up = y ? -width : 0, down = y + 1 < height ? width : 0;
    for (let x = 0; x < width; x++, i++) {
      if (!same[i]) continue;
      const left = x ? -1 : 0, right = x + 1 < width ? 1 : 0;
      const quad = (dx: number, dy: number) => same[i + dx] & same[i + dy] & same[i + dx + dy];
      still[i] = quad(left, up) | quad(right, up) | quad(left, down) | quad(right, down);
    }
  }
  return still;
}

export function spread(luma: Uint8Array, width: number, height: number) {
  const size = width * height, chroma = size / 4, cells = new Uint16Array(size * 1.5);
  for (let i = 0; i < size; i++) cells[i] = luma[i] * 4;
  for (let y = 0, i = size; y < height; y += 2) {
    for (let at = y * width, end = at + width; at < end; at += 2, i++) {
      cells[i] = cells[i + chroma] = luma[at] + luma[at + 1] + luma[at + width] + luma[at + width + 1];
    }
  }
  return cells;
}

export function applyStill(out: Uint8Array, a: Uint8Array, b: Uint8Array, cells: Uint16Array, time: number) {
  for (let i = 0; i < cells.length; i++) if (cells[i] > 1) out[i] = a[i] + (b[i] - a[i]) * time + 0.5;
}

export function applyImage(out: Uint8Array, held: Uint8Array, cells: Uint16Array) {
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] < 1020) out[i] = held[i] + ((out[i] - held[i]) * cells[i]) / 1020 + 0.5;
  }
}

function blur(pixels: Uint8Array, step: number, next: number, lines: number, length: number, radius: number) {
  const line = new Uint8Array(length), size = 2 * radius + 1;
  const take = (at: number) => line[Math.min(length - 1, Math.max(0, at))];
  for (let start = 0; start < lines * next; start += next) {
    for (let at = 0; at < length; at++) line[at] = pixels[start + at * step];
    let sum = 0;
    for (let at = -radius; at <= radius; at++) sum += take(at);
    for (let at = 0; at < length; at++) {
      pixels[start + at * step] = (sum + radius) / size;
      sum += take(at + radius + 1) - take(at - radius);
    }
  }
}

export function soften(sharp: Uint8Array<ArrayBuffer>, width: number, height: number, soft: number) {
  const radius = Math.round((soft * height) / 1080);
  if (!radius) return sharp;
  const out = sharp.slice();
  for (let pass = 0; pass < 2; pass++) {
    blur(out, 1, width, height, width, radius);
    blur(out, width, 1, width, height, radius);
  }
  return out.map((value, i) => Math.min(value, sharp[i]));
}

export async function loadMask(url: string, width: number, height: number, soft: number) {
  const bitmap = await createImageBitmap(await (await fetch(url)).blob());
  const context = new OffscreenCanvas(width, height).getContext("2d")!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const { data } = context.getImageData(0, 0, width, height);
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = (77 * data[i * 4] + 150 * data[i * 4 + 1] + 29 * data[i * 4 + 2] + 128) >> 8;
  return soften(gray, width, height, soft);
}

export async function maskFor(s: Settings, width: number, height: number): Promise<Mask | null> {
  const mode = maskMode(s);
  if (mode === 1) return { limits: [s.maskLimit, s.maskEdge, s.maskTolerance / 100] };
  return mode === 2 ? { image: await loadMask(s.maskImage, width, height, s.maskSoft) } : null;
}
