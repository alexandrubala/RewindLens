// Writes docs/evidence.json and the passages of the documentation that cite recorded live runs.
//
//   node scripts/build-evidence.ts           reads the private reports under .forklab/evidence, projects them, writes both
//   node scripts/build-evidence.ts --text    writes the passages again from docs/evidence.json, without the reports
//   node scripts/build-evidence.ts --check   writes nothing, and fails when a file is not what it would write
//
// `--check` starts from the private reports when they are there, and from docs/evidence.json when they are not.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { privateValues, refuseUnfit } from "./demo/publish.ts";
import { projectEvidence, Refused, RUNS, SCAN, type PublicEvidence, type Report, type Scan } from "./evidence/projection.ts";
import { passages, PLACES, withPassages } from "./evidence/text.ts";

const ROOT = resolve(import.meta.dirname, "..");
const EVIDENCE = join(ROOT, ".forklab/evidence");
const PUBLISHED = "docs/evidence.json";
const pathOf = ({ name, file }: (typeof RUNS)[number]) => join(EVIDENCE, name, file);

function readReports(): { reports: Record<string, Report>; scan: Scan } {
  const read = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new Refused(`a report is missing or cannot be read. Use --text to write from ${PUBLISHED}`);
    }
  };
  return { reports: Object.fromEntries(RUNS.map((each) => [each.name, read(pathOf(each))])), scan: read(join(EVIDENCE, SCAN)) };
}

function main(args: readonly string[]): void {
  const [mode, ...rest] = args;
  if (rest.length > 0 || ![undefined, "--text", "--check"].includes(mode)) throw new Refused("use it with nothing, --text or --check");
  const there = RUNS.every((each) => existsSync(pathOf(each)));
  const from = mode === undefined || (mode === "--check" && there) ? readReports() : null;
  const evidence = from === null ? (JSON.parse(readFileSync(join(ROOT, PUBLISHED), "utf8")) as PublicEvidence) : projectEvidence(from.reports, from.scan);
  const written = passages(evidence);
  const files = new Map([[PUBLISHED, `${JSON.stringify(evidence, null, 2)}\n`], ...Object.entries(PLACES).map(([path, names]) => [path, withPassages(readFileSync(join(ROOT, path), "utf8"), names, written)] as const)]);
  const secrets = from === null ? new Set<string>() : privateValues(Object.values(from.reports));
  for (const [path, text] of [[PUBLISHED, files.get(PUBLISHED)!], ...Object.entries(written)] as const) refuseUnfit(path, text, { digests: new Set([evidence.guest.image.slice(-64)]), secrets });

  if (mode === "--check") {
    const stale = [...files].filter(([path, text]) => !existsSync(join(ROOT, path)) || readFileSync(join(ROOT, path), "utf8") !== text).map(([path]) => path);
    if (stale.length > 0) throw new Refused(`not up to date: ${stale.join(", ")}`);
    console.log(`The figures in ${[...files.keys()].join(", ")} are those of ${from === null ? PUBLISHED : "the live reports, whose digests and figures were checked"}`);
    return;
  }
  for (const [path, text] of files) writeFileSync(join(ROOT, path), text);
  console.log(`Wrote ${[...files.keys()].join(", ")}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(`build-evidence: ${error.message}`);
  process.exitCode = 1;
}
