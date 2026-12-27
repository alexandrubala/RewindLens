// Writes docs/judge: every replay of the three diagnoses of version 7, for somebody who wants to count them again.
//
//   node scripts/build-judge.ts           reads the private reports under .forklab/evidence, and writes the copies and their manifest
//   node scripts/build-judge.ts --check   writes nothing, and fails when a file is not what it would write
//
// The copies are those of `rewindlens publish`, by the same function: it names field by field what gets out, and holds back a
// report with a word that nobody has read. Here it has no way around that. Without the private reports, `--check` holds the
// files to the bytes that are named in scripts/judge/pack.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DiagnosisReport } from "../src/causal/report.ts";
import { needRead, Refused } from "./evidence/projection.ts";
import { COPIES, copyOf, manifestOf, needPinned, PACK } from "./judge/pack.ts";

const ROOT = resolve(import.meta.dirname, "..");

function main(args: readonly string[]): void {
  const [mode, ...rest] = args;
  if (rest.length > 0 || ![undefined, "--check"].includes(mode)) throw new Refused("use it with nothing or --check");
  const pathOf = ({ report }: (typeof COPIES)[number]) => join(ROOT, ".forklab/evidence", report, "diagnosis.json");
  const there = COPIES.every((each) => existsSync(pathOf(each)));
  if (mode === undefined && !there) throw new Refused("a private report is missing, and only from these the copies can be written");
  const files = new Map<string, string>(COPIES.map((each) => {
    if (!there) return [each.file, readFileSync(join(ROOT, PACK, each.file), "utf8")];
    const report = JSON.parse(readFileSync(pathOf(each), "utf8")) as DiagnosisReport;
    needRead(each.report, report);
    return [each.file, copyOf(report)];
  }));
  for (const each of COPIES) needPinned(each, files.get(each.file)!);
  files.set("manifest.json", manifestOf(files));

  if (mode === "--check") {
    const stale = [...files].filter(([name, text]) => !existsSync(join(ROOT, PACK, name)) || readFileSync(join(ROOT, PACK, name), "utf8") !== text).map(([name]) => name);
    if (stale.length > 0) throw new Refused(`not up to date: ${stale.join(", ")}`);
    console.log(`${PACK} holds ${there ? "what the private reports give, whose digests were checked" : "the bytes that were read and named"}`);
    return;
  }
  mkdirSync(join(ROOT, PACK), { recursive: true });
  for (const [name, text] of files) writeFileSync(join(ROOT, PACK, name), text);
  console.log(`Wrote ${PACK}: ${[...files].map(([name, text]) => `${name} (${Buffer.byteLength(text)} bytes)`).join(", ")}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(`build-judge: ${error.message}`);
  process.exitCode = 1;
}
