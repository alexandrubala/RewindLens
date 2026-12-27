// The digests that `src/live/approved.ts` would have to have for what is in this repository now. Whoever changes one there has read the
// thing itself again: that is what the digest stands for, and this cannot do it for them.
import { REPLAY_COMMAND } from "../../src/causal/lab.ts";
import { loadCandidates } from "../../src/experiment/candidate.ts";
import { incidentIds, incidentOf } from "../../src/incidents/index.ts";
import { fileOf, liveOf, readerWords, stepOf, wordsOf, type Read } from "../../src/live/approved.ts";
import { SMOKE_CONTENTS } from "../../src/live/smoke.ts";
import { IDLE, NOT_READ, READER } from "../../src/providers/virtax/disk-contents.ts";
import { LOOK_COMMAND } from "../../src/providers/virtax/inside.ts";
import { SHOP_COMMAND } from "../../src/providers/virtax/virtax-provider.ts";
import { checkoutSubject } from "../../src/subjects/checkout.ts";
import { join } from "node:path";
import { ROOT } from "./index.ts";

export const NONCE = "00000000-0000-4000-8000-000000000000";
export const READER_COMMAND = ["node", "-e", READER, "--", NONCE, "/", ...NOT_READ];

export async function due(): Promise<Read> {
  const [counter, probe] = SMOKE_CONTENTS.parts.map(({ words }) => words!);
  const subject = await checkoutSubject();
  const steps = [subject.incident, ...subject.oracle.scenarios];
  const candidates = await loadCandidates(join(ROOT, "candidates"));
  return {
    machines: { "the counter of the smoke test": wordsOf(counter!), "nothing but waiting, for a disk to be read": wordsOf(IDLE), "nothing but waiting, for the shop of `run`": wordsOf(SHOP_COMMAND) },
    commands: {
      "the probe of the smoke test": wordsOf(probe!),
      "the look at the variables in a machine": wordsOf(LOOK_COMMAND),
      "the reader of a disk": wordsOf(readerWords(READER_COMMAND)),
      "a job for suspended tasks": wordsOf(REPLAY_COMMAND),
      "a job for the shop on PostgreSQL": wordsOf(incidentOf("orders").adapter!.ask),
      "a step of the shop of `run`": wordsOf(subject.incident.command),
    },
    incidents: Object.fromEntries(incidentIds.map((id) => [id, liveOf(incidentOf(id))])),
    steps: steps.map((step) => stepOf(JSON.parse(step.input(NONCE)))),
    files: [...subject.files, ...candidates.flatMap(({ files }) => [...files])].map(([path, bytes]) => fileOf(path, bytes)),
  };
}
