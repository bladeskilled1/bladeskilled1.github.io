const CODECS = { h264: "avc", hevc: "hevc", av1: "av1", vp9: "vp9" };
const ENCODERS = { auto: "no-preference", hardware: "prefer-hardware", software: "prefer-software" };
const RENAMED = { "frame blending": "blending", "color grading": "color" };
const WEIGHTINGS = ["equal", "gaussian", "gaussian_sym", "pyramid", "ascending", "descending", "vegas", "custom"];
const SECTIONS = ["dedup", "pre-interpolation", "interpolation", "rife", "mask", "blending", "timescale", "color", "upscale", "output", "flowblur", "lut"];

function parseIni(text) {
  const values = new Map();
  let section = "";
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[;#]/.test(line)) continue;
    const header = line.match(/^\[(.*)\]$/);
    const colon = line.indexOf(":");
    if (header) {
      section = header[1].trim().toLowerCase();
      section = RENAMED[section] ?? section;
    }
    else if (colon >= 0) values.set(`${section}.${line.slice(0, colon).trim().toLowerCase()}`, line.slice(colon + 1).trim());
  }
  return values;
}

export function convert(text, clipFps = 60) {
  const values = parseIni(text);
  if (![...values.keys()].some((key) => SECTIONS.includes(key.split(".")[0]))) throw new Error("This isn't an interpolini, smoothie or Subframe config.");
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
    if (parsed.times && key !== "pre-interpolation.fps") notes.push(`${key}: ${parsed.times}x was worked out from ${base} fps.`);
    return parsed.fps ?? base * parsed.times;
  };
  const limit = (key, value, min, max) => {
    const kept = Math.min(max, Math.max(min, value));
    if (kept !== value) notes.push(`${key}: ${value} became ${kept}, the closest Subframe allows.`);
    return kept;
  };

  const interpolate = yes("interpolation.enabled", true);
  const pre = yes("pre-interpolation.enabled", false);
  const engine = pick("interpolation.engine", "svp", ["svp", "rife"]);
  const off = Number(values.get("pre-interpolation.fps")?.match(/^x(\d+)$/)?.[1] ?? 2);
  const wanted = pre ? rate("pre-interpolation.fps", { times: 2 }, clipFps) / clipFps : off;
  const preTimes = Math.min(16, Math.max(2, Math.round(wanted)));
  if (pre && preTimes !== wanted) notes.push(`pre-interpolation.fps: became ${preTimes}x, because Subframe multiplies by whole numbers from 2 to 16.`);
  const base = pre ? clipFps * preTimes : clipFps;
  const lut = values.get("color.lut") ?? "", hasLut = /^[^|]+\|\d+\|[\w+/]+=*$/.test(lut);
  if (lut && !hasLut) notes.push("color.lut: choose the .cube file again under Color grading.");
  const model = values.get("rife.model");
  if ((pre || engine === "rife") && model && model !== "rife-v4.6") notes.push("rife.model: became rife-v4.6, the only one Subframe has.");
  const interpFps = limit("interpolation.fps", Math.round(rate("interpolation.fps", { fps: 960 }, base)), 24, 7680);
  const weighting = values.get("blending.weighting")?.split(";")[0].trim();
  if (weighting !== undefined) values.set("blending.weighting", weighting);
  const list = (weighting ?? "").match(/^\[(.*)\]$/)?.[1].split(",").map((v) => Number(v.trim() || NaN));
  const custom = list?.every((v) => v >= 0 && Number.isFinite(v)) && list.some((v) => v > 0) ? list : null;
  const upscale = yes("upscale.enabled", false) ? parseInt(pick("upscale.resolution", "2160p", ["1080p", "1440p", "2160p"])) : 0;
  const target = pick("output.target", "quality", ["quality", "size"]);
  const hue = number("color.hue", 0, -360, 360);
  const bright = yes("blending.bright blend", false) ? 2.2 : 1;
  const masking = yes("mask.enabled", values.has("mask.method"));
  const method = pick("mask.method", "still", ["peel", "still", "image"]);
  const image = values.get("mask.image") ?? "";
  if (masking && method === "peel") notes.push("mask.method: peel became still, the automatic method Subframe has.");
  if (masking && method === "image" && !image.startsWith("data:")) notes.push("mask.image: choose the mask image again under HUD masking.");
  const audio = pick("output.audio", "first", ["first", "separate", "none", "mix"]);

  const settings = {
    dedup: yes("dedup.enabled", values.has("dedup.repeats")),
    repeats: number("dedup.repeats", 100, 0, 100),
    masking,
    maskMethod: method === "image" ? "image" : "still",
    maskLimit: number("mask.limit", 4.5, 0, 255),
    maskEdge: number("mask.edge", 5, 0, 255),
    maskTolerance: number("mask.tolerance", 30, 0, 100),
    maskImage: image.startsWith("data:image/png;base64,") ? image : "",
    maskSoft: number("mask.soft edge", 0, 0, 100),
    preInterpolate: pre,
    preTimes,
    interpolate,
    engine,
    interpFps,
    speed: pick("interpolation.speed", "faster", ["medium", "fast", "faster", "fastest"]),
    tuning: pick("interpolation.tuning", "film", ["weak", "film", "smooth", "animation"]),
    algo: Number(pick("interpolation.algorithm", "13", ["2", "13", "23"])),
    blockSize: Number(pick("interpolation.block size", "auto", ["auto", "8", "16", "32"]).replace("auto", "0")),
    scale: yes("interpolation.quarter size", false) ? 4 : yes("interpolation.half size", true) ? 2 : 1,
    searchOn: pick("interpolation.search on", "cpu", ["cpu", "gpu"]),
    decodeOn: pick("interpolation.decode on", "cpu", ["cpu", "gpu"]),
    blending: yes("blending.enabled", true),
    outFps: limit("blending.fps", number("blending.fps", 60, 1, 1000, true), 1, 480),
    blur: limit("blending.intensity", number("blending.intensity", 1, 0, 10), 0, 4),
    weighting: custom ? "custom" : pick("blending.weighting", "equal", WEIGHTINGS),
    custom: (custom ?? [1, 2, 5]).join(", "),
    gamma: number("blending.gamma", bright, 1, 10),
    flowBlur: yes("flowblur.enabled", false),
    flowAmount: limit("flowblur.amount", number("flowblur.amount", 125, 0, 1000), 0, 400),
    flowOrder: pick("flowblur.do blending", "after", ["before", "after"]),
    timeIn: number("timescale.in", 1, 0.1, 10),
    timeOut: number("timescale.out", 1, 0.1, 10),
    grading: yes("color.enabled", false),
    brightness: limit("color.brightness", number("color.brightness", 1, 0, 4), 0, 2),
    contrast: limit("color.contrast", number("color.contrast", 1, 0, 4), 0, 2),
    saturation: limit("color.saturation", number("color.saturation", 1, 0, 4), 0, 2),
    hue: hue > 180 ? hue - 360 : hue < -180 ? hue + 360 : hue,
    coring: yes("color.coring", false),
    lut: hasLut ? lut : "",
    lutOpacity: number("color.lut opacity", number("lut.opacity", 1, 0, 1), 0, 1),
    height: upscale || number("output.height", 0, 0, 4320, true),
    codec: CODECS[pick("output.codec", "h264", Object.keys(CODECS))],
    rateMode: pick("output.rate control", target === "size" ? "size" : "cq", ["cq", "vbr", "cbr", "size"]),
    cqp: number("output.quality", 20, 0, 51, true),
    bitrate: number("output.bitrate", 40, 0.1, 500),
    size: number("output.size", 10, 1, 100000),
    keyframe: number("output.keyframe every", 2, 0.1, 60),
    encoder: ENCODERS[pick("output.encoder", "auto", Object.keys(ENCODERS))],
    container: pick("output.container", "mp4", ["mp4", "mkv", "mov", ".MP4"]).toLowerCase().replace(".", ""),
    audio,
    ffmpeg: (values.get("output.options") || values.get("output.enc args") || "").slice(0, 2000),
    ding: yes("output.play ding", yes("miscellaneous.play ding", false)),
  };

  if (yes("lut.enabled", false)) notes.push("lut.path: choose the .cube file again under Color grading.");
  return { settings, notes };
}

export function toIni(s) {
  const yes = (v) => (v ? "yes" : "no");
  const named = (map, value) => Object.keys(map).find((key) => map[key] === value);
  const sections = {
    dedup: { enabled: yes(s.dedup), repeats: s.repeats },
    mask: { enabled: yes(s.masking), method: s.maskMethod, limit: s.maskLimit, edge: s.maskEdge, tolerance: s.maskTolerance,
      "soft edge": s.maskSoft, ...(s.maskImage && { image: s.maskImage }) },
    "pre-interpolation": { enabled: yes(s.preInterpolate), fps: `x${s.preTimes}` },
    interpolation: { enabled: yes(s.interpolate), engine: s.engine, fps: s.interpFps, speed: s.speed, tuning: s.tuning, algorithm: s.algo,
      "block size": s.blockSize || "auto", "half size": yes(s.scale > 1), "quarter size": yes(s.scale === 4), "search on": s.searchOn, "decode on": s.decodeOn },
    blending: { enabled: yes(s.blending), fps: s.outFps, intensity: s.blur, gamma: s.gamma,
      weighting: s.weighting === "custom" ? `[${s.custom.split(/[\s,]+/).filter(Boolean).join(", ")}]` : s.weighting },
    flowblur: { enabled: yes(s.flowBlur), amount: s.flowAmount, "do blending": s.flowOrder },
    timescale: { in: s.timeIn, out: s.timeOut },
    color: { enabled: yes(s.grading), brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, hue: s.hue,
      coring: yes(s.coring), ...(s.lut && { lut: s.lut, "lut opacity": s.lutOpacity }) },
    output: { codec: named(CODECS, s.codec), encoder: named(ENCODERS, s.encoder), "rate control": s.rateMode, quality: s.cqp,
      bitrate: s.bitrate, size: s.size, "keyframe every": s.keyframe, container: s.container, audio: s.audio, height: s.height, "play ding": yes(s.ding),
      ...(s.ffmpeg && { options: s.ffmpeg }) },
  };
  return Object.entries(sections).map(([name, keys]) =>
    `[${name}]\n${Object.entries(keys).map(([key, value]) => `${key}: ${value}\n`).join("")}`).join("\n");
}
