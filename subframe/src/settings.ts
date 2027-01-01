import { parseCustom, WEIGHTINGS, weights, type Rational, type Weighting } from "./blur.ts";

export type Quality = "draft" | "fast" | "fine" | "finest";
export type Codec = "avc" | "hevc" | "av1" | "vp9";

export type Settings = {
  interpolate: boolean;
  interpFps: number;
  outFps: number;
  /** 1 = the blend covers one whole output frame */
  blur: number;
  weighting: Weighting;
  custom: string;
  gamma: number;
  quality: Quality;
  /** SVPFlow render algorithm */
  algo: 2 | 13 | 23;
  /** output height, 0 = same as the source */
  height: number;
  codec: Codec;
  cqp: number;
  audio: boolean;
};

export const DEFAULTS: Settings = {
  interpolate: true, interpFps: 960, outFps: 60, blur: 1, weighting: "equal", custom: "1, 2, 5", gamma: 1,
  quality: "fast", algo: 13, height: 0, codec: "avc", cqp: 20, audio: true,
};

const whole = (min: number, max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const between = (min: number, max: number) => (v: unknown) => typeof v === "number" && v >= min && v <= max;
const oneOf = (...options: unknown[]) => (v: unknown) => options.includes(v);
const VALID: Record<keyof Settings, (v: unknown) => boolean> = {
  interpolate: oneOf(true, false), interpFps: whole(24, 7680), outFps: whole(1, 480), blur: between(0, 4),
  weighting: oneOf(...WEIGHTINGS), custom: (v) => typeof v === "string" && parseCustom(v) !== null, gamma: between(1, 3),
  quality: oneOf("draft", "fast", "fine", "finest"), algo: oneOf(2, 13, 23), height: whole(0, 4320),
  codec: oneOf("avc", "hevc", "av1", "vp9"), cqp: whole(0, 51), audio: oneOf(true, false),
};

export function parseSettings(text: string): Settings {
  const saved = JSON.parse(text);
  const keys = (Object.keys(DEFAULTS) as (keyof Settings)[]).filter((key) => VALID[key](saved?.[key]));
  if (!keys.length) throw new Error("no settings found");
  return { ...DEFAULTS, ...Object.fromEntries(keys.map((key) => [key, saved[key]])) };
}

export const quantizer = (s: Settings) => (s.codec === "avc" || s.codec === "hevc" ? s.cqp : s.cqp * 5);
export function matchingBitrate(s: Settings, width: number, height: number) {
  const perPixel = (s.codec === "avc" ? 0.4 : 0.28) * 2 ** ((20 - s.cqp) / 6);
  return Math.round(Math.min(240e6, Math.max(2e5, width * height * s.outFps * perPixel)));
}

export const interpRate = (s: Settings, source: Rational): Rational =>
  s.interpolate ? { num: s.interpFps, den: 1 } : source;

export const settingsWeights = (s: Settings, source: Rational) => {
  const rate = interpRate(s, source);
  return weights(rate.num / rate.den / s.outFps, s.blur, s.weighting, parseCustom(s.custom) ?? []);
};

export function outputSize(width: number, height: number, target: number) {
  const scale = target > 0 && target < height ? target / height : 1;
  const even = (v: number) => Math.max(2, Math.floor((v * scale) / 2 + 1e-6) * 2);
  return { width: even(width), height: even(height) };
}

/** Option strings for SVSuper, SVAnalyse and SVSmoothFps, following the presets smoothie and interpolini use. */
export function engineOptions(s: Settings, rate: Rational, gpu: boolean) {
  const quick = s.quality === "draft" || s.quality === "fast";
  const fast = quick ? "fast:true," : "";
  const pel = s.quality === "finest" ? 2 : 1;
  const block = s.quality === "draft" ? 32 : s.quality === "finest" && gpu ? 8 : 16;
  // the CPU renderer cannot use the odd overlap of mode 1
  const overlap = s.quality === "draft" ? 0 : s.quality === "fast" && gpu ? 1 : 2;
  const distance = s.quality === "fast" ? "" : "distance:0,";
  const refine = quick ? "" : ",refine:[{thsad:250}]";
  // limits.zero: by default the scene cut check ignores blocks that match almost perfectly. In clean footage
  // (games, screen recordings, animation) that is all of them, which it then takes for a cut and copies frames.
  return {
    supers: `{pel:${pel},${fast}gpu:${gpu ? 1 : 0}}`,
    analyse: `{${fast}block:{w:${block},overlap:${overlap}},main:{search:{${distance}coarse:{distance:-10,bad:{sad:2000}}}}${refine}}`,
    smooth: `{rate:{num:${rate.num},den:${rate.den},abs:true},algo:${s.algo},mask:{cover:80,area:0,area_sharp:1.2},scene:{blend:false,mode:0,limits:{zero:0}}}`,
  };
}
