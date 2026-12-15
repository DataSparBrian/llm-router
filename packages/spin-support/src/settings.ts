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
