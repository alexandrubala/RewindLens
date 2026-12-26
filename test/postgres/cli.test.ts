// The PostgreSQL incident through the command line, as somebody would use it: reproduce, diagnose, verify, publish, and
// what is left when it is stopped half way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test, type TestContext } from "node:test";
import { docker, withoutPostgres } from "../support/containers.ts";
import { ROOT, temporary } from "../support/index.ts";

function start(args: string[], onOutput: (output: string, kill: (signal: NodeJS.Signals) => void) => void = () => {}) {
  const { VIRTAX_API: _api, VIRTAX_API_KEY: _key, ...env } = process.env;
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk;
    onOutput(output, (signal) => child.kill(signal));
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => child.on("error", reject).on("close", (code) => resolve({ code, output })));
}

async function shorterTrace(t: TestContext, ...ids: string[]): Promise<string> {
  const trace = JSON.parse(await readFile(join(ROOT, "fixtures/incidents/orders/trace.json"), "utf8"));
  const path = join(await temporary(t), "trace.json");
  await writeFile(path, JSON.stringify({ ...trace, events: trace.events.filter(({ id }: { id: string }) => ids.includes(id)) }));
  return path;
}

const containersOf = (runId: string) => docker("ps", "--all", "--format", "{{.Names}}", "--filter", `label=rewindlens-run=${runId}`).split("\n").filter(Boolean);
const runOf = (output: string) => /rewindlens-run=(\S+)/.exec(output)![1]!;

describe("the PostgreSQL incident on the command line", { concurrency: 3, skip: withoutPostgres }, () => {
  test("reproduce, and a public copy that names no process and no connection", async () => {
    const { code, output } = await start(["reproduce", "--incident", "orders", "--provider", "container"]);
    assert.equal(code, 0, output);
    assert.match(output, /LOCAL CONTAINERS.*no Virtax and no memory capture/);
    assert.match(output, /Alone +clean, clean\nFull trace +reproduces, reproduces\n/);
    assert.match(output, /REPRODUCED, not live/);
    assert.deepEqual(containersOf(runOf(output)), []);

    const path = join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!);
    const report = JSON.parse(await readFile(path, "utf8"));
    assert.match(report.run.image.digest, /^sha256:[0-9a-f]{64}$/);
    const published = await start(["publish", path]);
    assert.equal(published.code, 0, published.output);
    const text = await readFile(join(ROOT, /Public copy +(\S+\.json)/.exec(published.output)![1]!), "utf8");
    const { sourceContinuity, sourceInstance } = report.evidence;
    for (const name of ["postgres.started", "postgres.system", "shop-1.connected", "shop-1.transaction-began"]) assert.ok(sourceContinuity[name].length > 8 && !text.includes(sourceContinuity[name]), name);
    assert.ok(!text.includes(sourceInstance) && !text.includes(runOf(output) + "-"));
  });

  test("diagnose, and verify comes to the same conclusions on new databases", async (t) => {
    const { code, output } = await start(["diagnose", "--provider", "container", "--trace", await shorterTrace(t, "p06", "p08", "p10", "p11"), "--parallel", "3"]);
    assert.equal(code, 0, output);
    assert.match(output, /Witness +3 events/);
    const verified = await start(["verify", join(ROOT, /Report +(\S+diagnosis\.json)/.exec(output)![1]!), "--parallel", "3"]);
    assert.equal(verified.code, 0, verified.output);
    assert.match(verified.output, /Reproduced a new run gives the same digest/);
    assert.deepEqual([containersOf(runOf(output)), containersOf(runOf(verified.output))], [[], []]);
  });

  test("without the event that writes the stale number there is no failure, and that is another exit code", async (t) => {
    const { code, output } = await start(["reproduce", "--provider", "container", "--trace", await shorterTrace(t, "p06", "p08", "p10")]);
    assert.equal(code, 1, output);
    assert.match(output, /NOT REPRODUCED/);
  });

  test("an image that is not here is refused, with what to do", async () => {
    const { code, output } = await start(["reproduce", "--incident", "orders", "--provider", "container", "--image", "rewindlens-no-such-image:none"]);
    assert.equal(code, 2, output);
    assert.match(output, /there is no image rewindlens-no-such-image:none on this computer\. Build it first: npm run guest:build/);
  });

  for (const [signal, how] of [["SIGINT", "removes what it made, and says that nothing was found"], ["SIGHUP", "does the same as Ctrl-C"], ["SIGKILL", "can clean up nothing, and the containers end by themselves"]] as const) {
    test(`${signal} in the middle of it: the command ${how}`, async () => {
      let killed = false;
      const { code, output } = await start(["diagnose", "--incident", "orders", "--provider", "container", "--parallel", "2", "--json"], (output, kill) => {
        if (killed || !output.includes('"type":"replay.finished"') && !/replay/.test(output)) return;
        killed = true;
        kill(signal);
      });
      assert.ok(killed, output);
      if (signal !== "SIGKILL") {
        assert.equal(code, 3, output);
        assert.match(output, /INCONCLUSIVE/);
        assert.deepEqual(containersOf(runOf(output)), []);
        return;
      }
      assert.equal(code, null);
      for (let tries = 0; containersOf(runOf(output)).length > 0 && tries < 40; tries++) await sleep(500);
      assert.deepEqual(containersOf(runOf(output)), []);
    });
  }
});
