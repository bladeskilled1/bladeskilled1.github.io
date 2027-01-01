const SPEEDS = { medium: "finest", fast: "fine", faster: "fast", fastest: "draft" };
const CODECS = { h264: "avc", hevc: "hevc", av1: "av1" };
const WEIGHTINGS = ["equal", "gaussian", "gaussian_sym", "pyramid", "ascending", "descending", "vegas", "custom"];
const SECTIONS = ["dedup", "pre-interpolation", "interpolation", "rife", "mask", "blending", "color", "upscale", "output"];

function parseIni(text) {
  const values = new Map();
  let section = "";
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[;#]/.test(line)) continue;
    const header = line.match(/^\[(.*)\]$/);
    const colon = line.indexOf(":");
    if (header) section = header[1].trim().toLowerCase();
    else if (colon >= 0) values.set(`${section}.${line.slice(0, colon).trim().toLowerCase()}`, line.slice(colon + 1).trim());
  }
  return values;
}

export function convert(text, clipFps = 60) {
  const values = parseIni(text);
  if (![...values.keys()].some((key) => SECTIONS.includes(key.split(".")[0]))) throw new Error("This isn't an interpolini config.");
  const notes = [];

  const read = (key, fallback, parse) => {
    if (!values.has(key)) return fallback;
    const value = parse(values.get(key));
    if (value !== undefined) return value;
    notes.push(`${key}: "${values.get(key)}" isn't valid, so the default was used.`);
    return fallback;
  };
  const yes = (key, fallback) => read(key, fallback, (v) => (/^(yes|true|on|1)$/i.test(v) ? true : /^(no|false|off|0)$/i.test(v) ? false : undefined));
  const pick = (key, fallback, options) => read(key, fallback, (v) => (options.includes(v) ? v : undefined));
  const number = (key, fallback, min, max, whole) => read(key, fallback, (v) => {
    const n = v === "" ? NaN : Number(v);
    return n >= min && n <= max && (!whole || Number.isInteger(n)) ? n : undefined;
  });
  const rate = (key, fallback, base) => {
    const parsed = read(key, fallback, (v) => {
      const times = v.match(/^x([\d.]+)$|^([\d.]+)x$/i);
      const n = Number(times ? times[1] ?? times[2] : v || NaN);
      if (times) return n >= 1 && n <= 1000 ? { times: n } : undefined;
      return Number.isInteger(n) && n >= 2 && n <= 100000 ? { fps: n } : undefined;
    });
    if (parsed.times) notes.push(`${key}: ${parsed.times}x was worked out from ${base} fps.`);
    return parsed.fps ?? base * parsed.times;
  };
  const limit = (key, value, min, max) => {
    const kept = Math.min(max, Math.max(min, value));
    if (kept !== value) notes.push(`${key}: ${value} became ${kept}, the closest Subframe allows.`);
    return kept;
  };

  const interpolate = yes("interpolation.enabled", true);
  const pre = yes("pre-interpolation.enabled", false);
  const base = pre ? rate("pre-interpolation.fps", { times: 2 }, clipFps) : clipFps;
  const interpFps = limit("interpolation.fps", Math.round(rate("interpolation.fps", { fps: 960 }, base)), 24, 7680);
  const blending = yes("blending.enabled", true);
  const blendFps = blending ? number("blending.fps", 60, 1, 1000, true) : interpolate ? interpFps : Math.round(clipFps);
  const list = (values.get("blending.weighting") ?? "").match(/^\[(.*)\]$/)?.[1].split(",").map((v) => Number(v.trim() || NaN));
  const custom = list?.every((v) => v > 0 && Number.isFinite(v)) ? list : null;

  const settings = {
    interpolate,
    interpFps,
    outFps: limit("blending.fps", blendFps, 1, 480),
    blur: blending ? limit("blending.intensity", number("blending.intensity", 1, 0, 10), 0, 4) : 0,
    weighting: custom ? "custom" : pick("blending.weighting", "equal", WEIGHTINGS),
    custom: (custom ?? [1, 2, 5]).join(", "),
    gamma: limit("blending.gamma", number("blending.gamma", 1, 1, 10), 1, 3),
    quality: SPEEDS[pick("interpolation.speed", "faster", Object.keys(SPEEDS))],
    algo: Number(pick("interpolation.algorithm", "13", ["2", "13", "23"])),
    height: 0,
    codec: CODECS[pick("output.codec", "h264", Object.keys(CODECS))],
    cqp: number("output.quality", 20, 0, 51, true),
    audio: true,
  };

  if (values.get("output.target") === "size") notes.push("output.target: Subframe can't aim for a file size, so it uses the quality instead.");
  const missing = [
    [pre || values.get("interpolation.engine") === "rife", "RIFE"],
    [yes("dedup.enabled", true), "dedup"],
    [yes("mask.enabled", true), "masking"],
    [["weak", "animation"].includes(values.get("interpolation.tuning")), "tuning"],
    [yes("color.enabled", false), "color"],
    [yes("upscale.enabled", false), "upscaling"],
    [["mkv", "mov"].includes(values.get("output.container")), "MKV and MOV files"],
    [Boolean(values.get("output.options")), "encoder options"],
  ].filter(([used]) => used).map(([, name]) => name);
  if (missing.length) notes.push(`Left out because Subframe doesn't have it: ${missing.join(", ")}.`);
  return { settings, notes };
}
