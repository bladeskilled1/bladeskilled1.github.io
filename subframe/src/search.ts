import type * as Wasm from "../public/engine/svpflow_wasm";
import { doubleVectors } from "./half.ts";

export type Search = { width: number; height: number; supers: string; analyse: string; by?: number; header?: Int32Array; full?: Int32Array };
type Job = { resolve(vectors: Uint8Array): void; reject(error: Error): void };

let wasm: typeof Wasm;
let ready: Promise<unknown>;
const sessions = new Map<number, Search & { builder: Wasm.WasmSuper; analyser: Wasm.WasmAnalyser }>();

async function start(base: string) {
  wasm = await import(/* @vite-ignore */ `${base}svpflow_wasm.js`);
  const memory = new WebAssembly.Memory({ initial: 18, maximum: 16384, shared: true });
  await wasm.default({ module_or_path: `${base}svpflow_wasm_bg.wasm`, memory });
  await wasm.initThreadPool(2);
}

function run(id: number, a: Uint8Array, b: Uint8Array) {
  const { builder, analyser, by, header, full } = sessions.get(id)!;
  const current = builder.build(a), next = builder.build(b);
  try {
    const vectors = analyser.analyse(current, next);
    return header && full ? doubleVectors(vectors, header, full, by) : vectors;
  } finally {
    current.free();
    next.free();
  }
}

if (self.name === "search") {
  self.onmessage = async ({ data }) => {
    if (data.base) { ready = start(data.base); ready.catch(() => {}); return; }
    try {
      await ready;
      if (data.search) {
        const { width, height, supers, analyse } = data.search as Search;
        const builder = wasm.WasmSuper.with_options(width, height, supers);
        sessions.set(data.id, { ...data.search, builder, analyser: wasm.WasmAnalyser.with_options(builder, analyse) });
      } else if (data.a) {
        const vectors = run(data.id, data.a, data.b);
        self.postMessage({ job: data.job, vectors }, { transfer: [vectors.buffer] });
      } else {
        sessions.get(data.id)?.analyser.free();
        sessions.get(data.id)?.builder.free();
        sessions.delete(data.id);
      }
    } catch (error) {
      if (data.a) self.postMessage({ job: data.job, error: String(error) });
    }
  };
}

export class SearchPool {
  private workers: { worker: Worker; jobs: Map<number, Job> }[];
  private next = 0;

  constructor(base: string) {
    const count = Math.min(6, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 3)));
    this.workers = Array.from({ length: count }, () => {
      const worker = new Worker(new URL("./search.ts", import.meta.url), { type: "module", name: "search" });
      const jobs = new Map<number, Job>();
      worker.onmessage = ({ data: { job, vectors, error } }) => {
        const { resolve, reject } = jobs.get(job)!;
        jobs.delete(job);
        if (error) reject(new Error(error));
        else resolve(vectors);
      };
      worker.onerror = ({ message }) => {
        for (const { reject } of jobs.values()) reject(new Error(message));
        jobs.clear();
      };
      worker.postMessage({ base });
      return { worker, jobs };
    });
  }

  get size() { return this.workers.length; }

  open(search: Search) {
    const id = this.next++;
    for (const { worker } of this.workers) worker.postMessage({ id, search });
    return id;
  }

  run(id: number, a: Uint8Array, b: Uint8Array): Promise<Uint8Array> {
    const { worker, jobs } = this.workers.reduce((best, other) => (other.jobs.size < best.jobs.size ? other : best));
    const job = this.next++;
    return new Promise((resolve, reject) => {
      jobs.set(job, { resolve, reject });
      worker.postMessage({ id, job, a, b });
    });
  }

  close(id: number) {
    for (const { worker } of this.workers) worker.postMessage({ id });
  }
}
