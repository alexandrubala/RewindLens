import { byCodeUnit, digestOf, sha256 } from "./canonical.ts";
import { isUnder } from "./paths.ts";

export interface ManifestEntry {
  readonly path: string;
  readonly type: "file" | "symlink";
  readonly size: number;
  readonly sha256: string;
}

/** Every file of a machine's workspace, sorted by path, and one fingerprint over all of them. */
export interface Manifest {
  readonly fingerprint: string;
  readonly entries: readonly ManifestEntry[];
}

export type FileSet = ReadonlyMap<string, Uint8Array>;

export function manifestOf(entries: readonly ManifestEntry[]): Manifest {
  const sorted = [...entries].sort((a, b) => byCodeUnit(a.path, b.path));
  return { fingerprint: digestOf(sorted), entries: sorted };
}

export function fileEntry(path: string, bytes: Uint8Array): ManifestEntry {
  return { path, type: "file", size: bytes.byteLength, sha256: sha256(bytes) };
}

/** The manifest a workspace should have once `files` are written over it. */
export function withFiles(manifest: Manifest, files: FileSet): Manifest {
  const kept = manifest.entries.filter((entry) => !files.has(entry.path));
  return manifestOf([...kept, ...[...files].map(([path, bytes]) => fileEntry(path, bytes))]);
}

/** Paths added, removed or changed between two manifests, leaving out those under `ignore`. */
export function changedPaths(before: Manifest, after: Manifest, ignore: readonly string[] = []): string[] {
  const left = new Map(before.entries.map((entry) => [entry.path, digestOf(entry)]));
  const right = new Map(after.entries.map((entry) => [entry.path, digestOf(entry)]));
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter((path) => left.get(path) !== right.get(path) && !isUnder(path, ignore))
    .sort(byCodeUnit);
}
