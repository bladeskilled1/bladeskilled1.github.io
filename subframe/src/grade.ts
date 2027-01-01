import type { Settings } from "./settings.ts";

export function grade(frame: Uint8Array, width: number, height: number, s: Settings) {
  const luma = width * height, chroma = luma / 4;
  const [low, high] = s.coring ? [16, 235] : [0, 255];
  const curve = Uint8Array.from({ length: 256 }, (_, y) =>
    Math.min(high, Math.max(low, Math.round((y - 16) * s.contrast + 16 + (s.brightness - 1) * 219))));
  for (let i = 0; i < luma; i++) frame[i] = curve[frame[i]];
  const angle = (s.hue * Math.PI) / 180;
  const cos = Math.cos(angle) * s.saturation, sin = Math.sin(angle) * s.saturation;
  if (cos === 1 && sin === 0) return;
  const clamp = (v: number) => Math.min(255, Math.max(0, Math.round(v + 128)));
  for (let i = luma, end = luma + chroma; i < end; i++) {
    const u = frame[i] - 128, v = frame[i + chroma] - 128;
    frame[i] = clamp(u * cos - v * sin);
    frame[i + chroma] = clamp(u * sin + v * cos);
  }
}
