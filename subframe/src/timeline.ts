import { edges, moveSounds, placed, reorder, settle, snapTo, soundSpeed, videoEnd, type Item, type Project, type SoundClip } from "./edit.ts";
import { PEAKS } from "./peaks.ts";

export type Media = { seconds: number; peaks: Uint8Array | null };
export type Editor = {
  project: Project; selected: Set<number>; time: number; speed: number; fps: number; snap: boolean; hasAudio: boolean; muted: Set<number>;
  media: Map<number, Media>; thumbs: { time: number; image: ImageBitmap }[]; wheelZooms: boolean;
  seek(time: number): void; select(ids: Set<number>): void; live(project: Project): void; commit(before: Project): void; lanes(count: number): void;
};
const RULER = 24, VIDEO = 54, WAVE = 36, LANE = 42, GAP = 4, GRAB = 7;
const INK = "#edece8", SOFT = "#aaa9a2", HOT = "#ff6b45", LINE = "#3a3a37";
type Box = { item: Item; x: number; y: number; w: number; h: number };
type Drag = { kind: "scrub" | "move" | "start" | "end"; x: number; y: number; item?: Item; before: Project; moved: boolean };

export class Timeline {
  private canvas: HTMLCanvasElement;
  private spacer: HTMLElement;
  private zoom = 0;
  private drag: Drag | null = null;
  private queued = false;
  private snapped: number | null = null;

  constructor(private scroller: HTMLElement, private e: Editor) {
    this.canvas = scroller.querySelector("canvas")!;
    this.spacer = scroller.querySelector("div")!;
    scroller.addEventListener("scroll", () => this.draw());
    new ResizeObserver(() => { if (this.zoom) this.zoom = Math.max(this.zoom, this.least); this.draw(); }).observe(scroller);
    scroller.addEventListener("wheel", this.wheel, { passive: false });
    this.canvas.addEventListener("pointerdown", this.down);
    this.canvas.addEventListener("pointermove", this.move);
    for (const name of ["pointerup", "pointercancel"] as const) this.canvas.addEventListener(name, this.up);
  }

  private get top() { return RULER + GAP + VIDEO + GAP + (this.e.hasAudio ? WAVE + GAP : 0); }
  private get count() { return Math.max(0, ...this.e.project.sounds.map(({ lane }) => lane + 1)); }
  private get total() { return Math.max(videoEnd(this.e.project, this.e.speed), ...this.e.project.sounds.map(({ start, length }) => start + length), 0.1); }
  private get least() { return Math.max(1, this.scroller.clientWidth - 24) / this.total; }

  fit() { this.zoom = this.least; this.scroller.scrollLeft = 0; this.draw(); }
  magnify(by: number, x = (this.e.time * this.zoom) - this.scroller.scrollLeft) {
    if (x < 0 || x > this.scroller.clientWidth) x = this.scroller.clientWidth / 2;
    const time = this.timeAt(x);
    this.zoom = Math.min(this.e.fps * 40, Math.max(this.least, this.zoom * by));
    this.size();
    this.scroller.scrollLeft = time * this.zoom - x;
    this.draw();
  }
  private timeAt = (x: number) => (x + this.scroller.scrollLeft) / this.zoom;
  private frame = (time: number) => Math.round(time * this.e.fps) / this.e.fps;
  place(clientX: number, clientY: number) {
    const box = this.canvas.getBoundingClientRect();
    return { time: Math.max(0, this.frame(this.timeAt(clientX - box.left))), lane: Math.max(0, Math.floor((clientY - box.top - this.top) / LANE)) };
  }
  reveal() {
    const x = this.e.time * this.zoom - this.scroller.scrollLeft, width = this.scroller.clientWidth;
    if (!this.drag && (x < 0 || x > width - 8)) this.scroller.scrollLeft = Math.max(0, this.e.time * this.zoom - width * 0.1);
  }

  private wheel = (event: WheelEvent) => {
    if (!(event.ctrlKey || event.altKey || (this.e.wheelZooms && !event.shiftKey))) {
      if (!event.deltaX && !event.shiftKey && this.scroller.scrollHeight <= this.scroller.clientHeight) { this.scroller.scrollLeft += event.deltaY; event.preventDefault(); }
      return;
    }
    event.preventDefault();
    this.magnify(Math.exp(-event.deltaY / 400), event.clientX - this.canvas.getBoundingClientRect().left);
  };

  private boxes(): Box[] {
    const { project, speed } = this.e, left = this.scroller.scrollLeft, z = this.zoom;
    return [...placed(project, speed).map(({ clip, start, end }) => ({ item: clip, x: start * z - left, w: (end - start) * z, y: RULER + GAP, h: VIDEO + (this.e.hasAudio ? GAP + WAVE : 0) })),
      ...project.sounds.map((sound) => ({ item: sound, x: sound.start * z - left, w: sound.length * z, y: this.top + sound.lane * LANE, h: LANE - GAP }))];
  }

  private hit(x: number, y: number) {
    const near = (box: Box) => y >= box.y && y <= box.y + box.h && x >= box.x - 3 && x <= box.x + box.w + 3;
    const box = this.boxes().reverse().sort((a, b) => Number(this.e.selected.has(b.item.id)) - Number(this.e.selected.has(a.item.id))).find(near);
    if (!box || y < RULER) return null;
    const grab = Math.min(GRAB, box.w / 4);
    return { item: box.item, kind: x < box.x + grab ? "start" as const : x > box.x + box.w - grab ? "end" as const : "move" as const };
  }

  private down = (event: PointerEvent) => {
    if (event.button || !this.zoom) return;
    const { offsetX: x, offsetY: y } = event, hit = this.hit(x, y), before = this.e.project;
    this.canvas.setPointerCapture(event.pointerId);
    this.drag = { kind: hit?.kind ?? "scrub", item: hit?.item, x, y, before, moved: false };
    if (!hit) {
      if (y > RULER) this.e.select(new Set());
      this.e.seek(this.frame(this.timeAt(x)));
      return;
    }
    const { id } = hit.item, ids = new Set(this.e.selected);
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      if (event.shiftKey || !ids.delete(id)) ids.add(id);
      this.e.select(ids);
    } else if (!ids.has(id)) this.e.select(new Set([id]));
  };

  private move = (event: PointerEvent) => {
    const { offsetX: x, offsetY: y } = event, { drag, e } = this;
    if (!drag) {
      const hit = this.hit(x, y);
      this.canvas.style.cursor = !hit ? "default" : hit.kind === "move" ? "grab" : "ew-resize";
      return;
    }
    if (drag.kind === "scrub") return e.seek(this.frame(Math.max(0, this.timeAt(x))));
    if (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < 4) return;
    drag.moved = true;
    const item = drag.item!, by = (x - drag.x) / this.zoom, shortest = 1 / e.fps, free = event.shiftKey === e.snap;
    const own = item.kind === "sound" && drag.kind === "move" ? e.selected : new Set([item.id]);
    const points = free ? [] : [...edges(drag.before, e.speed, own), e.time], reach = 9 / this.zoom;
    const snapped = (...times: number[]) => {
      const shift = snapTo(times, points, reach);
      this.snapped = shift || points.some((point) => times.some((time) => Math.abs(point - time) < 1e-6)) ? points.find((point) => times.some((time) => Math.abs(time + shift - point) < 1e-6)) ?? null : null;
      return shift || this.frame(times[0]) - times[0];
    };
    const { before } = drag;
    if (item.kind === "video") {
      const all = placed(before, e.speed), own = all.find(({ clip }) => clip.id === item.id)!, seconds = e.media.get(0)!.seconds;
      if (drag.kind === "move") {
        const time = this.timeAt(x);
        return e.live(reorder(before, item.id, all.filter(({ clip, start, end }) => clip.id !== item.id && (start + end) / 2 < time).length));
      }
      const clips = before.clips.map((clip) => {
        if (clip !== item) return clip;
        if (drag.kind === "start") return { ...clip, from: Math.min(clip.to - shortest * e.speed, Math.max(0, clip.from + this.frame(by) * e.speed)) };
        const end = own.end + by;
        return { ...clip, to: Math.max(clip.from + shortest * e.speed, Math.min(seconds, clip.from + (end + snapped(end) - own.start) * e.speed)) };
      });
      return e.live({ ...before, clips });
    }
    const at = item.start + by, lane = Math.floor((y - this.top) / LANE) - item.lane;
    if (drag.kind === "move") {
      const shift = by + snapped(at, at + item.length);
      return e.live(moveSounds(before, e.selected, shift, e.selected.size > 1 ? 0 : Math.min(lane, this.count - item.lane)));
    }
    const rate = soundSpeed(item, e.speed), rest = (e.media.get(item.source)!.seconds - item.skip) / rate;
    const change = (sound: SoundClip): SoundClip => {
      if (drag.kind === "end") {
        const end = at + item.length, length = Math.max(shortest, Math.min(rest, item.length + by + snapped(end)));
        return { ...sound, length, fadeOut: Math.min(sound.fadeOut, length) };
      }
      const shift = Math.min(item.length - shortest, Math.max(-item.skip / rate, -item.start, by + snapped(at)));
      return { ...sound, start: item.start + shift, skip: item.skip + shift * rate, length: item.length - shift, fadeIn: Math.min(sound.fadeIn, item.length - shift) };
    };
    e.live({ ...before, sounds: before.sounds.map((sound) => (sound === item ? change(sound) : sound)) });
  };

  private up = () => {
    const { drag, e } = this;
    this.drag = this.snapped = null;
    if (!drag?.moved) return this.draw();
    if (drag.item!.kind === "sound") e.live(settle(e.project, e.selected));
    e.commit(drag.before);
  };

  private size() {
    if (!this.zoom) this.zoom = this.least;
    this.spacer.style.width = `${Math.max(this.scroller.clientWidth, this.total * this.zoom + (this.zoom > this.least * 1.01 ? 200 : 0))}px`;
  }

  draw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.paint(); });
  }

  private paint() {
    const { e, canvas, scroller } = this, width = scroller.clientWidth, height = this.top + Math.max(1, this.count) * LANE;
    if (!width || !e.media.has(0)) return;
    this.size();
    e.lanes(this.count);
    const scale = devicePixelRatio, left = scroller.scrollLeft, z = this.zoom, c = canvas.getContext("2d")!;
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    c.setTransform(scale, 0, 0, scale, 0, 0);
    c.clearRect(0, 0, width, height);
    c.font = '12px "Archivo Variable", system-ui, sans-serif';
    c.textBaseline = "middle";

    const steps = [1 / e.fps, 5 / e.fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600], step = steps.find((step) => step * z >= 76) ?? 7200;
    c.fillStyle = SOFT;
    for (let n = Math.floor(left / z / step); n * step * z - left < width; n++) {
      const time = n * step, x = time * z - left;
      c.fillRect(Math.round(x), RULER - 7, 1, 7);
      const label = step < 0.5 ? `${Math.floor(time + 1e-6)}s ${Math.round((time - Math.floor(time + 1e-6)) * e.fps)}f`
        : `${Math.floor(time / 60)}:${(time % 60).toFixed(step < 1 ? 1 : 0).padStart(step < 1 ? 4 : 2, "0")}`;
      c.fillText(label, x + 5, RULER - 12);
      for (let i = 1; i < 5; i++) c.fillRect(Math.round(x + (i * step * z) / 5), RULER - 4, 1, 4);
    }
    c.fillStyle = "#191918";
    c.fillRect(0, RULER + GAP, width, this.top - RULER - GAP * 2);
    for (let lane = 0; lane < Math.max(1, this.count); lane++) c.fillRect(0, this.top + lane * LANE, width, LANE - GAP);
    if (!this.count) {
      c.fillStyle = SOFT;
      c.fillText("Drop audio here, or press Add audio", 12, this.top + (LANE - GAP) / 2);
    }
    for (const box of this.boxes()) if (box.x < width && box.x + box.w > 0) this.clip(c, box, width);

    const end = videoEnd(e.project, e.speed) * z - left;
    if (end < width) {
      c.fillStyle = "#131312b0";
      c.fillRect(Math.max(0, end), RULER, width, height);
    }
    if (this.snapped !== null) {
      c.fillStyle = INK;
      c.fillRect(Math.round(this.snapped * z - left), RULER, 1, height);
    }
    const x = Math.round(e.time * z - left);
    c.fillStyle = HOT;
    c.fillRect(x - 1, 8, 2, height);
    c.beginPath();
    c.moveTo(x - 6, 4); c.lineTo(x + 6, 4); c.lineTo(x + 6, 11); c.lineTo(x, 17); c.lineTo(x - 6, 11);
    c.fill();
  }

  private clip(c: CanvasRenderingContext2D, { item, x, y, w, h }: Box, width: number) {
    const { e } = this, on = e.selected.has(item.id), from = Math.max(0, x), to = Math.min(width, x + w), video = item.kind === "video";
    c.save();
    c.beginPath();
    c.roundRect(x + 0.5, y, Math.max(2, w - 1), h, 5);
    c.clip();
    c.fillStyle = video ? "#33332f" : "#24403c";
    c.fillRect(from, y, to - from, h);
    const rate = video ? e.speed : soundSpeed(item, e.speed), start = video ? item.from : item.skip, source = (px: number) => start + ((px - x) / this.zoom) * rate;
    const loud = item.volume * (e.muted.has(video ? -1 : item.lane) ? 0.15 : 1), peaks = e.media.get(video ? 0 : item.source)?.peaks;
    if (video && e.thumbs.length) {
      const wide = (VIDEO * e.thumbs[0].image.width) / e.thumbs[0].image.height;
      for (let px = x + Math.max(0, Math.floor(-x / wide)) * wide; px < to; px += wide) {
        const time = source(px + wide / 2), nearest = e.thumbs.reduce((best, thumb) => (Math.abs(thumb.time - time) < Math.abs(best.time - time) ? thumb : best));
        c.drawImage(nearest.image, px, y, wide, VIDEO);
      }
    }
    if (peaks && (!video || e.hasAudio)) {
      const top = video ? y + VIDEO + GAP : y, tall = video ? WAVE : h, middle = top + tall / 2;
      if (video) { c.fillStyle = "#24403c"; c.fillRect(from, top, to - from, tall); }
      c.fillStyle = "#6fb3a6";
      for (let px = Math.floor(from); px < to; px++) {
        const a = Math.max(0, Math.floor(source(px) * PEAKS)), b = Math.max(a + 1, Math.ceil(source(px + 1) * PEAKS));
        let peak = 0;
        for (let i = a; i < b; i += Math.max(1, (b - a) >> 5)) if (peaks[i] > peak) peak = peaks[i];
        const at = (px - x) / this.zoom, fade = video ? 1 : Math.min(1, item.fadeIn ? at / item.fadeIn : 1, item.fadeOut ? (item.length - at) / item.fadeOut : 1);
        const size = Math.max(0.5, Math.min(1, (peak / 255) * loud * fade) * (tall / 2 - 2));
        c.fillRect(px, middle - size, 1, size * 2);
      }
    }
    const label = `${item.name}${item.volume !== 1 && !(video && !e.hasAudio) ? `  ${Math.round(item.volume * 100)}%` : ""}`, text = from + 7, wide = Math.min(c.measureText(label).width + 10, to - from);
    if (to - from > 24) {
      c.fillStyle = "#131312c8";
      c.fillRect(from + 2, y + 2, wide, 17);
      c.fillStyle = INK;
      c.fillText(label, text, y + 11, Math.max(1, to - text - 4));
    }
    c.restore();
    c.strokeStyle = on ? HOT : LINE;
    c.lineWidth = on ? 2 : 1;
    c.beginPath();
    c.roundRect(x + 1, y + 0.5, Math.max(2, w - 2), h - 1, 5);
    c.stroke();
  }
}
