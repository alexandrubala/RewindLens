// SIMULATED. As simulated-applications.ts, for any adapter: the vendor's fake control plane answers the SDK, and a lab that
// rebuilds its forks plays the insides of the machines. With a `ContainerLab` those insides are the real guest image and a
// real PostgreSQL, which get the very commands a microVM would. No memory is captured by any of it. What a fork is made to
// say of itself, so that it passes for the captured process, is made up here and named in `pretends`.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { connect, VirtaxError } from "virtax";
import { control } from "virtax/testing";
import type { Branch, CapturedPoint, Job } from "../../src/causal/lab.ts";
import type { RebuiltLab } from "../../src/providers/mock/rebuilt-lab.ts";
import { altered, type SimulatedApplications } from "./simulated-applications.ts";

export interface Insides {
  readonly lab: RebuiltLab;
  /** The application in a machine's command, and the job in what `exec` is given. */
  readonly appOf: (command: readonly string[]) => string;
  readonly jobOf: (input: string) => Job;
  readonly pretends: "nothing" | "to be the process" | "to be the process, with its connections and transactions";
}

interface Said {
  readonly instance: string;
  readonly pid: number;
  readonly continuity: unknown;
}

export async function simulatedMachines(t: TestContext, { lab, appOf, jobOf, pretends }: Insides): Promise<Pick<SimulatedApplications, "client">> {
  const branches = new Map<string, { branch: Branch; readonly from: Said | null; last: Said | null }>();
  const points = new Map<string, { inside: CapturedPoint; from: Said }>();

  const fake = await control({
    exec: async ({ machine, command, input }) => {
      assert.deepEqual(command, lab.adapter.ask);
      const inside = branches.get(machine)!;
      const job = jobOf(Buffer.from(input).toString("utf8"));
      const { code, stdout, stderr } = await lab.send(inside.branch, job, 60_000);
      if (code !== 0) return { output: stdout, errors: stderr, code: code ?? 137 };
      const answer = JSON.parse(stdout.slice(stdout.indexOf("{")));
      inside.last = { instance: answer.instance, pid: answer.pid, continuity: answer.after.continuity };
      if (inside.from !== null && pretends !== "nothing") {
        Object.assign(answer, { instance: inside.from.instance, pid: inside.from.pid });
        if (pretends !== "to be the process") {
          answer.before.continuity = inside.from.continuity;
          if (job.events.length === 0) answer.after.continuity = inside.from.continuity;
        }
      }
      return { output: `\nREWIND-REPLAY ${job.nonce} ${JSON.stringify(answer)}\n`, code: 0 };
    },
  });
  const real = await connect({ endpoint: "api.virtax.example", apiKey: "not-a-key" });
  t.after(async () => {
    await real.close();
    await fake.close();
    assert.deepEqual((await lab.cleanup()).left, []);
  });

  const machine = altered(real.machine, {
    create: async (options: { name: string; from: { point?: string }; command?: string[]; args?: string[] }) => {
      const made = await (real.machine.create as (options: unknown) => Promise<{ id: string }>)(options);
      if (options.from.point === undefined) {
        const command = [...options.command!, ...options.args!];
        const app = appOf(command);
        // Not a word of the command is lost on its way through the SDK.
        assert.deepEqual(command, lab.adapter.serve(8080, app));
        branches.set(made.id, { branch: await lab.start(made.id, app), from: null, last: null });
      } else {
        const { inside, from } = points.get(options.from.point)!;
        branches.set(made.id, { branch: await lab.fork(inside, made.id), from, last: null });
      }
      return made;
    },
    capture: async (source: { id: string }, described: object) => {
      const point = await real.machine.capture(source.id as `mch_${string}`, described);
      const { branch, last } = branches.get(source.id)!;
      points.set(point.id, { inside: await lab.capture(branch, point.id), from: last! });
      return point;
    },
    remove: async (gone: { id: string }) => {
      if (fake.state["machines"].get(gone.id)?.wanted !== "PHASE_STOPPED") throw new VirtaxError({ class: "conflict", code: "wrong-phase", phase: "running", message: "the machine cannot do this in the phase it is in" });
      await real.machine.remove(gone.id as `mch_${string}`);
      assert.deepEqual((await lab.release(gone.id)).left, []);
      branches.delete(gone.id);
    },
  });
  return { client: altered(real, { machine }) };
}
