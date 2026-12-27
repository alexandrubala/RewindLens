// The source machine's own command in the live smoke test. Its state is two variables and nothing else: it imports
// nothing that writes files, so what a fork still knows of them came with the machine's memory.
//
// `instance` is drawn when the process starts. A machine that booted again, and did not carry on, has another one.
//
// Beside the counter, which listens on loopback alone, there is a service that anybody who gets there may ask: it says
// `instance`, takes nothing, and changes nothing. Whether a machine can be reached is tried with it, and with nothing else.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as listenTo } from "node:net";

const instance = randomUUID();
let counter = 0;

createServer((request, response) => {
  const known = request.url === "/" && (request.method === "GET" || request.method === "POST");
  if (known && request.method === "POST") counter += 1;
  response.writeHead(known ? 200 : 404, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ instance, counter, pid: process.pid }));
}).listen(Number(process.argv[1]), "127.0.0.1");

listenTo((socket) => {
  socket.on("error", () => {});
  socket.end(`FORKLAB-INERT ${instance}\n`);
}).listen(Number(process.argv[2]), "0.0.0.0");
