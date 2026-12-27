// The passages of the documentation that cite recorded runs, written from docs/evidence.json, so that no figure is typed.
import type { PublicEvidence, PublicRun } from "./projection.ts";

type Of<Kind extends PublicRun["kind"]> = Extract<PublicRun, { kind: Kind }>;
export const run = <Kind extends PublicRun["kind"]>({ runs }: PublicEvidence, kind: Kind, name: string): Of<Kind> => {
  const found = runs.find((each): each is Of<Kind> => each.name === name && each.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} is called ${name}`);
  return found;
};
export const seconds = (ms: number): string => `${(ms / 1000).toFixed(3)} s`;
export const times = (ratio: number): string => `${ratio.toFixed(2)}×`;
const count = (value: number): string => value.toLocaleString("en-US");
const row = (...cells: readonly (string | number)[]): string => `| ${cells.join(" | ")} |`;

/** The names of the passages, and what is in each. A passage stands between `<!-- evidence:name -->` and `<!-- /evidence:name -->`. */
export function passages(evidence: PublicEvidence): Readonly<Record<string, string>> {
  const [checkout, inventory, orders] = (["live-checkout", "live-inventory", "live-v6-afd0b72-orders"] as const).map((name) => run(evidence, "diagnosis", name)) as [Of<"diagnosis">, Of<"diagnosis">, Of<"diagnosis">];
  const reproduced = run(evidence, "diagnosis", "live-v6-afd0b72-reproduce");
  const earlier = (["live-v3-hardening-orders", "live-v3-orders"] as const).map((name) => run(evidence, "diagnosis", name));
  const [cold, prepared] = (["live-benchmark", "live-v6-afd0b72-prepared-benchmark"] as const).map((name) => run(evidence, "benchmark", name)) as [Of<"benchmark">, Of<"benchmark">];
  const [fromImage, fromCopy, spread] = [cold.figures!, prepared.figures!, prepared.prepared!];
  const each = spread.eachReplayWithAllOfThatMs;
  const historic = run(evidence, "benchmark", "live-v3-pristine-full");
  const previous = run(evidence, "benchmark", "live-v5-ff3da42-prepared-benchmark");
  const disk = run(evidence, "benchmark", "live-v5-ff3da42-disk-compare");
  const { versions, guest } = evidence;

  const claimOf = (it: Of<"diagnosis">): string => {
    if (it.outcome === "inconclusive" && it.claim === "reproduces") return `The captured moment clean ${it.byVerdict.clean} times, the failure ${it.byVerdict.reproduces} times. Inconclusive as a diagnosis, by its budget of ${it.budget}`;
    if (it.outcome === "inconclusive") return `Inconclusive: the budget of ${it.budget} was used up. ${it.events} → ${it.witness}, 1-minimal, and no global minimum claimed`;
    return it.claim === "global-minimum" ? `${it.events} → ${it.witness}, the global minimum for this trace: all ${it.shorterReplayed} shorter selections that can happen were ${it.confirmations === undefined ? "replayed" : `ruled out, each by ${it.confirmations} replays that agreed`}` : `${it.events} → ${it.witness}, 1-minimal: without any one of them it is gone. Whether something shorter would do is not known`;
  };
  const outcomeOf = (it: Of<"benchmark">): string => {
    if (it.outcome === "inconclusive") return it.replays.made === 0 ? "Inconclusive before the first sample. No claim about speed" : `Inconclusive: ${it.replays.asTheDiagnosis}/${it.replays.made} replays as the diagnosis had them. No claim about speed`;
    const { figures } = it;
    return figures === null ? `${it.replays.asTheDiagnosis}/${it.replays.made} replays matched. One pair, so nothing is compared` : `${it.replays.asTheDiagnosis}/${it.replays.made} replays matched. Medians ${seconds(figures.medianForkMs)} and ${seconds(figures.medianRestartMs)}; fork faster in ${figures.pairsWonByFork}/${it.pairs!.length} pairs`;
  };
  const cleaned = ({ cleanup }: PublicRun): string => `${cleanup.removed} removed, ${cleanup.left} left`;
  const runsOf = <Kind extends PublicRun["kind"]>(kind: Kind) => evidence.runs.filter((it): it is Of<Kind> => it.kind === kind);
  const version = ({ version: name, commit }: PublicRun): string => `${name} \`${commit}\``;

  return {
    summary: [
      "> **Recorded on real Virtax on 26 and 27 December 2026, each by the version named below.** The checks of memory, disk, isolation and",
      `> egress passed. \`checkout\` went from ${checkout.events} events to exactly ${checkout.witness}, \`inventory\` from ${inventory.events} to ${inventory.witness} (1-minimal), and \`orders\`, on a real`,
      `> PostgreSQL, from ${orders.events} to exactly ${orders.witness}, where ${orders.marks!.same}/${orders.marks!.forks} forks had all ${orders.marks!.marks} marks of the captured moment.`,
      `> Starting again took ${times(fromImage.ratioOfMedians)} as long as forking when every start made its disk from the image, and ${times(fromCopy.medianOfPairRatios)} as long`,
      `> when both arms copied a disk that was prepared once. These are two comparisons with different opponents, each of one trace on`,
      `> one host. They are no promise for other work. All incidents are synthetic. Version \`${orders.commit}\` ran signed smoke checks,`,
      "> the PostgreSQL diagnosis and the prepared-disk comparison. The local **MOCK** provider builds state anew, and is",
      "> no evidence of captured memory or of speed.",
    ].join("\n"),

    runs: [
      "Every figure here is taken from a report of its run by [scripts/build-evidence.ts](scripts/build-evidence.ts) and is in",
      "[docs/evidence.json](docs/evidence.json). The reports themselves name machines and a cluster, and are not public. Eight versions made them,",
      "and **a run says nothing about a later version**, the code beside this file included:",
      "",
      ...Object.entries(versions).map(([name, { commits, what }]) => `- **${name}**, ${what}: \`${commits.replace(" to ", "` to `")}\``),
      "",
      "| Diagnosis | Version | Run | Result | Replays | Time | Cleanup |",
      "| - | - | - | - | -: | -: | - |",
      ...runsOf("diagnosis").map((it) => row(it.incident, version(it), `\`${it.runId}\``, claimOf(it) + (it.marks === null ? "" : `. ${it.marks.same}/${it.marks.forks} forks had all ${it.marks.marks} marks`), it.replays, seconds(it.durationMs), cleaned(it))),
      "",
      "| Smoke test | Version | Run | Result | Cleanup |",
      "| - | - | - | - | - |",
      ...runsOf("smoke").map((it) => row(it.image, version(it), `\`${it.runId}\``, `${it.proofs.join(", ").replace(/, (\w+)$/, " and $1")}: ${it.checksPassed}/${it.checksPassed} checks passed`, cleaned(it))),
      "",
      "### Forking against starting again",
      "",
      `Both comparisons replay the same selections of \`${cold.incident}\` in both arms, with a journal of ${count(cold.workloads[0]!)} entries to warm up on and ${cold.parallel} replays at once.`,
      "They differ in what a start costs, so **neither figure may be read as the other**.",
      "",
      "| | Every start makes its disk from the image | Both arms copy a disk that was prepared once |",
      "| - | -: | -: |",
      row("Version, run", `${version(cold)}, \`${cold.runId}\``, `${version(prepared)}, \`${prepared.runId}\``),
      row("Replays as the diagnosis had them", `${cold.replays.asTheDiagnosis}/${cold.replays.made}`, `${prepared.replays.asTheDiagnosis}/${prepared.replays.made}`),
      row("Median of the fork arm", seconds(fromImage.medianForkMs), seconds(fromCopy.medianForkMs)),
      row("Median of the restart arm", seconds(fromImage.medianRestartMs), seconds(fromCopy.medianRestartMs)),
      row("**Median of the ratios of the pairs**", `**${times(fromImage.medianOfPairRatios)}**`, `**${times(fromCopy.medianOfPairRatios)}**`),
      row("Ratio of the two medians", times(fromImage.ratioOfMedians), times(fromCopy.ratioOfMedians)),
      row("With the preparing charged in full to each arm", "–", times(Math.round((each.restart / each.fork) * 100) / 100)),
      row("Pairs in which forking was faster", `${fromImage.pairsWonByFork}/${cold.pairs!.length}`, `${fromCopy.pairsWonByFork}/${prepared.pairs!.length}`),
      row("Cleanup", cleaned(cold), cleaned(prepared)),
      "",
      `Preparing the disk took ${seconds(spread.preparingMs)}, and removing it ${seconds(spread.removingMs)}. Both are in the time of neither arm, and charged in full to each in the`,
      `line that says so: ${seconds(each.fork)} for a replay by a fork, and ${seconds(each.restart)} by a restart.`,
      "",
      "All attempts, those without an answer included:",
      "",
      "| Benchmark | Version | Configuration | Outcome | Cleanup |",
      "| - | - | - | - | - |",
      ...runsOf("benchmark").map((it) => row(`\`${it.runId}\``, version(it), `${it.workloads.length === 0 ? "" : `${it.workloads.map(count).join(" and ")} entries, `}${it.pairsAsked} ${it.pairsAsked === 1 ? "pair" : "pairs"}, ${it.parallel} at once, disk ${it.disk}`, outcomeOf(it), cleaned(it))),
    ].join("\n"),

    prepared: [
      `**Version ${prepared.version} (\`${prepared.commit}\`) ran it on Virtax on 27 December 2026**, run \`${prepared.runId}\`: ${prepared.pairs!.length} pairs, a journal of ${count(prepared.workloads[0]!)} entries,`,
      `${prepared.replays.asTheDiagnosis}/${prepared.replays.made} replays as the diagnosis had them. The median was ${seconds(fromCopy.medianForkMs)} for the fork arm and ${seconds(fromCopy.medianRestartMs)} for the restart arm, and`,
      `forking was faster in ${fromCopy.pairsWonByFork}/${prepared.pairs!.length} pairs. Three figures follow, and they are not the same thing:`,
      "",
      `- **${times(fromCopy.medianOfPairRatios)}** is the median of the ratios of the pairs. It is the one to cite, since the two arms of a pair ran next to each other.`,
      `- ${times(fromCopy.ratioOfMedians)} is the ratio of the two medians.`,
      `- ${times(Math.round((each.restart / each.fork) * 100) / 100)} is what is left for each replay when the preparing (${seconds(spread.preparingMs)}) and the removing (${seconds(spread.removingMs)}) of the disk are charged in full to each arm.`,
      "",
      `${prepared.cleanup.removed} resources were removed, and ${prepared.cleanup.left} left. The other live result, ${times(fromImage.ratioOfMedians)}, is of the`,
      "original mode, in which every restart made its disk from the image. Neither may be read as the other, and neither holds for other work.",
      `Earlier version B measured ${times(historic.figures!.medianOfPairRatios)} paired, ${times(historic.figures!.ratioOfMedians)} ratio of medians and ${times(historic.prepared!.eachReplayWithAllOfThatMs.restart / historic.prepared!.eachReplayWithAllOfThatMs.fork)} including preparation. Version G measured ${times(previous.figures!.medianOfPairRatios)} paired, ${times(previous.figures!.ratioOfMedians)} ratio of medians and ${times(previous.prepared!.eachReplayWithAllOfThatMs.restart / previous.prepared!.eachReplayWithAllOfThatMs.fork)} including preparation.`,
      "",
      `A separate one-pair content check on version G compared ${count(disk.diskContents!.files)} files and ${count(disk.diskContents!.bytes)} bytes before and after the benchmark, with matching per-entry hashes. Volatile paths are excluded: this is not a whole-device hash. ${disk.replays.asTheDiagnosis}/${disk.replays.made} replays matched; ${cleaned(disk)}. One pair is not a timing comparison.`,
    ].join("\n"),

    guest: [
      `**Version ${orders.version} (\`${orders.commit}\`) ran on Virtax on ${Number(orders.startedAt.slice(8, 10))} December 2026**, in the published image for x86-64:`,
      "",
      "```text",
      guest.image,
      "```",
      "",
      `Its smoke test passed (\`${run(evidence, "smoke", "live-v6-afd0b72-smoke").runId}\`), \`reproduce\` found the captured moment clean and the failure from it, each ${reproduced.byVerdict.reproduces} times`,
      `(\`${reproduced.runId}\`), and \`orders\` was diagnosed (\`${orders.runId}\`): ${orders.events} events to exactly ${orders.witness}, with all ${orders.shorterReplayed} shorter`,
      `selections that can happen replayed. ${orders.marks!.same}/${orders.marks!.forks} forks had all ${orders.marks!.marks} marks of the captured moment. ${orders.replays} replays, ${orders.cleanup.removed} resources removed, ${orders.cleanup.left} left.`,
      "",
      `**${guest.scanner} knew of ${guest.knownFindings === 0 ? "nothing" : guest.knownFindings} in that image on ${guest.scannedAt.slice(0, 10)}**, in ${guest.packages.alpine} packages of Alpine and ${guest.packages.npm} of npm. That is no proof that it has no holes.`,
      "",
      `Versions ${earlier.map((it) => `${it.version} (\`${it.commit}\`, \`${it.runId}\`)`).join(" and ")} had come to the same conclusions before, each with an`,
      "agent of its own. Nothing else in the conclusions of the three differs, and so nothing else in what their digests cover.",
      "",
      "The data is synthetic and the PostgreSQL is real. It was no incident in production. The agent comes in with the machine's command,",
      "so a change to it needs no other image. What a version has not run on a cluster is not shown there by an earlier one.",
    ].join("\n"),
  };
}

/** Which file holds which passages. */
export const PLACES: Readonly<Record<string, readonly string[]>> = {
  "README.md": ["summary", "runs"],
  "guides/prepared-disk-benchmark.md": ["prepared"],
  "guides/postgres-guest.md": ["guest"],
};

/** A file with its passages written anew. Everything outside them stays as it is. */
export function withPassages(text: string, names: readonly string[], written: Readonly<Record<string, string>>): string {
  return names.reduce((whole, name) => {
    const [begin, end] = [`<!-- evidence:${name} -->\n`, `\n<!-- /evidence:${name} -->`];
    const [from, to] = [whole.indexOf(begin), whole.indexOf(end)];
    if (from === -1 || to < from) throw new Error(`there is no place for the passage ${name}`);
    return whole.slice(0, from + begin.length) + written[name]! + whole.slice(to);
  }, text);
}

/** Every time, ratio and count of a live run that a text cites: 41.299 s, 1.79× and 108/108. */
export const figuresIn = (text: string): string[] => [...new Set(text.match(/(?<![\w./-])(?:\d+\.\d{3} s\b|\d+\.\d+ ?×|\d+\/\d+)(?![\w/])/g) ?? [])];
