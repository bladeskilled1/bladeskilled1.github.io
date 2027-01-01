import { blendWindow, centre, type Rational } from "./blur.ts";
import { blendRate, settingsWeights, speedOf, type Settings } from "./settings.ts";

const bar = (x: number, y: number, w: number, h: number, cls: string) =>
  `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" class="${cls}"/>`;

/** Three output frames in time: the weight of every blended frame above the axis, source frames below it. */
export function drawDiagram(svg: SVGSVGElement, s: Settings, source: Rational) {
  const width = 320, height = 104, axis = 78;
  const rate = blendRate(s, source);
  const subFps = rate.num / rate.den, sourceFps = (source.num / source.den) * speedOf(s);
  const w = settingsWeights(s, source);
  // far enough from frame zero that nothing is clamped
  const middle = Math.ceil(s.outFps) * 8;
  const time = (sub: number) => sub / subFps;
  const mid = time(centre(middle, rate, s.outFps));
  const span = 3 / s.outFps;
  const x = (t: number) => ((t - mid) / span + 0.5) * width;
  const thick = Math.max(0.7, Math.min(10, (width / span / subFps) * 0.68));
  const peak = Math.max(...w);

  let out = "";
  for (const n of [middle - 1, middle + 1, middle]) {
    for (const [sub, weight] of blendWindow(n, rate, s.outFps, w, Infinity)) {
      const h = Math.max(1.5, (weight / peak) * 60);
      out += bar(x(time(sub)) - thick / 2, axis - 6 - h, thick, h, n === middle ? "main" : "side");
    }
  }
  out += bar(0, axis, width, 1, "axis");
  const first = Math.floor((mid - span / 2) * sourceFps), last = Math.ceil((mid + span / 2) * sourceFps);
  if (last - first < 160) {
    for (let k = first; k <= last; k++) out += bar(x(k / sourceFps) - 1, axis + 6, 2, 12, "source");
  }
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.innerHTML = out;
}

/** Small picture of a weighting shape. */
export const shapeIcon = (w: number[]) => {
  const peak = Math.max(...w), step = 44 / w.length;
  return `<svg viewBox="0 0 44 20" aria-hidden="true">${w.map((v, i) => {
    const h = Math.max(1, (v / peak) * 20);
    return bar(i * step, 20 - h, step - 1, h, "");
  }).join("")}</svg>`;
};
