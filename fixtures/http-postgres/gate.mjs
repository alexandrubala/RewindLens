// Given to every application as `rewind-gate.mjs`. An application that is not written for Node does the same with any HTTP
// client: one POST, whose answer it waits for without a time limit.
import { request } from "node:http";

/**
 * Stops here until RewindLens lets this operation go on. Without REWIND_GATE in the environment, as in production, it does
 * nothing at all. `operation` is the request's own `rewind-operation` header, and `seen` is what it has read so far.
 */
export async function gate(name, operation, seen = null) {
  const address = process.env.REWIND_GATE;
  if (!address) return;
  await new Promise((resolve, reject) => {
    const asked = request(address, { method: "POST", agent: false, headers: { "content-type": "application/json", "rewind-operation": operation ?? "" } }, (response) => {
      response.resume();
      response.on("end", () => (response.statusCode === 200 ? resolve() : reject(new Error(`the gate ${name} was refused with ${response.statusCode}`))));
    });
    asked.on("error", reject);
    asked.end(JSON.stringify({ gate: name, seen }));
  });
}
