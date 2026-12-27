// Runs inside a machine through `exec`. Hands one job to the service there and prints its answer. It judges nothing, and
// it is told no expectations. Standard input: { port, readyMs, job, secret }, and no secret where the service has none.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { port, readyMs, job, secret } = JSON.parse(readFileSync(0, "utf8"));

const text = JSON.stringify(job);
const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) };

const send = () =>
  new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, method: "POST", path: "/", agent: false, headers }, (response) => {
      let answer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (answer += chunk));
      response.on("end", () => (response.statusCode === 200 ? resolve(answer) : reject(new Error(`the service failed: ${answer}`))));
    });
    sent.on("error", reject);
    sent.end(text);
  });

/** Waits only for the service to listen. A job that was taken is never sent again: it may have changed something. */
async function sendOnceReady() {
  for (const deadline = performance.now() + readyMs; ; await sleep(20)) {
    try {
      return await send();
    } catch (error) {
      if (error.code !== "ECONNREFUSED" || performance.now() > deadline) throw error;
    }
  }
}

process.stdout.write(`\nREWIND-REPLAY ${job.nonce} ${await sendOnceReady()}\n`);
