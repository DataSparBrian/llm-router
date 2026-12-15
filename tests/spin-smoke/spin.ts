import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");

export async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        done(port);
      });
    });
  });
}

export type SpinApp = { url: string; logFile: string; stop(): Promise<void> };

// Starts `spin up` for an already built app. Variables are passed as SPIN_VARIABLE_* so they
// never appear on a command line. Output goes to .stack/logs/<name>.log.
export async function startSpinApp(
  app: string,
  variables: Record<string, string>,
): Promise<SpinApp> {
  const appDir = join(ROOT, "apps", app);
  for (const required of ["dist", "config"]) {
    if (!existsSync(join(appDir, required))) {
      throw new Error(`apps/${app}/${required} is missing: run npm run gen:config and the build`);
    }
  }
  const port = await freePort();
  const logDir = join(ROOT, ".stack", "logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${app}-smoke.log`);
  const output = openSync(logFile, "w");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(variables)) {
    env[`SPIN_VARIABLE_${name.toUpperCase()}`] = value;
  }
  const child: ChildProcess = spawn(
    "spin",
    ["up", "--from", appDir, "--listen", `127.0.0.1:${String(port)}`],
    { env, stdio: ["ignore", output, output] },
  );
  const url = `http://127.0.0.1:${String(port)}`;
  await waitForHealth(url, child);
  return {
    url,
    logFile,
    stop: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        child.once("exit", () => {
          done();
        });
        child.kill("SIGTERM");
      }),
  };
}

async function waitForHealth(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`spin up exited with ${String(child.exitCode)}`);
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  child.kill("SIGTERM");
  throw new Error("spin app did not become healthy within 60 s");
}
