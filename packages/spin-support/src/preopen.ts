// Spin mounts each `files` entry under a preopened directory. This picks the longest preopen
// that contains the path and returns the path relative to it. Paths with "." or ".." segments
// are refused so a caller cannot step outside the mount.
export function findPreopen(
  path: string,
  mounts: readonly string[],
): { index: number; relative: string } | undefined {
  if (!path.startsWith("/")) return undefined;
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === "." || segment === "..")) return undefined;

  let best: { index: number; relative: string } | undefined;
  let bestLength = -1;
  mounts.forEach((mount, index) => {
    const base = mount.endsWith("/") ? mount.slice(0, -1) : mount;
    const inside = base === "" || path === base || path.startsWith(`${base}/`);
    if (!inside || base.length <= bestLength) return;
    const relative = path.slice(base.length).replace(/^\/+/, "");
    if (relative === "") return;
    best = { index, relative };
    bestLength = base.length;
  });
  return best;
}
