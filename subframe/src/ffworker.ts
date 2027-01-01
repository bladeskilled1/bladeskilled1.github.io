import coreUrl from "@ffmpeg/core-mt?url";
import wasmUrl from "@ffmpeg/core-mt/wasm?url";

self.onmessage = async ({ data: { args, frames, state, slots } }) => {
  const lines: string[] = [];
  try {
    const script = new URL(coreUrl, import.meta.url).href, wasmURL = new URL(wasmUrl, import.meta.url).href;
    const { default: create } = await import(/* @vite-ignore */ script);
    const core = await create({ mainScriptUrlOrBlob: `${script}#${btoa(JSON.stringify({ wasmURL, workerURL: "" }))}` });
    core.setLogger(({ message }: { message: string }) => { if (lines.push(message) > 40) lines.shift(); });
    const ring = new Uint8Array(frames), progress = new Int32Array(state), size = ring.length / slots;
    let frame = 0, at = 0;
    const device = (id: number, name: string, calls: object) => {
      core.FS.registerDevice(core.FS.makedev(99, id), { open(stream: { seekable: boolean }) { stream.seekable = false; }, ...calls });
      core.FS.mkdev(name, 0o666, core.FS.makedev(99, id));
    };
    device(0, "/in", { read(_: unknown, buffer: Int8Array, offset: number, length: number) {
      while (Atomics.load(progress, 0) <= frame) {
        if (Atomics.load(progress, 1)) return 0;
        Atomics.wait(progress, 0, frame, 100);
      }
      const from = (frame % slots) * size + at, count = Math.min(length, size - at);
      buffer.set(ring.subarray(from, from + count), offset);
      at += count;
      if (at === size) { at = 0; frame++; self.postMessage({ free: true }); }
      return count;
    } });
    device(1, "/out", { write(_: unknown, buffer: Int8Array, offset: number, length: number) {
      const data = new Uint8Array(length);
      data.set(buffer.subarray(offset, offset + length));
      self.postMessage({ data }, { transfer: [data.buffer] });
      return length;
    } });
    const code = await core.exec(...args);
    self.postMessage(code ? { error: reason(lines) } : { done: true });
  } catch (error) {
    self.postMessage({ error: lines.length ? reason(lines) : String(error) });
  }
};

function reason(lines: string[]) {
  const bad = lines.filter((line) => /error|unrecognized|invalid|unable|unknown|not found|undefined/i.test(line) && !/conversion failed/i.test(line));
  return (bad.length ? bad.slice(0, 2) : lines.slice(-2)).join(" ").trim();
}
