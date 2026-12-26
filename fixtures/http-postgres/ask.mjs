// Runs inside a machine through `exec`. Hands one job to the agent there, over the socket that only the agent's user can
// reach, and prints its answer. It judges nothing, and it is told no expectations. Standard input: { readyMs, job }.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const JOBS = "/var/lib/rewind/control/agent.sock";
const { readyMs, job } = JSON.parse(readFileSync(0, "utf8"));

// `exec` starts this as root, and all it takes is the agent's own user.
if (process.getuid() === 0) {
  process.setgroups([]);
  process.setgid("rewind");
  process.setuid("rewind");
}

const send = () =>
  new Promise((resolve, reject) => {
    const sent = request({ socketPath: JOBS, method: "POST", path: "/", agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("error", reject);
      response.on("end", () => (response.statusCode === 200 ? resolve(text) : reject(new Error(`the service failed: ${text}`))));
    });
    sent.on("error", reject);
    sent.end(JSON.stringify(job));
  });

/** Waits only for the agent to listen. A job that was taken is never sent again: it may have changed something. */
async function sendOnceReady() {
  for (const deadline = performance.now() + readyMs; ; await sleep(20)) {
    try {
      return await send();
    } catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      if (performance.now() > deadline) throw new Error(`the agent did not listen within ${readyMs} ms`);
    }
  }
}

process.stdout.write(`\nREWIND-REPLAY ${job.nonce} ${await sendOnceReady()}\n`);
