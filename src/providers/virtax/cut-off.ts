import type { Client, Machine, Network, OciMachine } from "virtax";
import { canonicalJson } from "../../core/canonical.ts";
import { failureOf, type Calls } from "./calls.ts";
import { carries } from "./sweep.ts";

/** The one net device of a machine. */
export const NET = "eth0";

/**
 * Whether machines are still as they were started, asked of the cluster each time anew. That a machine was closed when it began to
 * run says nothing of an hour later: whoever has the key can open its egress, plug in another net or disk, put a machine beside it
 * or lead a public port to it, and the machine keeps running through all of that.
 *
 * It goes by what the cluster says, and so it does not show what the network does: the smoke test tries that, from inside. Nor does
 * it see what was opened and closed again between two looks, since the cluster's events do not tell of either. And it says nothing of
 * the host: whether a machine without egress gets to a host service or to its worker is not in the vendor's documents.
 */
export class Fence {
  readonly #client: Client;
  readonly #calls: Pick<Calls, "read">;
  readonly #labels: Readonly<Record<string, string>>;
  readonly #kept = new Map<string, Kept>();
  /** Once it was open, what is in it may have come from anywhere. It is not trusted again when it is closed. */
  readonly #broken = new Map<string, string>();

  constructor(client: Client, calls: Pick<Calls, "read">, labels: Readonly<Record<string, string>>) {
    this.#client = client;
    this.#calls = calls;
    this.#labels = labels;
  }

  /** From now on this machine has to stay as it is now. */
  keep(name: string, machine: OciMachine, network: Network): void {
    this.#kept.set(machine.id, { name, network, was: settingsOf(machine) });
  }

  forget(name: string): void {
    for (const [id, kept] of this.#kept) if (kept.name === name) this.#kept.delete(id);
  }

  /**
   * Rejects unless the machine is as it was, has the labels of the run, and is on its network with nobody but the run's own.
   * `whole` also asks what leads to it from outside, and whether its network is still what it was. Without an answer it rejects
   * too: what cannot be shown is not taken for granted.
   */
  async look(machine: Pick<Machine, "id">, { whole = false }: { readonly whole?: boolean } = {}): Promise<void> {
    const { id } = machine;
    const kept = this.#kept.get(id);
    if (kept === undefined) throw new Error(`machine ${id} is not one that this run started, so nobody can say whether it is as it was`);
    const { name, network } = kept;
    const refuse = (why: string): never => {
      this.#broken.set(id, this.#broken.get(id) ?? why);
      throw new Error(`machine ${name} (${id}) is not cut off as it should be: ${this.#broken.get(id)}. Nothing that it holds or says is used any more`);
    };
    if (this.#broken.has(id)) refuse("");
    const [there, ways, net] = await Promise.all([
      // The machines on a network, each as `machine.get` would give it. So one call tells of this one and of who is beside it.
      this.#calls.read(`${name}.network.members`, () => this.#client.machine.list({ network: network.id })),
      whole ? this.#waysTo(name, id) : [],
      whole ? this.#calls.read(`${name}.network.get`, () => this.#client.network.get(network)) : network,
    ]);
    const now = there.find((each) => each.id === id);
    if (now === undefined) return refuse(`the cluster does not list it on its network ${network.id} any more`);
    if (now.kind !== "oci") return refuse("it is no oci machine any more");
    if (!carries(now, this.#labels)) refuse("it does not carry the labels of the run any more");
    const open = openIn(now, net);
    if (open !== null) refuse(open);
    const settings = settingsOf(now);
    const changed = Object.keys(settings).filter((key) => settings[key] !== kept.was[key]);
    // Named and not shown. What somebody has put into an environment may be a secret of theirs.
    if (changed.length > 0) refuse(`since it was started, somebody has changed its ${changed.join(", ")}`);
    const strangers = there.filter((each) => each.id !== id && isOn(each, network.id) && this.#kept.get(each.id)?.network.id !== network.id);
    if (strangers.length > 0) refuse(`${strangers.map((each) => each.id).join(", ")} is on its network, and was not put there by this run`);
    if (!carries(net, this.#labels)) refuse(`its network ${network.id} does not carry the labels of the run any more`);
    if (ways.length > 0) refuse(`${ways.join(", ")} leads to it from outside`);
  }

  /** Public ports, SSH gateways and names on the web. An egress rule keeps none of them out. */
  async #waysTo(name: string, id: Machine["id"]): Promise<string[]> {
    const { port, gateway, host } = this.#client;
    const ask = async (stage: string, list: () => Promise<readonly { readonly id: string; readonly to?: unknown }[]>): Promise<string[]> => {
      try {
        // A server that ignored the filter must not cost this machine its good name, so each is looked at again.
        return (await this.#calls.read(`${name}.${stage}`, list)).filter(({ to }) => to === id || (to as { machine?: unknown } | undefined)?.machine === id).map((way) => way.id);
      } catch (error) {
        // A cluster whose API has no such thing yet cannot have been asked for one.
        if (failureOf(error)?.code === "not-in-api") return [];
        throw error;
      }
    };
    return (await Promise.all([
      ask("port.list", () => port.list({ machine: id })),
      ask("gateway.list", () => gateway.list({ machine: id })),
      ask("host.list", () => host.list({ machine: id })),
    ])).flat();
  }
}

interface Kept {
  readonly name: string;
  readonly network: Network;
  readonly was: Readonly<Record<string, string>>;
}

const isOn = ({ devices, shape }: Machine, network: string): boolean => [...devices, ...shape.devices].some((device) => device.kind === "net" && device.network === network);

/**
 * All that somebody could change of a machine while it runs, and that changes by itself never. Not the worker it is on, which the
 * cluster decides. And not the id of its boot disk: the documents do not say that a capture leaves it, and a machine cannot lose it.
 */
function settingsOf({ cpus, memory, command, args, workdir, user, stopSignal, env, services, devices }: OciMachine): Readonly<Record<string, string>> {
  const byName = (one: { name: string }, other: { name: string }) => (one.name < other.name ? -1 : 1);
  const blocks = devices.flatMap((device) => (device.kind === "block" ? [{ name: device.name, boot: device.boot, mountAt: device.mountAt ?? null, ...(device.boot ? {} : { disk: device.disk }) }] : [])).sort(byName);
  const nets = devices.flatMap((device) => (device.kind === "net" ? [{ name: device.name, network: device.network, ip: device.ip, mac: device.mac, names: [...device.names], egress: device.egress }] : [])).sort(byName);
  const all = {
    processors: cpus, memory, command: [command, args, workdir ?? null, user ?? null, stopSignal ?? null], environment: env, "guest services": services, disks: blocks, "net device": nets,
  };
  return Object.fromEntries(Object.entries(all).map(([what, value]) => [what, canonicalJson(JSON.parse(JSON.stringify(value)))]));
}

/** What of a machine or its network could let something out, by what the cluster says of them, or null. */
export function openIn({ devices }: OciMachine, network: Network): string | null {
  const nets = devices.filter((device) => device.kind === "net");
  const [net] = nets;
  return network.extern !== undefined ? "its network is connected to something outside the cluster"
    : nets.length !== 1 || net === undefined ? `it has ${nets.length} net devices and not one`
    : net.network !== network.id ? `it is on the network ${net.network} and not on ${network.id}, which was made for it`
    : net.name !== NET || net.egress !== false ? `its net device ${net.name} may send out ${JSON.stringify(net.egress)}`
    : null;
}

/** Goes by what the cluster says of the machine, and not by what it was asked for. */
export function assertCutOff(machine: OciMachine, network: Network, name: string): void {
  const why = openIn(machine, network);
  if (why !== null) throw new Error(`machine ${name} (${machine.id}) is not cut off as it should be: ${why}`);
}

/**
 * What the cluster says runs on its workers for machines to use, by name only: such a service can have secrets in its settings. Null
 * where the cluster does not say. None of the vendor's documents says whether `egress: false` keeps a machine from one, or from its
 * worker, so an empty list is no proof of a closed door either.
 */
export async function hostServicesOn(client: Client, calls: Pick<Calls, "read">): Promise<readonly string[] | null> {
  try {
    return (await calls.read("hostService.list", () => client.hostService.list())).map(({ name }) => name);
  } catch (error) {
    if (failureOf(error) === undefined) throw error;
    return null;
  }
}

export const formatHostBoundary = (services: readonly string[] | null): string =>
  `NOT SHOWN  whether a machine that may send nothing out still gets to its worker or to a service there. ${services === null ? "The cluster did not say which it has" : services.length === 0 ? "The cluster names no such service" : `The cluster names ${services.join(", ")}`}. Nothing here has tried, so no isolation from the host is claimed`;
