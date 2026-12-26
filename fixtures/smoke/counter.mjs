// The source machine's own command in the live smoke test. Its state is two variables and nothing else: it imports
// nothing that writes files, so what a fork still knows of them came with the machine's memory.
//
// `instance` is drawn when the process starts. A machine that booted again, and did not carry on, has another one.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const instance = randomUUID();
let counter = 0;

createServer((request, response) => {
  const known = request.url === "/" && (request.method === "GET" || request.method === "POST");
  if (known && request.method === "POST") counter += 1;
  response.writeHead(known ? 200 : 404, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ instance, counter, pid: process.pid }));
}).listen(Number(process.argv[1]), "127.0.0.1");
