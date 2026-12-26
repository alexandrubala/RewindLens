// Builds docs/, the public demo.
//
//   node scripts/build-demo.ts           reads the private reports under .forklab/evidence, projects them, writes docs/
//   node scripts/build-demo.ts --page    puts the published docs/projection.json into the page again, without the reports
//   node scripts/build-demo.ts --check   writes nothing, and fails when docs/ is not what it would write
//
// `--check` starts from the private reports when they are there, and from docs/projection.json when they are not.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { project, Refused, type Projection, type Sources } from "./demo/projection.ts";
import { asFile, assertPublic, render } from "./demo/publish.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DOCS = join(ROOT, "docs");
const EVIDENCE = join(ROOT, ".forklab/evidence");
const REPORTS: Readonly<Record<keyof Sources, string>> = {
  checkout: "live-checkout/diagnosis.json",
  inventory: "live-inventory/diagnosis.json",
  smoke: "live-smoke/smoke.json",
  benchmark: "live-benchmark/benchmark.json",
  benchmarkSmoke: "live-smoke-ecr/smoke.json",
};

function readSources(): Sources {
  return Object.fromEntries(
    Object.entries(REPORTS).map(([name, path]) => {
      try {
        return [name, JSON.parse(readFileSync(join(EVIDENCE, path), "utf8"))];
      } catch {
        throw new Refused(`there is no readable report at .forklab/evidence/${path}. Use --page to build from docs/projection.json`);
      }
    }),
  ) as unknown as Sources;
}

function main(args: readonly string[]): void {
  const [mode, ...rest] = args;
  if (rest.length > 0 || ![undefined, "--page", "--check"].includes(mode)) throw new Refused("use it with nothing, --page or --check");
  const haveReports = Object.values(REPORTS).every((path) => existsSync(join(EVIDENCE, path)));
  const sources = mode === undefined || (mode === "--check" && haveReports) ? readSources() : undefined;
  const projection = sources === undefined ? (JSON.parse(readFileSync(join(DOCS, "projection.json"), "utf8")) as Projection) : project(sources);

  const files: Readonly<Record<string, string>> = {
    "index.html": render(readFileSync(join(import.meta.dirname, "demo/page.html"), "utf8"), projection),
    "projection.json": asFile(projection),
    // GitHub Pages serves the files as they are, and does not run them through its site generator.
    ".nojekyll": "",
  };
  for (const [name, text] of Object.entries(files)) assertPublic(`docs/${name}`, text, projection, sources);

  const from = sources === undefined ? "docs/projection.json" : "the live reports, whose digests and claims were checked";
  if (mode === "--check") {
    const stale = Object.entries(files).filter(([name, text]) => !existsSync(join(DOCS, name)) || readFileSync(join(DOCS, name), "utf8") !== text);
    if (stale.length > 0) throw new Refused(`docs/ is not up to date: ${stale.map(([name]) => name).join(", ")}`);
    console.log(`docs/ is what this builds from ${from}`);
    return;
  }
  mkdirSync(DOCS, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(DOCS, name), text);
  console.log(`Wrote docs/ from ${from}: ${Object.entries(files).map(([name, text]) => `${name} (${Buffer.byteLength(text)} bytes)`).join(", ")}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(`build-demo: ${error.message}`);
  process.exitCode = 1;
}
