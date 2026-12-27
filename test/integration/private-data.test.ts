// What runs leave on this computer: where it lies, who can read it, and that nothing stays open when it cannot be written.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { dataDirectory, inDirectory, writePrivate } from "../../src/core/private-files.ts";
import { formatStored, storedIn } from "../../src/core/stored.ts";
import { ROOT, temporary } from "../support/index.ts";

const cli = (data: string, ...args: string[]) => {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...rest } = process.env;
  return new Promise<{ code: number; output: string }>((resolve) =>
    execFile(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env: { ...rest, REWIND_DATA: data } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })),
  );
};
/** Every name below `directory`, the links among them as links. `readdir` with `recursive` would go on behind them. */
async function all(directory: string, name = ""): Promise<{ path: string; mode: string }[]> {
  const found = await lstat(join(directory, name));
  const below = found.isDirectory() ? await Promise.all((await readdir(join(directory, name))).map((each) => all(directory, join(name, each)))) : [];
  return [{ path: name, mode: (found.mode & 0o777).toString(8) }, ...below.flat()];
}

test("what every command writes is for its owner alone, whatever this computer's default is", async (t) => {
  const data = join(await temporary(t), "data");
  const before = process.umask(0);
  t.after(() => process.umask(before));
  const [run, reproduced] = await Promise.all([cli(data, "run"), cli(data, "reproduce")]);
  assert.deepEqual([run.code, reproduced.code], [0, 0], run.output + reproduced.output);
  const report = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(reproduced.output)![1]!);
  const [view, published] = await Promise.all([cli(data, "view", report), cli(data, "publish", report)]);
  assert.deepEqual([view.code, published.code], [0, 0], view.output + published.output);

  const found = await all(data);
  for (const name of ["runs", "diagnoses", "views", "published", "report.json", "diagnosis.json", "counterfactuals.md", "events.jsonl", ".html"]) assert.ok(found.some(({ path }) => path.endsWith(name)), name);
  assert.deepEqual(found.filter(({ mode }) => !["700", "600"].includes(mode)), []);
});

test("a file that others could read is closed to them before it is written again, and a link is not followed", async (t) => {
  const directory = await temporary(t);
  const [path, elsewhere, link] = ["draft.json", "elsewhere.txt", "link.json"].map((name) => join(directory, name)) as [string, string, string];
  await Promise.all([writeFile(path, "an older and much longer text"), writeFile(elsewhere, "mine")]);
  await Promise.all([chmod(path, 0o644), symlink(elsewhere, link)]);
  await writePrivate(path, "new");
  assert.deepEqual([await readFile(path, "utf8"), (await stat(path)).mode & 0o777], ["new", 0o600]);
  await assert.rejects(writePrivate(link, "new"), { code: "ELOOP" });
  assert.equal(await readFile(elsewhere, "utf8"), "mine");
});

test("whatever is open is closed once, also when there is no place for the run's files", async (t) => {
  const directory = await temporary(t);
  const file = join(directory, "file");
  await writeFile(file, "no directory");
  for (const [where, work, why] of [
    [join(file, "run"), async () => "never", /ENOTDIR|EEXIST/],
    [join(directory, "run"), async () => Promise.reject(new Error("the work failed")), /the work failed/],
  ] as const) {
    let closed = 0;
    await assert.rejects(inDirectory(where, async () => void closed++, work), why);
    assert.equal(closed, 1);
  }
  // And the command says so, with nothing made.
  const { code, output } = await cli(file, "reproduce");
  assert.equal(code, 3, output);
  assert.match(output, /ENOTDIR|EEXIST/);
  assert.equal(await readFile(file, "utf8"), "no directory");
});

test("the directory is the program's own, unless REWIND_DATA names another", () => {
  assert.equal(dataDirectory({}, "/program"), "/program/.forklab");
  assert.equal(dataDirectory({ REWIND_DATA: "  " }, "/program"), "/program/.forklab");
  assert.equal(dataDirectory({ REWIND_DATA: "/somewhere/else" }, "/program"), "/somewhere/else");
});

test("stored lists what is there, how much, and what others can read, and leaves all of it as it is", async (t) => {
  const [data, away] = [await temporary(t), await temporary(t)];
  await writeFile(join(away, "somebody-elses.txt"), "x".repeat(100_000));
  for (const name of ["diagnoses", "diagnoses/one", "diagnoses/two"]) await mkdir(join(data, name), { mode: 0o700 });
  await writeFile(join(data, "diagnoses/one/diagnosis.json"), "x".repeat(2048), { mode: 0o600 });
  await writeFile(join(data, "diagnoses/two/diagnosis.json"), "x".repeat(1024), { mode: 0o600 });
  await chmod(join(data, "diagnoses/one/diagnosis.json"), 0o644);
  await symlink(away, join(data, "diagnoses/away"));
  const before = await all(data);

  const { code, output } = await cli(data, "stored");
  assert.equal(code, 0, output);
  assert.match(output, /^3\.\d KiB in 3 files/);
  assert.match(output, /diagnoses +3 +3\.\d KiB/);
  assert.match(output, /may read or enter 1 of these/);
  assert.match(output, /Nothing was changed or removed/);
  assert.deepEqual(await all(data), before);
  assert.equal(formatStored(await storedIn(join(data, "nowhere")), "nowhere"), "Nothing is stored in nowhere");
});
