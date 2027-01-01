import "@fontsource-variable/archivo";
import "./style.css";
import { parseCustom, WEIGHTINGS, weights, type Weighting } from "./blur.ts";
import { convert, toIni } from "../../interpolini-to-subframe/convert.js";
import { drawDiagram, shapeIcon } from "./diagram.ts";
import { blendRate, cleanSettings, DEFAULTS, effective, encodedSize, parseSettings, settingsWeights, speedOf, type Codec, type Settings } from "./settings.ts";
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
  localStorage.setItem(STORE, JSON.stringify({ recipes, active }));
  $("recipe").replaceChildren(...recipes.map(({ name }, i) => new Option(name, String(i), false, i === active)));
  $<HTMLButtonElement>("recipe-delete").disabled = recipes.length < 2;
}

let clip: ClipInfo | null = null;
let engineReady = false;
let mode: "empty" | "edit" | "render" | "result" = "empty";
let trim = { from: 0, to: 0 };
let pendingFile: File | null = null;
let clipName = "video";
let resultUrl = "", sourceUrl = "", openedUrl = "";
let playing: "original" | "rendered" | null = null;
let renderedFrom = 0, renderedSpeed = 1;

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
    else if (field.value !== "") next[key] = field.value;
  }
  settings = next as Settings;
}

const sourceRate = () => clip?.fps ?? { num: 60, den: 1 };
const used = () => effective(settings, sourceRate());
const round = (value: number, digits = 2) => String(Number(value.toFixed(digits)));

function describe() {
  const count = settingsWeights(used(), sourceRate()).filter((w) => w > 0).length;
  if (count === 1) return "One frame per output frame, so there is no blur. Raise the intensity or the interpolated frame rate.";
  const { num, den } = blendRate(settings, sourceRate()), { outFps, blur } = used();
  return `${round(num / den)} fps to ${outFps} fps at ${round(blur)}: ${count} ${settings.interpolate ? "interpolated" : "source"} frames blended, ${round((blur / outFps) * 1000, 1)} ms.`;
}

function refresh() {
  drawDiagram($<SVGSVGElement>("diagram"), used(), sourceRate());
  $("diagram-text").textContent = describe();
  $("gamma-value").textContent = settings.gamma === 1 ? "Off" : round(settings.gamma, 1);
  for (const key of ["brightness", "contrast", "saturation"] as const) $(`${key}-value`).textContent = round(settings[key]);
  $("hue-value").textContent = `${settings.hue}°`;
  for (const row of form.querySelectorAll<HTMLElement>("[data-mask]")) row.hidden = row.dataset.mask !== settings.maskMethod;
  $<HTMLImageElement>("mask-preview").hidden = !settings.maskImage;
  if (settings.maskImage) $<HTMLImageElement>("mask-preview").src = settings.maskImage;
  for (const row of form.querySelectorAll<HTMLElement>("[data-rate]")) row.hidden = !row.dataset.rate!.split(" ").includes(settings.rateMode);
  $("custom-row").hidden = settings.weighting !== "custom";
  $("custom-error").hidden = parseCustom($<HTMLInputElement>("custom").value) !== null;
  for (const row of form.querySelectorAll<HTMLElement>("[data-needs]")) {
    const on = settings[row.dataset.needs as keyof Settings] as boolean;
    for (const field of row.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button, select")) field.disabled = !on;
  }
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
  if (!has("codec")) settings.codec = clip!.codecs[0] ?? settings.codec;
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

// ---- worker

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const send = (message: Request) => worker.postMessage(message);

function setStatus(text: string, isError = false) {
  statusLine.textContent = text;
  statusLine.classList.toggle("error", isError);
}

let previewTimer = 0, importNotes = "";
function requestPreview() {
  if (mode !== "edit" || !clip) return;
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    if (mode !== "edit") return;
    $("viewer").classList.add("stale");
    send({ type: "preview", settings: used(), time: playheadTime() });
  }, 60);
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
    case "preview":
      if (mode !== "edit") { data.source.close(); data.blurred.close(); break; }
      paint(canvases.original, data.source);
      paint(canvases.blurred, data.blurred);
      $("viewer").classList.remove("stale");
      setStatus(importNotes);
      importNotes = "";
      break;
    case "progress": {
      const left = (data.total - data.done) / data.fps;
      $<HTMLProgressElement>("progress").value = data.done / data.total;
      $("progress-text").textContent = `${data.done} of ${data.total} frames, ${round(data.fps, 1)} fps, about ${duration(left)} left`;
      if (data.frame) paint(canvases.blurred, data.frame);
      break;
    }
    case "done":
      URL.revokeObjectURL(resultUrl);
      resultUrl = URL.createObjectURL(data.file);
      download.href = resultUrl;
      download.download = `${clipName} ${used().outFps}fps blur.${settings.container}`;
      download.textContent = `Download (${size(data.file.size)})`;
      setMode("result");
      setStatus(data.warning ?? `Rendered in ${duration(data.seconds)}.`);
      play("rendered");
      break;
    case "repeats": $("repeats-found").textContent = `${Math.round(data.share * 100)}% of the frames checked in this clip are repeats.`; break;
    case "cancelled": setMode("edit"); setStatus("Render cancelled."); requestPreview(); break;
    case "error":
      $("viewer").classList.remove("stale");
      if (data.during === "render") setMode("edit");
      if (data.during === "open") setMode(clip ? "edit" : "empty");
      setStatus(data.message, true);
  }
};

const duration = (seconds: number) =>
  seconds < 60 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${round(bytes / 1e6, 1)} MB`);

// ---- clip

function openFile(file: File) {
  if (mode === "render") return;
  pendingFile = file;
  if (!engineReady) { setStatus("Starting the engine…"); return; }
  pendingFile = null;
  URL.revokeObjectURL(openedUrl);
  openedUrl = URL.createObjectURL(file);
  clipName = file.name.replace(/\.[^.]+$/, "");
  setStatus(`Opening ${file.name}…`);
  send({ type: "open", file });
}

function opened(info: ClipInfo) {
  clip = info;
  $("repeats-found").textContent = "";
  play(null);
  URL.revokeObjectURL(sourceUrl);
  URL.revokeObjectURL(resultUrl);
  sourceUrl = openedUrl;
  openedUrl = resultUrl = "";
  timelineSpeed = speedOf(settings);
  trim = { from: 0, to: length() };
  playhead.value = "0";
  const fps = info.fps.num / info.fps.den;
  $("clip-info").textContent = `${clipName}, ${info.width}×${info.height}, ${round(fps)} fps${info.variable ? " (variable)" : ""}, ${clock(info.duration)}`;

  const options = [2160, 1440, 1080, 720, 480].filter((height) => height !== info.height);
  $("height").innerHTML = [0, ...options].map((height) => {
    const out = encodedSize(info.width, info.height, height);
    return `<option value="${height}">${height ? (height > info.height ? "Upscale to " : "") : "Same as source: "}${out.width}×${out.height}</option>`;
  }).join("");
  $("codec").innerHTML = info.codecs.map((codec) => `<option value="${codec}">${CODEC_NAMES[codec]}</option>`).join("");
  fitToClip();
  fillForm();
  setMode("edit");
  const canEncode = info.codecs.length > 0;
  $<HTMLButtonElement>("render").disabled = !canEncode;
  changed();
  setStatus(canEncode ? "" : "This browser can't encode video at this size. You can still preview.", !canEncode);
}

// the playhead counts output frames
const playheadTime = () => Number(playhead.value) / timelineFps;
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, "0")}`;
let timelineFps = 0, timelineSpeed = 1;
const length = () => (clip ? clip.duration / timelineSpeed : 0);

function layoutTimeline() {
  if (!clip) return;
  const time = timelineFps ? Number(playhead.value) / timelineFps : 0, ratio = timelineSpeed / speedOf(settings);
  timelineFps = used().outFps;
  timelineSpeed = speedOf(settings);
  trim = { from: trim.from * ratio, to: ratio === 1 ? trim.to : trim.to * ratio };
  playhead.max = String(Math.max(0, Math.round(length() * timelineFps) - 1));
  playhead.value = String(Math.round(time * ratio * timelineFps));
  const kept = $("kept");
  kept.style.left = `${(trim.from / length()) * 100}%`;
  kept.style.right = `${100 - (trim.to / length()) * 100}%`;
  const whole = trim.from === 0 && trim.to >= length() - 1e-6;
  $("time").textContent = `${clock(playheadTime())}${whole ? "" : `, rendering ${clock(trim.from)} to ${clock(trim.to)}`}`;
  $<HTMLButtonElement>("mark-clear").disabled = whole;
}

function mark(edge: "from" | "to") {
  if (!clip || mode !== "edit") return;
  if (edge === "from") {
    trim.from = playheadTime();
    if (trim.to <= trim.from) trim.to = length();
  } else {
    trim.to = Math.min(length(), playheadTime() + 1 / timelineFps);
    if (trim.from >= trim.to) trim.from = 0;
  }
  layoutTimeline();
}
playhead.oninput = () => { layoutTimeline(); requestPreview(); };
$("mark-in").onclick = () => mark("from");
$("mark-out").onclick = () => mark("to");
$("mark-clear").onclick = () => { if (clip) trim = { from: 0, to: length() }; layoutTimeline(); };
function seek(frame: number) {
  if (!clip || mode !== "edit") return;
  playhead.value = String(frame);
  layoutTimeline();
  requestPreview();
}
const step = (by: number) => seek(Number(playhead.value) + by);
$("step-back").onclick = () => step(-1);
$("step-on").onclick = () => step(1);
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLInputElement;
  if (event.ctrlKey || event.metaKey || event.altKey || target.type === "text" || target.type === "number" || target.tagName === "SELECT") return;
  if (event.key === " " && !["BUTTON", "INPUT", "SUMMARY", "VIDEO", "A"].includes(target.tagName) && clip && (mode === "edit" || mode === "result")) {
    event.preventDefault();
    if (!playing) play("original");
    else if (result.paused) result.play().catch(() => {});
    else result.pause();
    return;
  }
  if (playing) return;
  if (event.key === "i") mark("from");
  if (event.key === "o") mark("to");
  if (event.key === "x") $("mark-clear").click();
  if (target.type === "range" || target.type === "radio") return;
  const size = event.shiftKey ? timelineFps : 1;
  if (event.key === "ArrowLeft") step(-size);
  if (event.key === "ArrowRight") step(size);
  if (event.key === "Home") seek(0);
  if (event.key === "End") seek(Number(playhead.max));
});

// ---- modes

function play(next: typeof playing) {
  const from = playing, time = result.currentTime;
  playing = next;
  const shown = playing !== null;
  $("compare").hidden = shown;
  result.hidden = !shown;
  $("play-original").setAttribute("aria-pressed", String(playing === "original"));
  $("play-rendered").setAttribute("aria-pressed", String(playing === "rendered"));
  $<HTMLButtonElement>("play-rendered").disabled = !resultUrl;
  if (!shown) {
    result.pause();
    result.removeAttribute("src");
    result.load();
    if (from === "original" && mode === "edit") seek(Math.round((time / timelineSpeed) * timelineFps));
    return;
  }
  const original = playing === "original";
  result.src = original ? sourceUrl : resultUrl;
  if (original) result.currentTime = from === "rendered" ? (renderedFrom + time) * renderedSpeed : playheadTime() * timelineSpeed;
  else if (from === "original") result.currentTime = Math.max(0, time / renderedSpeed - renderedFrom);
  result.play().catch(() => {});
}
for (const which of ["original", "rendered"] as const) {
  $(`play-${which}`).onclick = () => play(playing === which && mode === "edit" ? null : which);
}
result.onerror = () => {
  if (!playing) return;
  const which = playing;
  play(null);
  setStatus(`This browser can't play the ${which} file here${which === "rendered" ? ", but you can still download it" : ""}.`, true);
};

function setMode(next: typeof mode) {
  mode = next;
  document.body.dataset.mode = mode;
  $("drop").hidden = mode !== "empty";
  $("viewer").hidden = mode === "empty";
  $("viewer").classList.remove("stale");
  if (mode !== "result" && playing) play(null);
  $("players").hidden = mode !== "edit" && mode !== "result";
  $<HTMLButtonElement>("play-rendered").disabled = !resultUrl;
  $("timeline").hidden = mode !== "edit";
  $("replace").hidden = mode === "empty" || mode === "render";
  $("rendering").hidden = mode !== "render";
  $("render").hidden = mode === "render" || mode === "result";
  $("cancel").hidden = mode !== "render";
  download.hidden = $("back").hidden = mode !== "result";
  form.inert = mode === "render" || mode === "result";
}

$("render").onclick = () => {
  if (playing) play(null);
  renderedFrom = trim.from;
  renderedSpeed = timelineSpeed;
  setMode("render");
  setStatus("");
  $<HTMLProgressElement>("progress").value = 0;
  $("progress-text").textContent = "Starting…";
  send({ type: "render", settings: used(), from: trim.from, to: trim.to });
};
$("cancel").onclick = () => { $("progress-text").textContent = "Cancelling…"; send({ type: "cancel" }); };
$("back").onclick = () => { setMode("edit"); setStatus(""); requestPreview(); };

const wipe = $<HTMLInputElement>("wipe");
wipe.oninput = () => $("compare").style.setProperty("--wipe", `${wipe.value}%`);

const picker = $<HTMLInputElement>("file");
$("choose").onclick = $("replace").onclick = () => picker.click();
picker.onchange = () => { if (picker.files?.[0]) openFile(picker.files[0]); picker.value = ""; };
addEventListener("dragover", (event) => { event.preventDefault(); document.body.classList.add("dragging"); });
addEventListener("dragleave", (event) => { if (!event.relatedTarget) document.body.classList.remove("dragging"); });
addEventListener("drop", (event) => {
  event.preventDefault();
  document.body.classList.remove("dragging");
  const file = event.dataTransfer?.files[0];
  if (file) openFile(file);
});
addEventListener("beforeunload", (event) => { if (mode === "render") event.preventDefault(); });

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
