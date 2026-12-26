import { setTimeout as sleep } from "node:timers/promises";
import { failed } from "virtax";

/** Refusals that pass by themselves. As in `VirtaxRun`, which the live smoke test's proof holds a digest of. */
const MOMENTARY = ["wrong-phase", "not-ready", "disk-not-let-go", "disk-in-use"];

/** Asks again for a while when the refusal is one that passes by itself, or while the cluster cannot answer. */
export async function patiently<Result>(retryMs: number, ask: () => Promise<Result>): Promise<Result> {
  const deadline = performance.now() + retryMs;
  for (let pause = 100; ; pause = Math.min(pause * 2, 2000)) {
    try {
      return await ask();
    } catch (error) {
      const passes = failed(error) && (MOMENTARY.includes(error.failure.code) || error.failure.class === "unavailable");
      if (!passes || performance.now() + pause > deadline) throw error;
      await sleep(pause);
    }
  }
}
