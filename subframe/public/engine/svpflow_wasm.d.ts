/* tslint:disable */
/* eslint-disable */

export class WasmAnalyser {
    free(): void;
    [Symbol.dispose](): void;
    analyse(current: WasmSuperFrame, reference: WasmSuperFrame): Uint8Array;
    constructor(super_builder: WasmSuper, block_width: number, block_height: number, overlap_mode: number, vectors: number);
    vector_header(): Int32Array;
    static with_options(super_builder: WasmSuper, options: string): WasmAnalyser;
}

export class WasmFrameBlender {
    free(): void;
    [Symbol.dispose](): void;
    blend(frames: Uint8Array | number[], weights: Float64Array | number[], bright: boolean): Uint8Array;
    frame_len(): number;
    constructor(width: number, height: number);
}

export class WasmRenderBuffers {
    free(): void;
    [Symbol.dispose](): void;
    masks_ptr(): number;
    motion_ptr(): number;
    constructor(renderer: WasmRenderer);
    output_ptr(): number;
    render(renderer: WasmRenderer, mode: number, interpolate: boolean, mask_planes: number): void;
    source0_ptr(): number;
    source1_ptr(): number;
}

export class WasmRenderer {
    free(): void;
    [Symbol.dispose](): void;
    mask_len(final_mask: boolean): number;
    motion_len(mode: number): number;
    constructor(width: number, height: number, block_width: number, block_height: number, origin_x: number, origin_y: number, grid_width: number, grid_height: number, chroma_y_divisor: number, source_step: number, scale: number);
    output_len(): number;
    render(mode: number, interpolate: boolean, source0: Uint8Array | number[], source1: Uint8Array | number[], motion: Uint16Array | number[], masks: Uint8Array | number[]): Uint8Array;
    set_threshold(threshold: number): void;
    source_len(): number;
}

export class WasmSmoother {
    free(): void;
    [Symbol.dispose](): void;
    forget_before(k: number): void;
    frame_len(): number;
    gpu_base(): Uint16Array;
    gpu_ext(): Uint16Array;
    gpu_grid(): Uint32Array;
    gpu_linear(): boolean;
    gpu_mask(): Uint8Array;
    gpu_params(): Uint8Array;
    constructor(analyser: WasmAnalyser, width: number, height: number, fps_num: number, fps_den: number, source_frames: number, options: string);
    output(): Uint8Array;
    output_frames(): number;
    output_ptr(): number;
    plan(frame: number): Int32Array;
    prepare_gpu(frame: number): number;
    render(frame: number): void;
    set_source(k: number, frame: Uint8Array | number[]): void;
    set_super(k: number, frame: WasmSuperFrame): void;
    set_vectors(k: number, payload: Uint8Array | number[]): void;
    uses_super(): boolean;
}

export class WasmSuper {
    free(): void;
    [Symbol.dispose](): void;
    build(source: Uint8Array | number[]): WasmSuperFrame;
    height(): number;
    levels(): number;
    constructor(width: number, height: number, pel: number);
    output_len(): number;
    pel(): number;
    source_len(): number;
    width(): number;
    static with_options(width: number, height: number, options: string): WasmSuper;
}

export class WasmSuperFrame {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    bytes(): Uint8Array;
    is_empty(): boolean;
    len(): number;
}

export class WasmVectorPrep {
    free(): void;
    [Symbol.dispose](): void;
    grid_len(): number;
    masks(payload: Uint8Array | number[], phase: number, cover: number): Uint8Array;
    motion23(payload: Uint8Array | number[], prev_payload: Uint8Array | number[], next_payload: Uint8Array | number[]): Uint16Array;
    motion(payload: Uint8Array | number[]): Uint16Array;
    constructor(header: Int32Array | number[], frame_width: number, frame_height: number);
    renderer_args(): Int32Array;
}

export function initThreadPool(num_threads: number): Promise<any>;

export class wbg_rayon_PoolBuilder {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    build(): void;
    mainJS(): string;
    numThreads(): number;
    receiver(): number;
}

export function wbg_rayon_start_worker(receiver: number): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly __wbg_wasmanalyser_free: (a: number, b: number) => void;
    readonly __wbg_wasmframeblender_free: (a: number, b: number) => void;
    readonly __wbg_wasmrenderbuffers_free: (a: number, b: number) => void;
    readonly __wbg_wasmrenderer_free: (a: number, b: number) => void;
    readonly __wbg_wasmsmoother_free: (a: number, b: number) => void;
    readonly __wbg_wasmsuper_free: (a: number, b: number) => void;
    readonly __wbg_wasmsuperframe_free: (a: number, b: number) => void;
    readonly __wbg_wasmvectorprep_free: (a: number, b: number) => void;
    readonly __wbg_wbg_rayon_poolbuilder_free: (a: number, b: number) => void;
    readonly initThreadPool: (a: number) => any;
    readonly wasmanalyser_analyse: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmanalyser_new: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly wasmanalyser_vector_header: (a: number) => [number, number];
    readonly wasmanalyser_with_options: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmframeblender_blend: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly wasmframeblender_frame_len: (a: number) => number;
    readonly wasmframeblender_new: (a: number, b: number) => [number, number, number];
    readonly wasmrenderbuffers_masks_ptr: (a: number) => number;
    readonly wasmrenderbuffers_motion_ptr: (a: number) => number;
    readonly wasmrenderbuffers_new: (a: number) => number;
    readonly wasmrenderbuffers_output_ptr: (a: number) => number;
    readonly wasmrenderbuffers_render: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly wasmrenderbuffers_source0_ptr: (a: number) => number;
    readonly wasmrenderbuffers_source1_ptr: (a: number) => number;
    readonly wasmrenderer_mask_len: (a: number, b: number) => number;
    readonly wasmrenderer_motion_len: (a: number, b: number) => number;
    readonly wasmrenderer_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number];
    readonly wasmrenderer_output_len: (a: number) => number;
    readonly wasmrenderer_render: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly wasmrenderer_set_threshold: (a: number, b: number) => void;
    readonly wasmrenderer_source_len: (a: number) => number;
    readonly wasmsmoother_forget_before: (a: number, b: number) => void;
    readonly wasmsmoother_frame_len: (a: number) => number;
    readonly wasmsmoother_gpu_base: (a: number) => [number, number];
    readonly wasmsmoother_gpu_ext: (a: number) => [number, number];
    readonly wasmsmoother_gpu_grid: (a: number) => [number, number];
    readonly wasmsmoother_gpu_linear: (a: number) => number;
    readonly wasmsmoother_gpu_mask: (a: number) => [number, number];
    readonly wasmsmoother_gpu_params: (a: number) => [number, number];
    readonly wasmsmoother_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly wasmsmoother_output: (a: number) => [number, number];
    readonly wasmsmoother_output_frames: (a: number) => number;
    readonly wasmsmoother_output_ptr: (a: number) => number;
    readonly wasmsmoother_plan: (a: number, b: number) => [number, number];
    readonly wasmsmoother_prepare_gpu: (a: number, b: number) => number;
    readonly wasmsmoother_render: (a: number, b: number) => [number, number];
    readonly wasmsmoother_set_source: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmsmoother_set_super: (a: number, b: number, c: number) => [number, number];
    readonly wasmsmoother_set_vectors: (a: number, b: number, c: number, d: number) => void;
    readonly wasmsmoother_uses_super: (a: number) => number;
    readonly wasmsuper_build: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmsuper_height: (a: number) => number;
    readonly wasmsuper_levels: (a: number) => number;
    readonly wasmsuper_new: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmsuper_output_len: (a: number) => number;
    readonly wasmsuper_pel: (a: number) => number;
    readonly wasmsuper_source_len: (a: number) => number;
    readonly wasmsuper_width: (a: number) => number;
    readonly wasmsuper_with_options: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmsuperframe_bytes: (a: number) => [number, number];
    readonly wasmsuperframe_is_empty: (a: number) => number;
    readonly wasmsuperframe_len: (a: number) => number;
    readonly wasmvectorprep_grid_len: (a: number) => number;
    readonly wasmvectorprep_masks: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmvectorprep_motion: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmvectorprep_motion23: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmvectorprep_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmvectorprep_renderer_args: (a: number) => [number, number];
    readonly wbg_rayon_poolbuilder_build: (a: number) => void;
    readonly wbg_rayon_poolbuilder_mainJS: (a: number) => any;
    readonly wbg_rayon_poolbuilder_numThreads: (a: number) => number;
    readonly wbg_rayon_poolbuilder_receiver: (a: number) => number;
    readonly wbg_rayon_start_worker: (a: number) => void;
    readonly memory: WebAssembly.Memory;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_thread_destroy: (a?: number, b?: number, c?: number) => void;
    readonly __wbindgen_start: (a: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number }} module - Passing `SyncInitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number } | SyncInitInput, memory?: WebAssembly.Memory): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number }} module_or_path - Passing `InitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number } | InitInput | Promise<InitInput>, memory?: WebAssembly.Memory): Promise<InitOutput>;
