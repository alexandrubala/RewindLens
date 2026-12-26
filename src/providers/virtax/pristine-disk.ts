import type { Client, OciImage } from "virtax";
import type { LabSource } from "../../benchmark/benchmark.ts";
import type { PreparedDisk, PreparedSource } from "../../benchmark/prepared.ts";
import type { CleanupReceipt, ProviderInfo } from "../provider.ts";
import { patiently } from "./patiently.ts";
import { VirtaxLab, type VirtaxLabOptions } from "./virtax-lab.ts";
import { messageOf, RUN_LABEL, VirtaxRun, type Observer, type Resource } from "./virtax-run.ts";

const NAME = "forklab-pristine";

/** The label's value for the prepared disk of a run. Not the run's own, or the cleanup of the first sample would take it. */
export const pristineRunId = (runId: string): string => `${runId}-pristine`;

export interface PristineDiskOptions {
  /** As for the labs of any other benchmark. */
  readonly lab: VirtaxLabOptions;
  /** What the smoke test's image stood for when it passed, or null where the cluster did not say. */
  readonly provenDigest: string | null;
  /** Told of the prepared disk as soon as it has an id. Its label is not that of the other things. */
  readonly created?: (resource: Resource) => void;
}

/**
 * One boot disk, made from the image once, and labs whose machines boot copies of it. No machine is ever given the disk
 * itself, so what a copy starts from is what the image held. The labs run `VirtaxRun` unchanged, on a client that differs
 * in one answer: where a disk would be made from the image, it is a copy of the prepared one. So the smoke test's proof
 * covers booting, capturing and forking here as it does elsewhere.
 */
export class PristineDisk implements PreparedSource {
  readonly info: ProviderInfo;
  readonly forks: LabSource["forks"];
  readonly #options: PristineDiskOptions;
  readonly #client: Client;
  readonly #runId: string;
  readonly #waitMs: number;
  #disk: PreparedDisk | undefined;

  constructor(options: PristineDiskOptions) {
    const { info, forks } = new VirtaxLab(options.lab);
    this.info = info;
    this.forks = forks;
    this.#options = options;
    this.#client = options.lab.client;
    this.#runId = pristineRunId(options.lab.runId);
    this.#waitMs = options.lab.waitMs ?? 120_000;
  }

  /** The only place that asks for the image. */
  async prepare(): Promise<PreparedDisk> {
    if (this.#disk !== undefined) throw new Error("the disk has been prepared already");
    const { lab, provenDigest, created } = this.#options;
    lab.signal?.throwIfAborted();
    const disk = await this.#client.disk.fromImage(lab.image, { name: NAME, labels: { [RUN_LABEL]: this.#runId } });
    created?.({ type: "disk", id: disk.id, name: NAME });
    const { reference = null, digest = null } = await this.#untilReady(disk.id);
    lab.observe?.image?.({ reference, digest });
    if (provenDigest !== null && digest !== null && digest !== provenDigest) {
      throw new Error(`${lab.image} now stands for ${digest}, and the smoke test passed on ${provenDigest}. Run the smoke test again`);
    }
    const { size } = await this.#client.disk.get(disk.id);
    return (this.#disk = { id: disk.id, name: NAME, label: `${RUN_LABEL}=${this.#runId}`, reference, digest, sizeBytes: Number(size) });
  }

  open(timed?: Observer["timed"]): VirtaxLab {
    const { lab } = this.#options;
    return new VirtaxLab({
      ...lab,
      client: this.#copying(),
      observe: {
        ...lab.observe,
        timed: ({ operation, ms }) => {
          // `VirtaxRun` names it after what it asked for, and here it was given a copy.
          const timing = { operation: operation.replace(/\.image-disk$/, ".pristine-copy"), ms };
          timed?.(timing);
          lab.observe?.timed?.(timing);
        },
      },
    });
  }

  /** Whether the disk is still what was prepared, as far as the cluster says. Null means that it is. */
  async inspect(): Promise<string | null> {
    const disk = this.#prepared();
    try {
      const unused = await patiently(this.#retryMs, () => this.#client.disk.list({ labels: { [RUN_LABEL]: this.#runId }, unused: true }));
      const found = unused.find(({ id }) => id === disk.id);
      if (found === undefined) return "the prepared disk is gone, or something uses it";
      return found.ready && Number(found.size) === disk.sizeBytes ? null : "the prepared disk is no longer as it was made";
    } catch (error) {
      return `the prepared disk could not be looked at: ${messageOf(error)}`;
    }
  }

  /** By its label, so it also finds a disk whose making failed or gave no answer. */
  async remove(): Promise<CleanupReceipt> {
    const { client, waitMs, retryMs } = this.#options.lab;
    return await new VirtaxRun({ client, runId: this.#runId, ...(waitMs === undefined ? {} : { waitMs }), ...(retryMs === undefined ? {} : { retryMs }) }).cleanup();
  }

  get #retryMs(): number {
    return this.#options.lab.retryMs ?? 30_000;
  }

  #prepared(): PreparedDisk {
    if (this.#disk === undefined) throw new Error("no disk has been prepared");
    return this.#disk;
  }

  async #untilReady(disk: string): Promise<OciImage> {
    const id = disk as PreparedDiskId;
    const limit = AbortSignal.timeout(this.#waitMs);
    const stop = this.#options.lab.signal;
    try {
      return await this.#client.image.oci(id, { signal: stop === undefined ? limit : AbortSignal.any([limit, stop]) });
    } catch (error) {
      stop?.throwIfAborted();
      if (!limit.aborted) throw error;
      const waiting = await this.#client.disk.get(id).then((now) => now.waiting, () => undefined);
      throw new Error(`it was not ready within ${this.#waitMs} ms; ${waiting === undefined ? "the cluster gives no reason" : `the cluster says: ${waiting}`}`);
    }
  }

  /** The same client, but a disk from the image is a copy of the prepared one, with the labels of whoever asked. */
  #copying(): Client {
    const real = this.#client;
    const fromImage: Client["disk"]["fromImage"] = async (image, described) => {
      const disk = this.#prepared();
      if (image !== this.#options.lab.image) throw new Error(`the prepared disk is of ${this.#options.lab.image}, not of ${image}`);
      const { name, labels } = described ?? {};
      if (labels === undefined) throw new Error("a copy without labels would take those of the prepared disk");
      return await patiently(this.#retryMs, () => real.disk.copy(disk.id as PreparedDiskId, { ...(name === undefined ? {} : { name }), labels }));
    };
    const oci = async (from: Parameters<Client["image"]["oci"]>[0], options?: { signal?: AbortSignal }): Promise<OciImage> => {
      const disk = this.#prepared();
      const image = await real.image.oci(from as PreparedDiskId, options);
      if (image.disk === disk.id) throw new Error("a machine was about to be given the prepared disk itself");
      if (disk.digest !== null && image.digest !== undefined && image.digest !== disk.digest) throw new Error(`a copy of the prepared disk stands for ${image.digest}, and the disk for ${disk.digest}`);
      return image;
    };
    return withChanges(real, { disk: withChanges(real.disk, { fromImage }), image: withChanges(real.image, { oci: oci as Client["image"]["oci"] }) });
  }
}

type PreparedDiskId = OciImage["disk"];

/** The same object with some members replaced. The others keep their own `this`. */
function withChanges<Target extends object>(target: Target, changes: Partial<Target>): Target {
  return new Proxy(target, {
    get(from, key) {
      if (Object.hasOwn(changes, key)) return changes[key as keyof Target];
      const value: unknown = Reflect.get(from, key, from);
      return typeof value === "function" ? value.bind(from) : value;
    },
  });
}
