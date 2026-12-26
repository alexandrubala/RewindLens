// Runs inside a machine through `exec`, once per question, and reports what it finds. It passes no judgement and is told
// no expectations. The job comes on standard input:
//   port       where the counter service listens
//   readyMs    how long to wait for something to listen there
//   increment  how often to increment the counter
//   marker     the path of the marker file
//   mark       what to write into the marker, or null to leave it alone
//   outbound   { host, port } outside to try to reach, or null
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const job = JSON.parse(readFileSync(0, "utf8"));

const call = (method) =>
  new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port: job.port, method, path: "/", agent: false, timeout: 5000 }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => (response.statusCode === 200 ? resolve(JSON.parse(text)) : reject(new Error(`HTTP ${response.statusCode}`))));
    });
    sent.on("timeout", () => sent.destroy(new Error("the counter service did not answer")));
    sent.on("error", reject);
    sent.end();
  });

/** Waits only for the service to listen. Any other failure is a finding. */
async function untilReady() {
  for (const deadline = performance.now() + job.readyMs; ; await sleep(50)) {
    try {
      return await call("GET");
    } catch (error) {
      if (error.code !== "ECONNREFUSED" || performance.now() > deadline) throw error;
    }
  }
}

/** Written through to the disk, the directory's entry included, before the machine is captured. */
function writeMarker(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const file = openSync(path, "w");
  writeSync(file, text);
  fsyncSync(file);
  closeSync(file);
  const directory = openSync(dirname(path), "r");
  fsyncSync(directory);
  closeSync(directory);
}

/** A fork inherits the page cache with its memory. Without it, the marker has to come from the fork's own disk. */
function dropPageCache() {
  try {
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    return true;
  } catch {
    return false;
  }
}

function reach({ host, port }) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const end = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(3000, () => end({ connected: false, why: "no answer within 3000 ms" }));
    socket.on("connect", () => end({ connected: true, why: "connected" }));
    socket.on("error", (error) => end({ connected: false, why: error.code ?? "error" }));
  });
}

const first = await untilReady();
const increments = [];
for (let done = 0; done < job.increment; done++) increments.push((await call("POST")).counter);
if (job.mark !== null) writeMarker(job.marker, job.mark);
const pageCacheDropped = dropPageCache();
const marker = existsSync(job.marker) ? readFileSync(job.marker, "utf8") : null;
const outbound = job.outbound === null ? null : await reach(job.outbound);
const service = await call("GET");
process.stdout.write(`\nFORKLAB-PROBE ${job.nonce} ${JSON.stringify({ first, increments, service, marker, pageCacheDropped, outbound })}\n`);
