import { parseCustom, WEIGHTINGS, weights, type Rational, type Weighting } from "./blur.ts";
import { validLut } from "./lut.ts";

export type Codec = "avc" | "hevc" | "av1" | "vp9";

export type Settings = {
  dedup: boolean;
  repeats: number;
  masking: boolean;
  maskMethod: "still" | "image";
  maskLimit: number;
  maskEdge: number;
  maskTolerance: number;
  maskImage: string;
  maskSoft: number;
  preInterpolate: boolean;
  preTimes: number;
  interpolate: boolean;
  engine: "svp" | "rife";
  interpFps: number;
  speed: "medium" | "fast" | "faster" | "fastest";
  tuning: "weak" | "film" | "smooth" | "animation";
  algo: 2 | 13 | 23;
  blockSize: 0 | 8 | 16 | 32;
  scale: 1 | 2 | 4;
  searchOn: "cpu" | "gpu";
  decodeOn: "cpu" | "gpu";
  blending: boolean;
  outFps: number;
  blur: number;
  weighting: Weighting;
  custom: string;
  gamma: number;
  flowBlur: boolean;
  flowAmount: number;
  flowOrder: "before" | "after";
  timeIn: number;
  timeOut: number;
  grading: boolean;
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  coring: boolean;
  lut: string;
  lutOpacity: number;
  height: number;
  codec: Codec;
  rateMode: "cq" | "vbr" | "cbr" | "size";
  cqp: number;
  bitrate: number;
  size: number;
  keyframe: number;
  encoder: "no-preference" | "prefer-hardware" | "prefer-software";
  container: "mp4" | "mkv" | "mov";
  audio: "first" | "separate" | "mix" | "none";
  ffmpeg: string;
  ding: boolean;
};

export const DEFAULTS: Settings = {
  dedup: false, repeats: 100, masking: false, maskMethod: "still", maskLimit: 4.5, maskEdge: 5, maskTolerance: 30, maskImage: "", maskSoft: 0,
  preInterpolate: false, preTimes: 2, interpolate: true, engine: "svp", interpFps: 960, speed: "faster", tuning: "film", algo: 13, blockSize: 0, scale: 2, searchOn: "cpu", decodeOn: "cpu",
  blending: true, outFps: 60, blur: 1, weighting: "equal", custom: "1, 2, 5", gamma: 1,
  flowBlur: false, flowAmount: 125, flowOrder: "after",
  timeIn: 1, timeOut: 1, grading: false, brightness: 1, contrast: 1, saturation: 1, hue: 0, coring: false, lut: "", lutOpacity: 1,
  height: 0, codec: "avc", rateMode: "cq", cqp: 20, bitrate: 40, size: 10, keyframe: 2, encoder: "no-preference",
  container: "mp4", audio: "first", ffmpeg: "", ding: false,
};

const whole = (min: number, max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const between = (min: number, max: number) => (v: unknown) => typeof v === "number" && v >= min && v <= max;
const oneOf = (...options: unknown[]) => (v: unknown) => options.includes(v);
const flag = oneOf(true, false);
const VALID: Record<keyof Settings, (v: unknown) => boolean> = {
  dedup: flag, repeats: between(0, 100), masking: flag, maskMethod: oneOf("still", "image"), maskLimit: between(0, 255),
  maskEdge: between(0, 255), maskTolerance: between(0, 100), maskSoft: between(0, 100),
  maskImage: (v) => typeof v === "string" && /^(data:image\/png;base64,[\w+/=]+)?$/.test(v),
  preInterpolate: flag, preTimes: whole(2, 16), interpolate: flag, engine: oneOf("svp", "rife"), interpFps: whole(24, 7680), speed: oneOf("medium", "fast", "faster", "fastest"),
  tuning: oneOf("weak", "film", "smooth", "animation"), algo: oneOf(2, 13, 23), blockSize: oneOf(0, 8, 16, 32), scale: oneOf(1, 2, 4), searchOn: oneOf("cpu", "gpu"), decodeOn: oneOf("cpu", "gpu"),
  blending: flag, outFps: whole(1, 480), blur: between(0, 4), weighting: oneOf(...WEIGHTINGS),
  custom: (v) => typeof v === "string" && parseCustom(v) !== null, gamma: between(1, 10),
  flowBlur: flag, flowAmount: between(0, 400), flowOrder: oneOf("before", "after"),
  timeIn: between(0.1, 10), timeOut: between(0.1, 10), grading: flag, brightness: between(0, 2), contrast: between(0, 2),
  saturation: between(0, 2), hue: between(-180, 180), coring: flag, lut: validLut, lutOpacity: between(0, 1), height: whole(0, 4320),
  codec: oneOf("avc", "hevc", "av1", "vp9"), rateMode: oneOf("cq", "vbr", "cbr", "size"), cqp: whole(0, 51),
  bitrate: between(0.1, 500), size: between(1, 100000), keyframe: between(0.1, 60),
  encoder: oneOf("no-preference", "prefer-hardware", "prefer-software"), container: oneOf("mp4", "mkv", "mov"),
  audio: oneOf("first", "separate", "mix", "none"), ding: flag, ffmpeg: (v) => typeof v === "string" && v.length <= 2000 && !/[\r\n]/.test(v),
};
const OLD_SPEEDS: Record<string, string> = { finest: "medium", fine: "fast", fast: "faster", draft: "fastest" };

export function cleanSettings(saved: any): Settings {
  if (!saved || typeof saved !== "object") throw new Error("no settings found");
  const values = { ...saved, speed: saved.speed ?? OLD_SPEEDS[saved.quality], scale: saved.scale ?? (saved.half === false ? 1 : undefined) };
  if (typeof values.audio === "boolean") values.audio = values.audio ? "first" : "none";
  const keys = (Object.keys(DEFAULTS) as (keyof Settings)[]).filter((key) => VALID[key](values[key]));
  if (!keys.length) throw new Error("no settings found");
  return { ...DEFAULTS, ...Object.fromEntries(keys.map((key) => [key, values[key]])) };
}
export const parseSettings = (text: string) => cleanSettings(JSON.parse(text));

export const maskMode = (s: Settings) => (!s.masking ? 0 : s.maskMethod === "still" ? 1 : s.maskImage ? 2 : 0);

const scaled = (rate: Rational, by: number): Rational =>
  by === 1 ? rate : { num: rate.num * Math.round(by * 100), den: rate.den * 100 };
export const speedOf = (s: Settings) => (Math.round(s.timeIn * 100) * Math.round(s.timeOut * 100)) / 1e4;
const usesRife = (s: Settings) => s.interpolate && s.engine === "rife";
export const inputRate = (s: Settings, source: Rational) =>
  scaled(s.preInterpolate && !usesRife(s) ? { num: source.num * s.preTimes, den: source.den } : source, s.timeIn);
export const interpRate = (s: Settings, source: Rational): Rational =>
  s.interpolate ? { num: s.interpFps, den: 1 } : inputRate(s, source);
export const blendRate = (s: Settings, source: Rational) => scaled(interpRate(s, source), s.timeOut);

const divisor = (a: number, b: number): number => (b ? divisor(b, a % b) : a);

export function rifeStage<C extends { fps: Rational; frames: number }>(clip: C, s: Settings): { clip: C; settings: Settings } | null {
  const engine = usesRife(s);
  if (!engine && !s.preInterpolate) return null;
  const num = engine ? s.interpFps * 100 : clip.fps.num * s.preTimes, den = engine ? Math.round(s.timeIn * 100) : clip.fps.den, by = divisor(num, den);
  const frames = Math.max(2, Math.floor((clip.frames * num * clip.fps.den) / (den * clip.fps.num) + 1e-6)), interpolate = s.interpolate && !engine;
  return { clip: { ...clip, fps: { num: num / by, den: den / by }, frames },
    settings: { ...s, interpolate, preInterpolate: false, dedup: false, masking: s.masking && (interpolate || s.flowBlur) } };
}

export function effective(s: Settings, source: Rational): Settings {
  if (s.blending) return s;
  const rate = blendRate(s, source);
  return { ...s, blur: 0, outFps: Math.min(480, Math.max(1, Math.round(rate.num / rate.den))) };
}

export const settingsWeights = (s: Settings, source: Rational) => {
  const rate = blendRate(s, source);
  return weights(rate.num / rate.den / s.outFps, s.blur, s.weighting, parseCustom(s.custom) ?? []);
};

export const quantizer = (s: Settings) => (s.codec === "avc" || s.codec === "hevc" ? s.cqp : s.cqp * 5);
export function matchingBitrate(s: Settings, width: number, height: number) {
  const perPixel = (s.codec === "avc" ? 0.4 : 0.28) * 2 ** ((20 - s.cqp) / 6);
  return Math.round(Math.min(240e6, Math.max(2e5, width * height * s.outFps * perPixel)));
}

export function outputSize(width: number, height: number, target: number) {
  const scale = target > 0 && target < height ? target / height : 1;
  const even = (v: number) => Math.max(2, Math.floor((v * scale) / 2 + 1e-6) * 2);
  return { width: even(width), height: even(height) };
}

export type View = { height: number; fps: number; bitrate: number };
export const VIEW: View = { height: -1, fps: 60, bitrate: 20 };
export function cleanView(saved: any): View {
  const ok = { height: whole(-1, 4320), fps: whole(1, 480), bitrate: between(0.1, 500) };
  return Object.fromEntries((Object.keys(VIEW) as (keyof View)[]).map((key) => [key, ok[key](saved?.[key]) ? saved[key] : VIEW[key]])) as View;
}

export function viewHeight(s: Settings, view: View, { width, height }: { width: number; height: number }) {
  if (!view.height || view.height >= outputSize(width, height, s.height).height) return s.height;
  for (let h = view.height; h > view.height - 32; h--) if (outputSize(width, height, h).width % 8 === 0) return h;
  return view.height;
}

export function light(s: Settings, view: View, clip: { width: number; height: number; fps: Rational }, shown: number, level: number): Settings {
  if (!view.height) return s;
  const { width, height, fps } = clip, most = outputSize(width, height, s.height).height;
  const exact = Array.from({ length: 16 }, (_, i) => i + 1).filter((k) => width % (8 * k) === 0 && height % (2 * k) === 0).map((k) => height / k).filter((h) => h <= most);
  const fixed = view.height > 0, want = Math.max(180, Math.min(most, fixed ? view.height : shown) * 0.5 ** Math.max(0, level - 1));
  const fit = fixed && level < 2 ? undefined : level > 1 ? exact.find((h) => h <= want) : exact.filter((h) => h >= want).pop();
  const plain = s.interpolate ? { interpFps: Math.min(s.interpFps, level ? 480 : 1920), algo: level ? 13 as const : s.algo } : { interpolate: s.preInterpolate, interpFps: Math.round(inputRate(s, fps).num / inputRate(s, fps).den) };
  return { ...s, ...plain, height: fit ?? viewHeight(s, { ...view, height: Math.round(want) }, clip), engine: "svp", preInterpolate: false, scale: s.scale === 4 ? 4 : 2,
    speed: level || s.speed === "fastest" ? "fastest" : "faster" };
}

export function thin<C extends { fps: Rational; frames: number }>(clip: C, s: Settings, needed: number) {
  const step = Math.max(1, Math.floor((clip.fps.num / clip.fps.den) * speedOf(s) / needed + 0.02));
  if (!needed || step === 1) return { clip, settings: s, step: 1 };
  const rate = inputRate(s, clip.fps), filled = s.interpolate ? {} : { interpolate: true, interpFps: Math.round(rate.num / rate.den) };
  return { clip: { ...clip, fps: { num: clip.fps.num, den: clip.fps.den * step }, frames: Math.ceil(clip.frames / step) }, settings: { ...s, ...filled, dedup: false }, step };
}

export function draft(s: Settings, view: View, size: { width: number; height: number }): Settings {
  const outFps = Math.min(s.outFps, view.fps), by = outFps / s.outFps;
  return { ...s, height: viewHeight(s, view.height < 0 ? { ...view, height: 720 } : view, size), outFps, blur: s.blur * by, flowAmount: s.flowOrder === "after" ? s.flowAmount * by : s.flowAmount,
    codec: "avc", rateMode: "vbr", bitrate: view.bitrate, encoder: "no-preference", container: "mp4", ffmpeg: "" };
}

export function encodedSize(width: number, height: number, target: number) {
  if (target <= height) return outputSize(width, height, target);
  return { width: Math.round((width * target) / height / 2) * 2, height: target };
}

export function engineOptions(s: Settings, rate: Rational, gpu: boolean, onGpu = false) {
  const animation = s.tuning === "animation", weak = s.tuning === "weak";
  const coarse = animation || s.speed === "fastest";
  const quick = coarse || s.speed === "faster";
  const fast = quick ? "fast:true," : "";
  const pel = s.speed === "medium" ? 2 : 1;
  const block = s.blockSize || (coarse ? 32 : s.speed === "medium" && gpu ? 8 : 16);
  const overlap = coarse ? 0 : s.speed === "faster" && gpu && block > 8 ? 1 : 2;
  const distance = s.speed === "faster" && !animation ? "" : "distance:0,";
  const search = animation ? "type:2,distance:-6,satd:false," : weak ? "distance:-1,trymany:true," : "distance:-10,";
  const refine = quick ? "" : weak ? ",refine:[{thsad:250,search:{distance:-1,satd:true}}]" : ",refine:[{thsad:250}]";
  const analyse = (size: number) =>
    `{${fast}block:{w:${size},overlap:${overlap}},main:{search:{${distance}coarse:{${search}bad:{sad:2000}}}}${refine}}`;
  const scene = `blend:${weak},mode:0,limits:{${onGpu ? "m1:3000,m2:3500," : weak ? "blocks:50," : ""}zero:0}`;
  return {
    onGpu,
    supers: `{pel:${pel},${fast}gpu:${gpu ? 1 : 0}}`,
    analyse: analyse(block),
    shrunk: [4, 2].filter((by) => by <= s.scale).map((by) => {
      const small = Math.min(32 / by, block);
      return { by, supers: `{pel:1,${fast}gpu:${gpu ? 1 : 0}}`, small: analyse(small), analyse: analyse(small * by) };
    }),
    smooth: `{rate:{num:${rate.num},den:${rate.den},abs:true},algo:${s.algo},mask:{cover:80,area:0,area_sharp:1.2},scene:{${scene}}}`,
  };
}
