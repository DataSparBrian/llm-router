export class InvalidSetting extends Error {
  readonly variable: string;

  constructor(variable: string) {
    super(`invalid value for ${variable}`);
    this.variable = variable;
    this.name = "InvalidSetting";
  }
}

const MILLISECONDS = /^[1-9][0-9]{0,6}$/;

// Reads a duration in whole milliseconds (1 to 9,999,999) from a Spin variable. Spin applies the
// manifest's default itself; the fallback only matters when the variable is not declared.
export function readMilliseconds(
  getVariable: (name: string) => string | null,
  name: string,
  fallback: number,
): number {
  const value = getVariable(name);
  if (value === null) return fallback;
  if (!MILLISECONDS.test(value)) throw new InvalidSetting(name);
  return Number(value);
}

// Between two settings in the one variable that carries them all (each app's spin.toml). A control
// character, so that no real value contains it.
const SEPARATOR = "\u001f";
const RECORD = /^([a-z][a-z0-9_]*)=([^]*)$/u;

// Splits "name=value" records. A value that contains the separator leaves a piece that is no record
// or names a setting twice; then no setting is given, so the app refuses the request.
function parseSettings(text: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const record of text.split(SEPARATOR)) {
    const [, name, value] = RECORD.exec(record) ?? [];
    if (name === undefined || value === undefined || settings.has(name)) return new Map();
    settings.set(name, value);
  }
  return settings;
}

// Reads all of an app's settings with one call to the host, on first use: each call costs a request
// about 0.1 ms, and the router reads 34 settings. Make one reader for each request.
export function settingsReader(readAll: () => string | null): (name: string) => string | null {
  let settings: Map<string, string> | undefined;
  return (name) => {
    settings ??= parseSettings(readAll() ?? "");
    return settings.get(name) ?? null;
  };
}
