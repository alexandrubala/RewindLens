// What a check on somebody else's software has made in Docker, and that nothing of it is left.
//
// Everything carries the label of its run, but for the volumes: an image that declares one gets it without a name and without our label.
// So the volumes are read from the containers themselves, by their exact names, before anything is removed. What was there before the run
// is never touched, and neither is what no container of the run has. A question that Docker does not answer is no answer: then it is
// not known whether something is left, and that is a problem and no "nothing".

/** What came of one call. `status` is null when it was ended before it had an answer. */
export interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
export type Docker = (args: readonly string[]) => Ran;

export interface Removed {
  readonly containers: number;
  readonly networks: number;
  readonly volumes: number;
  /** Everything that went wrong, or could not be found out. Nothing is left only when there is none. */
  readonly problems: readonly string[];
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export class Owned {
  readonly #docker: Docker;
  readonly #label: string;
  readonly #before: ReadonlySet<string>;
  /** The volumes of each container, by its id. They are given to it when it is made, and never change. */
  readonly #volumes = new Map<string, readonly string[]>();

  /** Asked before anything is made. When Docker cannot say what is there now, nobody could tell later what is ours, and so nothing begins. */
  constructor(docker: Docker, label: string) {
    this.#docker = docker;
    this.#label = label;
    this.#before = new Set(this.#listed("the volumes", ["volume", "ls", "--quiet"]));
    if (this.#containers().length > 0 || this.#networks().length > 0) throw new Error(`there is something with the label ${label} already, and it is not of this run`);
  }

  /** Reads which volumes the containers of this run have. To be asked as soon as they are there, and again before they are removed. */
  note(): void {
    const unread = this.#containers().filter((id) => !this.#volumes.has(id));
    if (unread.length === 0) return;
    const answer = this.#asked("the volumes of the containers", ["container", "inspect", "--format", "{{.Id}} {{json .Mounts}}", ...unread]);
    const lines = answer.split("\n").filter((line) => line !== "");
    if (lines.length !== unread.length) throw new Error(`Docker told the volumes of ${lines.length} containers, and ${unread.length} were asked for`);
    for (const line of lines) {
      const id = line.slice(0, line.indexOf(" "));
      if (!unread.includes(id)) throw new Error("Docker told the volumes of another container than was asked for");
      const mounts = JSON.parse(line.slice(id.length + 1)) as unknown;
      if (!Array.isArray(mounts)) throw new Error("Docker did not say which volumes a container has");
      const names = (mounts as readonly { Type?: unknown; Name?: unknown }[]).filter(({ Type }) => Type === "volume").map(({ Name }) => Name);
      if (!names.every((name): name is string => typeof name === "string" && NAME.test(name))) throw new Error("a container has a volume without a usable name");
      this.#volumes.set(id, names);
    }
  }

  /** Removes what is of this run and nothing else, and then looks whether all of it is gone. Goes on after a failure, and tells every one. */
  remove(): Removed {
    const problems: string[] = [];
    const attempt = <Result>(work: () => Result): Result | undefined => {
      try {
        return work();
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
        return undefined;
      }
    };
    // Once more, since one can have come after the last look. A container whose volumes nobody could read stays, or they would be left without a name to look for.
    attempt(() => this.note());
    const all = [...new Set([...this.#volumes.values()].flat())];
    const own = all.filter((name) => !this.#before.has(name));
    const foreign = all.filter((name) => this.#before.has(name));
    for (const name of foreign) problems.push(`the volume ${name} was there before this run, so it was left alone`);
    const containers = (attempt(() => this.#containers()) ?? []).filter((id) => this.#volumes.has(id));
    // `--volumes` takes along what has no name, and would do so with one that was there before.
    if (containers.length > 0) attempt(() => this.#asked("removing the containers", ["container", "rm", "--force", ...(foreign.length === 0 ? ["--volumes"] : []), ...containers]));
    const networks = attempt(() => this.#networks()) ?? [];
    if (networks.length > 0) attempt(() => this.#asked("removing the network", ["network", "rm", ...networks]));
    const still = attempt(() => this.#leftOf(own)) ?? [];
    if (still.length > 0) attempt(() => this.#asked("removing the volumes", ["volume", "rm", ...still]));

    // From here on nothing is removed any more. Each question has to be answered, and with nothing in it.
    const gone = (what: string, look: () => readonly string[], names: readonly string[] = []) => {
      const left = attempt(look);
      if (left === undefined) problems.push(`so nobody knows whether ${what} of this run is left${names.length === 0 ? "" : `, which would be ${names.join(" or ")}`}`);
      else if (left.length > 0) problems.push(`${what} of this run is left: ${left.join(" ")}`);
    };
    gone("a container", () => this.#containers());
    gone("a network", () => this.#networks());
    // They have no label to look for, so whoever has to look gets their names.
    gone("a volume", () => this.#leftOf(own), own);
    return { containers: containers.length, networks: networks.length, volumes: own.length, problems };
  }

  #containers(): string[] {
    return this.#listed("the containers", ["container", "ls", "--all", "--quiet", "--no-trunc", "--filter", `label=${this.#label}`]);
  }
  #networks(): string[] {
    return this.#listed("the networks", ["network", "ls", "--quiet", "--no-trunc", "--filter", `label=${this.#label}`]);
  }
  /** By their exact names, out of all there are. To ask for one by its name fails in the same way when it is gone and when Docker is. */
  #leftOf(names: readonly string[]): string[] {
    if (names.length === 0) return [];
    const now = new Set(this.#listed("the volumes", ["volume", "ls", "--quiet"]));
    return names.filter((name) => now.has(name));
  }

  #listed(what: string, args: readonly string[]): string[] {
    const names = this.#asked(what, args).split("\n").filter((line) => line !== "");
    const odd = names.find((name) => !NAME.test(name));
    if (odd !== undefined) throw new Error(`Docker did not list ${what}: ${JSON.stringify(odd.slice(0, 200))}`);
    return names;
  }
  #asked(what: string, args: readonly string[]): string {
    const { status, stdout, stderr } = this.#docker(args);
    if (status === 0) return stdout.trim();
    throw new Error(`Docker gave no answer about ${what}: \`docker ${args.slice(0, 2).join(" ")}\` ${status === null ? "was ended" : `ended with ${status}`}${stderr.trim() === "" ? "" : `, ${stderr.trim().slice(-300)}`}`);
  }
}
