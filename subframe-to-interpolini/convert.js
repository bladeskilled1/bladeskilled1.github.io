import { convert as read, toIni } from "../interpolini-to-subframe/convert.js";

const MASK = "subframe-mask", yes = (v) => (v ? "yes" : "no");

function fromJson(text) {
  const saved = JSON.parse(text), { settings } = read("[output]\ncodec: h264");
  if (!Object.keys(settings).some((key) => key in saved)) throw new Error("This isn't a Subframe recipe.");
  return toIni({ ...settings, ...(saved.half === false && { scale: 1 }), ...saved });
}

export function cube(lut, opacity = 1) {
  const [, count, data] = lut.split("|"), size = Number(count);
  const view = new DataView(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)).buffer), lines = [`LUT_3D_SIZE ${size}`];
  for (let i = 0; i < size ** 3; i++) {
    const at = [i % size, Math.floor(i / size) % size, Math.floor(i / size / size)];
    lines.push(at.map((v, c) => {
      const plain = v / (size - 1);
      return +(plain + (view.getUint16(i * 6 + c * 2, true) / 65535 - plain) * opacity).toFixed(6);
    }).join(" "));
  }
  return `${lines.join("\n")}\n`;
}

export function convert(text) {
  const { settings: s, notes } = read(text.trim().startsWith("{") ? fromJson(text) : text), files = [], left = [];
  const lutName = s.lut && s.lutOpacity > 0 ? `${s.lut.split("|")[0].replace(/[^\w .-]/g, "_")}.cube` : "", masking = s.masking && (s.maskMethod === "still" || s.maskImage !== "");

  if (s.masking && !masking) notes.push("mask: turned off, because the recipe has no mask image.");
  if (masking && s.maskMethod === "image") {
    files.push({ name: `${MASK}.png`, url: s.maskImage });
    notes.push(`mask.image: put ${MASK}.png in the "masks" folder next to interpolini.`);
  }
  if (lutName) {
    files.push({ name: lutName, text: cube(s.lut, s.lutOpacity) });
    notes.push(`color.lut: put ${lutName} in the folder interpolini is in.${s.lutOpacity < 1 ? " Its opacity is already in the file." : ""}`);
  }
  const speed = Math.round(s.timeIn * s.timeOut * 1e4) / 1e4;
  if (speed !== 1) notes.push(`timescale: set the clip's speed to ${speed}x in interpolini.`);
  const upscale = [1080, 1440, 2160].includes(s.height);
  if (upscale) notes.push("output.height: became upscale, which only changes clips smaller than that.");
  else if (s.height) notes.push(`output.height: ${s.height} was left out. interpolini only upscales, to 1080p, 1440p or 2160p.`);
  const codec = { avc: "h264", hevc: "hevc", av1: "av1", vp9: "hevc" }[s.codec], options = s.codec === "vp9" ? "" : s.ffmpeg.trim();
  if (s.codec === "vp9") notes.push("output.codec: vp9 became hevc.");
  if (s.rateMode === "vbr" || s.rateMode === "cbr") notes.push(`output.bitrate: ${s.bitrate} Mbps became quality ${s.cqp}. interpolini aims for a quality or a file size.`);
  if (options) notes.push("output.options: the encoder became software, which is what these options were written for.");
  if (s.audio === "first") notes.push("output.audio: first became separate, which keeps every track with the first one first.");
  if (s.audio === "none") notes.push("output.audio: none became separate. Mute the clip in interpolini.");
  const weights = s.custom.split(/[\s,]+/).filter(Boolean).map((v) => Number(v) || 0.001);

  if (s.scale === 4) notes.push("interpolation.quarter size: became half size, the smallest interpolini has.");
  if (s.flowBlur) left.push("flow blur");
  if (s.blockSize) left.push("block size");
  if (s.searchOn === "gpu") left.push("searching on the GPU");
  if (s.decodeOn === "gpu") left.push("decoding on the GPU");
  if (s.grading && s.coring) left.push("coring");
  if (s.keyframe !== 2) left.push("keyframe interval");
  if (s.ding) left.push("finish sound");
  if (left.length) notes.push(`Left out because interpolini doesn't have it: ${left.join(", ")}.`);

  const sections = {
    dedup: { enabled: yes(s.dedup), repeats: s.repeats },
    "pre-interpolation": { enabled: yes(s.preInterpolate), fps: `${s.preTimes}x` },
    interpolation: { enabled: yes(s.interpolate), engine: s.engine, fps: s.interpFps, speed: s.speed, tuning: s.tuning, algorithm: s.algo, "half size": yes(s.scale > 1) },
    mask: { enabled: yes(masking), method: s.maskMethod, limit: s.maskLimit, edge: s.maskEdge, tolerance: s.maskTolerance,
      ...(files[0]?.url && { image: MASK }), "soft edge": s.maskSoft },
    blending: { enabled: yes(s.blending), fps: s.outFps, intensity: s.blur, gamma: s.gamma, weighting: s.weighting === "custom" ? `[${weights.join(", ")}]` : s.weighting },
    color: { enabled: yes(s.grading), brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, hue: s.hue, ...(lutName && { lut: lutName }) },
    upscale: { enabled: yes(upscale), ...(upscale && { resolution: `${s.height}p`, method: "bilinear" }) },
    output: { codec, encoder: options ? "software" : { "no-preference": "auto", "prefer-hardware": "hardware", "prefer-software": "software" }[s.encoder],
      target: s.rateMode === "size" ? "size" : "quality", quality: s.cqp, size: Math.max(1, Math.round(s.size)), container: s.container,
      audio: s.audio === "mix" ? "mix" : "separate", ...(options && { options }) },
  };
  const ini = Object.entries(sections).map(([name, keys]) => `[${name}]\n${Object.entries(keys).map(([key, value]) => `${key}: ${value}\n`).join("")}`).join("\n");
  return { ini, notes, files };
}
