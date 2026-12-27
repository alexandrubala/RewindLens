import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { sealBenchmark, type BenchmarkReport } from "../../src/benchmark/report.ts";
import { distributionOf } from "../../src/benchmark/statistics.ts";
import { sealDiagnosis, type DiagnosisReport } from "../../src/causal/report.ts";
import { canonicalJson, sha256 } from "../../src/core/canonical.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { policyOf, withReports } from "../../src/viewer/viewer.ts";
import { diagnosisOf, inProcess, model, openPage, PAGE, RUN, scriptOf } from "../support/page.ts";

type Any = any;
const copy = <Value>(value: Value): Any => structuredClone(value);
/** A report changed on purpose and sealed again, as anyone could do. */
const resealed = (report: DiagnosisReport, change: (report: Any) => void): string => {
  const changed = copy(report);
  change(changed);
  return JSON.stringify(sealDiagnosis(changed.run, changed.body, changed.evidence));
};
const show = (...sources: string[]) => {
  const page = openPage();
  page.take(sources.map((source, index) => ({ name: `file-${index + 1}.json`, source })));
  return page;
};

let checkout: DiagnosisReport;
let small: DiagnosisReport;
let measured: BenchmarkReport;
before(async () => {
  const trace = readTrace(tracePath("checkout"));
  [checkout, small] = await Promise.all([diagnosisOf("checkout", { exact: true }), diagnosisOf("checkout", { trace: { ...trace, events: trace.events.filter(({ id }) => ["e03", "e05", "e06", "e09"].includes(id)) } })]);
  const { body, evidence } = await benchmark({
    source: { info: checkout.body.provider, forks: "rebuilt", open: inProcess }, incident: incidentOf("payouts"), trace: readTrace(tracePath("payouts")),
    workloads: [0, 500], pairs: 5, parallel: 2, maxMs: 60_000, execTimeoutMs: 20_000, emit: () => {},
  });
  measured = JSON.parse(JSON.stringify(sealBenchmark(RUN, body, evidence)));
});

describe("what the page works out", () => {
  test("its digests are those of the engine", () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) assert.equal(model.sha256("é".repeat(length)), sha256("é".repeat(length)));
    const value = { b: [1, 2.5, null, true, { z: "\u2028 \ud83d\ude00 \ud800", a: undefined }], a: "", "10": 1, "9": 2 };
    assert.equal(model.canonicalJson(value), canonicalJson(value));
    assert.deepEqual([model.read(JSON.stringify(checkout)).intact, model.read(JSON.stringify(measured)).intact], [true, true]);
  });

  test("it counts the claim again from the replays, and comes to what the search came to", () => {
    const { exact, witness } = checkout.body.search!;
    assert.deepEqual([checkout.body.claim, witness!.length], ["global-minimum", 3]);
    assert.deepEqual(model.recount(checkout), { needed: true, least: 2, shorter: { admissible: exact!.evaluated, answered: exact!.evaluated, reproduced: 0 }, none: true });
    // With one replay taken out of the file, the count is no longer full.
    const less = copy(checkout);
    const gone = less.evidence.counterfactuals.findIndex((row: Any) => row.purpose === "exact" && row.kept.length === 2);
    less.evidence.counterfactuals.splice(gone, 1);
    assert.deepEqual([model.recount(less).none, model.recount(less).shorter.answered], [false, exact!.evaluated - 1]);
    // And a deletion that was replayed once does not count as shown.
    const once = copy(checkout);
    const deletion = JSON.stringify(checkout.body.search!.oneMinimal.deletions[0]!.kept);
    once.evidence.counterfactuals = once.evidence.counterfactuals.filter((row: Any, index: number, rows: Any[]) => JSON.stringify(row.kept) !== deletion || rows.findIndex((each) => JSON.stringify(each.kept) === deletion) === index);
    assert.equal(model.recount(once).needed, false);
  });

  test("a combination gets the answer of its own replays, and one that nobody tried gets none", () => {
    const ask = (...ids: string[]) => model.ask(checkout, new Set(ids));
    assert.deepEqual([ask("e03", "e06", "e09").verdict, ask("e03", "e06", "e09").rows.length >= 2], ["reproduces", true]);
    assert.equal(ask("e03", "e06").verdict, "clean");
    assert.equal(ask("e06", "e09").verdict, "invalid");
    assert.deepEqual([ask("e09").verdict, ask("e09").missing], ["inadmissible", [{ id: "e09", needs: "e06" }]]);
    assert.deepEqual([ask("e01", "e02", "e03", "e04").verdict, ask("e01", "e02", "e03", "e04").rows], ["not-replayed", []]);
    // Replays on a fresh start had the same events and another beginning, so they are no answer here.
    assert.ok(ask("e03", "e06", "e09").rows.every(({ purpose }: Any) => purpose !== "reset"));
    const odd = copy(checkout);
    odd.evidence.counterfactuals.filter((row: Any) => row.kept.join() === "e03,e06,e09" && row.purpose !== "reset")[0].fingerprint = "another";
    assert.deepEqual([model.ask(odd, new Set(["e03", "e06", "e09"])).verdict, model.ask(odd, new Set(["e03", "e06", "e09"])).reason], ["inconclusive", "its replays disagreed"]);
  });

  test("its figures are those of the benchmark, from the raw samples, and it states no median from too few", () => {
    for (const values of [[], [3], [1, 2, 3, 4], [5, 1, 4, 2, 3], Array.from({ length: 20 }, (_, index) => index * 1.5)]) assert.deepEqual(model.distribution(values), distributionOf(values));
    const parts = model.armsOf(measured);
    for (const { workload, arm, total, stages } of measured.evidence.summary) {
      const own = parts.find((part: Any) => part.workload === workload).arms.find((each: Any) => each.arm === arm);
      assert.deepEqual([own.total, Object.fromEntries(own.stages)], [total, stages]);
    }
    assert.equal(model.comparisonOf(measured), null);
    for (const most of [0.4, 7, 100, 101, 893.2, 12_345]) {
      const ticks = model.ticksTo(most);
      assert.ok(ticks[0] === 0 && ticks.at(-1) >= most && ticks.length >= 3 && ticks.length <= 7, `${most}: ${ticks}`);
    }
  });
});

describe("what the page shows", () => {
  test("a diagnosis: MOCK, 13 to 3, each deletion, the repairs, the cleanup", () => {
    const page = show(JSON.stringify(checkout));
    const text = page.text();
    for (const expected of ["MOCK", "No microVM ran", "matches both digests", "13", "3 events of 13 are enough", "all 40 that can happen were ruled out, each by 2 replays that agreed", "Of 40 shorter traces that can happen, 40 were replayed with at least 2 replays that agree, each on a branch of its own, and none gave the failure", "nothing was waiting for payment:O-1001", "one-reference-per-order", "Left behindnothing", "What this does not show"]) assert.ok(text.includes(expected), expected);
    assert.ok(!text.includes("LIVE") && !/\b(undefined|NaN|false|null)\b/.test(text));
    assert.equal(page.problems.hidden, true);
    assert.deepEqual(page.main.all().filter(({ tag }) => tag === "td").filter(({ children }) => (children[0] as Any)?.tag === "button").map(({ textContent }) => textContent.slice(1)), [
      "Pass", "Pass", "Pass", "Pass", "Fail", "Pass", "Pass", "Fail", "Fail", "Fail", "Pass", "Pass", "Pass", "Fail", "Fail", "Fail",
    ]);
  });

  test("ticking events asks the report again", () => {
    const page = show(JSON.stringify(checkout));
    const answer = () => page.main.find(({ className }) => className === "answer").textContent;
    const boxes = page.main.all().filter(({ tag }) => tag === "input");
    assert.deepEqual(boxes.map(({ checked }) => checked).flatMap((on, index) => (on ? [index + 1] : [])), [3, 6, 9]);
    assert.match(answer(), /The failure happens/);
    boxes[8]!.checked = false;
    boxes[8]!.fire("change");
    assert.match(answer(), /No failureWith 2 events of 13/);
    for (const index of [0, 1, 3]) boxes[index]!.checked = true;
    boxes[0]!.fire("change");
    assert.match(answer(), /Never replayed.*nothing is said about them/);
    page.main.button("everything").fire("click");
    assert.match(answer(), /No failureThat moment alone, with no event/);
    page.main.button("e06 + e09").fire("click");
    assert.equal(page.main.button("e06 + e09").attributes.get("aria-pressed"), "true");
    assert.match(answer(), /No failureWith 1 event of 13/);
  });

  test("it plays the search from the full trace to the witness, stops when asked, and stands still for who wants that", () => {
    const moving = openPage({ calm: false });
    moving.take([{ name: "d", source: JSON.stringify(checkout) }]);
    const lengths = [];
    const ticked = () => moving.main.all().filter(({ tag, checked }) => tag === "input" && checked).length;
    do lengths.push(ticked());
    while (moving.tick());
    assert.deepEqual(lengths, model.stepsOf(checkout).map((step: string[]) => step.length));
    assert.deepEqual([lengths[0], lengths.at(-1)], [13, 3]);
    moving.main.button("Play the search").fire("click");
    moving.tick();
    moving.main.button("Pause").fire("click");
    assert.equal(moving.tick(), false);
    assert.equal(show(JSON.stringify(checkout)).tick(), false);
  });

  test("a benchmark on MOCK shows both arms and compares nothing", () => {
    const text = show(JSON.stringify(measured)).text();
    for (const expected of ["MOCK", "Not compared: on MOCK a fork is a new process that is warmed up again", "Warm-up of 500 journal entries, 9 selections", "Both arms gave the same answers: all 180 replays"]) assert.ok(text.includes(expected), expected);
    assert.doesNotMatch(text, /times as long|faster|\b(undefined|NaN|null)\b/);
    const both = show(JSON.stringify(checkout), JSON.stringify(measured)).text();
    assert.ok(both.includes("Customer A is charged twice") && both.includes("Benchmark: fork a warm program"));
  });

  test("a report without a diagnosis says why, and shows no witness", async () => {
    const trace = readTrace(tracePath("checkout"));
    const incident = incidentOf("checkout");
    const [clean, cold, stopped] = await Promise.all([
      diagnosisOf("checkout", { trace: { ...trace, events: trace.events.slice(0, 3) } }),
      diagnosisOf("checkout", { incident: { ...incident, warmUp: incident.warmUp.slice(0, 1) } }),
      diagnosisOf("checkout", { maxRuns: 7 }),
    ]);
    for (const [report, expected] of [[clean, "do not give the declared failure"], [cold, "There is no diagnosis."], [stopped, "That each of them is needed was not shown"]] as const) {
      const text = show(JSON.stringify(report)).text();
      assert.ok(text.includes(expected), text.slice(0, 500));
      assert.doesNotMatch(text, /are enough to give the failure|undefined|NaN/);
    }
  });

  test("a live report is marked as one, by what the file says, and only then are the arms compared", () => {
    // Made up for this one test, and never written to a file. Nothing here ran on a cluster.
    const live = { build: "made-up", apiSha256: "0".repeat(64), memoryProof: { runId: "made-up-smoke", digest: "0".repeat(64), finishedAt: "" } };
    const provider = { kind: "virtax", label: "Virtax cluster", live: true, capturesMemory: true };
    const claimed = copy(measured);
    Object.assign(claimed.run, { live });
    Object.assign(claimed.body, { provider, forks: "memory" });
    claimed.evidence.comparison = { withheld: null, workloads: [] };
    claimed.evidence.samples.forEach((sample: Any) => (sample.totalMs = sample.arm === "fork" ? 100 + sample.pair : 200 + sample.pair));
    const text = show(JSON.stringify(sealBenchmark(claimed.run, claimed.body, claimed.evidence))).text();
    for (const expected of ["LIVE", "build made-up", "Smoke test made-up-smoke", "nothing signs it", "starting again took 1.97 times as long by the medians, and forking was faster in 5 of 5 pairs", "no promise for others"]) assert.ok(text.includes(expected), expected);
    assert.ok(!text.includes("MOCK"));
    const simulated = resealed(small, ({ body }) => Object.assign(body, { provider: { ...provider, live: false, capturesMemory: false }, forks: "memory" }));
    assert.match(show(simulated).text(), /^NOT LIVESimulated machines/);
  });
});

describe("files that are not what they should be", () => {
  test("a changed file is shown as changed, before anything else", () => {
    const changed = copy(checkout);
    changed.evidence.counterfactuals[0].ms.fork = 0.1;
    assert.match(show(JSON.stringify(changed)).text(), /^MOCK.{0,200}Changed file: this diagnosis does not match its digests/);
  });

  test("a report that contradicts itself is refused, however well it is sealed", () => {
    for (const [change, why] of [
      [({ body }) => (body.provider.live = true), /says it is from MOCK and claims live machines/],
      [({ body }) => (body.forks = "memory"), /says it is from MOCK/],
      [({ body }) => Object.assign(body, { provider: { kind: "virtax", label: "x", live: true, capturesMemory: true }, forks: "memory" }), /names no smoke test/],
      [({ body }) => (body.search.exact = null), /claims a global minimum that its search did not prove/],
      [({ body }) => (body.search.exact.unresolved = [["e01"]]), /claims a global minimum/],
      [({ body }) => (body.search.oneMinimal.proven = false), /claims a minimal witness that its search did not prove/],
      [({ body }) => (body.search.witness = null), /has no witness/],
      [({ body }) => (body.search.witness = ["e09", "e06", "e03"]), /the witness is no part of the trace in its order/],
      [({ body }) => (body.search.witness = ["e03", "nobody"]), /the witness is no part of the trace/],
      [({ body }) => (body.trace.events[1].id = "e01"), /has two events e01/],
      [({ body }) => (body.trace.events[0].deps = ["e13"]), /depends on no earlier one/],
      [({ evidence }) => (evidence.counterfactuals[4].kept = ["e02", "e01"]), /replay \d+ is no part of the trace/],
    ] as [(report: Any) => unknown, RegExp][]) {
      const page = show(resealed(checkout, change));
      assert.match(page.problems.textContent, why);
      assert.equal(page.text(), "");
    }
    const compared = copy(measured);
    compared.evidence.comparison.withheld = null;
    assert.match(show(JSON.stringify(sealBenchmark(compared.run, compared.body, compared.evidence))).problems.textContent, /compares the arms, and only a complete benchmark on a live cluster can/);
    for (const [change, why] of [
      [(samples: Any[]) => samples.slice(0, -1), /says that everything was measured, and lacks samples/],
      [(samples: Any[]) => [...samples.slice(0, -1), samples[0]], /has a sample twice, or one of a pair that was not asked for/],
      [(samples: Any[]) => [...samples.slice(0, -1), { ...samples.at(-1), pair: 99 }], /has a sample twice, or one of a pair that was not asked for/],
    ] as const) {
      const less = copy(measured);
      less.evidence.samples = change(less.evidence.samples);
      assert.match(show(JSON.stringify(sealBenchmark(less.run, less.body, less.evidence))).problems.textContent, why);
    }
  });

  test("what is no report is refused in words, and leaves the page as it was", () => {
    const page = show(JSON.stringify(small));
    const text = page.text();
    const deep = `{"body":{"schema":"rewind.diagnosis/1"},"x":${"[".repeat(200_000)}${"]".repeat(200_000)}}`;
    for (const [source, why] of [
      ["", /not JSON/], ["{", /not JSON/], ["null", /no diagnosis\.json/], ["[]", /no diagnosis\.json/], ['"rewind.diagnosis/1"', /no diagnosis\.json/], ['{"body":{"schema":{}}}', /no diagnosis\.json/],
      ['{"body":{"schema":"__proto__"}}', /no diagnosis\.json/], ['{"body":{"schema":"forklab.report/1"}}', /no diagnosis\.json/], ['{"body":{"schema":"rewind.diagnosis/1"}}', /report\.run has to be an object/],
      [" ".repeat(model.MOST_BYTES + 1), /larger than 20 MB/], [deep, /not JSON|report\.run/],
      [JSON.stringify({ ...small, body: { ...small.body, trace: { ...small.body.trace, events: Array(201).fill(small.body.trace.events[0]) } } }), /has 201 entries, and at most 200/],
    ] as const) {
      page.take([{ name: "odd.json", source }]);
      assert.match(page.problems.textContent, /^odd\.json was not opened\. /);
      assert.match(page.problems.textContent, why);
      assert.equal(page.text(), text);
    }
  });

  test("any part of a report replaced by something else is refused, or shown without breaking", () => {
    // One path for each place in the schema, so entries of a list are tried once.
    const places = new Map<string, (string | number)[]>();
    const walk = (value: Any, path: (string | number)[]) => {
      if (path.length > 0) places.set(path.map((key) => (typeof key === "number" ? "#" : key)).join("."), path);
      if (typeof value === "object" && value !== null) for (const key of Object.keys(value)) walk(value[key], [...path, Array.isArray(value) ? Number(key) : key]);
    };
    walk(small, []);
    assert.ok(places.size > 150, String(places.size));
    let refused = 0;
    let shown = 0;
    for (const [place, path] of places) {
      for (const other of [undefined, null, {}, [], "x", -1, [null], true]) {
        const changed = copy(small);
        const holder = path.slice(0, -1).reduce((value, key) => value[key], changed);
        holder[path.at(-1)!] = other;
        const page = show(JSON.stringify(changed));
        const says = page.problems.textContent;
        assert.ok(!says.includes("It could not be read"), `${place} = ${JSON.stringify(other)}: ${says}`);
        if (says === "") shown++;
        else refused++;
        assert.ok(says !== "" || page.text().includes("RewindLens") || page.text().includes("MOCK"), place);
      }
    }
    assert.ok(refused > 700 && shown > 50, `${refused} refused, ${shown} shown`);
  });
});

describe("text that would like to be more than text", () => {
  const HOSTILE = `<img src=x onerror="alert(1)"></script><script>alert(2)</script>javascript:alert(3)\u202egnp.exe`;

  test("whatever a report says is shown as it is written, in no element, attribute or link of its own", () => {
    // Every text of the report that has no fixed meaning, names of args included.
    const fixed = new Set(["schema", "kind", "forks", "claim", "outcome", "verdict", "purpose", "by", "arm", "confidence", "provenance", "fullTrace", "test"]);
    let count = 0;
    // The same text becomes the same one wherever it stands. The page counts again what belongs together, by the names in the report.
    const numbers = new Map<string, number>();
    const numberOf = (text: string) => numbers.get(text) ?? (numbers.set(text, numbers.size + 1), numbers.size);
    const poison = (value: Any, key: string): Any => {
      if (typeof value === "string") return fixed.has(key) || /^([0-9a-f]{64}|e\d\d|s\d+)$/.test(value) ? value : (count++, `${HOSTILE}${numberOf(value)}`);
      if (Array.isArray(value)) return value.map((each) => poison(each, key));
      if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([name, each]) => [key === "args" ? `${HOSTILE}${name}` : name, poison(each, name)]));
      return value;
    };
    const poisoned = resealed(checkout, (report) => Object.assign(report, poison(report, "")));
    const page = show(poisoned);
    assert.equal(page.problems.textContent, "");
    assert.ok(count > 500);
    const allowed = new Set(["div", "p", "strong", "h1", "h2", "h3", "span", "b", "i", "br", "section", "header", "ol", "ul", "li", "label", "input", "button", "dl", "dt", "dd", "table", "caption", "thead", "tbody", "tr", "th", "td", "details", "summary", "figure", "small"]);
    const elements = page.main.all().slice(1);
    assert.deepEqual([...new Set(elements.map(({ tag }) => tag))].filter((tag) => !allowed.has(tag)), []);
    const names = new Set(elements.flatMap(({ attributes }) => [...attributes.keys()]));
    assert.deepEqual([...names].filter((name) => !["class", "type", "scope", "id", "role", "tabindex"].includes(name) && !name.startsWith("aria-")), []);
    // A report's text reaches labels for screen readers, and no attribute with a meaning.
    for (const { attributes, styles } of elements) {
      for (const [name, value] of attributes) assert.ok(name === "aria-label" || !value.includes("alert"), name);
      for (const value of styles.values()) assert.match(value, /^\d+(\.\d+)?(e-\d+)?%$/);
    }
    const text = page.text();
    assert.ok(text.includes('<img src=x onerror="alert(1)"></script><script>alert(2)</script>javascript:alert(3)\\u202egnp.exe'));
    assert.ok(!text.includes("\u202e"));
  });

  test("a report inside the page cannot end the block it is in", () => {
    const source = resealed(small, ({ body }) => (body.trace.title = `${HOSTILE} $& $' <!-- <script>`));
    const page = withReports(PAGE, [{ name: HOSTILE, source }]);
    assert.equal(page.match(/<script/g)!.length, 3);
    assert.equal(page.match(/<\/script/g)!.length, 3);
    assert.equal(page.match(/<!--/g)!.length, PAGE.match(/<!--/g)!.length);
    assert.deepEqual(JSON.parse(scriptOf("embedded", page)), [{ name: HOSTILE, source }]);
    assert.equal(policyOf(page), policyOf(PAGE));
    assert.match(openPage({ embedded: scriptOf("embedded", page) }).text(), /MOCK/);
    assert.throws(() => withReports(page, []), /no place for reports/);
  });
});

describe("the file itself", () => {
  test("allows its own style and scripts by digest, and no network", () => {
    const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(PAGE)![1]!;
    assert.equal(policy, policyOf(PAGE), "run `npm run viewer:seal` after a change to viewer/index.html");
    assert.match(policy, /^default-src 'none'; script-src 'sha256-\S+' 'sha256-\S+'; style-src 'sha256-\S+'; base-uri 'none'; form-action 'none'$/);
    assert.doesNotMatch(PAGE, /https?:|\/\/[a-z]+\.|@import|url\(|<link|<iframe|<img|\ssrc=|\shref=|\sstyle=|\son[a-z]+=/i);
    assert.doesNotMatch(PAGE, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|import\(|localStorage|sessionStorage|indexedDB|document\.cookie|postMessage|window\.open|location\b/);
  });

  test("holds no report and no figure of its own", () => {
    assert.equal(scriptOf("embedded"), "null");
    assert.doesNotMatch(PAGE, /O-1001|e03|SELLER|Customer A/);
    assert.equal(openPage().text(), "");
  });

  test("its texts stand out enough from what is behind them, in light and dark", () => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255).map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (one: string, two: string) => {
      const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a);
      return (light! + 0.05) / (dark! + 0.05);
    };
    const [light, dark] = [...PAGE.matchAll(/:root \{([^}]*)\}/g)].map(([, block]) => Object.fromEntries([...block!.matchAll(/--([a-z-]+): (#[0-9a-f]{6})/g)].map(([, name, hex]) => [name, hex!])));
    for (const tokens of [light!, { ...light!, ...dark! }]) {
      for (const [text, behind] of [["ink", "bg"], ["ink", "panel"], ["muted", "bg"], ["muted", "panel"], ["accent", "bg"], ["accent", "panel"], ["on-accent", "accent"], ["on-mock", "mock"], ["on-mock", "mock-stripe"], ["on-live", "live"], ...["bad", "good", "idle", "warn"].flatMap((tone) => [[tone, `${tone}-soft`], [tone, "bg"], ["ink", `${tone}-soft`], ["muted", `${tone}-soft`]])] as [string, string][]) {
        assert.ok(contrast(tokens[text]!, tokens[behind]!) >= 4.5, `${text} on ${behind}: ${contrast(tokens[text]!, tokens[behind]!).toFixed(2)}`);
      }
    }
  });
});
