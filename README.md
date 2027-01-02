# bladeskilled's website

A collection of stuff i've made.

# Subframe

(vibecoded)

Adds motion blur to videos in the browser: interpolates a clip to a high frame rate, then blends it back down. The idea is
[interpolini](https://github.com/Z1xus/interpolini)'s, the interpolation is [open-svpflow](https://github.com/Z1xus/open-svpflow)
compiled to WebAssembly. Nothing is uploaded.

```sh
npm install
npm run dev      # development server
npm test         # blend maths
npm run build    # static site in dist/
```

It is quite slow compared to interpolini as it's using WebGPU, and it's even slower using CPU. There isn't really a way to fix this other than heavy optimisation with quality loss or making it a full desktop app.

## Compared to smoothie to go (the only comparable alternative)

The same 7 second 1440p clip, interpolated to 1800 fps and blended to 60 fps. The configs and results are in `comparison`.

| | Render time | Result |
| --- | --- | --- |
| Subframe | 45 s | correct |
| [smoothie to go](https://smoothie.z1x.us/) | 2 min 45 s | broken, every frame is solid green |

This is one clip on one PC. Subframe had HUD masking on and let the browser pick the encoder, while smoothie to go had masking off and
refused to encode on the WebGPU and gave broken results on CPU.

## How it works

1. `src/media.ts` decodes with WebCodecs (through mediabunny) and resamples to a constant frame rate.
2. `src/engine.ts` finds motion vectors with open-svpflow on WASM threads, by default on a half-size picture, or full or quarter size (`src/half.ts`).
   Several pairs are searched at once in a pool of workers (`src/search.ts`).
3. `src/fused.wgsl` renders and blends all the interpolated frames between two source frames in one WebGPU pass. Algorithm 23 goes
   through `src/accumulate.wgsl` one frame at a time. Both keep a running weighted sum, so memory use doesn't grow with the frame count.
4. `src/worker.ts` encodes to MP4 and copies the audio. The file is written to the browser's private disk storage.

Clips are decoded in software where possible, which leaves the GPU to the blending. In CQ mode, two encoders take turns with the
keyframe groups (`src/pair.ts`), and a render starts over with one if they fail.

Dedup (`src/dedup.ts`) and HUD masking (`src/mask.ts`, and `src/fused.wgsl` on the GPU) are ported from interpolini and open-svpflow.

Recipes are kept in the browser. They import from Subframe, interpolini and smoothie `.ini` files, and export to `.ini`.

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

It includes open-svpflow (Apache-2.0, `public/engine/LICENSE`, modified by `scripts/engine.patch`), mediabunny (MPL-2.0) and the
Archivo font (OFL-1.1), which keep their own licences. The option presets follow interpolini (GPL-3.0) and smoothie.
