// What the repository promises about itself: the Node it runs on, and what may happen by itself on GitHub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OLDEST_NODE, runtimeProblem } from "../../src/core/runtime.ts";
import { DEFAULT_IMAGE } from "../../src/live/settings.ts";
import { ROOT } from "../support/index.ts";

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = JSON.parse(read("package.json"));

test("a Node with known holes in its permission model is refused, and so is another line", () => {
  for (const version of ["22.24.0", "22.24.1", "22.25.0", "22.100.3"]) assert.equal(runtimeProblem(version), null, version);
  for (const version of ["22.23.9", "22.18.0", "22.9.0", "20.99.0", "18.0.0", "24.0.0", "23.11.0", "22.24.0-rc.1", "22", ""]) assert.match(runtimeProblem(version) ?? "taken", /this needs Node 22\.24\.0 or later in the 22 line/, version);
});

test("the command line refuses it before it does anything", () => {
  const pretend = `data:text/javascript,Object.defineProperty(process.versions,"node",{value:"22.23.9"})`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", pretend, join(ROOT, "src/cli.ts"), "diagnose"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(status, 2, stderr);
  assert.match(stderr, /needs Node 22\.24\.0 or later in the 22 line, and this is 22\.23\.9/);
  assert.equal(stdout, "");
});

test("the oldest Node is the same wherever it is written", () => {
  assert.equal(manifest.engines.node, `>=${OLDEST_NODE} <23`);
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].engines.node, manifest.engines.node);
  assert.equal(read(".nvmrc").trim(), OLDEST_NODE);
  for (const path of ["README.md", "scripts/demo/page.html", "docs/index.html"]) {
    const named = [...read(path).matchAll(/Node (22\.\d+(?:\.\d+)?) or later/g)].map(([, version]) => version);
    assert.ok(named.length > 0, path);
    assert.deepEqual([...new Set(named)], [OLDEST_NODE], path);
  }
});

test("on GitHub everything is checked for every push, and nothing is published unless a person starts it", () => {
  const workflows = readdirSync(join(ROOT, ".github/workflows")).map((name) => ({ name, text: read(`.github/workflows/${name}`).replaceAll(/^\s*#.*$/gm, "") }));
  const triggersOf = (text: string) => [.../^on:\n((?: .*\n|\n)+)/m.exec(text)![1]!.matchAll(/^ {2}(\w+):/gm)].map(([, name]) => name!);
  for (const { name, text } of workflows) {
    for (const [, used] of text.matchAll(/uses: (\S+)/g)) assert.match(used!, /^(?:\.\/\.github\/workflows\/[\w-]+\.yml|actions\/[\w-]+@[0-9a-f]{40})$/, `${name}: ${used}`);
    for (const [, image] of text.matchAll(/(ghcr\.io\/aquasecurity\/\S+)/g)) assert.match(image!, /@sha256:[0-9a-f]{64}$/, name);
    // Read-only by default. What may write says so in its own job.
    assert.match(text, /^permissions:\n {2}contents: read\n(?! )/m, name);
    if (/: write/.test(text) || /docker push|secrets\./.test(text)) assert.deepEqual(triggersOf(text), ["workflow_dispatch"], name);
    assert.doesNotMatch(text, /pull_request_target|continue-on-error/, name);
  }
  const check = workflows.find(({ name }) => name === "check.yml")!.text;
  assert.deepEqual(triggersOf(check), ["push", "pull_request", "workflow_call"]);
  assert.match(check, /on:\n {2}push:\n {2}pull_request:\n/, "of every branch and path");
  for (const step of ["npm ci", "npm run typecheck", "npm run demo:check", "npm run evidence:check", "npm run test:local", "npm run test:postgres"]) assert.ok(check.includes(`run: ${step}\n`), step);
  assert.match(check, /REWIND_BROWSER: required/);
  const publish = workflows.find(({ name }) => name === "guest-postgres.yml")!.text;
  assert.match(publish, /uses: \.\/\.github\/workflows\/check\.yml/);
  assert.match(publish, /\n {2}publish:\n[^]*needs: build\n {4}if: inputs\.publish == 'publish'/);
});

test("the scripts are checked with the code, and the tests on PostgreSQL cannot be left out where they are required", () => {
  assert.deepEqual(JSON.parse(read("tsconfig.json")).include, ["src", "test", "scripts"]);
  assert.match(manifest.scripts["test:postgres"], /^REWIND_POSTGRES=required node --test --test-concurrency=3 "test\/postgres\/\*\.test\.ts"$/);
  // Every test file is in one of the two that the workflow runs.
  const folders = readdirSync(join(ROOT, "test"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "support").map(({ name }) => name).sort();
  assert.deepEqual(folders, ["browser", "integration", "postgres", "unit"]);
  assert.equal(manifest.scripts["test:local"], `node --test --test-concurrency=3 "test/{unit,integration,browser}/*.test.ts"`);
  assert.equal(manifest.scripts.test, `node --test --test-concurrency=3 "test/**/*.test.ts"`);
  // Those are among them. A name that is not there would be an error, and one that is left out would go unnoticed.
  assert.equal(manifest.scripts["test:virtax-critical"], "node --test --test-concurrency=2 test/integration/virtax-critical.test.ts test/integration/cut-off.test.ts");
  for (const file of ["virtax-critical", "cut-off"]) assert.match(read(`test/integration/${file}.test.ts`), /^\/\/ SIMULATED\. /, file);
  assert.match(read("README.md"), /^npm run test:virtax-critical$/m);
});

test("the image that is used unless another is given is the one the guest is built from, by its digest", async () => {
  const pinned = /^FROM (\S+?)(?::[\w.-]+)?@(sha256:[0-9a-f]{64}) AS node$/m.exec(read("guest/postgres/Dockerfile"))!;
  assert.equal(DEFAULT_IMAGE, `${pinned[1]}@${pinned[2]}`);
  // Every command to copy names an image that cannot become another one.
  for (const path of ["README.md", "guides/postgres-guest.md", "guides/prepared-disk-benchmark.md"]) {
    for (const [, image] of read(path).matchAll(/^node src\/cli\.ts .*--image (\S+)/gm)) assert.match(image!, /@sha256:[0-9a-f]{64}$|^<image@digest>$/, path);
  }
});

test("no test keeps anything among real reports: whoever starts the command line has a data directory of its own", () => {
  const files = readdirSync(join(ROOT, "test"), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts")).map((name) => [name, readFileSync(join(ROOT, "test", name), "utf8")] as const);
  const starting = files.filter(([, text]) => text.includes('"src/cli.ts"'));
  assert.ok(starting.length >= 9);
  assert.deepEqual(starting.filter(([, text]) => !text.includes("support/index.ts")).map(([name]) => name), []);
  assert.ok(!process.env["REWIND_DATA"]!.startsWith(ROOT));
  // Those that name the real one read evidence there, and write nothing.
  const naming = files.filter(([name, text]) => name !== "unit/repository.test.ts" && /\.forklab/.test(text));
  assert.deepEqual(naming.flatMap(([name, text]) => (text.match(/.*\.forklab.*/g) ?? []).filter((line) => !/\.forklab\/evidence|\/program\/\.forklab/.test(line)).map((line) => `${name}: ${line.trim()}`)), []);
});

test("no licence is given while nobody has chosen one, and the documents say so", () => {
  assert.equal(manifest.license, "UNLICENSED");
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].license, "UNLICENSED");
  assert.match(read("README.md"), /\*\*No licence has been chosen\.\*\* All rights are reserved/);
  assert.deepEqual(readdirSync(ROOT).filter((name) => /^(licen[cs]e|copying)/i.test(name)), []);
});

test("the documents name every command and only files that are there", () => {
  const documents = ["README.md", "SECURITY.md", ...readdirSync(join(ROOT, "guides")).map((name) => `guides/${name}`)];
  const [help] = /const HELP = `[^]*?`;/.exec(read("src/cli.ts"))!;
  for (const command of ["diagnose", "reproduce", "benchmark", "run", "verify", "view", "publish", "smoke", "leftovers", "recover", "reconcile", "reap", "scan-image", "stored"]) {
    assert.match(help, new RegExp(`node src/cli\\.ts ${command}\\b`), command);
    assert.ok(read("README.md").split("## Architecture")[1]!.split("\n").find((line) => line.startsWith("src/cli.ts"))!.includes(command), command);
  }
  for (const document of documents) {
    const text = read(document);
    const links = [...text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)].map(([, path]) => join(document, "..", path!));
    const named = [...text.matchAll(/^((?:src|fixtures|viewer|guest|candidates)\/[\w./-]*\w\/?)\s/gm)].map(([, path]) => path!);
    assert.deepEqual([...links, ...named].filter((path) => !existsSync(join(ROOT, path))), [], document);
  }
});
