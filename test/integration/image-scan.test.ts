// What is in an image that somebody has as a file. The archives are made here, byte by byte, and so are the canaries in them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { UsageError } from "../../src/core/usage-error.ts";
import { formatScan, scanImage } from "../../src/live/image-scan.ts";
import { ROOT, temporary } from "../support/index.ts";

const TOKEN = ["gh", "p_", "CANARYcanary0123456789CANARYcanary0123456789"].join("");
const WORD = "synthetic-demo-credential";
const KEY = "canary-key-that-must-not-show";
const PRIVATE_KEY = `-----BEGIN ${"PRIVATE"} KEY-----\n${"QUJD".repeat(16)}\n-----END ${"PRIVATE"} KEY-----\n`;

type File = readonly [name: string, content?: string | Buffer, type?: string];
const padded = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
function entry(name: string, content: string | Buffer = "", type = "0"): Buffer {
  const bytes = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("        ", 148);
  header.write(type, 156);
  header.write("ustar\u000000", 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, padded(bytes)]);
}
/** A name of any length, said before the entry as newer archives do. */
function long(name: string, content: string): Buffer {
  const rest = ` path=${name}\n`;
  let length = rest.length + 1;
  while (`${length}${rest}`.length !== length) length = `${length}${rest}`.length;
  return Buffer.concat([entry("pax", `${length}${rest}`, "x"), entry("cut", content)]);
}
const tar = (...entries: (File | Buffer)[]) => Buffer.concat([...entries.map((each) => (Buffer.isBuffer(each) ? each : entry(...each))), Buffer.alloc(1024)]);

interface Made {
  readonly layers?: readonly Buffer[];
  readonly config?: object;
  readonly history?: readonly object[];
  /** What each layer is said to be, where that is not an archive. */
  readonly types?: readonly string[];
  /** Before it is written: a chance to do what a careless or a hostile hand would. */
  readonly change?: (blobs: Map<string, Buffer>, digests: { layers: string[]; config: string; manifest: string }) => void;
}
async function archive(t: TestContext, { layers = [], types = [], config = {}, history = [], change = () => {} }: Made): Promise<string> {
  const blobs = new Map<string, Buffer>();
  const put = (bytes: Buffer) => {
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    blobs.set(digest, bytes);
    return { digest, size: bytes.length };
  };
  const json = (value: object) => put(Buffer.from(JSON.stringify(value)));
  const stored = layers.map((bytes, at) => ({ mediaType: types[at] ?? "application/vnd.oci.image.layer.v1.tar", ...put(bytes) }));
  const set = json({ os: "linux", architecture: "amd64", config, history });
  const manifest = json({ schemaVersion: 2, config: set, layers: stored });
  change(blobs, { layers: stored.map(({ digest }) => digest), config: set.digest, manifest: manifest.digest });
  const path = join(await temporary(t), "image.tar");
  await writeFile(path, tar(["index.json", JSON.stringify({ schemaVersion: 2, manifests: [manifest] })], ...[...blobs].map(([digest, bytes]): File => [`blobs/${digest.replace(":", "/")}`, bytes])));
  return path;
}
const quiet = (text: string) => { for (const secret of [TOKEN, WORD, KEY, "QUJDQUJD"]) assert.ok(!text.includes(secret), "a secret was repeated"); };

test("a clean image has nothing to be read, and is not called free of secrets", async (t) => {
  const scan = await scanImage(await archive(t, { layers: [tar(["app/server.mjs", "export const port = 8080;"], ["etc", "", "5"], ["bin/sh", "bin/busybox", "2"])], config: { Env: ["PATH=/bin", "LANG=C"], Cmd: ["node"] } }));
  assert.deepEqual([scan.findings, scan.unseen, scan.known, scan.variables], [[], [], null, ["LANG", "PATH"]]);
  assert.deepEqual(scan.platforms.map(({ platform, layers }) => [platform, layers.map(({ files }) => files)]), [["linux/amd64", [1]]]);
  const text = formatScan(scan);
  assert.match(text, /Known +no\. It is none of the images[^]*Nothing of the forms that are known here was found\. That is not the same as that there is nothing/);
  assert.match(text, /Whether a cluster compares what a registry sends it with the digest, nobody has shown/);
});

test("every place of an image is looked at, packed in either way, and nothing found is repeated", async (t) => {
  const deep = `opt/${"folder/".repeat(20)}notes.txt`;
  const across = Buffer.concat([Buffer.alloc(4 * 1024 * 1024 - 20, "x"), Buffer.from(` ${TOKEN} `), Buffer.alloc(100, "x")]);
  const files: readonly (readonly [File | Buffer, RegExp])[] = [
    [["app/config.js", `const t = "${TOKEN}"`], /app\/config\.js holds what looks like a token of GitHub/],
    [["root/.npmrc", "registry=x"], /root\/\.npmrc is a file that programs keep secrets in/],
    [["srv/settings.ini", `DB_PASSWORD=${WORD}`], /srv\/settings\.ini has a value under the name DB_PASSWORD/],
    [["etc/tls/server.txt", PRIVATE_KEY], /server\.txt holds what looks like a private key/],
    [["usr/lib/thing.so", Buffer.concat([Buffer.alloc(64), Buffer.from(TOKEN), Buffer.alloc(64)])], /thing\.so holds what looks like a token of GitHub/],
    [["var/big.log", across], /big\.log holds what looks like a token of GitHub/],
    [["var/note", `x ${KEY}`], /var\/note holds what looks like the key of the cluster/],
    [[`tmp/${TOKEN}`, ""], /a file whose name is not shown has what looks like a token of GitHub in its name/],
    [long(deep, TOKEN), /folder\/notes\.txt holds what looks like a token of GitHub/],
  ];
  for (const pack of [(bytes: Buffer) => bytes, gzipSync, zstdCompressSync]) {
    const scan = await scanImage(await archive(t, { layers: [pack(tar(...files.map(([file]) => file)))] }), [KEY]);
    const text = formatScan(scan);
    assert.deepEqual([scan.unseen, scan.findings.length], [[], files.length], text);
    for (const [, reason] of files) assert.match(text, reason);
    quiet(text + JSON.stringify(scan));
  }
});

test("what a layer is called decides nothing: an archive that is called a statement is read as an archive", async (t) => {
  const type = "application/vnd.in-toto+json";
  const scan = await scanImage(await archive(t, { layers: [tar(["root/.npmrc", "x"]), Buffer.from(JSON.stringify({ predicate: { note: TOKEN } }))], types: [type, type] }));
  assert.deepEqual([scan.unseen, scan.findings.map(({ where }) => where)], [[], ["root/.npmrc", `a statement about the image (${type})`]]);
  quiet(formatScan(scan));
});

test("a long file is looked at in pieces, and what lies across two of them is found", async (t) => {
  // The archive is read a MiB at a time, and the file begins behind its header. One of these lies where two looks meet.
  for (let at = 1; at <= 6; at++) {
    const content = Buffer.alloc(7 * 1024 * 1024, "x ");
    content.write(` ${TOKEN} `, at * 1024 * 1024 - 512 - 20);
    const { findings, unseen } = await scanImage(await archive(t, { layers: [tar(["var/big.log", content])] }));
    assert.deepEqual([findings.map(({ what }) => what), unseen], [["holds what looks like a token of GitHub"], []], `across MiB ${at}`);
  }
});

test("the configuration and the history count as much as the files", async (t) => {
  const scan = await scanImage(await archive(t, {
    config: { Env: [`API_TOKEN=${WORD}`], Cmd: ["serve", "--password", WORD], Labels: { password: WORD } }, history: [{ created_by: "RUN true" }, { created_by: `RUN curl https://app:${WORD}@registry.example/x` }],
  }));
  assert.deepEqual(scan.findings.map(({ where }) => where), ["the environment", "the command", "the labels", "step 2 of the history"]);
  quiet(formatScan(scan) + JSON.stringify(scan));
});

test("what a later layer removed or replaced is found, and said to be in the image all the same", async (t) => {
  const secret = `token ${TOKEN}`;
  const first = tar(["app/gone", secret], ["app/replaced", secret], ["old/deep/file", secret], ["swept/file", secret], ["app/stays", secret]);
  const scan = await scanImage(await archive(t, { layers: [first, tar(["app/.wh.gone"], ["app/replaced", "fine"], [".wh.old"], ["swept/.wh..wh..opq"])] }));
  assert.deepEqual(Object.fromEntries(scan.findings.map(({ where, buried }) => [where, buried])), { "app/gone": true, "app/replaced": true, "old/deep/file": true, "swept/file": true, "app/stays": false });
  assert.match(formatScan(scan), /A later layer hides it, and it is in the image all the same/);
});

test("a part that is not what its digest says, is missing, or cannot be read to its end leaves the image unseen, never clean", async (t) => {
  const layer = tar(["app/a", "fine"]);
  const cases: readonly (readonly [string, Made, RegExp])[] = [
    ["a layer with another byte", { layers: [layer], change: (blobs, { layers: [digest] }) => void blobs.set(digest!, tar(["app/a", "Fine"])) }, /layer 1 \(sha256:\w+\) is not what its digest says/],
    ["a layer that is not there", { layers: [layer], change: (blobs, { layers: [digest] }) => void blobs.delete(digest!) }, /layer 1 \(sha256:\w+\) is not in the archive/],
    ["another configuration", { layers: [layer], change: (blobs, { config }) => void blobs.set(config, Buffer.from("{}")) }, /the configuration sha256:\w+ is not what its digest says/],
    ["another manifest", { layers: [layer], change: (blobs, { manifest }) => void blobs.set(manifest, Buffer.from("{}")) }, /is not what its digest says/],
    ["a layer that ends early", { layers: [layer.subarray(0, 700)] }, /could not be read to its end: it ends in the middle of a file/],
    ["a layer without an end", { layers: [layer.subarray(0, 1024)] }, /could not be read to its end: it has no end/],
    ["a packed layer that ends early", { layers: [gzipSync(tar(["app/a", "x".repeat(5000)])).subarray(0, 60)] }, /could not be read to its end/],
    ["something behind the end of a layer", { layers: [Buffer.concat([layer, Buffer.from(TOKEN)])] }, /could not be read to its end: something follows its end/],
    ["an entry of an unknown kind", { layers: [tar(["app/a", TOKEN, "S"])] }, /neither a file, a folder nor a link/],
    ["a layer that is called a statement and is none", { layers: [Buffer.from(`{ ${TOKEN}`)], types: ["application/vnd.in-toto+json"] }, /could not be read to its end: the statement is no JSON/],
    ["a layer that is no archive", { layers: [Buffer.from("x".repeat(2048))] }, /it is no tar archive, or a damaged one/],
  ];
  for (const [what, made, reason] of cases) {
    const scan = await scanImage(await archive(t, made));
    const text = formatScan(scan);
    assert.ok(scan.unseen.length === 1 && reason.test(scan.unseen[0]!), `${what}: ${text}`);
    assert.match(text, /NOT WHOLE +so nothing is said of the image as a whole/);
    assert.doesNotMatch(text, /Nothing of the forms/);
    quiet(text);
  }
});

test("the command says what it found, asks no cluster, and lets no image in", { timeout: 60_000 }, async (t) => {
  const [clean, found, broken] = await Promise.all([
    archive(t, { layers: [tar(["app/a", "fine"])] }), archive(t, { layers: [tar(["app/a", `${TOKEN} ${KEY}`])] }), archive(t, { layers: [Buffer.from("x".repeat(2048))] }),
  ]);
  const directory = await temporary(t);
  const [text, link] = [join(directory, "a.txt"), join(directory, "link.tar")];
  await Promise.all([writeFile(text, "no archive"), symlink(clean, link)]);
  const before = await readFile(found);
  const { VIRTAX_API: _api, ...env } = process.env;
  const cli = (...args: string[]) => new Promise<{ code: unknown; output: string }>((done) => execFile(process.execPath, [join(ROOT, "src/cli.ts"), "scan-image", ...args], { cwd: ROOT, env: { ...env, VIRTAX_API_KEY: KEY, REWIND_DATA: join(directory, "data") } }, (error, stdout, stderr) => done({ code: error?.code ?? 0, output: stdout + stderr })));
  await Promise.all(([
    [[clean], 0, /Nothing of the forms that are known here was found/], [[found], 1, /FOUND +layer 1: app\/a holds what looks like/], [[broken], 3, /NOT WHOLE/],
    [[], 2, /takes one archive/], [[clean, found], 2, /takes one archive/], [[text], 2, /cannot be used/], [[link], 2, /cannot be read \(ELOOP\)/], [[directory], 2, /is no file/], [[join(directory, "none")], 2, /cannot be read \(ENOENT\)/],
  ] as const).map(async ([args, code, reason]) => {
    const ended = await cli(...args);
    assert.equal(ended.code, code, ended.output);
    assert.match(ended.output, reason);
    quiet(ended.output);
  }));
  assert.deepEqual([await readFile(found), (await readdir(directory)).sort()], [before, ["a.txt", "link.tar"]]);
  await assert.rejects(scanImage(text), UsageError);
});
