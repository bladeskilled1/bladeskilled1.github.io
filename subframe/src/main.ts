import "@fontsource-variable/archivo";
import "./style.css";
import { parseCustom, WEIGHTINGS, weights, type Weighting } from "./blur.ts";
import { convert, toIni } from "../../interpolini-to-subframe/convert.js";
import { parseCube } from "./lut.ts";
import { detach, edges, locate, moveSounds, newId, remove, retime, settle, split, trim, videoEnd, type Item, type Project, type SoundClip } from "./edit.ts";
import { ACTIONS, cleanKeys, combo, find, PRESETS, rebind, type Action } from "./keys.ts";
import type { MixerReply, MixerRequest } from "./mixer.ts";
import { Player, type Scene } from "./player.ts";
import { Timeline, type Editor } from "./timeline.ts";
import { drawDiagram, shapeIcon } from "./diagram.ts";
import { blendRate, cleanSettings, cleanView, DEFAULTS, draft, effective, encodedSize, outputSize, parseSettings, settingsWeights, speedOf, light, type Codec, type Settings } from "./settings.ts";
import type { ClipInfo, Reply, Request } from "./worker.ts";

const $ = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const form = $<HTMLFormElement>("controls");
const playhead = $<HTMLInputElement>("playhead");
const statusLine = $("status");
const result = $<HTMLVideoElement>("result");
const download = $<HTMLAnchorElement>("download");
const canvases = { original: $<HTMLCanvasElement>("original"), blurred: $<HTMLCanvasElement>("blurred") };

const WEIGHTING_NAMES: Record<Weighting, string> = {
  equal: "Equal", gaussian_sym: "Gaussian", pyramid: "Pyramid", vegas: "Vegas",
  ascending: "Ascending", descending: "Descending", gaussian: "Gaussian, late", custom: "Custom",
};
const CODEC_NAMES: Record<Codec, string> = { avc: "H.264: plays everywhere", hevc: "H.265", av1: "AV1", vp9: "VP9" };

// ---- settings

const STORE = "subframe.recipes";
type Recipe = { name: string; settings: Settings };
let recipes: Recipe[] = [], active = 0;
try {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? "null");
  if (saved) {
    recipes = saved.recipes.map((recipe: Recipe) => ({ name: String(recipe.name), settings: cleanSettings(recipe.settings) }));
    active = Math.min(recipes.length - 1, Math.max(0, saved.active | 0));
  } else recipes = [{ name: "Default", settings: parseSettings(localStorage.getItem("subframe.settings") ?? "{}") }];
} catch {}
if (!recipes.length) { recipes = [{ name: "Default", settings: { ...DEFAULTS } }]; active = 0; }
let settings: Settings = recipes[active].settings;

function store() {
  recipes[active].settings = settings;
  try { localStorage.setItem(STORE, JSON.stringify({ recipes, active })); } catch { setStatus("The browser's storage is full, so changes to recipes won't be kept.", true); }
  $("recipe").replaceChildren(...recipes.map(({ name }, i) => new Option(name, String(i), false, i === active)));
  $<HTMLButtonElement>("recipe-delete").disabled = recipes.length < 2;
}

let clip: ClipInfo | null = null, codecs: Codec[] | null = null, slowCodecs: Codec[] = [];
let engineReady = false;
let mode: "empty" | "edit" | "render" | "result" = "empty";
let pendingFile: File | null = null, clipFile: File | null = null;
let clipName = "video";
let resultUrls: string[] = [], files: Blob[] = [], resultUrl = "", rendered = { names: [] as string[], container: "mp4", draft: false };

function fillForm() {
  for (const field of form.elements) {
    if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !(field.name in settings)) continue;
    const value = settings[field.name as keyof Settings];
    if (field.type === "checkbox") (field as HTMLInputElement).checked = value as boolean;
    else if (field.type === "radio") (field as HTMLInputElement).checked = field.value === value;
    else field.value = String(value);
  }
}

/** Takes over every field that holds a usable value. */
function readForm() {
  const next: Record<string, unknown> = { ...settings };
  for (const field of form.elements) {
    if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !(field.name in settings)) continue;
    const key = field.name as keyof Settings;
    if (field.type === "checkbox") next[key] = (field as HTMLInputElement).checked;
    else if (field.type === "radio") { if ((field as HTMLInputElement).checked) next[key] = field.value; }
    else if (typeof DEFAULTS[key] === "number") { if (field.value !== "" && field.checkValidity()) next[key] = Number(field.value); }
    else if (field.value !== "" || key === "ffmpeg") next[key] = field.value;
  }
  settings = next as Settings;
}

const sourceRate = () => clip?.fps ?? { num: 60, den: 1 };
const used = () => effective(settings, sourceRate());
const round = (value: number, digits = 2) => String(Number(value.toFixed(digits)));

function describe() {
  const count = settingsWeights(used(), sourceRate()).filter((w) => w > 0).length;
  const { num, den } = blendRate(settings, sourceRate()), { outFps, blur } = used(), rate = settings.flowOrder === "after" ? outFps : num / den;
  const flow = settings.flowBlur ? ` Flow blur smears ${round(settings.flowAmount * 10 / rate, 1)} ms.` : "";
  if (count === 1) return flow ? `One frame per output frame.${flow}` : "One frame per output frame, so there is no blur. Raise the intensity or the interpolated frame rate.";
  return `${round(num / den)} fps to ${outFps} fps at ${round(blur)}: ${count} ${settings.interpolate ? "interpolated" : "source"} frames blended, ${round((blur / outFps) * 1000, 1)} ms.${flow}`;
}

function refresh() {
  drawDiagram($<SVGSVGElement>("diagram"), used(), sourceRate());
  $("diagram-text").textContent = describe();
  $("gamma-value").textContent = settings.gamma === 1 ? "Off" : round(settings.gamma, 1);
  for (const key of ["brightness", "contrast", "saturation", "lutOpacity"] as const) $(`${key}-value`).textContent = round(settings[key]);
  $("hue-value").textContent = `${settings.hue}°`;
  for (const row of form.querySelectorAll<HTMLElement>("[data-mask]")) row.hidden = row.dataset.mask !== settings.maskMethod;
  $<HTMLImageElement>("mask-preview").hidden = !settings.maskImage;
  if (settings.maskImage) $<HTMLImageElement>("mask-preview").src = settings.maskImage;
  for (const row of form.querySelectorAll<HTMLElement>("[data-rate]")) row.hidden = !row.dataset.rate!.split(" ").includes(settings.rateMode);
  for (const row of form.querySelectorAll<HTMLElement>("[data-engine]")) row.hidden = row.dataset.engine !== settings.engine;
  $("lut-name").textContent = settings.lut.split("|")[0] || "none";
  const byFfmpeg = slowCodecs.includes(settings.codec) || settings.ffmpeg.trim() !== "";
  $("ffmpeg-hint").textContent = byFfmpeg
    ? "FFmpeg encodes this on the CPU, which is much slower. Its first use loads 33 MB."
    : "Anything here makes FFmpeg encode instead of the browser, which is much slower. Works with H.264, H.265 and VP9.";
  $("custom-row").hidden = settings.weighting !== "custom";
  $("custom-error").hidden = parseCustom($<HTMLInputElement>("custom").value) !== null;
  for (const row of form.querySelectorAll<HTMLElement>("[data-needs]")) {
    const on = settings[row.dataset.needs as keyof Settings] as boolean;
    for (const field of row.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button, select")) field.disabled = !on;
  }
  nameFile();
  for (const chips of form.querySelectorAll<HTMLElement>(".chips")) {
    const value = settings[chips.dataset.for as keyof Settings];
    for (const chip of chips.children) chip.setAttribute("aria-pressed", String(Number(chip.textContent) === value));
  }
}

function changed() {
  readForm();
  store();
  refresh();
  if (clip) layoutTimeline();
  requestPreview();
}

for (const chips of form.querySelectorAll<HTMLElement>(".chips")) {
  for (const value of chips.dataset.values!.split(" ")) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.textContent = value;
    chip.onclick = () => { $<HTMLInputElement>(chips.dataset.for!).value = value; changed(); };
    chips.append(chip);
  }
}
$("weightings").innerHTML = WEIGHTINGS.map((name) => `<label><input type="radio" name="weighting" value="${name}">
  ${shapeIcon(weights(name === "vegas" ? 8 : 9, 1, name, [1, 4, 2]))}<span>${WEIGHTING_NAMES[name]}</span></label>`).join("");
form.addEventListener("input", (event) => { if ((event.target as HTMLInputElement).name) changed(); });
form.addEventListener("submit", (event) => event.preventDefault());
// a number that was out of range goes back to the one in use
form.addEventListener("focusout", (event) => { if ((event.target as HTMLInputElement).type === "number") fillForm(); });
function apply(next: Settings) {
  settings = next;
  if (clip) fitToClip();
  fillForm();
  changed();
}
function fitToClip() {
  const has = (id: "height" | "codec") => [...$<HTMLSelectElement>(id).options].some((option) => option.value === String(settings[id]));
  if (!has("height")) settings.height = 0;
  if (codecs && !has("codec")) settings.codec = codecs[0] ?? "avc";
}
$("reset").onclick = () => apply({ ...DEFAULTS });

const configPicker = $<HTMLInputElement>("config-file");
$<HTMLSelectElement>("recipe").onchange = () => {
  active = Number($<HTMLSelectElement>("recipe").value);
  apply({ ...recipes[active].settings });
};
function addRecipe(name: string, next: Settings) {
  recipes.push({ name, settings: next });
  active = recipes.length - 1;
  apply(next);
}
$("recipe-new").onclick = () => addRecipe(`Recipe ${recipes.length + 1}`, { ...DEFAULTS });
$("recipe-rename").onclick = () => {
  const name = prompt("Recipe name", recipes[active].name)?.trim();
  if (name) recipes[active].name = name;
  store();
};
$("recipe-delete").onclick = () => {
  if (!confirm(`Delete ${recipes[active].name}?`)) return;
  recipes.splice(active, 1);
  active = Math.max(0, active - 1);
  apply({ ...recipes[active].settings });
};
$("save-config").onclick = () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([toIni(settings)], { type: "text/plain" }));
  link.download = `${recipes[active].name.replace(/[^\w .-]/g, "_")}.ini`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
$("load-config").onclick = () => configPicker.click();
configPicker.onchange = async () => {
  const file = configPicker.files?.[0];
  configPicker.value = "";
  if (!file) return;
  try {
    const text = await file.text(), { num, den } = sourceRate();
    const { settings: loaded, notes } = text.trim().startsWith("{") ? { settings: parseSettings(text), notes: [] } : convert(text, num / den);
    addRecipe(file.name.replace(/\.[^.]+$/, ""), loaded);
    importNotes = [`Imported ${file.name}.`, ...notes].join(" ");
    setStatus(importNotes);
  } catch {
    setStatus(`${file.name} isn't a Subframe, smoothie or interpolini config.`, true);
  }
};

const maskPicker = $<HTMLInputElement>("mask-file");
$("mask-choose").onclick = () => maskPicker.click();
maskPicker.onchange = async () => {
  const file = maskPicker.files?.[0];
  maskPicker.value = "";
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file), canvas = document.createElement("canvas"), context = canvas.getContext("2d")!;
    let url = "";
    for (let scale = Math.min(1, 1920 / bitmap.width); !url || url.length > 4e5; scale *= 0.7) {
      canvas.width = Math.max(1, bitmap.width * scale);
      canvas.height = Math.max(1, bitmap.height * scale);
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.filter = "grayscale(1)";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      url = canvas.toDataURL("image/png");
    }
    settings.maskImage = url;
    changed();
  } catch {
    setStatus(`${file.name} isn't an image this browser can read.`, true);
  }
};

const lutPicker = $<HTMLInputElement>("lut-file");
$("lut-choose").onclick = () => lutPicker.click();
$("lut-clear").onclick = () => { settings.lut = ""; changed(); };
lutPicker.onchange = async () => {
  const file = lutPicker.files?.[0];
  lutPicker.value = "";
  if (!file) return;
  try {
    settings.lut = parseCube(await file.text(), file.name.replace(/\.[^.]+$/, ""));
    changed();
  } catch {
    setStatus(`${file.name} isn't a 3D .cube LUT.`, true);
  }
};

// ---- worker

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const send = (message: Request) => worker.postMessage(message);

function setStatus(text: string, isError = false) {
  statusLine.textContent = text;
  statusLine.classList.toggle("error", isError);
}

const TITLE = document.title;
let previewTimer = 0, importNotes = "";
function requestPreview() {
  if (mode !== "edit" || !clip) return;
  clearTimeout(previewTimer);
  const { width, height } = outputSize(clip.width, clip.height, settings.height);
  $("compare").style.setProperty("--full", `${width}px`);
  $("compare").style.setProperty("--shape", String(width / height));
  if (player.playing) return;
  previewTimer = window.setTimeout(() => {
    if (mode !== "edit" || player.playing) return;
    $("viewer").classList.add("stale");
    send({ type: "preview", settings: used(), time: clipTime() });
  }, 0);
}

function paint(canvas: HTMLCanvasElement, frame: VideoFrame) {
  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
    canvas.width = frame.displayWidth;
    canvas.height = frame.displayHeight;
  }
  canvas.getContext("2d")!.drawImage(frame, 0, 0);
  frame.close();
}

worker.onerror = (event) => setStatus(`The engine failed to start: ${event.message || "unknown error"}`, true);
worker.onmessage = ({ data }: MessageEvent<Reply>) => {
  switch (data.type) {
    case "ready":
      engineReady = true;
      document.documentElement.dataset.engine = data.gpu ? "gpu" : "cpu";
      $("engine").textContent = data.gpu ? "Rendering on WebGPU. " : "Rendering on the CPU, which is much slower. ";
      setStatus(data.gpu ? "" : "WebGPU isn't available here, so rendering uses the CPU and will be much slower.");
      if (pendingFile) openFile(pendingFile);
      break;
    case "opened": opened(data.info); break;
    case "codecs": listCodecs(data.codecs, data.slow); break;
    case "preview":
      if (mode !== "edit" || player.playing) { data.source.close(); data.blurred.close(); break; }
      paint(canvases.original, data.source);
      paint(canvases.blurred, data.blurred);
      $("viewer").classList.remove("stale");
      setStatus([importNotes, data.warning].filter(Boolean).join(" "));
      importNotes = "";
      break;
    case "progress": {
      const left = (data.total - data.done) / data.fps;
      document.title = `${Math.floor((data.done / data.total) * 100)}% ${TITLE}`;
      $<HTMLProgressElement>("progress").value = data.done / data.total;
      $("progress-text").textContent = `${data.done} of ${data.total} frames, ${round(data.fps, 1)} fps, about ${duration(left)} left`;
      if (data.frame) paint(canvases.blurred, data.frame);
      break;
    }
    case "done":
      dropResults();
      files = data.files;
      resultUrls = files.map((file) => URL.createObjectURL(file));
      $("part").replaceChildren(...files.map((_, i) => new Option(fileName(i), String(i))));
      pickPart(0);
      setMode("result");
      $("took").textContent = `${rendered.draft ? "Preview rendered" : "Rendered"} in ${data.seconds < 59.95 ? `${data.seconds.toFixed(1)} s` : duration(data.seconds)}`;
      setStatus(data.warning ?? "");
      if (rendered.draft) result.play().catch(() => {});
      if (batch) nextInBatch();
      else if (settings.ding) ding();
      break;
    case "frame": player.frame(data.id, data); break;
    case "repeats": $("repeats-found").textContent = `${Math.round(data.share * 100)}% of the frames checked in this clip are repeats.`; break;
    case "cancelled": batch = null; setMode("edit"); setStatus("Render cancelled."); requestPreview(); break;
    case "error":
      $("viewer").classList.remove("stale");
      player.stop();
      document.body.classList.remove("playing");
      if (data.during === "render") setMode("edit");
      if (data.during === "open") setMode(clip ? "edit" : "empty");
      setStatus(data.message, true);
      if (batch && (data.during === "render" || data.during === "open")) nextInBatch(data.message);
  }
};

function dropResults() {
  for (const url of resultUrls) URL.revokeObjectURL(url);
  resultUrls = files = [];
  resultUrl = "";
}
function pickPart(index: number) {
  resultUrl = resultUrls[index];
  $<HTMLSelectElement>("part").value = String(index);
  download.href = resultUrl;
  result.src = resultUrl;
  download.download = `${fileName(index)}.${rendered.container}`;
  download.textContent = `Download (${size(files[index].size)})`;
}
$("part").onchange = () => { pickPart(Number($<HTMLSelectElement>("part").value)); result.play().catch(() => {}); };

const duration = (seconds: number) =>
  seconds < 60 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.floor(Math.round(seconds) / 60)} min ${Math.round(seconds) % 60} s`;
const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${round(bytes / 1e6, 1)} MB`);

// ---- clip

function openFile(file: File) {
  if (mode === "render") return;
  pendingFile = file;
  if (!engineReady) { setStatus("Starting the engine…"); return; }
  pendingFile = null;
  stopPlaying();
  opening = file;
  setStatus(`Opening ${file.name}…`);
  send({ type: "open", file });
}

function opened(info: ClipInfo) {
  clip = info;
  level = 0;
  $("repeats-found").textContent = "";
  dropResults();
  clipFile = opening;
  clipName = clipFile!.name.replace(/\.[^.]+$/, "");
  $<HTMLInputElement>("out-name").value = "";
  editor.media = new Map([[0, { seconds: info.duration, peaks: null }]]);
  editor.thumbs.forEach(({ image }) => image.close());
  Object.assign(editor, { thumbs: [], time: 0, selected: new Set(), muted: new Set(), hasAudio: info.audio, speed: speedOf(settings), fps: used().outFps,
    project: { clips: [{ id: newId(), kind: "video", name: clipFile!.name, from: 0, to: info.duration, volume: 1 }], sounds: [] } });
  past = []; future = [];
  mix({ type: "probe", source: 0, file: clipFile!, video: true });
  const fps = info.fps.num / info.fps.den;
  $("clip-info").textContent = `${clipName}, ${info.width}×${info.height}, ${round(fps)} fps${info.variable ? " (variable)" : ""}, ${clock(info.duration)}`;

  const options = [2160, 1440, 1080, 720, 480].filter((height) => height !== info.height);
  $("height").innerHTML = [0, ...options].map((height) => {
    const out = encodedSize(info.width, info.height, height);
    return `<option value="${height}">${height ? (height > info.height ? "Upscale to " : "") : "Same as source: "}${out.width}×${out.height}${height > info.height ? " (slow)" : ""}</option>`;
  }).join("");
  codecs = null;
  $("codec").innerHTML = `<option value="${settings.codec}">${CODEC_NAMES[settings.codec]}</option>`;
  fitToClip();
  fillForm();
  setMode("edit");
  $<HTMLButtonElement>("render").disabled = $<HTMLButtonElement>("render-all").disabled = true;
  changed();
  timeline.fit();
  showHeads();
  showItem();
  setStatus("");
}
function listCodecs(found: Codec[], slow: Codec[]) {
  codecs = found; slowCodecs = slow;
  $("codec").innerHTML = [...found, ...slow].map((codec) => `<option value="${codec}">${CODEC_NAMES[codec]}${slow.includes(codec) ? " (slow)" : ""}</option>`).join("");
  const { codec } = settings;
  fitToClip();
  $<HTMLSelectElement>("codec").value = settings.codec;
  if (settings.codec !== codec) changed();
  $<HTMLButtonElement>("render").disabled = $<HTMLButtonElement>("render-all").disabled = false;
  if (batch) $("render").click();
}

function save(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}
function ding() {
  const context = new AudioContext(), gain = context.createGain();
  gain.gain.setValueAtTime(0.2, 0);
  gain.gain.exponentialRampToValueAtTime(0.001, 0.9);
  gain.connect(context.destination);
  [660, 880].forEach((frequency, i) => {
    const tone = new OscillatorNode(context, { frequency });
    tone.connect(gain);
    tone.start(i * 0.15);
    tone.stop(0.9);
    tone.onended = () => { if (i) context.close(); };
  });
}

let waiting: File[] = [], batch: { settings: Settings; done: number; failed: string[] } | null = null;
function openFiles(list: File[]) {
  if (mode === "render" || !list.length) return;
  waiting = list.slice(1);
  showQueue();
  openFile(list[0]);
}
function showQueue() {
  $("queue").hidden = !waiting.length;
  $("queue-text").textContent = `${waiting.length} more: ${waiting.map(({ name }) => name).join(", ")}`;
}
function nextInBatch(problem?: string) {
  if (!batch) return;
  if (problem) batch.failed.push(`${opening?.name}: ${problem}`);
  else {
    files.forEach((file, i) => {
      const url = URL.createObjectURL(file);
      save(url, `${fileName(i)}.${rendered.container}`);
      setTimeout(() => URL.revokeObjectURL(url), 6e4);
    });
    batch.done++;
  }
  const next = waiting.shift();
  showQueue();
  if (next) {
    settings = { ...batch.settings };
    openFile(next);
    return;
  }
  const { done, failed } = batch;
  batch = null;
  setStatus([`Rendered and saved ${done} video${done === 1 ? "" : "s"}.`, ...failed].join(" "), failed.length > 0);
  if (settings.ding) ding();
}
$("queue-clear").onclick = () => { waiting = []; showQueue(); };
$("render-all").onclick = () => {
  if (!clip || mode !== "edit") return;
  batch = { settings: { ...settings }, done: 0, failed: [] };
  $("render").click();
};

let opening: File | null = null;
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, "0")}`;

let past: Project[] = [], future: Project[] = [], sourceId = 0;
const editor: Editor = {
  project: { clips: [], sounds: [] }, selected: new Set(), time: 0, speed: 1, fps: 60, snap: true, hasAudio: false, muted: new Set(),
  media: new Map(), thumbs: [], wheelZooms: false,
  seek(time) { stopPlaying(); moveTo(time); },
  select(ids) { editor.selected = ids; showItem(); timeline.draw(); },
  live(project) { stopPlaying(); editor.project = project; layoutTimeline(); },
  commit(before) {
    if (before === editor.project) return;
    past = [...past.slice(-99), before];
    future = [];
    edited();
  },
  lanes(count) { if (count !== laneCount) { laneCount = count; showHeads(); } },
};
let laneCount = -1, playedFrom = 0, level = 0, checked = { time: 0, shown: 0 };
const timeline = new Timeline($("scroller"), editor);
const mixer = new Worker(new URL("./mixer.ts", import.meta.url), { type: "module" });
const mix = (message: MixerRequest) => mixer.postMessage(message);
const player = new Player(send, mix, ({ source, blurred }) => {
  if (blurred) paint(canvases.blurred, blurred);
  else paint(canvases.blurred, source.clone());
  paint(canvases.original, source);
  $("viewer").classList.remove("stale");
}, (time) => {
  editor.time = time;
  timeline.reveal();
  showTime();
  if (time - playedFrom < 0.8) checked = { time, shown: player.shown };
  if (view.height && level < 2 && player.rate === 1 && time - checked.time >= 1) {
    const wanted = Math.min(editor.fps, view.fps, level ? 30 : 60), made = (player.shown - checked.shown) / (time - checked.time);
    checked = { time, shown: player.shown };
    if (made < wanted * 0.75) {
      level++;
      player.stop();
      startPlaying();
      return;
    }
  }
  if (time - playedFrom > 1.5 * player.rate && player.shown < Math.min(12, view.fps * 0.6) * ((time - playedFrom) / player.rate) && $("live").getAttribute("aria-pressed") === "true") {
    setStatus("These settings are too slow to play smoothly. Lower the preview resolution or fps under Quality, or render a preview there.");
  }
}, () => { stopPlaying(); moveTo(length()); });

const length = () => videoEnd(editor.project, editor.speed);
const clipTime = () => locate(editor.project, editor.speed, editor.time).source / editor.speed;
function edit(project: Project) {
  if (project === editor.project || mode !== "edit") return;
  const before = editor.project;
  stopPlaying();
  editor.project = project;
  editor.commit(before);
}
function edited() {
  const { clips, sounds } = editor.project, ids = new Set([...clips, ...sounds].map(({ id }) => id));
  editor.selected = new Set([...editor.selected].filter((id) => ids.has(id)));
  layoutTimeline();
  showItem();
  requestPreview();
}
function travel(from: Project[], to: Project[]) {
  const project = from.pop();
  if (!project) return;
  stopPlaying();
  to.push(editor.project);
  editor.project = project;
  edited();
}

function layoutTimeline() {
  if (!clip) return;
  const fps = used().outFps, speed = speedOf(settings), ratio = editor.speed / speed;
  if (ratio !== 1 || fps !== editor.fps) {
    stopPlaying();
    Object.assign(editor, { fps, speed, time: editor.time * ratio, project: retime(editor.project, ratio) });
    past = past.map((project) => retime(project, ratio));
    future = future.map((project) => retime(project, ratio));
    timeline.fit();
    showItem();
  }
  playhead.max = String(Math.max(0, Math.round(length() * fps) - 1));
  editor.time = Math.min(Number(playhead.max) / fps, Math.max(0, editor.time));
  $("joining").hidden = mode !== "edit" || editor.project.clips.length < 2;
  for (const [id, off] of [["undo", !past.length], ["redo", !future.length]] as const) document.querySelector<HTMLButtonElement>(`[data-do=${id}]`)!.disabled = off;
  nameFile();
  showTime();
}
function showTime() {
  playhead.value = String(Math.round(editor.time * editor.fps));
  const small = document.createElement("small");
  small.textContent = ` / ${clock(length())}`;
  $("time").replaceChildren(clock(editor.time), small);
  timeline.draw();
}
function moveTo(time: number) {
  if (!clip || mode !== "edit") return;
  editor.time = Math.round(time * editor.fps) / editor.fps;
  layoutTimeline();
  timeline.reveal();
  requestPreview();
}
playhead.oninput = () => editor.seek(Number(playhead.value) / editor.fps);

function showHeads() {
  const head = (name: string, height: number, key?: number) => {
    const row = document.createElement("div");
    row.style.height = `${height}px`;
    row.append(name);
    if (key !== undefined) {
      const mute = document.createElement("button");
      mute.type = "button";
      mute.textContent = "Mute";
      mute.setAttribute("aria-pressed", String(editor.muted.has(key)));
      mute.setAttribute("aria-label", `Mute ${name}`);
      mute.onclick = () => {
        if (!editor.muted.delete(key)) editor.muted.add(key);
        stopPlaying();
        showHeads();
        timeline.draw();
      };
      row.append(mute);
    }
    return row;
  };
  $("heads").replaceChildren(head("Video", 54), ...(editor.hasAudio ? [head("Clip", 36, -1)] : []),
    ...Array.from({ length: laneCount }, (_, lane) => head(`Audio ${lane + 1}`, 38, lane)));
}

function showItem() {
  const { project, selected } = editor, items: Item[] = [...project.clips, ...project.sounds].filter(({ id }) => selected.has(id)), [item] = items;
  const hint = (text: string) => $("item").replaceChildren(text);
  if (!item) return hint("Click a clip to rename it, change its volume or fade it. Drag its edges to cut it.");
  if (items.length > 1) return hint(`${items.length} clips selected`);
  const change = (next: Partial<SoundClip>) => edit(settle({
    clips: editor.project.clips.map((other) => (other.id === item.id ? { ...other, ...next } as typeof other : other)),
    sounds: editor.project.sounds.map((other) => (other.id === item.id ? { ...other, ...next } : other)) }, new Set([item.id])));
  const field = (text: string, value: string, unit: string, max: number, set: (value: number) => void) => {
    const label = document.createElement("label"), input = document.createElement("input");
    Object.assign(input, { type: "number", min: "0", max: String(max), step: "any", value });
    input.onchange = () => { if (input.value !== "" && input.checkValidity()) set(Number(input.value)); else input.value = value; };
    label.append(`${text} `, input, ` ${unit}`);
    return label;
  };
  const label = document.createElement("label"), name = document.createElement("input");
  name.type = "text";
  name.id = "item-name";
  name.value = item.name;
  name.onchange = () => { if (name.value.trim()) change({ name: name.value.trim() }); };
  label.append("Name ", name);
  const volume = field("Volume", round(item.volume * 100), "%", 400, (value) => change({ volume: value / 100 }));
  if (item.kind === "sound") {
    $("item").replaceChildren(label, field("Starts at", round(item.start), "s", 86400, (start) => change({ start })), volume,
      field("Fade in", round(item.fadeIn), "s", item.length, (fadeIn) => change({ fadeIn })), field("Fade out", round(item.fadeOut), "s", item.length, (fadeOut) => change({ fadeOut })),
      `${clock(item.length)} long`);
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Detach audio";
  button.disabled = !item.volume;
  button.onclick = () => act("detach");
  $("item").replaceChildren(label, ...(editor.hasAudio ? [volume, button] : []), `${clock(item.from)} to ${clock(item.to)} of the source`);
}

const soundPicker = $<HTMLInputElement>("sound-file");
soundPicker.onchange = () => { addSounds([...soundPicker.files!], { time: editor.time, lane: 0 }); soundPicker.value = ""; };
const arriving = new Map<number, { file: File; time: number; lane: number }>();
function addSounds(added: File[], at: { time: number; lane: number }) {
  if (mode !== "edit") return;
  for (const file of added) {
    arriving.set(++sourceId, { file, ...at });
    mix({ type: "probe", source: sourceId, file, video: false });
  }
}
mixer.onmessage = ({ data }: MessageEvent<MixerReply>) => {
  if (data.type === "block" || data.type === "silent") player.block(data);
  else if (data.type === "thumb") { editor.thumbs.push(data); timeline.draw(); }
  else if (data.type === "failed") {
    arriving.delete(data.source);
    if (data.source) setStatus(data.message, true);
  } else {
    const { source, seconds, peaks } = data, sound = arriving.get(source);
    editor.media.set(source, { seconds: source ? seconds : clip!.duration, peaks });
    arriving.delete(source);
    if (sound) {
      const { file, time, lane } = sound, id = newId(), ids = new Set([id]);
      editor.selected = ids;
      edit(settle({ ...editor.project, sounds: [...editor.project.sounds, { id, kind: "sound", name: file.name, source, file, start: time, skip: 0, length: seconds,
        volume: 1, fadeIn: 0, fadeOut: 0, lane, follow: false }] }, ids));
    }
    timeline.draw();
  }
};

const heardSounds = () => editor.project.sounds.filter(({ lane }) => !editor.muted.has(lane))
  .map((sound) => ({ ...sound, speed: sound.follow ? editor.speed : 1 }));
const spans = (speed = 1) => editor.project.clips.map(({ from, to, volume }) => ({ from: from / speed, to: to / speed, volume: editor.muted.has(-1) ? 0 : volume }));
const merging = () => editor.project.clips.length < 2 || $<HTMLSelectElement>("merge").value !== "";

function startPlaying(rate = 1) {
  if (!clip || mode !== "edit") return;
  clearTimeout(previewTimer);
  if (editor.time >= length() - 1.5 / editor.fps) editor.time = 0;
  playedFrom = editor.time;
  checked = { time: playedFrom, shown: 0 };
  const scene: Scene = { settings: light(used(), view, clip, canvases.blurred.clientHeight * devicePixelRatio, level), fps: level ? Math.min(30, view.fps) : view.fps, needed: view.height ? (level ? 30 : 60) : 0, cuts: spans(editor.speed), spans: spans(), sounds: heardSounds(), speed: editor.speed, seconds: length(),
    blur: $("live").getAttribute("aria-pressed") === "true" };
  document.body.classList.add("playing");
  $("play").setAttribute("aria-label", "Pause");
  player.play(scene, editor.time, rate).catch((error) => { stopPlaying(); setStatus(error.message, true); });
}
function stopPlaying() {
  if (!player.playing && !document.body.classList.contains("playing")) return;
  player.stop();
  document.body.classList.remove("playing");
  $("play").setAttribute("aria-label", "Play");
  moveTo(editor.time);
}
$("live").onclick = () => {
  const on = $("live").getAttribute("aria-pressed") !== "true", { playing } = player;
  $("live").setAttribute("aria-pressed", String(on));
  if (playing) { stopPlaying(); startPlaying(); }
};
const VIEWED = "subframe.view";
let view = cleanView(null);
try { view = cleanView(JSON.parse(localStorage.getItem(VIEWED) ?? "null")); } catch {}
const quality = $("quality"), qualityButton = $("quality-open");
for (const key of ["height", "fps", "bitrate"] as const) {
  const field = $<HTMLInputElement | HTMLSelectElement>(`view-${key}`);
  field.value = String(view[key]);
  field.onchange = () => {
    level = 0;
    view = cleanView({ ...view, [key]: field.value === "" ? NaN : Number(field.value) });
    field.value = String(view[key]);
    try { localStorage.setItem(VIEWED, JSON.stringify(view)); } catch {}
    if (key !== "bitrate" && player.playing) { stopPlaying(); startPlaying(); }
  };
}
quality.addEventListener("toggle", () => {
  const { right, top } = qualityButton.getBoundingClientRect();
  quality.style.left = `${Math.max(8, right - quality.offsetWidth)}px`;
  quality.style.top = `${Math.max(8, top - quality.offsetHeight - 8)}px`;
});
$("draft").onclick = () => { quality.hidePopover(); startRender(true); };
const monitor = $<HTMLInputElement>("monitor");
let muted = false;
const setVolume = () => { player.volume = muted ? 0 : Number(monitor.value) ** 2; };
monitor.oninput = () => { muted = false; setVolume(); };

const KEYS = "subframe.keys";
let bound = cleanKeys(null);
try { bound = cleanKeys(JSON.parse(localStorage.getItem(KEYS) ?? "null")); } catch {}

function act(action: Action) {
  const { project, speed, selected, time } = editor, step = (by: number) => editor.seek(time + by);
  if (action === "keys") { showKeys(); $<HTMLDialogElement>("shortcuts").showModal(); return; }
  if (mode === "result" && action === "play") { if (result.paused) result.play().catch(() => {}); else result.pause(); return; }
  if (!clip || mode !== "edit") return;
  const sounds = new Set(project.sounds.filter(({ id }) => selected.has(id)).map(({ id }) => id)), cuts = [...new Set(edges(project, speed))].sort((a, b) => a - b);
  const nudge = (frames: number) => { if (sounds.size) edit(settle(moveSounds(project, sounds, frames / editor.fps), sounds)); };
  const todo: Record<Exclude<Action, "keys">, () => void> = {
    play: () => (player.playing ? stopPlaying() : startPlaying()), stop: stopPlaying,
    faster: () => startPlaying(player.playing ? Math.min(4, player.rate * 2) : 1),
    secondBack: () => step(-1), secondOn: () => step(1), frameBack: () => step(-1 / editor.fps), frameOn: () => step(1 / editor.fps),
    fiveBack: () => step(-5 / editor.fps), fiveOn: () => step(5 / editor.fps), start: () => editor.seek(0), end: () => editor.seek(length()),
    editBack: () => editor.seek(cuts.filter((cut) => cut < time - 1e-4).pop() ?? 0), editOn: () => editor.seek(cuts.find((cut) => cut > time + 1e-4) ?? length()),
    split: () => edit(split(project, speed, time, selected)),
    trimStart: () => {
      const { start } = locate(project, speed, time), next = trim(project, speed, time, selected, "start");
      const video = next.clips.some((clip, i) => clip !== project.clips[i]);
      edit(next);
      if (video) editor.seek(start);
    },
    trimEnd: () => edit(trim(project, speed, time, selected, "end")),
    remove: () => erase(false), ripple: () => erase(true),
    nudgeBack: () => nudge(-1), nudgeOn: () => nudge(1), nudgeFarBack: () => nudge(-5), nudgeFarOn: () => nudge(5),
    detach: () => {
      if (!editor.hasAudio || !clipFile) return;
      const made = detach(project, speed, selected.size ? selected : new Set(project.clips.map(({ id }) => id)), clipFile);
      if (made.ids.size) { editor.selected = made.ids; edit(made.project); }
    },
    whole: () => edit({ ...project, clips: [{ ...project.clips[0], from: 0, to: clip!.duration }] }),
    undo: () => travel(past, future), redo: () => travel(future, past),
    all: () => editor.select(new Set([...project.clips, ...project.sounds].map(({ id }) => id))), none: () => editor.select(new Set()),
    rename: () => {
      if (!selected.size) editor.select(new Set([locate(project, speed, time).clip.id]));
      $<HTMLInputElement>("item-name")?.select();
    },
    snap: () => { editor.snap = !editor.snap; document.querySelector("[data-do=snap]")!.setAttribute("aria-pressed", String(editor.snap)); },
    zoomIn: () => timeline.magnify(1.4), zoomOut: () => timeline.magnify(1 / 1.4), fit: () => timeline.fit(),
    mute: () => { muted = !muted; setVolume(); setStatus(muted ? "Playback is muted." : ""); },
    saveFrame: () => canvases.blurred.toBlob((image) => {
      if (!image) return;
      const url = URL.createObjectURL(image);
      save(url, `${clipName} ${clock(time).replace(":", "m")}s.png`);
      setTimeout(() => URL.revokeObjectURL(url), 6e4);
    }),
    add: () => soundPicker.click(), render: () => $("render").click(),
  };
  const erase = (ripple: boolean) => {
    if (!selected.size) return;
    const next = remove(project, speed, selected, ripple);
    if (next.clips.length === project.clips.length && next.sounds.length === project.sounds.length) setStatus("The video needs at least one clip.");
    else edit(next);
  };
  todo[action]();
}
for (const button of document.querySelectorAll<HTMLElement>("[data-do]")) button.onclick = () => { act(button.dataset.do as Action); button.blur(); };

function useKeys(next: typeof bound) {
  bound = next;
  editor.wheelZooms = bound.preset === "VEGAS Pro";
  try { localStorage.setItem(KEYS, JSON.stringify(bound)); } catch {}
  for (const button of document.querySelectorAll<HTMLElement>("[data-do]")) {
    const action = button.dataset.do as Action, keys = bound.keys[action].join(" or ");
    button.title = `${ACTIONS[action]}${keys ? `: ${keys}` : ""}`;
  }
}
function showKeys() {
  $("preset").replaceChildren(...[...Object.keys(PRESETS), ...(bound.preset === "Custom" ? ["Custom"] : [])].map((name) => new Option(name, name, false, name === bound.preset)));
  $("key-list").replaceChildren(...(Object.keys(ACTIONS) as Action[]).map((action) => {
    const row = document.createElement("div"), button = document.createElement("button"), text = () => bound.keys[action].join(", ") || "None";
    button.type = "button";
    button.textContent = text();
    button.onclick = () => { button.textContent = "Press keys"; };
    button.onblur = () => { button.textContent = text(); };
    button.onkeydown = (event) => {
      if (button.textContent !== "Press keys") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { button.textContent = text(); return; }
      const pressed = combo(event);
      if (!pressed) return;
      useKeys({ preset: "Custom", keys: rebind(bound.keys, action, pressed) });
      showKeys();
    };
    row.append(ACTIONS[action], button);
    return row;
  }));
}
$("preset").onchange = () => { useKeys(cleanKeys({ preset: $<HTMLSelectElement>("preset").value })); showKeys(); };
useKeys(bound);

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLInputElement, pressed = combo(event), typing = ["text", "number", "search"].includes(target.type);
  if ($<HTMLDialogElement>("shortcuts").open || !pressed) return;
  if (typing || target.tagName === "SELECT") {
    if (pressed === "Enter" || pressed === "Escape") target.blur();
    return;
  }
  const action = find(bound.keys, pressed);
  if (!action || (["Space", "Enter"].includes(pressed) && ["BUTTON", "SUMMARY", "A"].includes(target.tagName))) return;
  if (target.tagName === "INPUT" && target !== playhead && /^(Space|Left|Right|Up|Down|Home|End)$/.test(pressed)) return;
  if (mode === "result" && event.target === result) return;
  event.preventDefault();
  act(action);
});

const defaultName = () => `${clipName} ${used().outFps}fps blur`;
const nameFile = () => { $<HTMLInputElement>("out-name").placeholder = defaultName(); };
function fileName(index: number) {
  const base = $<HTMLInputElement>("out-name").value.replace(/[\\/:*?"<>|]/g, "_").trim() || defaultName(), name = rendered.names[index];
  if (rendered.draft) return `${base} preview`;
  return files.length < 2 ? base : `${base} ${index + 1}${name && name !== clipFile?.name ? ` ${name.replace(/[\\/:*?"<>|]/g, "_")}` : ""}`;
}
$("out-name").oninput = () => { if (files.length) pickPart(Number($<HTMLSelectElement>("part").value) || 0); };

// ---- modes

result.onerror = () => {
  if (mode === "result" && result.src) setStatus("This browser can't play the rendered file here, but you can still download it.", true);
};

function setMode(next: typeof mode) {
  mode = next;
  document.body.dataset.mode = mode;
  if (mode !== "render") document.title = TITLE;
  $("drop").hidden = mode !== "empty";
  $("viewer").hidden = mode === "empty";
  $("viewer").classList.remove("stale");
  const shown = mode === "result";
  $("compare").hidden = shown;
  result.hidden = !shown;
  if (!shown) result.pause();
  $("last").hidden = shown || !resultUrl;
  $("part").hidden = !shown || files.length < 2;
  $("players").hidden = $("part").hidden;
  if (mode !== "edit") $("joining").hidden = true;
  $("transport").hidden = mode !== "edit";
  $("timeline").hidden = mode === "empty";
  $("timeline").inert = mode !== "edit";
  $("replace").hidden = mode === "empty" || mode === "render";
  $("rendering").hidden = mode !== "render";
  $("took").hidden = !shown;
  $("render").hidden = mode === "render" || mode === "result";
  $("cancel").hidden = mode !== "render";
  download.hidden = $("back").hidden = mode !== "result";
  form.inert = mode === "render" || mode === "result";
}

function startRender(quick: boolean) {
  if (!clip || mode !== "edit") return;
  const wanted = quick ? draft(used(), view, clip) : used();
  stopPlaying();
  clearTimeout(previewTimer);
  rendered = { names: editor.project.clips.map(({ name }) => name), container: wanted.container, draft: quick };
  setMode("render");
  setStatus("");
  $<HTMLProgressElement>("progress").value = 0;
  $("progress-text").textContent = "Starting…";
  send({ type: "render", settings: wanted, spans: spans(editor.speed), merge: quick || merging(), sounds: heardSounds() });
}
$("render").onclick = () => startRender(false);
$("cancel").onclick = () => { $("progress-text").textContent = "Cancelling…"; send({ type: "cancel" }); };
$("last").onclick = () => { stopPlaying(); clearTimeout(previewTimer); setMode("result"); setStatus(""); };
$("back").onclick = () => { setMode("edit"); layoutTimeline(); setStatus(""); requestPreview(); };

const wipe = $<HTMLInputElement>("wipe");
wipe.oninput = () => $("compare").style.setProperty("--wipe", `${wipe.value}%`);

const picker = $<HTMLInputElement>("file");
$("choose").onclick = $("replace").onclick = () => picker.click();
picker.onchange = () => { openFiles([...picker.files!]); picker.value = ""; };
addEventListener("dragover", (event) => { event.preventDefault(); document.body.classList.add("dragging"); });
addEventListener("dragleave", (event) => { if (!event.relatedTarget) document.body.classList.remove("dragging"); });
addEventListener("drop", (event) => {
  event.preventDefault();
  document.body.classList.remove("dragging");
  const dropped = [...(event.dataTransfer?.files ?? [])];
  const onTimeline = $("tracks").contains(event.target as Node);
  if (clip && dropped.length && (onTimeline || dropped.every(({ type }) => type.startsWith("audio/")))) {
    addSounds(dropped, onTimeline ? timeline.place(event.clientX, event.clientY) : { time: editor.time, lane: 0 });
  }
  else openFiles(dropped);
});
addEventListener("beforeunload", (event) => { if (mode === "render" || past.length) event.preventDefault(); });

// ---- start

const ISOLATING = "subframe.isolating";
/** For hosts that can't send the isolation headers: a service worker adds them, from the next load on. */
async function isolate() {
  // not sessionStorage: an isolated page gets its own, so it couldn't clear the flag for the next plain load
  if (localStorage.getItem(ISOLATING)) {
    localStorage.removeItem(ISOLATING);
    throw new Error("reloading didn't help");
  }
  await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}isolate.js`);
  await navigator.serviceWorker.ready;
  localStorage.setItem(ISOLATING, "1");
  location.reload();
}

const codeUrl = import.meta.env.VITE_SOURCE_URL;
if (codeUrl) {
  $("source").hidden = false;
  $("source").querySelector("a")!.href = codeUrl;
}

$("height").innerHTML = `<option value="0">Same as source</option>`;
$("codec").innerHTML = `<option value="avc">${CODEC_NAMES.avc}</option>`;
store();
fillForm();
refresh();
setMode("empty");
$("custom").setAttribute("aria-describedby", "custom-error");

if (!("VideoEncoder" in window) || !("VideoDecoder" in window)) {
  setStatus("This browser has no WebCodecs video support. Use a current version of Chrome, Edge or Firefox on a computer.", true);
  $<HTMLButtonElement>("choose").disabled = true;
} else if (!crossOriginIsolated) {
  $<HTMLButtonElement>("choose").disabled = true;
  setStatus("Setting up for the first visit…");
  isolate().catch(() => setStatus("This page couldn't turn on the shared memory it needs. Open it over HTTPS, outside private browsing, and reload.", true));
} else {
  localStorage.removeItem(ISOLATING);
  const base = new URL(`${import.meta.env.BASE_URL}engine/`, location.href).href;
  send({ type: "init", base, forceCpu: new URLSearchParams(location.search).has("cpu") });
}
