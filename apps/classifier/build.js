// Bundles src/index.ts with esbuild, then turns the bundle into a Wasm component.
import { SpinEsbuildPlugin } from "@spinframework/build-tools/plugins/esbuild";
import { build } from "esbuild";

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
      componentize: {
        output: "./dist/classifier.wasm",
        initLocation: "http://classifier.localhost",
      },
    }),
  ],
});
