// Bundles src/index.ts with esbuild, then turns the bundle into a Wasm component. Then refuses a
// file larger than the config's max_wasm_mb (M6 plan Task 0c).
import { SpinEsbuildPlugin } from "@spinframework/build-tools/plugins/esbuild";
import { build } from "esbuild";
import { readFileSync, statSync } from "node:fs";
import { parseRouterConfig } from "../../packages/contracts/src/config.ts";
import { wasmSizeProblem } from "./src/wasm-size.ts";

await build({
  entryPoints: ["./src/index.ts"],
  outfile: "./build/bundle.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  sourcemap: true,
  minify: false,
  // The generated config is bundled as text and parsed at build time (see src/index.ts).
  loader: { ".yaml": "text" },
  plugins: [
    await SpinEsbuildPlugin({
      componentize: { output: "./dist/router.wasm", initLocation: "http://router.localhost" },
    }),
  ],
});

const config = parseRouterConfig(readFileSync("./config/router.yaml", "utf8"));
const problem = wasmSizeProblem(statSync("./dist/router.wasm").size, config.max_wasm_mb);
// Thrown, so the build exits with an error naming both sizes.
if (problem !== undefined) throw new Error(problem);
