// Bundles each component's entry point with esbuild, then turns the bundle into a Wasm component.
import { SpinEsbuildPlugin } from "@spinframework/build-tools/plugins/esbuild";
import { build } from "esbuild";

async function buildComponent(name, entryPoint) {
  await build({
    entryPoints: [entryPoint],
    outfile: `./build/${name}.js`,
    bundle: true,
    format: "esm",
    platform: "browser",
    sourcemap: true,
    minify: false,
    // The generated config is bundled as text and parsed at build time (see src/index.ts).
    loader: { ".yaml": "text" },
    plugins: [
      await SpinEsbuildPlugin({
        componentize: { output: `./dist/${name}.wasm`, initLocation: `http://${name}.localhost` },
      }),
    ],
  });
}

await buildComponent("gateway", "./src/index.ts");
await buildComponent("output-check", "./src/output-check/index.ts");
