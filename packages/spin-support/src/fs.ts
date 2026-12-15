// The ambient declaration of the wasi: module has to be referenced, not imported.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./wasi.d.ts" />
import { getDirectories } from "wasi:filesystem/preopens@0.2.3";
import { findPreopen } from "./preopen.ts";

const CHUNK = 65_536n;

// Reads a file mounted with the manifest's `files` entry, through wasi:filesystem directly
// (no Node.js shims). Throws if the file is not mounted or cannot be read.
export function readMountedFile(path: string): string {
  const directories = getDirectories();
  const found = findPreopen(
    path,
    directories.map(([, mount]) => mount),
  );
  const directory = found === undefined ? undefined : directories[found.index]?.[0];
  if (found === undefined || directory === undefined) throw new Error("file is not mounted");

  const file = directory.openAt({ symlinkFollow: false }, found.relative, {}, { read: true });
  const size = file.stat().size;
  const bytes = new Uint8Array(Number(size));
  let offset = 0n;
  while (offset < size) {
    const [chunk, ended] = file.read(CHUNK, offset);
    bytes.set(chunk, Number(offset));
    offset += BigInt(chunk.length);
    if (ended || chunk.length === 0) break;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Number(offset)));
}
