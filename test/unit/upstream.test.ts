// The check on the real WooCommerce makes containers, a network and volumes. Whether it leaves any is known only when Docker says so: a
// question without an answer has to be as bad as something that is left. Docker is played here, and fails wherever a test wants it to.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Owned, type Docker, type Ran } from "../../scripts/upstream/woocommerce-70974/owned.ts";

const LABEL = "rewindlens-upstream=run-1";
const OTHERS = ["3f".repeat(32), "somebody_elses_data"];

interface Host {
  containers: Map<string, { label: string; volumes: string[] }>;
  networks: Map<string, string>;
  volumes: Set<string>;
}

/** Docker as far as `Owned` asks it. `fault` gets each call and how often that very kind came before, and may answer in its place. */
function played(fault: (kind: string, before: number, host: Host) => Partial<Ran> | undefined = () => undefined) {
  const host: Host = { containers: new Map([["theirs", { label: "a=b", volumes: [OTHERS[0]!] }]]), networks: new Map([["bridge", ""]]), volumes: new Set(OTHERS) };
  const calls: string[] = [];
  const times = new Map<string, number>();
  const answer = (args: readonly string[]): string => {
    const [what, does, ...rest] = args as [string, string, ...string[]];
    const wanted = rest.find((each) => each.startsWith("label="))?.slice(6);
    const named = rest.filter((each) => !each.startsWith("-") && !each.startsWith("{{") && !each.startsWith("label="));
    if (what === "container" && does === "ls") return [...host.containers].filter(([, { label }]) => label === wanted).map(([id]) => id).join("\n");
    if (what === "network" && does === "ls") return [...host.networks].filter(([, label]) => label === wanted).map(([id]) => id).join("\n");
    if (what === "volume" && does === "ls") return [...host.volumes].join("\n");
    if (what === "container" && does === "inspect") {
      return named.map((id) => `${id} ${JSON.stringify([...host.containers.get(id)!.volumes.map((Name) => ({ Type: "volume", Name, Destination: "/x" })), { Type: "bind", Source: "/y" }])}`).join("\n");
    }
    if (what === "container" && does === "rm") {
      for (const id of named) {
        if (rest.includes("--volumes")) for (const volume of host.containers.get(id)!.volumes) host.volumes.delete(volume);
        host.containers.delete(id);
      }
    } else if (what === "network" && does === "rm") for (const id of named) host.networks.delete(id);
    else if (what === "volume" && does === "rm") for (const name of named) host.volumes.delete(name);
    else throw new Error(`no such call is played: ${args.join(" ")}`);
    return named.join("\n");
  };
  const docker: Docker = (args) => {
    const kind = args.slice(0, 2).join(" ");
    const before = times.get(kind) ?? 0;
    times.set(kind, before + 1);
    calls.push(args.join(" "));
    const odd = fault(kind, before, host);
    if (odd !== undefined) return { status: 0, stdout: "", stderr: "", ...odd };
    return { status: 0, stdout: `${answer(args)}\n`, stderr: "" };
  };
  /** What the check makes: two containers, with one volume each that got its name from Docker, and a network. */
  const make = () => {
    for (const [id, volume] of [["shop", "a1".repeat(32)], ["database", "b2".repeat(32)]] as const) {
      host.containers.set(id, { label: LABEL, volumes: [volume] });
      host.volumes.add(volume);
    }
    host.networks.set("net-1", LABEL);
  };
  return { host, calls, docker, make };
}
const DOWN = { status: 1, stderr: "Cannot connect to the Docker daemon" };

test("removes its containers, network and volumes, looks again, and leaves alone what is not its own", () => {
  const { host, calls, docker, make } = played();
  const owned = new Owned(docker, LABEL);
  make();
  owned.note();
  assert.deepEqual(owned.remove(), { containers: 2, networks: 1, volumes: 2, problems: [] });
  assert.deepEqual([[...host.containers.keys()], [...host.networks.keys()], [...host.volumes]], [["theirs"], ["bridge"], OTHERS]);
  for (const call of calls.filter((each) => / rm /.test(each))) for (const name of ["theirs", "bridge", ...OTHERS]) assert.ok(!call.split(" ").includes(name), call);
  assert.ok(calls.every((each) => !each.includes("prune")));
  assert.deepEqual(calls.slice(-3).map((each) => each.split(" ", 2).join(" ")), ["container ls", "network ls", "volume ls"], "the last thing it does is to look");
});

test("a run that ended before it made anything has nothing to remove", () => {
  const { docker } = played();
  assert.deepEqual(new Owned(docker, LABEL).remove(), { containers: 0, networks: 0, volumes: 0, problems: [] });
});

describe("a question that Docker does not answer is no \"nothing is left\"", () => {
  for (const [kind, what] of [["container ls", "a container"], ["network ls", "a network"], ["volume ls", "a volume"]] as const) {
    for (const [how, odd] of [["fails", DOWN], ["is ended", { status: null }], ["says something else", { stdout: "WARNING: this is no name" }]] as const) {
      test(`${kind} ${how}, when it is asked at the end`, () => {
        // Everything is gone by then. Only nobody has said so.
        let removed = false;
        const { host, docker, make } = played((now) => {
          if (now === "network rm") removed = true;
          return removed && now === kind ? odd : undefined;
        });
        const owned = new Owned(docker, LABEL);
        make();
        owned.note();
        const { problems } = owned.remove();
        assert.deepEqual([host.containers.size, host.volumes.size], [1, 2]);
        const names = kind === "volume ls" ? `, which would be ${"a1".repeat(32)} or ${"b2".repeat(32)}` : "";
        assert.ok(problems.includes(`so nobody knows whether ${what} of this run is left${names}`), problems.join("\n"));
      });
    }
  }

  test("and when Docker is gone altogether, each of the three is told", () => {
    let down = false;
    const { docker, make } = played(() => (down ? DOWN : undefined));
    const owned = new Owned(docker, LABEL);
    make();
    owned.note();
    down = true;
    const { problems } = owned.remove();
    for (const what of ["a container", "a network", "a volume"]) assert.ok(problems.some((problem) => problem.startsWith(`so nobody knows whether ${what} of this run is left`)));
    assert.match(problems.join("\n"), /Cannot connect to the Docker daemon/);
  });
});

describe("what is left is told by its name", () => {
  for (const [kind, left] of [["container rm", /a container of this run is left: shop database/], ["network rm", /a network of this run is left: net-1/]] as const) {
    for (const odd of [DOWN, {}]) {
      test(`${kind} ${odd === DOWN ? "fails" : "says that it worked, and did nothing"}`, () => {
        const { docker, make } = played((now) => (now === kind ? odd : undefined));
        const owned = new Owned(docker, LABEL);
        make();
        owned.note();
        assert.match(owned.remove().problems.join("\n"), left);
      });
    }
  }

  test("a volume that stays when its container goes is removed by its own name, and told when that fails too", () => {
    for (const stubborn of [false, true]) {
      const { host, docker, make } = played((kind, _before, { containers }) => {
        if (kind === "volume rm" && stubborn) return { status: 1, stderr: "volume is in use" };
        if (kind !== "container rm") return undefined;
        for (const id of ["shop", "database"]) containers.delete(id);
        return {};
      });
      const owned = new Owned(docker, LABEL);
      make();
      owned.note();
      const { problems } = owned.remove();
      assert.deepEqual([...host.volumes].filter((name) => !OTHERS.includes(name)).length, stubborn ? 2 : 0);
      assert.ok(OTHERS.every((name) => host.volumes.has(name)));
      if (stubborn) assert.match(problems.join("\n"), new RegExp(`volume is in use[^]*a volume of this run is left: ${"a1".repeat(32)} ${"b2".repeat(32)}`));
      else assert.deepEqual(problems, []);
    }
  });

  test("also when its container went away by itself, after it was looked at", () => {
    const { host, docker, make } = played();
    const owned = new Owned(docker, LABEL);
    make();
    owned.note();
    host.containers.delete("shop");
    assert.deepEqual(owned.remove(), { containers: 1, networks: 1, volumes: 2, problems: [] });
    assert.deepEqual([...host.volumes], OTHERS);
  });
});

test("a container whose volumes nobody could read is not removed, since they would be left without a name to look for", () => {
  for (const odd of [DOWN, { stdout: "" }, { stdout: "shop null\ndatabase []" }, { stdout: 'shop [{"Type":"volume","Name":""}]\ndatabase []' }, { stdout: "theirs []\ndatabase []" }]) {
    const { host, docker, make } = played((kind) => (kind === "container inspect" ? odd : undefined));
    const owned = new Owned(docker, LABEL);
    make();
    assert.throws(() => owned.note());
    const { problems } = owned.remove();
    assert.ok(host.containers.has("shop") && host.volumes.has("a1".repeat(32)));
    assert.match(problems.join("\n"), /a container of this run is left: .*shop/);
  }
});

test("a volume that was there before is never removed, even when a container of this run has it", () => {
  const { host, calls, docker, make } = played();
  const owned = new Owned(docker, LABEL);
  make();
  host.containers.get("shop")!.volumes.push(OTHERS[0]!);
  const { problems } = owned.remove();
  assert.deepEqual([...host.volumes], OTHERS);
  assert.deepEqual(problems, [`the volume ${OTHERS[0]} was there before this run, so it was left alone`]);
  assert.ok(calls.filter((each) => each.startsWith("container rm")).every((each) => !each.includes("--volumes")));
});

test("nothing begins when Docker cannot say what is there already, or when the label is taken", () => {
  for (const kind of ["volume ls", "container ls", "network ls"]) assert.throws(() => new Owned(played((now) => (now === kind ? DOWN : undefined)).docker, LABEL), /Docker gave no answer about/);
  const taken = played();
  taken.make();
  assert.throws(() => new Owned(taken.docker, LABEL), /already, and it is not of this run/);
});
