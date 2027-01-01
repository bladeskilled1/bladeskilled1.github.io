// Pure maths for the blend: which interpolated frames make up an output frame, and how much each counts.

export type Rational = { num: number; den: number };

export const WEIGHTINGS = [
  "equal", "gaussian_sym", "pyramid", "vegas", "ascending", "descending", "gaussian", "custom",
] as const;
export type Weighting = (typeof WEIGHTINGS)[number];

const spread = (count: number, start: number, end: number) =>
  Array.from({ length: count }, (_, i) => start + (i * (end - start)) / Math.max(1, count - 1));
const bell = (xs: number[], mean: number) => xs.map((x) => Math.exp(-((x - mean) ** 2) / 2));

/** "1, 2, 5" -> [1, 2, 5]; null unless every value is >= 0 and at least one is positive. */
export function parseCustom(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean).map(Number);
  const valid = parts.length > 0 && parts.every((v) => Number.isFinite(v) && v >= 0) && parts.some((v) => v > 0);
  return valid ? parts : null;
}

/**
 * Normalised weights in time order. `ratio` is interpolated fps / output fps, and `amount` is the
 * shutter: 1 covers exactly one output frame (360°). The count is odd so the window has a centre.
 */
export function weights(ratio: number, amount: number, shape: Weighting, custom: number[] = []): number[] {
  const span = Math.round(ratio * amount);
  if (span <= 1) return [1];
  const count = span | 1;
  const middle = (count - 1) / 2;
  let raw: number[];
  switch (shape) {
    case "gaussian": raw = bell(spread(count, 0, 2), 2); break;
    case "gaussian_sym": raw = bell(spread(count, -2, 2), 0); break;
    case "pyramid": raw = spread(count, 0, count - 1).map((i) => middle - Math.abs(i - middle) + 1); break;
    case "ascending": raw = spread(count, 1, count); break;
    case "descending": raw = spread(count, count, 1); break;
    // Sony Vegas' resample: an even span shares its two outer frames with the neighbouring windows
    case "vegas": raw = Array.from({ length: count }, (_, i) => (span % 2 === 0 && (i === 0 || i === count - 1) ? 1 : 2)); break;
    case "custom":
      raw = custom.length ? spread(count, 0, custom.length - 1e-6).map((x) => custom[Math.floor(x)]) : Array(count).fill(1);
      break;
    default: raw = Array(count).fill(1);
  }
  const total = raw.reduce((a, b) => a + b, 0);
  return total > 0 ? raw.map((w) => w / total) : raw.map(() => 1 / count);
}

/** Interpolated frame that output frame `n` is centred on. */
export const centre = (n: number, interp: Rational, outFps: number) =>
  Math.floor((n * interp.num) / (interp.den * outFps) + 1e-9);

/** [interpolated frame, weight] pairs for output frame `n`; frames past either end collapse onto the edge. */
export function blendWindow(n: number, interp: Rational, outFps: number, w: number[], total: number): [number, number][] {
  const first = centre(n, interp, outFps) - (w.length >> 1);
  const merged = new Map<number, number>();
  w.forEach((weight, i) => {
    if (weight <= 0) return;
    const frame = Math.min(Math.max(first + i, 0), total - 1);
    merged.set(frame, (merged.get(frame) ?? 0) + weight);
  });
  return [...merged];
}

/** Exact fraction for a measured frame rate, so 23.976 becomes 24000/1001 rather than drifting. */
export function toRational(fps: number): Rational {
  const whole = Math.round(fps);
  if (whole > 0 && Math.abs(fps - whole) < 0.002) return { num: whole, den: 1 };
  const ntsc = Math.round(fps * 1.001);
  if (ntsc > 0 && Math.abs(fps - ntsc / 1.001) < 0.002) return { num: ntsc * 1000, den: 1001 };
  return { num: Math.max(1, Math.round(fps * 1000)), den: 1000 };
}
