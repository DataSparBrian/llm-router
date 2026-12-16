import { SpinEsbuildPlugin } from "@spinframework/build-tools/plugins/esbuild";
import { build } from "esbuild";
const here = new URL(".", import.meta.url).pathname;
await build({
  entryPoints: [`${here}src/index.ts`],
  outfile: `${here}build/bundle.js`,
  bundle: true,
  format: "esm",
  platform: "browser",
  plugins: [await SpinEsbuildPlugin({ componentize: { output: `${here}dist/spike.wasm` } })],
});
