// What may get into a machine of a cluster: what was read here, to the letter, and nothing else. The canaries are made up. None has a
// form that a search could know it by, which is the point: only a list of what may keeps them out.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { adapterOf } from "../../src/causal/adapter.ts";
import { diagnose } from "../../src/causal/diagnosis.ts";
import type { Job, Lab } from "../../src/causal/lab.ts";
import { sha256 } from "../../src/core/canonical.ts";
import { personalIn } from "../../src/core/personal.ts";
import { secretsIn } from "../../src/core/secrets.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { patched, readTrace, tracePath } from "../../src/incidents/incident.ts";
import { approval, assertRead, liveOf, READ } from "../../src/live/approved.ts";
import { contentsOf } from "../../src/live/contents.ts";
import { DEFAULT_IMAGE, GUEST_IMAGE } from "../../src/live/images.ts";
import { SMOKE_CONTENTS } from "../../src/live/smoke.ts";
import { MockLab } from "../../src/providers/mock/mock-lab.ts";
import { IDLE } from "../../src/providers/virtax/disk-contents.ts";
import { LOOK_COMMAND, questionFor } from "../../src/providers/virtax/inside.ts";
import { SHOP_COMMAND, VirtaxProvider } from "../../src/providers/virtax/virtax-provider.ts";
import { VirtaxRun } from "../../src/providers/virtax/virtax-run.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";
import { due, NONCE, READER_COMMAND } from "../support/due.ts";
import { faultyCluster } from "../support/faulty-cluster.ts";
import { ROOT } from "../support/index.ts";
import { inventory } from "../support/simulated-cluster.ts";

const OPAQUE = "vermilion otter 7 lantern";
const PERSON = "Ilinca Exemplu, Strada Inventata 12, Orasul Mic";
const bytes = (text: string) => new TextEncoder().encode(text);
const job = (id: string, change: object = {}): Job => ({ nonce: NONCE, seed: 1, events: readTrace(tracePath(id)).events, patch: null, onInapplicable: "stop", ...change });
const askOf = (id: string, asked: Job) => [adapterOf(incidentOf(id)).ask, adapterOf(incidentOf(id)).question(8080, asked)] as const;
/** Refused, and without a word of what it was. */
const safely = (error: Error) => /not, to the letter, something that was read here|sets variables that the images known here do not have/.test(error.message) && ![OPAQUE, PERSON].some((canary) => error.message.includes(canary));

test("the canaries are nothing that a search finds", () => {
  for (const text of [OPAQUE, PERSON]) assert.deepEqual([secretsIn(text), personalIn(text)], [[], null]);
});

test("each digest is that of what is here now. One that is due means: read the thing again, and only then write it down", async () => {
  assert.deepEqual(READ, await due());
});

describe("all that this program does goes through", { concurrency: 3 }, () => {
  /** A lab on this computer that asks for each thing as a cluster's would. */
  const asking = (lab: Lab, seen: string[]): Lab => new Proxy(lab, {
    get(target, name) {
      const adapter = target.adapter!;
      if (name === "start") return async (branch: string, app: string) => (approval.machine(adapter.serve(8080, app)), seen.push("start"), await target.start(branch, app));
      if (name === "send") return async (branch: never, asked: Job, ms: number) => (approval.command(adapter.ask, adapter.question(8080, asked)), seen.push(asked.patch === null ? "job" : "repair"), await target.send(branch, asked, ms));
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  for (const id of incidentIds.filter((id) => adapterOf(incidentOf(id)).needs.length === 0)) {
    test(`a whole diagnosis of ${id}, with its search, its rehearsals and its repairs`, { timeout: 60_000 }, async () => {
      const seen: string[] = [];
      const { body } = await diagnose({ lab: asking(new MockLab(), seen), incident: incidentOf(id), trace: readTrace(tracePath(id)), emit: () => {}, concurrency: 4, maxRuns: 400, maxMs: 50_000, execTimeoutMs: 20_000, exact: false } as unknown as Parameters<typeof diagnose>[0]);
      assert.deepEqual([body.outcome, ["start", "job", "repair"].every((kind) => seen.includes(kind))], ["diagnosed", true]);
    });
  }

  test("a benchmark whose warm-up has another length", { timeout: 60_000 }, async () => {
    const seen: string[] = [];
    const source = { info: new MockLab().info, forks: "rebuilt" as const, open: () => asking(new MockLab(), seen) };
    const { body } = await benchmark({ source, incident: incidentOf("payouts"), trace: readTrace(tracePath("payouts")), emit: () => {}, pairs: 1, parallel: 2, workloads: [0, 7], maxMs: 50_000, execTimeoutMs: 20_000 } as unknown as Parameters<typeof benchmark>[0]);
    assert.ok(body.outcome === "measured" && seen.length > 10);
  });

  test("the shop on PostgreSQL, every step of `run`, its files and candidates, the disk's reader and the look inside", async () => {
    const { warmUp, ordinary, cleanRoom, app, interventions } = incidentOf("orders");
    approval.machine(adapterOf(incidentOf("orders")).serve(8080, app));
    for (const events of [job("orders").events, warmUp, ordinary.events, cleanRoom.events, []]) for (const patch of [null, ...interventions.map((each) => patched(app, each))]) approval.command(...askOf("orders", job("orders", { events, patch, onInapplicable: "skip" })));
    const subject = await checkoutSubject();
    for (const { command, input } of [subject.incident, ...subject.oracle.scenarios]) approval.command(command, input(NONCE));
    for (const files of [subject.files, ...(await loadCandidates(join(ROOT, "candidates"))).map((each) => each.files)]) for (const [path, content] of files) approval.file(path, content);
    for (const command of [IDLE, SHOP_COMMAND]) approval.machine(command);
    approval.command(READER_COMMAND, "");
    approval.command(LOOK_COMMAND, JSON.stringify(questionFor({ command: ["node"], env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", NODE_VERSION: "22.24.0", YARN_VERSION: "1.22.22", LANG: "en_US.utf8" } } as never)));
    for (const image of [DEFAULT_IMAGE, GUEST_IMAGE]) approval.image(image);
    approval.defaults(DEFAULT_IMAGE, { env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", NODE_VERSION: "22.24.0", YARN_VERSION: "1.22.22" } });
    approval.defaults(GUEST_IMAGE, { env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "en_US.utf8" } });
    assertRead(SMOKE_CONTENTS.parts);
    for (const id of incidentIds) assertRead(contentsOf(incidentOf(id), readTrace(tracePath(id))).parts);
  });
});

for (const canary of [OPAQUE, PERSON]) {
  test(`what no search finds gets in nowhere: ${canary === OPAQUE ? "a word without a form" : "a name and an address"}`, async () => {
    const [first, ...rest] = job("checkout").events;
    const { app, interventions } = incidentOf("checkout");
    const repair = patched(app, interventions[0]!);
    const probe = { nonce: NONCE, port: 8080, readyMs: 20_000, increment: 0, marker: "/forklab/marker.txt", mark: null, outside: null, reach: [] };
    const [, counted] = SMOKE_CONTENTS.parts;
    const look = questionFor({ command: ["node"], env: { PATH: "/bin" } } as never);
    const step = JSON.parse((await checkoutSubject()).incident.input(NONCE));
    const drive = ["node", "harness/drive.mjs"];
    approval.command(counted!.words!, JSON.stringify(probe));
    for (const [what, get] of Object.entries({
      "the application": () => approval.machine(adapterOf(incidentOf("checkout")).serve(8080, `${app}\n// ${canary}`)),
      "a word more in a command": () => approval.machine([...SHOP_COMMAND, canary]),
      "a command of its own": () => approval.command(["echo", canary], ""),
      "an event's argument": () => approval.command(...askOf("checkout", job("checkout", { events: [{ ...first!, args: { ...first!.args, note: canary } }, ...rest] }))),
      "an event's name": () => approval.command(...askOf("checkout", job("checkout", { events: [{ ...first!, id: canary }] }))),
      "the length of a warm-up": () => approval.command(...askOf("payouts", job("payouts", { events: [{ ...incidentOf("payouts").warmUp[0]!, args: { entries: canary } }] }))),
      "a repair": () => approval.command(...askOf("checkout", job("checkout", { patch: `${repair}\n// ${canary}` }))),
      "the seed": () => approval.command(...askOf("checkout", job("checkout", { seed: canary }))),
      "the nonce": () => approval.command(...askOf("checkout", job("checkout", { nonce: canary }))),
      "a field that nobody knows, in a job": () => approval.command(...askOf("checkout", job("checkout", { note: canary }))),
      "a field that nobody knows, beside it": () => approval.command(adapterOf(incidentOf("checkout")).ask, JSON.stringify({ port: 8080, readyMs: 1, job: job("checkout"), secret: canary })),
      "a name that is there twice, of which a reader sees the last": () => approval.command(adapterOf(incidentOf("checkout")).ask, askOf("checkout", job("checkout"))[1].replace("{", `{"port":${JSON.stringify(canary)},`)),
      "what stands around the input": () => approval.command(adapterOf(incidentOf("checkout")).ask, askOf("checkout", job("checkout"))[1].replace(NONCE, [...NONCE].map((each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""))),
      "whose mark the probe writes": () => approval.command(counted!.words!, JSON.stringify({ ...probe, mark: `written by the source of ${canary.replaceAll(/[^\w]/g, "-").repeat(2)}\n` })),
      "input that is no JSON": () => approval.command(adapterOf(incidentOf("checkout")).ask, canary),
      "what the probe writes": () => approval.command(counted!.words!, JSON.stringify({ ...probe, mark: canary })),
      "where the probe goes": () => approval.command(counted!.words!, JSON.stringify({ ...probe, reach: [{ name: "itself", host: canary, port: 1 }] })),
      "what the look is told": () => approval.command(LOOK_COMMAND, JSON.stringify({ ...look, env: { PATH: canary } })),
      "a customer of the shop": () => approval.command(drive, JSON.stringify({ ...step, requests: [{ ...step.requests[0], customer: canary }] })),
      "input for what reads none": () => approval.command(READER_COMMAND, JSON.stringify({ canary })),
      "the reader's number": () => approval.command(READER_COMMAND.with(4, canary), ""),
      "a file": () => approval.file("state/shop.json", bytes(JSON.stringify({ customer: canary }))),
      "a file's name": () => approval.file(`app/${canary}`, bytes("")),
      "a variable of the image": () => approval.defaults(DEFAULT_IMAGE, { env: { PATH: "/bin", NOTE: canary } }),
      "a known variable of the image": () => approval.defaults(DEFAULT_IMAGE, { env: { PATH: `/bin:/${canary}` } }),
      "a part of what is to be sent": () => assertRead([{ what: "the trace", text: canary, events: [{ ...first!, args: { note: canary } }] }]),
      "a part that says nothing of itself": () => assertRead([{ what: "the settings", text: canary }]),
    })) assert.throws(get, safely, what);
  });
}

test("what was read for one incident does not go with another, and a known file not under another name", () => {
  const { app, interventions } = incidentOf("inventory");
  assert.throws(() => approval.command(...askOf("checkout", job("checkout", { patch: patched(app, interventions[0]!) }))), safely);
  assert.throws(() => approval.command(...askOf("checkout", job("checkout", { events: [...job("checkout").events, ...job("inventory").events] }))), safely);
  // The question of one kind of application, asked of another.
  assert.throws(() => approval.command(...askOf("orders", job("checkout"))), safely);
  assert.throws(() => approval.file("app/other.mjs", bytes(app)), safely);
  assert.throws(() => approval.image(DEFAULT_IMAGE.replace("public.ecr.aws", "registry.example")), /none of the images that are known here/);
  // A fixture that somebody has put real data into is unknown by that alone.
  assert.notEqual(liveOf({ ...incidentOf("checkout"), app: `${incidentOf("checkout").app} ` }), READ.incidents["checkout"]);
  assert.notEqual(liveOf({ ...incidentOf("checkout"), warmUp: incidentOf("checkout").warmUp.slice(1) }), READ.incidents["checkout"]);
  assert.equal(sha256("").length, 64);
});

test("the code that talks to a cluster asks for each thing before it does, whoever calls it", { timeout: 60_000 }, async (t) => {
  const { client, calls } = await faultyCluster(t);
  const run = new VirtaxRun({ client, cluster: "vendor-fake", approval, runId: "run-1", waitMs: 5000 });
  const provider = new VirtaxProvider({ client, cluster: "vendor-fake", approval, runId: "run-2", waitMs: 5000, image: DEFAULT_IMAGE });
  await assert.rejects(run.boot("source", DEFAULT_IMAGE, ["node", "-e", `"${OPAQUE}"`]), safely);
  await assert.rejects(run.boot("source", "registry.example/app", SHOP_COMMAND), /none of the images that are known here/);
  await assert.rejects(run.imageDisk("pristine", "registry.example/app"), /none of the images that are known here/);
  await assert.rejects(provider.provision("source", new Map([["app/note.txt", bytes(PERSON)]])), safely);
  assert.deepEqual([calls.arrived.filter((name) => /Create|FromImage|Write/.test(name)), await inventory(client)], [[], []]);
  const machine = await run.boot("source", DEFAULT_IMAGE, SHOP_COMMAND);
  const before = calls.arrived.length;
  await assert.rejects(run.exec(machine, ["cat"], { input: PERSON, timeoutMs: 1000 }), safely);
  await assert.rejects(run.exec(machine, askOf("checkout", job("checkout"))[0], { input: JSON.stringify({ note: OPAQUE }), timeoutMs: 1000 }), safely);
  assert.equal(calls.arrived.length, before);
  assert.deepEqual([(await run.cleanup()).left, (await provider.cleanup()).left, await inventory(client)], [[], [], []]);
});

describe("a point, once more before a machine is started from it", () => {
  for (const [what, change, why] of [
    ["has the labels of another run", (point: any) => void (point.labels = { ...point.labels, "forklab-run": "another" }), /is not any more what this run captured/],
    ["has lost the mark of this one", (point: any) => void (point.labels = {}), /is not any more what this run captured/],
    ["is of another machine", (point: any) => void (point.of = "mch_another"), /is not any more what this run captured/],
    ["has another disk", (point: any) => void (point.disks = { boot: "dsk_another" }), /is not any more what this run captured/],
    ["is not changed, for comparison", () => {}, null],
  ] as const) {
    test(`it ${what}`, { timeout: 30_000 }, async (t) => {
      const { client, calls } = await faultyCluster(t);
      const run = new VirtaxRun({ client, cluster: "vendor-fake", approval, runId: "run-1", waitMs: 5000 });
      const point = await run.capture(await run.boot("source", DEFAULT_IMAGE, SHOP_COMMAND), "point");
      // Another answer to the same question: whoever has the key can do that to a point.
      const { get } = client.point;
      client.point.get = async (which) => {
        const now = structuredClone(await get.call(client.point, which));
        change(now);
        return now;
      };
      const made = calls.arrived.filter((name) => name === "Machine.Create").length;
      if (why === null) await run.fork(point, "fork");
      else await assert.rejects(run.fork(point, "fork"), why);
      assert.equal(calls.arrived.filter((name) => name === "Machine.Create").length - made, why === null ? 1 : 0);
      client.point.get = get;
      assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
    });
  }

  test("it was removed meanwhile", { timeout: 30_000 }, async (t) => {
    const { client } = await faultyCluster(t);
    const run = new VirtaxRun({ client, cluster: "vendor-fake", runId: "run-1", waitMs: 5000 });
    const point = await run.capture(await run.boot("source", DEFAULT_IMAGE, SHOP_COMMAND), "point");
    await client.point.remove(point);
    await assert.rejects(run.fork(point, "fork"));
    assert.deepEqual([(await run.cleanup()).left, await inventory(client)], [[], []]);
  });
});
