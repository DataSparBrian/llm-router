// Usage: npm run -w @llm-router/mock-provider start -- --port 8090 [--time-scale 0.05]
import { parseArgs } from "node:util";
import { startMockProvider } from "./server.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "8090" },
    "time-scale": { type: "string", default: "1" },
  },
});

try {
  const mock = await startMockProvider({
    port: Number(values.port),
    timeScale: Number(values["time-scale"]),
  });
  console.log(`mock provider listening on ${mock.url}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
