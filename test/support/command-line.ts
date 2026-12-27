// The command line as people type it, against the vendor's in-memory control plane in the process of the test, which outlives it as a
// cluster would.
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { anotherPort } from "./another-port.ts";
import { faultyCluster } from "./faulty-cluster.ts";
import { ROOT, temporary } from "../support/index.ts";

export const KEY = "canary-key-that-must-not-show";

export async function commandLine(t: TestContext) {
  // Another build than the vendor's fake gives, since the command line takes that one for no cluster, and rightly so.
  const cluster = await faultyCluster(t, { handlers: { "Cluster.Version": () => ({ build: "made-up-for-a-test" }) } });
  const data = await temporary(t);
  const start = (...args: string[]): { child: ChildProcess; ended: Promise<{ code: number | null; output: string }>; said: (what: RegExp) => Promise<void> } => {
    const child = spawn(process.execPath, ["--import", anotherPort(cluster.fake.server.port), join(ROOT, "src/cli.ts"), ...args], {
      cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, VIRTAX_API: "127.0.0.1", VIRTAX_PLAINTEXT: "loopback", VIRTAX_API_KEY: KEY, REWIND_DATA: data },
    });
    t.after(() => child.kill("SIGKILL"));
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
    const said = async (what: RegExp) => {
      for (const until = Date.now() + 20_000; !what.test(output); await new Promise((later) => setTimeout(later, 20))) if (Date.now() > until || child.exitCode !== null) throw new Error(`it never said ${what}: ${output}`);
    };
    return { child, said, ended: new Promise((resolve) => child.on("close", (code) => resolve({ code, output }))) };
  };
  return { ...cluster, data, start, cli: async (...args: string[]) => await start(...args).ended };
}
