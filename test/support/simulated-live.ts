// SIMULATED. Loaded with `--import` before src/cli.ts, so that a test can take the way a user takes to a cluster and meet
// machines played in this process. Two things are replaced as the command line loads them: the connection, and the word
// that the cluster is a real one. So every report made this way calls itself NOT LIVE and withholds its comparison.
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import { PristineDisk, pristineRunId, type PristineDiskOptions } from "../../src/providers/virtax/pristine-disk.ts";
import { simulatedApplications } from "./simulated-applications.ts";

const { SIMULATED_ROLE: role, SIMULATED_KEEPS_DISK: keeps, SIMULATED_FILES: files } = process.env;
if (role !== "cli") throw new Error("this is for tests of the command line alone");

/** The build that the made-up proof names. */
export const BUILD = "made-up";

export async function openCluster() {
  const { client } = await simulatedApplications({ after: () => {} } as unknown as TestContext, { ...(keeps === undefined ? {} : { keepsDisk: new RegExp(keeps) }), ...(files === undefined ? {} : { files: () => files }) });
  return { client, apiSha256: "", build: BUILD, live: true };
}

class SimulatedPristineDisk extends PristineDisk {
  constructor(options: PristineDiskOptions) {
    super({ ...options, lab: { ...options.lab, cluster: "vendor-fake", retryMs: 1000 } });
  }
}
export { SimulatedPristineDisk as PristineDisk, pristineRunId };

registerHooks({
  resolve: (specifier, context, next) =>
    context.parentURL?.endsWith("/src/cli.ts") && /\/(connection|pristine-disk)\.ts$/.test(specifier) ? { url: import.meta.url, shortCircuit: true } : next(specifier, context),
});
