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

## How it works

1. `src/media.ts` decodes with WebCodecs (through mediabunny) and resamples to a constant frame rate.
2. `src/engine.ts` finds motion vectors with open-svpflow on WASM threads, and renders each interpolated frame on WebGPU.
3. `src/accumulate.wgsl` adds each one to a running weighted sum, so memory use doesn't grow with the frame count.
4. `src/worker.ts` encodes to MP4 and copies the audio. The file is written to the browser's private disk storage.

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
`scripts/wasm-threads.patch` applied. The patch is needed because open-svpflow's thread pool starts native threads, which crashes
in WebAssembly.

## Licence

Subframe is free software under the GNU General Public License, version 3 only. See `LICENSE`.

It includes open-svpflow (Apache-2.0, `public/engine/LICENSE`, modified by `scripts/wasm-threads.patch`), mediabunny (MPL-2.0) and the
Archivo font (OFL-1.1), which keep their own licences. The option presets follow interpolini (GPL-3.0) and smoothie.
