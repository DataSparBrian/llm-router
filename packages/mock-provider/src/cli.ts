// Usage: npm run -w @llm-router/mock-provider start -- --port 8090 [--time-scale 0.05]
//          [--keep-record <file>]   when stopped (SIGTERM), writes its record there, so that an audit
//                                   still has what a provider did before a drill killed it
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { startMockProvider } from "./server.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "8090" },
    "time-scale": { type: "string", default: "1" },
    "keep-record": { type: "string" },
  },
});

try {
  const mock = await startMockProvider({
    port: Number(values.port),
    timeScale: Number(values["time-scale"]),
  });
  const file = values["keep-record"];
  if (file !== undefined) {
    process.on("SIGTERM", () => {
      writeFileSync(file, JSON.stringify(mock.record()));
      process.exit(0); // at once, as a crash would: open answers are cut off
    });
  }
  console.log(`mock provider listening on ${mock.url}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
