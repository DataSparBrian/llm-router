// Accepts origins only (scheme http or https, host, optional port), so a configured value
// cannot smuggle in a path, query, fragment or credentials. Returns the normalised origin.
export function parseOrigin(value: string | null): string | undefined {
  if (value === null || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const isHttp = url.protocol === "http:" || url.protocol === "https:";
  const originOnly =
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === "";
  if (!isHttp || !originOnly || value.includes("?") || value.includes("#")) return undefined;
  return url.origin;
}
