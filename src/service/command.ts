import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Given } from "../core/options.ts";
import { oneLine } from "../core/visible.ts";
import { UsageError } from "../core/usage-error.ts";
import { writeNew } from "../core/write-all.ts";
import { Broker } from "./broker.ts";
import { ONE_TENANT } from "./limits.ts";
import { MockPlatform, NOT_VOUCHED_FOR } from "./platform.ts";
import { Store, type Usage } from "./store.ts";
import { Worker } from "./worker.ts";

const HOUR = 3_600_000;
/** One processor for one second. */
const CREDIT = 1000;

const USE = `service takes one of these:
  for the operator    tenant <name> --credits <n>    token <name> --out <file>    revoke <token's id>    work    status
                      shut-out <name>                resolve <job> --not-made "<how you know>"
  with --token <file> submit --incident <name>       jobs    show <job>           cancel <job>           retry <job>`;

/**
 * The service from a terminal: the same library that the tests use, on a file of this computer. Whoever can read that file is the
 * operator, so between people who share an account a token keeps nobody out. It listens to nobody and stays only as long as `work` has work.
 */
export async function serviceCommand([verb, name, ...more]: readonly string[], values: Given, data: string, say: (line: string) => void, signal: AbortSignal): Promise<number> {
  if (verb === undefined || more.length > 0) throw new UsageError(USE);
  const own = { tenant: ["credits"], token: ["out"], resolve: ["not-made"], submit: ["token", "incident", "time", "parallel"], jobs: ["token"], show: ["token", "json"], cancel: ["token"], retry: ["token"], revoke: [], "shut-out": [], work: [], status: [] } as Record<string, string[]>;
  const takes = own[verb];
  if (takes === undefined) throw new UsageError(USE);
  const odd = Object.entries(values).find(([option, value]) => value !== undefined && value !== false && !takes.includes(option));
  if (odd !== undefined) throw new UsageError(`--${odd[0]} does nothing for service ${verb}`);
  const named = ["tenant", "token", "revoke", "shut-out", "resolve", "show", "cancel", "retry"].includes(verb);
  if (named !== (name !== undefined)) throw new UsageError(USE);

  const store = new Store(join(data, "service", "service.db"));
  try {
    const broker = new Broker(store);
    const token = () => tokenIn(values.token);
    switch (verb) {
      case "tenant":
        store.addTenant(name!, ONE_TENANT, whole("--credits", values.credits) * CREDIT);
        say(`Tenant ${name}, with ${values.credits} seconds of one processor. For a token: node src/cli.ts service token ${name} --out <file>`);
        return 0;
      case "token": {
        if (values.out === undefined) throw new UsageError("a token is written into a new file for you alone, and never shown: --out <file>");
        const issued = store.issue(name!, 24 * HOUR);
        try {
          writeNew(resolve(values.out), `${issued.token}\n`);
        } catch (error) {
          // Nobody has it, so it is good for nothing.
          store.revoke(issued.id);
          throw new UsageError(`the token could not be written, so it was revoked: ${error instanceof Error ? error.message : String(error)}`);
        }
        say(`Token ${issued.id} of ${name} is in ${values.out}, until ${new Date(issued.expires).toISOString()}. To end it before: node src/cli.ts service revoke ${issued.id}`);
        return 0;
      }
      case "revoke":
        if (!store.revoke(name!)) throw new UsageError("there is no such token");
        say(`Token ${name} is good for nothing any more. Jobs that were accepted with it go on`);
        return 0;
      case "shut-out":
        store.disable(name!);
        say(`Tenant ${name} gets in no more, and what it has under way is ended by its worker`);
        return 0;
      case "resolve":
        store.resolve(name!, values["not-made"] ?? "");
        say(`Job ${name} is over, on your word, and what was reserved for it is given back`);
        return 0;
      case "submit": {
        if (values.incident === undefined) throw new UsageError("say what is to be run: --incident <name>");
        const job = broker.submit(token(), { fixture: values.incident, ...(values.time === undefined ? {} : { ms: whole("--time", values.time) }), ...(values.parallel === undefined ? {} : { parallel: whole("--parallel", values.parallel) }) });
        say(`${job.id}  waits, with ${job.credits / CREDIT} credits set aside for it`);
        return 0;
      }
      case "jobs": {
        const jobs = broker.list(token());
        for (const job of jobs) say(line(job));
        const usage = broker.usage(token());
        say(`${jobs.length} jobs. ${told(usage)}`);
        return 0;
      }
      case "show": {
        const [job, body] = [broker.get(token(), name!), broker.result(token(), name!)];
        if (values.json) say(JSON.stringify({ job, body }));
        else say([line(job), ...(body === null ? [] : [`Witness      ${body.search?.witness?.join(" ") ?? "none"}`, `Claim        ${body.claim}`, `Ran on       ${body.provider.label}`])].join("\n"));
        return 0;
      }
      case "cancel":
        say(line(broker.cancel(token(), name!)));
        return 0;
      case "retry":
        say(line(broker.recover(token(), name!)));
        return 0;
      case "work": {
        const worker = new Worker({ store, platform: new MockPlatform() });
        let unclean = 0;
        const done = (job: Parameters<typeof line>[0]) => {
          if (job.state === "unclean") unclean++;
          say(line(job));
        };
        for (const job of await worker.recover()) done(job);
        for (let job; !signal.aborted && (job = await worker.next(signal)) !== null; ) done(job);
        say("There is nothing more to do for which there is room");
        return unclean > 0 ? 4 : 0;
      }
      default: {
        const { limits, tenants, unclean, ...usage } = store.overview();
        say(`All tenants  ${usage.jobs} of ${limits.jobs} jobs under way, ${usage.queued} wait, ${usage.held.machines} of ${limits.machines} machines reserved`);
        for (const { name, disabled, ...each } of tenants) say(`${name}${disabled ? " (shut out)" : ""}  ${told(each)}`);
        for (const job of unclean) say(`NOT CLEAN    ${line(job)}`);
        say(`On a cluster it serves nobody, since nothing here can show that one keeps tenants apart:\n${Object.entries(NOT_VOUCHED_FOR).map(([what, why]) => `  ${what}: ${why}`).join("\n")}`);
        return unclean.length > 0 ? 4 : 0;
      }
    }
  } finally {
    store.close();
  }
}

const line = ({ id, fixture, state, outcome, problem }: { id: string; fixture: string; state: string; outcome: string | null; problem: string | null }) =>
  oneLine(`${id}  ${fixture}  ${state}${outcome === null ? "" : `  ${outcome}`}${problem === null ? "" : `: ${problem}`}`);
const told = ({ jobs, queued, credits, held }: Usage) => `${jobs} under way, ${queued} wait, ${held.machines} machines reserved, ${Math.floor(credits / CREDIT)} credits left`;

/** From a file for its owner alone. On a command line, everybody on this computer could read it. */
function tokenIn(path: string | undefined): string {
  if (path === undefined) throw new UsageError("say who you are with the file that your token is in: --token <file>");
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new UsageError("the file with the token cannot be read");
  }
  try {
    const found = fstatSync(file);
    if (!found.isFile() || found.size > 200) throw new UsageError("this is not a file with a token");
    if ((found.mode & 0o077) !== 0) throw new UsageError("others can read the file with the token, so it is not used. Have it revoked, and take a new one");
    return readFileSync(file, "utf8").trim();
  } finally {
    closeSync(file);
  }
}

function whole(name: string, given: string | undefined): number {
  if (given === undefined || !/^\d{1,9}$/.test(given)) throw new UsageError(`${name} takes a whole number`);
  return Number(given);
}
