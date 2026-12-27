import { setTimeout as sleep } from "node:timers/promises";
import type { Client, Disk, OciImage } from "virtax";
import type { LabSource } from "../../benchmark/benchmark.ts";
import type { PreparedDisk, PreparedSource } from "../../benchmark/prepared.ts";
import type { CleanupReceipt, ProviderInfo } from "../provider.ts";
import { toldBy } from "./calls.ts";
import { contentsBy } from "./disk-contents.ts";
import { VirtaxLab, type VirtaxLabOptions } from "./virtax-lab.ts";
import { messageOf, RUN_LABEL, VirtaxRun, type Observer, type Resource } from "./virtax-run.ts";

/** The label's value for the prepared disk of a run. Not the run's own, or the cleanup of the first sample would take it. */
export const pristineRunId = (runId: string): string => `${runId}-pristine`;

/** The longest that a machine may read. An image for an application has a few hundred MiB. */
const READING_MS = 300_000;

export interface PristineDiskOptions {
  /** As for the labs of any other benchmark. */
  readonly lab: VirtaxLabOptions;
  /** Told of the prepared disk as soon as it has an id. Its label is not that of the other things. */
  readonly created?: (resource: Resource) => void;
  /** Has every worker keep all of the prepared disk before anything is measured. It takes room there, so it is never done unasked. */
  readonly pin?: boolean;
  /** Has what the disk holds read before the first sample and after the last. Each takes a machine and the time to read all of it. */
  readonly compareContents?: boolean;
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
  /** For the prepared disk alone, under a label of its own. */
  readonly #own: VirtaxRun;
  readonly contents: PreparedSource["contents"];
  #disk: PreparedDisk | undefined;

  constructor(options: PristineDiskOptions) {
    const { info, forks } = new VirtaxLab(options.lab);
    this.info = info;
    this.forks = forks;
    this.#options = options;
    this.#client = options.lab.client;
    this.#runId = pristineRunId(options.lab.runId);
    const { observe, ...rest } = options.lab;
    const { image, call, attempt, storage } = observe ?? {};
    const own = {
      ...rest,
      runId: this.#runId,
      observe: { ...(options.created === undefined ? {} : { created: options.created }), ...(image === undefined ? {} : { image }), ...(call === undefined ? {} : { call }), ...(attempt === undefined ? {} : { attempt }), ...(storage === undefined ? {} : { storage }) },
    };
    this.#own = new VirtaxRun(own);
    // Its machine and its copy carry the label of the prepared disk, so that whoever removes that removes them as well.
    if (options.compareContents === true) this.contents = async (name) => await contentsBy(new VirtaxRun({ ...own, client: this.#copying() }), options.lab.image, name, READING_MS);
  }

  /** The only place that asks for the image. */
  async prepare(): Promise<PreparedDisk> {
    if (this.#disk !== undefined) throw new Error("the disk has been prepared already");
    const { disk, from } = await this.#own.imageDisk("pristine", this.#options.lab.image);
    const { reference = null, digest = null } = from;
    const pinned = this.#options.pin === true ? { pinned: await this.#pin(disk) } : {};
    return (this.#disk = { id: disk.id, name: disk.name ?? "", label: `${RUN_LABEL}=${this.#runId}`, reference, digest, sizeBytes: Number(disk.size), architecture: disk.architecture ?? null, ...pinned });
  }

  /** Pinning is worked towards by the cluster and answers at once. A pin that is not whole yet would help some samples and not others. */
  async #pin(disk: Disk): Promise<NonNullable<PreparedDisk["pinned"]>> {
    const { waitMs = 120_000, signal } = this.#options.lab;
    const began = performance.now();
    let { pinned } = await this.#own.ask("pristine.disk.pin", () => this.#client.disk.pin(disk));
    while (pinned === undefined || pinned.workers === 0 || pinned.on.length < pinned.workers) {
      if (performance.now() - began >= waitMs) {
        throw new Error(`the prepared disk is on ${pinned?.on.length ?? 0} of ${pinned?.workers ?? 0} workers after ${waitMs} ms, and a disk that is pinned in part is not measured${pinned?.waiting === undefined ? "" : `; the cluster says: ${toldBy(pinned.waiting)}`}`);
      }
      await sleep(Math.min(500, waitMs), undefined, signal === undefined ? {} : { signal }).catch(() => signal!.throwIfAborted());
      ({ pinned } = await this.#own.read("pristine.disk.get", () => this.#client.disk.get(disk)));
    }
    return { ms: Math.round((performance.now() - began) * 10) / 10, workers: pinned.workers };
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

  /**
   * Whether the disk is still what was prepared, by all that the cluster says of it: `LOOKED_AT` has the list. Null means that it
   * is. What the disk holds is not read, and the SDK has no digest of it. So this finds another disk, one that was grown, frozen or
   * is in doubt, and not one whose bytes were changed by somebody who may use the cluster's key.
   */
  async inspect(): Promise<string | null> {
    const disk = this.#prepared();
    try {
      const unused = await this.#own.read("pristine.disk.list", () => this.#client.disk.list({ labels: this.#own.labels, unused: true }));
      const found = unused.find(({ id }) => id === disk.id);
      if (found === undefined) return "the prepared disk is gone, or something uses it";
      if (found.doubtful !== undefined) return `the prepared disk is in doubt, and so is all that was measured with it: ${toldBy(found.doubtful)}`;
      // Of a disk that is not ready the SDK would wait to hear what it was made from.
      if (!found.ready) return "the prepared disk is no longer as it was made: it is not ready";
      const { reference = null, digest = null } = await this.#own.read("pristine.image.oci", () => this.#client.image.oci(found));
      const changes = [
        ...(found.frozen ? ["it is frozen, and so a point holds it"] : []),
        ...([["size", Number(found.size), disk.sizeBytes], ["architecture", found.architecture ?? null, disk.architecture], ["image", reference, disk.reference], ["digest", digest, disk.digest]] as const)
          .flatMap(([what, now, then]) => (now === then ? [] : [`its ${what} is ${now} and was ${then}`])),
      ];
      return changes.length === 0 ? null : `the prepared disk is no longer as it was made: ${changes.join(", ")}`;
    } catch (error) {
      return `the prepared disk could not be looked at: ${messageOf(error)}`;
    }
  }

  /** By its label, so it also finds a disk whose making failed or gave no answer. */
  async remove(): Promise<CleanupReceipt> {
    return await this.#own.cleanup();
  }

  #prepared(): PreparedDisk {
    if (this.#disk === undefined) throw new Error("no disk has been prepared");
    return this.#disk;
  }

  /** The same client, but a disk from the image is a copy of the prepared one, with the labels of whoever asked. */
  #copying(): Client {
    const real = this.#client;
    const fromImage: Client["disk"]["fromImage"] = async (image, described) => {
      const disk = this.#prepared();
      if (image !== this.#options.lab.image) throw new Error(`the prepared disk is of ${this.#options.lab.image}, not of ${image}`);
      const { name, labels } = described ?? {};
      if (labels === undefined) throw new Error("a copy without labels would take those of the prepared disk");
      return await real.disk.copy(disk.id as PreparedDiskId, { ...(name === undefined ? {} : { name }), labels });
    };
    const oci = async (from: Parameters<Client["image"]["oci"]>[0], options?: { signal?: AbortSignal }): Promise<OciImage> => {
      const disk = this.#prepared();
      const image = await real.image.oci(from as PreparedDiskId, options);
      if (image.disk === disk.id) throw new Error("a machine was about to be given the prepared disk itself");
      if (disk.digest !== null && image.digest !== undefined && image.digest !== disk.digest) throw new Error(`a copy of the prepared disk stands for ${image.digest}, and the disk for ${disk.digest}`);
      // What a copy holds was compared when the disk was made. A cluster may name the digest there and not here.
      return disk.digest === null ? image : { ...image, digest: disk.digest };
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
