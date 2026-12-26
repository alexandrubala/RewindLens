// TEST ONLY. Hands one job to guest.mjs. Its first line of input is the port, and the second the job.
import { connect } from "node:net";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const [port, job] = input.split("\n");
let answer = "";
for await (const chunk of connect({ host: "127.0.0.1", port: Number(port) }).setEncoding("utf8").on("connect", function () { this.write(`${job}\n`); })) answer += chunk;
if (answer.startsWith("!") || answer === "") {
  console.error(answer.slice(1) || "no answer");
  process.exit(1);
}
console.log(`REWIND-REPLAY ${JSON.parse(job).nonce} ${answer}`);
