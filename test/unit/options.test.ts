// Every command with every option: one that would do nothing is refused, and not passed over in silence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL_OPTIONS, onlyThese, parseOptions, type Command, type Option } from "../../src/core/options.ts";
import { UsageError } from "../../src/core/usage-error.ts";

const OPTIONS = "provider proof incident trace seed exact confirmations budget pairs workload boot time parallel timeout wait image candidates reviewed confirm not-made adopt from-copy hand-over take-over key trust every times most remove token out credits once own-data own-image cpus memory pin compare-disk live raw-log json".split(" ") as Option[];
const TAKEN: Record<Command, string> = {
  diagnose: "incident trace seed time exact confirmations budget provider proof trust image own-image wait own-data cpus memory parallel timeout raw-log json",
  reproduce: "incident trace seed time provider proof trust image own-image wait own-data cpus memory timeout raw-log json",
  benchmark: "incident trace seed time pairs boot pin compare-disk workload provider proof trust image own-image wait own-data cpus memory parallel timeout raw-log json",
  run: "candidates time provider proof trust image own-image wait own-data cpus memory parallel timeout raw-log json",
  verify: "parallel candidates timeout",
  view: "",
  publish: "reviewed",
  smoke: "live image own-image wait cpus memory timeout raw-log json",
  leftovers: "provider",
  recover: "confirm not-made adopt from-copy hand-over take-over key trust",
  reconcile: "every times",
  reap: "every times most remove",
  keygen: "",
  attest: "key out once",
  service: "token out credits incident time parallel not-made json",
  "scan-image": "",
  stored: "",
};
const given = (option: Option) => (["exact", "own-data", "own-image", "pin", "compare-disk", "live", "once", "remove", "from-copy", "raw-log", "json"].includes(option) ? [`--${option}`] : [`--${option}`, "7"]);

test("a command takes its own options, and refuses every other with the name of the command it belongs to", () => {
  let refused = 0;
  for (const [command, taken] of Object.entries(TAKEN) as [Command, string][]) {
    for (const option of OPTIONS) {
      if (taken.split(" ").includes(option)) {
        assert.ok(parseOptions(command, given(option)).given[option] !== undefined, `${command} --${option}`);
        continue;
      }
      refused++;
      assert.throws(() => parseOptions(command, given(option)), (error) => error instanceof UsageError && error.message.startsWith(`--${option} belongs to `) && error.message.includes(`does nothing for ${command}`), `${command} --${option}`);
    }
  }
  // Every option there is stands in the list above, or one could be added that nobody tries here.
  assert.deepEqual([...ALL_OPTIONS].sort(), [...OPTIONS].sort());
  assert.equal(refused, 17 * 43 - Object.values(TAKEN).join(" ").split(" ").filter(Boolean).length);
});

test("what is not given has its usual value, and is not taken for given", () => {
  const { given, values } = parseOptions("diagnose", ["--budget=9"]);
  assert.deepEqual({ ...given }, { budget: "9" });
  assert.deepEqual([values.budget, values.provider, values.exact, values.json], ["9", "mock", false, false]);
  assert.doesNotThrow(() => onlyThese(given, ["budget"], "a diagnosis"));
  assert.throws(() => onlyThese(given, [], "a benchmark"), /--budget belongs to diagnose, and does nothing for a benchmark/);
});

test("an unknown option and a word too many are refused", () => {
  assert.throws(() => parseOptions("run", ["--nonsense"]), UsageError);
  assert.throws(() => parseOptions("diagnose", ["inventory"]), /diagnose takes options alone, and not inventory/);
  assert.deepEqual(parseOptions("view", ["a.json", "b.json"]).positionals, ["a.json", "b.json"]);
});
