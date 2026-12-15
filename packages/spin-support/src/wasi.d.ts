// The subset of wasi:filesystem@0.2.3 that readMountedFile uses, as exposed to JavaScript by
// ComponentizeJS. Resource methods throw on error.
declare module "wasi:filesystem/preopens@0.2.3" {
  export type Descriptor = {
    openAt(
      pathFlags: { symlinkFollow?: boolean },
      path: string,
      openFlags: Record<string, never>,
      flags: { read?: boolean },
    ): Descriptor;
    stat(): { size: bigint };
    read(length: bigint, offset: bigint): [Uint8Array, boolean];
  };
  export function getDirectories(): [Descriptor, string][];
}
