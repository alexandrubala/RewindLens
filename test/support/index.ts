import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Candidate } from "../../src/experiment/candidate.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { eventStream, type ForkLabEvent } from "../../src/experiment/events.ts";
import { runExperiment, type ExperimentOptions } from "../../src/experiment/run.ts";
import { MockProvider } from "../../src/providers/mock/mock-provider.ts";
import type { ForkProvider } from "../../src/providers/provider.ts";
import type { Journal } from "../../src/providers/virtax/journal.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";

export const ROOT = resolve(import.meta.dirname, "../..");
export const CANDIDATES = join(ROOT, "candidates");

/** Everything that this test file writes, and that the commands it starts write, lies in here and not among real evidence. */
const OWN = realpathSync(mkdtempSync(join(tmpdir(), "rewindlens-test-")));
process.on("exit", () => rmSync(OWN, { recursive: true, force: true, maxRetries: 3 }));

/**
 * Where the commands that a test starts keep their reports. They find it in the environment that they are given. Some load
 * this file too, for a simulated cluster, and those have to stay with what the test told them.
 */
export const DATA = (process.env["REWIND_TEST_DATA"] ??= join(OWN, "data"));
process.env["REWIND_DATA"] = DATA;

/** A directory of the test's own, removed when the test ends. */
export async function temporary(t: TestContext): Promise<string> {
  // Named after the test, so that a directory left behind says which test left it.
  const directory = await mkdtemp(join(OWN, `${t.name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").slice(0, 50)}-`));
  t.after(async () => {
    // On macOS `rm` has been seen to report success and leave an empty directory, so it is checked.
    for (let attempt = 0; attempt < 3 && existsSync(directory); attempt++) await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** A journal in a file of its own, without which nothing is made on a real cluster. Its cluster and its build are made up. */
export async function journalOf(t: TestContext, run = "run-1"): Promise<Journal> {
  const { fileJournal } = await import("../../src/providers/virtax/journal.ts");
  const { thisProcess } = await import("../../src/providers/virtax/recovery.ts");
  const journal = fileJournal(join(await temporary(t), `${run}.jsonl`), { run, apiSha256: "a".repeat(64), build: "made-up", process: thisProcess() });
  t.after(() => void journal.end());
  return journal;
}

export async function mock(t: TestContext): Promise<MockProvider> {
  return await MockProvider.create(await temporary(t));
}

/** The same provider with some of its methods replaced, to make infrastructure misbehave. */
export function altered(provider: ForkProvider, changes: Partial<ForkProvider>): ForkProvider {
  return {
    info: provider.info,
    provision: (...args) => provider.provision(...args),
    capture: (...args) => provider.capture(...args),
    fork: (...args) => provider.fork(...args),
    write: (...args) => provider.write(...args),
    exec: (...args) => provider.exec(...args),
    evidence: (...args) => provider.evidence(...args),
    release: (...args) => provider.release(...args),
    cleanup: () => provider.cleanup(),
    ...changes,
  };
}

export async function experiment(provider: ForkProvider, options: Partial<Omit<ExperimentOptions, "provider" | "emit">> = {}) {
  const events: ForkLabEvent[] = [];
  const result = await runExperiment({
    provider,
    subject: options.subject ?? (await checkoutSubject()),
    candidates: options.candidates ?? (await loadCandidates(CANDIDATES)),
    maxParallel: options.maxParallel ?? 3,
    execTimeoutMs: options.execTimeoutMs ?? 20_000,
    emit: eventStream({ runId: "test", provider: provider.info }, [(event) => events.push(event)]),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return { ...result, events };
}

export function candidate(id: string, files: Record<string, string>): Candidate {
  return {
    id,
    title: id,
    hypothesis: "made for a test",
    provenance: { kind: "fixture", note: "made for a test" },
    files: new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)])),
  };
}

export async function originalCheckout(): Promise<string> {
  return Buffer.from((await checkoutSubject()).files.get("app/checkout.mjs")!).toString("utf8");
}

export function replaceOnce(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) throw new Error(`expected exactly one ${JSON.stringify(from)}`);
  return source.replace(from, () => to);
}
