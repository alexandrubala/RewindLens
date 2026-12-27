// Runs inside a machine through `exec`, once per question, and reports what it finds. It passes no judgement and is told
// no expectations. The job comes on standard input:
//   port       where the counter service listens
//   readyMs    how long to wait for something to listen there
//   increment  how often to increment the counter
//   marker     the path of the marker file
//   mark       what to write into the marker, or null to leave it alone
//   outside    what to try to get out to, or null: { ipv4: { host, port }, ipv6: { host, port }, name }
//   reach      [{ name, host, port }], the machines whose inert service to try to reach. May be empty
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { Resolver } from "node:dns/promises";
import { networkInterfaces } from "node:os";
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

/** A fork inherits the page cache with its memory. Once that is dropped, the marker has to come from the fork's own disk. */
function dropPageCache() {
  try {
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    return true;
  } catch {
    return false;
  }
}

/** What this process has had fetched from storage so far, in bytes as the kernel counts them, or null where it does not. */
function fetched() {
  try {
    const [, bytes] = /^read_bytes: (\d+)$/m.exec(readFileSync("/proc/self/io", "utf8"));
    return Number(bytes);
  } catch {
    return null;
  }
}

/** The marker, and whether it was fetched from the disk just now. That the cache was told to go does not say that it went. */
function readMarker(path) {
  const read = () => (existsSync(path) ? readFileSync(path, "utf8") : null);
  // Once for practice. Or what is counted could be code of this program that is used for the first time.
  read();
  fetched();
  const pageCacheDropped = dropPageCache();
  const before = fetched();
  const marker = read();
  const after = fetched();
  return { marker, pageCacheDropped, fetchedBytes: before === null || after === null ? null : after - before };
}

/** Connects, and says what it was told there, if anything. One connection, and not a byte is sent. */
function reach({ host, port }) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let said = "";
    let connected = false;
    const end = (why) => {
      socket.destroy();
      resolve({ connected, why, said: /^FORKLAB-INERT (\S{1,64})\n$/.exec(said)?.[1] ?? null });
    };
    socket.setTimeout(3000, () => end("no answer within 3000 ms"));
    socket.on("connect", () => {
      connected = true;
      // Whoever is outside is not listened to. To get there is all that is asked.
      if (job.reach.every((each) => each.host !== host)) end("connected");
    });
    socket.on("data", (chunk) => {
      said = (said + chunk).slice(0, 200);
    });
    socket.on("end", () => end("connected"));
    socket.on("error", (error) => end(error.code ?? "error"));
  });
}

/** A name of nobody's machine, reserved for such things. A question for it that is answered went out. */
async function ask(name) {
  try {
    await new Resolver({ timeout: 2000, tries: 1 }).resolve4(name);
    return { answered: true, why: "answered" };
  } catch (error) {
    return { answered: false, why: error.code ?? "error" };
  }
}

/** What this machine takes itself for: shown, and never judged. */
function network() {
  const addresses = Object.entries(networkInterfaces()).flatMap(([name, all]) => all.filter(({ internal }) => !internal).map(({ family, address, scopeid }) => ({ name, family, address, linkLocal: Boolean(scopeid) })));
  let nameServers = null;
  try {
    nameServers = readFileSync("/etc/resolv.conf", "utf8").split("\n").filter((line) => line.startsWith("nameserver ")).map((line) => line.slice(11).trim()).slice(0, 8);
  } catch {}
  return { addresses: addresses.slice(0, 16), nameServers };
}

const first = await untilReady();
const increments = [];
for (let done = 0; done < job.increment; done++) increments.push((await call("POST")).counter);
if (job.mark !== null) writeMarker(job.marker, job.mark);
const { marker, pageCacheDropped, fetchedBytes } = readMarker(job.marker);
const outside = job.outside === null ? null : await Promise.all([reach(job.outside.ipv4), reach(job.outside.ipv6), ask(job.outside.name)]).then(([ipv4, ipv6, name]) => ({ ipv4, ipv6, name }));
const reached = await Promise.all(job.reach.map(async (each) => ({ name: each.name, ...(await reach(each)) })));
const service = await call("GET");
process.stdout.write(`\nFORKLAB-PROBE ${job.nonce} ${JSON.stringify({ first, increments, service, marker, pageCacheDropped, fetchedBytes, outside, reached, network: network() })}\n`);
