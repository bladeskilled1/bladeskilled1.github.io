# Subframe

Adds motion blur to videos in the browser: interpolates a clip to a high frame rate, then blends it back down. The idea is
[interpolini](https://github.com/Z1xus/interpolini)'s, the interpolation is [open-svpflow](https://github.com/Z1xus/open-svpflow)
compiled to WebAssembly. Nothing is uploaded.

```sh
npm install
npm run dev      # development server
npm test         # maths, settings, editing and config conversion
npm run build    # static site in dist/
```

## Compared to smoothie to go

The same 7 second 1440p clip, interpolated to 1800 fps and blended to 60 fps. The configs and results are in `comparison`.

| | Render time | Result |
| --- | --- | --- |
| Subframe | 45 s | correct |
| [smoothie to go](https://smoothie.z1x.us/) | 2 min 45 s | broken, every frame is solid green |

This is one clip on one PC. Subframe had HUD masking on and let the browser pick the encoder, while smoothie to go had masking off and
refused to encode on the WebGPU, and gave broken results on the CPU.

## How it works

1. `src/media.ts` decodes with WebCodecs (through mediabunny) and resamples to a constant frame rate.
2. `src/engine.ts` finds motion vectors with open-svpflow on WASM threads, by default on a half-size picture, or full or quarter size (`src/half.ts`).
   Several pairs are searched at once in a pool of workers (`src/search.ts`). "Search on: GPU" uses a separate WebGPU search instead
   (`src/gpusearch.ts`), which is faster on a strong graphics card but gives slightly different vectors.
3. `src/fused.wgsl` renders and blends all the interpolated frames between two source frames in one WebGPU pass. It
   keeps a running weighted sum, so memory use doesn't grow with the frame count.
4. `src/worker.ts` encodes to MP4 and copies the audio. The file is written to the browser's private disk storage.

Clips are decoded in software where possible, which leaves the GPU to the blending. In CQ mode, two encoders take turns with the
keyframe groups (`src/pair.ts`), and a render starts over with one if they fail.
"Decode on: GPU" decodes BT.709 clips in hardware and keeps the frames there (`src/video.wgsl`). It only applies to renders that also search on
the GPU or don't interpolate, and colors that don't fit in RGB are clipped.

Dedup (`src/dedup.ts`) and HUD masking (`src/mask.ts`, and `src/fused.wgsl` on the GPU) are ported from interpolini and open-svpflow.

"Quality" sets the resolution and frame rate of playback. Unless it is "Same as render", playback skips source frames beyond 60 fps, uses
faster motion settings and lowers itself when it can't keep up. "Render preview" there makes a quick H.264 file at that quality and the chosen
bitrate, for settings too slow to play live.

Several videos can be dropped at once and rendered in a row with the same recipe. Each is saved when it's done.

Recipes are kept in the browser. They import from Subframe, interpolini and smoothie `.ini` files, and export to `.ini`.

RIFE 4.6 (`src/rife.ts`, `src/rife.wgsl`) runs the network in `public/rife` as WebGPU compute shaders. `src/rifereader.ts` offers its
frames as if they were the clip's own, either before SVP (pre-interpolation) or instead of it. Its 3x3 convolutions use the Winograd
transform in cache-sized bands, and HUD masking runs in the same GPU pass.

LUTs (`src/lut.ts`) are baked together with the grading and applied on the GPU. They are stored inside the recipe, resampled to 33 points.

Flow blur (`src/flow.wgsl`) averages each pixel of a finished frame along its motion, like the MVTools FlowBlur that smoothie uses. It
reuses the motion vectors of the frame pair instead of searching the blended frames again.

FFmpeg (`src/ffmpeg.ts`, `src/ffworker.ts`) encodes when the browser can't, such as H.265, or when FFmpeg options are set. Frames are
streamed through shared memory and the packets come back as fragmented MP4, so memory use stays flat. Options are added after the
defaults, either as FFmpeg writes them (`-preset slow`) or as interpolini does (`preset slow`). Two or three FFmpegs take turns with the
keyframe groups, unless memory is short or an option depends on time, such as a filter.

`src/audio.ts` mixes and resamples added audio, several clips and several tracks. An untouched track is copied as it is.

## Editor

`src/edit.ts` holds the editing operations as pure functions, `src/timeline.ts` draws the timeline and handles the mouse, and
`src/keys.ts` has the shortcuts with the interpolini, VEGAS Pro and Premiere Pro presets. The video clips all come from one file and
always close up, while audio can sit anywhere.

`src/player.ts` plays the timeline. The engine streams finished frames and `src/mixer.ts` streams audio from the same mixer that
rendering uses. Audio is the clock, and frames are skipped when rendering can't keep up.

`src/blur.ts` decides which frames are blended and how much each counts. The renderer and the diagram both use it.

Without WebGPU the CPU does the rendering, which is slower. Add `?cpu` to the address to force that.

## Hosting

### GitHub Pages

1. Push the repository to GitHub, on `main` or `master`. The workflow is in `.github/workflows` at its root.
2. In the repository, open Settings > Pages and set Source to "GitHub Actions".
3. Run the "Deploy to GitHub Pages" workflow from the Actions tab. After that, every push deploys.

### Anywhere else

Upload `dist/` to any static host with HTTPS. It works from a subfolder too. Set `VITE_SOURCE_URL` when building to show a link to
your source code in the footer; the workflow above does this itself.

The engine uses shared memory, which browsers only allow on pages with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`public/_headers` sets them on Netlify and Cloudflare Pages. Where the host can't, as on GitHub Pages, `public/isolate.js` adds them
with a service worker, so the first visit reloads the page once.

## Updating the engine

`public/engine` holds the built engine. `scripts/build-engine.sh` rebuilds it from a pinned open-svpflow commit with
`scripts/engine.patch` applied. The patch is needed because open-svpflow's thread pool starts native threads, which crashes
in WebAssembly. It also reuses packed motion between the subframes of a pair and finds coverage masks on several threads.

## Licence

Subframe is free software under the GNU General Public License, version 3 only. See `LICENSE`.

It includes open-svpflow (Apache-2.0, `public/engine/LICENSE`, modified by `scripts/engine.patch`), mediabunny (MPL-2.0),
FFmpeg with x264 and x265 (GPL-2.0-or-later, built by [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)), the RIFE 4.6 model as
converted by [rife-ncnn-vulkan](https://github.com/nihui/rife-ncnn-vulkan) (MIT, `public/rife/LICENSE`) and the
Archivo font (OFL-1.1), which keep their own licences. The option presets follow interpolini (GPL-3.0) and smoothie.
