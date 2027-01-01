import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// SharedArrayBuffer, which the threaded engine needs, is only available to isolated pages
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

export default defineConfig({
  base: "./", // works from any folder, such as user.github.io/subframe/
  server: { headers },
  preview: { headers },
  worker: { format: "es" },
  build: { target: "es2023" },
  plugins: [{
    name: "licence",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "LICENSE.txt", source: readFileSync(new URL("LICENSE", import.meta.url)) });
    },
  }],
});
