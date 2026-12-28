// The router build's size check (M6 plan Task 0c). Detector keyword lists and patterns are
// compiled into the router's Wasm file, about 20 to 25 MB for each tenant with 64 detectors, so
// the build refuses a file larger than the config's max_wasm_mb. The trigger for moving detectors
// out of the router is in the runbook ("Detectors and the router's size").
const MB = 1024 * 1024;

export function wasmSizeProblem(bytes: number, maxMb: number): string | undefined {
  if (bytes <= maxMb * MB) return undefined;
  const size = (bytes / MB).toFixed(1);
  return (
    `router Wasm file is ${size} MB, over max_wasm_mb ${String(maxMb)}: ` +
    "remove or shorten tenant detectors, or raise max_wasm_mb after measuring start-up time"
  );
}
