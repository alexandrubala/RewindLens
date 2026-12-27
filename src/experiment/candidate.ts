import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { byCodeUnit } from "../core/canonical.ts";
import type { FileSet } from "../core/manifest.ts";
import { assertRelativePath } from "../core/paths.ts";
import { isKeptForSecrets } from "../core/secrets.ts";
import { UsageError } from "../core/usage-error.ts";
import { MOST_BYTES, parseJson, readContained, textOf } from "../core/read-file.ts";

/**
 * Where a repair came from. RewindLens reports what the manifest declares and cannot check it: `fixture` means written in
 * advance with the repository, and says nothing about what an agent can repair.
 */
export type Provenance =
  | { readonly kind: "fixture"; readonly note: string }
  | { readonly kind: "ai-generated"; readonly model: string; readonly generatedAt: string; readonly promptSha256: string };

export interface Candidate {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly provenance: Provenance;
  /** Whole files, by their path in the machine's workspace. */
  readonly files: FileSet;
}

/** Each takes a machine, a disk and a network for as long as it is judged. */
export const MOST_CANDIDATES = 64;
const MOST_FILES = 64;

/** Loads every `<directory>/<id>/candidate.json`, in the order of the ids. */
export async function loadCandidates(directory: string): Promise<Candidate[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(byCodeUnit);
  if (names.length === 0) throw new Error(`no candidates in ${directory}`);
  if (names.length > MOST_CANDIDATES) throw new Error(`${names.length} candidates in ${directory}, and one run takes at most ${MOST_CANDIDATES}`);
  return await Promise.all(names.map((name) => loadCandidate(join(directory, name))));
}

export async function loadCandidate(directory: string): Promise<Candidate> {
  const where = join(directory, "candidate.json");
  const manifest = object(parseJson(textOf(readContained(directory, "candidate.json", MOST_BYTES.configuration), where), where), where);
  const id = text(manifest["id"], `${where}: id`);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error(`${where}: id must be lower-case letters, digits and dashes`);
  if (id !== basename(directory)) throw new Error(`${where}: id ${id} does not match its directory`);

  const listed = manifest["files"];
  if (!Array.isArray(listed) || listed.length === 0) throw new Error(`${where}: files must list at least one file`);
  if (listed.length > MOST_FILES) throw new Error(`${where}: it lists ${listed.length} files, and a candidate has at most ${MOST_FILES}`);
  const files = new Map<string, Uint8Array>();
  for (const item of listed) {
    const file = object(item, `${where}: files`);
    const path = assertRelativePath(text(file["path"], `${where}: files.path`));
    const from = assertRelativePath(text(file["from"], `${where}: files.from`));
    if (files.has(path)) throw new Error(`${where}: ${path} is listed twice`);
    const kept = [path, from].find(isKeptForSecrets);
    if (kept !== undefined) throw new UsageError(`${where}: ${kept} is a file that programs keep secrets in. It was not read`);
    files.set(path, readContained(directory, from, MOST_BYTES.candidate));
  }
  return {
    id,
    title: text(manifest["title"], `${where}: title`),
    hypothesis: text(manifest["hypothesis"], `${where}: hypothesis`),
    provenance: provenanceOf(manifest["provenance"], `${where}: provenance`),
    files,
  };
}

function provenanceOf(value: unknown, where: string): Provenance {
  const given = object(value, where);
  if (given["kind"] === "fixture") return { kind: "fixture", note: text(given["note"], `${where}.note`) };
  if (given["kind"] === "ai-generated") {
    const promptSha256 = text(given["promptSha256"], `${where}.promptSha256`);
    if (!/^[0-9a-f]{64}$/.test(promptSha256)) throw new Error(`${where}.promptSha256 is not a SHA-256 digest`);
    return {
      kind: "ai-generated",
      model: text(given["model"], `${where}.model`),
      generatedAt: text(given["generatedAt"], `${where}.generatedAt`),
      promptSha256,
    };
  }
  throw new Error(`${where}.kind must be "fixture" or "ai-generated"`);
}

function object(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${where} must be a non-empty string`);
  return value;
}
