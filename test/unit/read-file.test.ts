// What is read of files that somebody else may have written, and what is refused before a byte of it is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { httpPostgres } from "../../src/adapters/http-postgres/adapter.ts";
import { parseConfig } from "../../src/adapters/http-postgres/config.ts";
import { MOST_BYTES, parseJson, readContained, readJsonFile, readNamed, textOf } from "../../src/core/read-file.ts";
import { UsageError } from "../../src/core/usage-error.ts";
import { loadCandidate } from "../../src/experiment/candidate.ts";
import { readTrace } from "../../src/incidents/incident.ts";
import { ROOT, temporary } from "../support/index.ts";

const SECRET = "canary-of-a-private-file";
const refused = (why: RegExp) => (error: Error) => error instanceof UsageError && why.test(error.message) && !error.message.includes(SECRET);

/** A directory with a file in it, and a private file beside that directory. */
async function places(t: TestContext) {
  const root = await temporary(t);
  const inside = join(root, "app");
  await mkdir(join(inside, "deep"), { recursive: true });
  await writeFile(join(inside, "deep/file.txt"), "inside");
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private/key.txt"), SECRET);
  return { root, inside, secret: join(root, "private/key.txt") };
}

describe("a file that another file names", () => {
  test("is read when it is in the directory, also when that is reached through a link", async (t) => {
    const { root, inside } = await places(t);
    assert.equal(readContained(inside, "deep/file.txt", 100).toString(), "inside");
    await symlink(inside, join(root, "link"));
    assert.equal(readContained(join(root, "link"), "deep/file.txt", 100).toString(), "inside");
  });

  test("is refused when any part of its path leads elsewhere", async (t) => {
    const { root, inside, secret } = await places(t);
    await symlink(secret, join(inside, "file-link.txt"));
    await symlink(join(root, "private"), join(inside, "directory-link"));
    await symlink("deep/file.txt", join(inside, "harmless-link.txt"));
    for (const [path, why] of [["file-link.txt", /file-link\.txt is a symlink/], ["directory-link/key.txt", /directory-link is a symlink/], ["harmless-link.txt", /is a symlink/], ["../private/key.txt", /unsafe path/], [secret, /unsafe path/], ["deep/../../private/key.txt", /unsafe path/], ["deep", /no regular file/], ["none.txt", /ENOENT/]] as const) {
      assert.throws(() => readContained(inside, path, 100), refused(why), path);
    }
  });
});

describe("how much is read", () => {
  test("a file that is too long is refused by its size, before anything of it is read", async (t) => {
    const path = join(await temporary(t), "long");
    await writeFile(path, "");
    // It takes no room on the disk. Reading it would take 8 GB of memory.
    await truncate(path, 8 * 1024 ** 3);
    const before = process.memoryUsage().rss;
    assert.throws(() => readNamed(path, 1000), refused(/has 8589934592 bytes, and at most 1000 are read/));
    assert.ok(process.memoryUsage().rss - before < 200 * 1024 ** 2);
    await truncate(path, 1000);
    assert.equal(readNamed(path, 1000).length, 1000);
  });

  test("a pipe that nobody writes to, and a device that never ends, are no files", { skip: process.platform === "win32" }, async (t) => {
    const path = join(await temporary(t), "pipe");
    execFileSync("mkfifo", [path]);
    assert.throws(() => readNamed(path, 1000), refused(/no regular file/));
    assert.throws(() => readNamed("/dev/zero", 1000), refused(/no regular file/));
  });
});

describe("JSON that somebody else wrote", () => {
  test("is refused when it is nested so deep that walking it would end this process", () => {
    assert.throws(() => parseJson("[".repeat(100_000) + "]".repeat(100_000), "it"), refused(/nested more than 64 deep|is not JSON/));
    assert.throws(() => parseJson('{"a":'.repeat(70) + "1" + "}".repeat(70), "it"), refused(/nested more than 64 deep/));
    assert.deepEqual(parseJson('{"a":[1,{"b":null}]}', "it"), { a: [1, { b: null }] });
  });
  test("is refused with a key that can change what an object is, however deep", () => {
    assert.throws(() => parseJson('{"a":[{"__proto__":{"admin":true}}]}', "it"), refused(/a key "__proto__"/));
  });
  test("is refused when it is not UTF-8, and no replacement is put in", async (t) => {
    const path = join(await temporary(t), "file.json");
    await writeFile(path, Buffer.from([0x22, 0xff, 0x22]));
    assert.throws(() => readJsonFile(path, 100), refused(/it is not UTF-8/));
    assert.equal(textOf(Buffer.from("Bălă"), "it"), "Bălă");
  });
});

describe("whoever reads such files goes this way", () => {
  const SHOP = join(ROOT, "fixtures/incidents/orders");
  const copy = async (t: TestContext) => {
    const directory = join(await temporary(t), "app");
    await cp(SHOP, directory, { recursive: true });
    return directory;
  };

  for (const file of ["adapter.json", "orders.mjs", "server.mjs", "schema.sql"]) {
    test(`an adapter whose ${file} is a link to a private file`, async (t) => {
      const [directory, { secret }] = [await copy(t), await places(t)];
      await rm(join(directory, file));
      await symlink(secret, join(directory, file));
      assert.throws(() => httpPostgres(directory), refused(/is a symlink/));
    });
  }

  test("an adapter with a file or a configuration that is too long", async (t) => {
    const directory = await copy(t);
    await writeFile(join(directory, "server.mjs"), "/".repeat(MOST_BYTES.application + 1));
    assert.throws(() => httpPostgres(directory), refused(/server\.mjs: it has 122881 bytes, and at most 122880 are read/));
    await writeFile(join(directory, "adapter.json"), " ".repeat(MOST_BYTES.configuration + 1));
    assert.throws(() => httpPostgres(directory), refused(/adapter\.json: it has 262145 bytes/));
  });

  test("an adapter that names more files than anybody needs", async () => {
    const config = parseJson(textOf(readContained(SHOP, "adapter.json", MOST_BYTES.configuration), "it"), "it") as { app: { files: string[] } };
    config.app.files = Array.from({ length: 101 }, (_, index) => `file-${index}.mjs`);
    assert.throws(() => parseConfig(config), refused(/app\.files has to be a list, and of at most 100/));
  });

  test("a trace that is too long, and one that would change what an object is", async (t) => {
    const path = join(await temporary(t), "trace.json");
    await writeFile(path, " ".repeat(MOST_BYTES.trace + 1));
    assert.throws(() => readTrace(path), refused(/at most 1048576 are read/));
    await writeFile(path, '{"schema":"rewind.trace/1","__proto__":{}}');
    assert.throws(() => readTrace(path), refused(/__proto__/));
  });

  test("a candidate whose manifest is a link, or names a directory for a file", async (t) => {
    const [directory, { secret }] = [join(await temporary(t), "one"), await places(t)];
    await mkdir(join(directory, "src"), { recursive: true });
    const manifest = { id: "one", title: "t", hypothesis: "h", provenance: { kind: "fixture", note: "n" }, files: [{ path: "a.mjs", from: "src" }] };
    await writeFile(join(directory, "candidate.json"), JSON.stringify(manifest));
    await assert.rejects(loadCandidate(directory), refused(/no regular file/));
    await rm(join(directory, "candidate.json"));
    await symlink(secret, join(directory, "candidate.json"));
    await assert.rejects(loadCandidate(directory), refused(/is a symlink/));
  });
});
