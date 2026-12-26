// The `view` command: what it writes, and what it refuses.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT, temporary } from "../support/index.ts";
import { diagnosisOf, openPage, scriptOf } from "../support/page.ts";

const view = (...args: string[]) =>
  new Promise<{ code: number; output: string }>((resolve) =>
    execFile(process.execPath, [join(ROOT, "src/cli.ts"), "view", ...args], { cwd: ROOT }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })),
  );

test("view writes one page that shows the report, and refuses anything else", async (t) => {
  const directory = await temporary(t);
  const run = join(directory, "run");
  await mkdir(run);
  const report = await diagnosisOf("inventory");
  const source = JSON.stringify(report);
  await writeFile(join(run, "diagnosis.json"), source);
  const changed = join(directory, "changed.json");
  await writeFile(changed, JSON.stringify({ ...report, run: { ...report.run, node: "another" } }));

  const [whole, odd] = await Promise.all([view(run), view(changed)]);
  const pages = [whole, odd].map(({ output }) => join(ROOT, /Page +(\S+\.html)/.exec(output)![1]!));
  t.after(() => Promise.all(pages.map((path) => rm(path, { force: true }))));
  const [first, second] = await Promise.all(pages.map((path) => readFile(path, "utf8")));
  assert.deepEqual([whole.code, odd.code], [0, 0]);
  assert.doesNotMatch(whole.output, /CHANGED/);
  assert.match(odd.output, /CHANGED .*changed\.json does not match its digests/);
  assert.deepEqual(JSON.parse(scriptOf("embedded", first)), [{ name: "diagnosis.json", source }]);
  assert.match(openPage({ embedded: scriptOf("embedded", first) }).text(), /^MOCK.*matches both digests/);
  assert.match(openPage({ embedded: scriptOf("embedded", second) }).text(), /Changed file: this diagnosis does not match its digests/);

  const refusals = await Promise.all(([
    [[], /takes a diagnosis, a benchmark, or one of each/],
    [[run, run, run], /takes a diagnosis, a benchmark, or one of each/],
    [[run, changed], /not two of a kind/],
    [["package.json"], /is neither a diagnosis nor a benchmark/],
    [["README.md"], /README\.md/],
    [["/nowhere.json"], /there is no \/nowhere\.json/],
  ] as [string[], RegExp][]).map(async ([args, reason]) => ({ args, reason, ...(await view(...args)) })));
  for (const { args, reason, code, output } of refusals) {
    assert.equal(code, 2, `${args.join(" ")}: ${output}`);
    assert.match(output, reason);
    assert.doesNotMatch(output, /Page /);
  }
});
