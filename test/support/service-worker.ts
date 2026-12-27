// A worker in a process of its own, for tests that end it, stop it or have several. `claim` only takes a job, and says so.
import { MockPlatform } from "../../src/service/platform.ts";
import { Store } from "../../src/service/store.ts";
import { Worker } from "../../src/service/worker.ts";

const [path, what, leaseMs] = process.argv.slice(2) as [string, "claim" | "submit" | "work", string];
const store = new Store(path);
if (what === "claim") {
  const claimed = store.claim(String(process.pid), Number(leaseMs));
  console.log(JSON.stringify(claimed?.job.id ?? null));
} else {
  console.log("ready");
  const done = await new Worker({ store, platform: new MockPlatform(), leaseMs: Number(leaseMs) }).next();
  console.log(JSON.stringify(done));
}
store.close();
