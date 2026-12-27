import { adapterOf } from "../causal/adapter.ts";
import type { Trace } from "../causal/trace.ts";
import type { Incident } from "../incidents/incident.ts";
import { ContainerLab } from "../providers/container/container-lab.ts";
import { MockLab } from "../providers/mock/mock-lab.ts";
import type { Vocabulary } from "./reading.ts";

/** What one application of this repository can say while it is replayed. `isReviewed` holds it to the code that was read. */
interface Sentences {
  readonly tasks: readonly string[];
  readonly notes: readonly string[];
  /** What it waits for, as in "nothing was waiting for risk:O-1001". */
  readonly refusals: readonly string[];
  readonly invariants: readonly string[];
  readonly checks: readonly string[];
  readonly continuity?: readonly string[];
  /** What its answers over HTTP say besides the names in its events. */
  readonly answers?: readonly string[];
}

/**
 * Written down here from the applications, which are read again whenever one of them changes. In a sentence, `<name>` stands
 * for a name out of the incident's own events, `<ref>` for one with a number to it, `<n>` for a whole number and `<json>`
 * for an answer made of such names and numbers and of the words in `answers`.
 */
const SENTENCES: Readonly<Record<string, Sentences>> = {
  checkout: {
    tasks: ["checkout of <name> by <name>"],
    notes: [
      "<name> is paid already", "<name> is being paid already", "<name> is refused, no <name> left", "<name> asks for a risk check", "<name> got no answer about <ref> and can be tried again",
      "<name> is paid by <ref>", "the gateway knows <ref> and takes nothing", "the gateway takes <n> for <ref>", "<name> was paid already", "<name> is paid, says the gateway", "<name> looks around", "healthy", "<n> items in stock",
    ],
    refusals: ["nothing was waiting for risk:<name>", "nothing was waiting for payment:<name>", "the gateway never took <ref>"],
    invariants: ["one-charge-per-order", "paid-means-charged", "charged-the-price", "charge-has-an-order", "stock-adds-up"],
    checks: ["orders-and-cents", "stock", "invariants", "money-taken", "order-not-paid-yet", "payment-in-flight", "attempt-without-answer", "suspended-checkout"],
  },
  inventory: {
    tasks: ["reservation <name>", "refresh of <name>"],
    notes: [
      "<name> is refused, the cache has no <name> left", "<name> gets a <name>, the cache now has <n>", "<name> is written, the database now has <n> <name>", "<name> is being refreshed already",
      "a refresh reads <n> <name>", "the refresh sets the cache to <n> <name>", "<n> reservations to write", "the page shows <n> <name>", "<name> has a new price", "alive",
    ],
    refusals: ["nothing was waiting for refresh:<name>"],
    invariants: ["no-oversell", "units-add-up", "reserved-once"],
    checks: ["reserved", "refused", "invariants", "console-in-cache", "refresh-in-flight", "suspended-refresh", "earlier-reservation", "one-reserved", "one-refused"],
  },
  payouts: {
    tasks: ["payout <name>"],
    notes: [
      "the journal has <n> entries", "<name> is refused, <name> has <n>", "<name> of <n> passes, <name> has <n>", "<name> is paid, <name> has <n> left", "<name> has <n>", "the statement of <name> shows <n>", "new rates", "alive",
    ],
    refusals: ["nothing was waiting for bank:<name>"],
    invariants: ["no-overdraft", "books-balance", "paid-once"],
    checks: ["paid", "refused", "balances", "invariants", "journal-read", "payout-pending", "suspended-payout"],
  },
  orders: {
    tasks: ["health check", "catalog", "order <name>", "delivery of <n> <name>", "price of <name>"],
    notes: ["<task>: <n> <json>", "<task> waits at order:<name>:stock-read, having read <json>", "<task> waits for a lock in the database"],
    refusals: ["nothing was waiting at order:<name>:stock-read"],
    invariants: ["no-oversell", "stock-adds-up", "orders-are-whole"],
    checks: ["orders", "available", "answers", "invariants", "request-under-way", "stock-it-has-read", "transaction-is-open", "its-last-statement", "nothing-of-it-is-written", "stock", "one-order"],
    continuity: [
      "application.process", "application.started", "postgres.process", "postgres.started", "postgres.system",
      ...["shop-1", "shop-2"].flatMap((session) => ["backend", "connected", "last-statement-began", "transaction", "transaction-began", "transaction-id"].map((mark) => `${session}.${mark}`)),
    ],
    answers: ["order", "status", "confirmed", "confirmed before", "error", "sold out", "missing", "busy", "no such thing", "sku", "price", "buyable", "units", "ok"],
  },
  holds: {
    tasks: ["health check", "catalog", "checkout <name>", "cancellation of <name>", "delivery of <n> <name>", "price of <name>"],
    notes: ["<task>: <n> <json>", "<task> waits at order:<name>:card, having read <json>", "<task> waits at order:<name>:paid, having read <json>", "<task> waits for a lock in the database"],
    refusals: ["nothing was waiting at order:<name>:card", "nothing was waiting at order:<name>:paid"],
    invariants: ["no-oversell", "stock-adds-up", "holds-are-of-orders"],
    checks: ["paid", "on-hand", "answers", "invariants", "request-under-way", "card-is-being-checked", "the-last-one-is-held", "no-transaction-is-open", "one-paid"],
    continuity: [
      "application.process", "application.started", "postgres.process", "postgres.started", "postgres.system",
      ...["shop-1", "shop-2"].flatMap((session) => ["backend", "connected", "last-statement-began", "transaction", "transaction-began", "transaction-id"].map((mark) => `${session}.${mark}`)),
    ],
    answers: ["order", "status", "pending", "paid", "cancelled", "error", "sold out", "too late", "busy", "no such thing", "sku", "price", "units", "ok"],
  },
};

const LABELS: readonly string[] = [new MockLab().info.label, ContainerLab.label, "Virtax cluster"];

/** What the engine itself says when it ends early. Any other problem can hold the words of a cluster, a program or a file. */
const ENDED = "the (?:budget of \\d+ replays|limit of \\d+ ms) is used up";
const VERDICT = "(?:reproduces|clean|other-failure|invalid|inconclusive)";
/** What the engine says about replays, in none but its own words. */
const OWN_REASONS: readonly string[] = [
  "an event it depends on is missing",
  `not deterministic: two replays of the same events (?:were both "${VERDICT}" with different (?:observations|checks failing)|gave "${VERDICT}" and "${VERDICT}")`,
];

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
const anyOf = (texts: Iterable<string>) => `(?:${[...texts].map(escaped).join("|")})`;
const only = (pattern: string) => {
  const form = new RegExp(`^(?:${pattern})$`);
  return (text: string) => form.test(text);
};
const among = (texts: Iterable<string>) => {
  const known = new Set(texts);
  return (text: string) => known.has(text);
};

/** As `newRunId` in src/cli.ts makes them. Any other is a name that somebody gave. */
const isGeneratedRunId = only("\\d{8}T\\d{6}Z-[0-9a-f]{8}");

/** Every word that a report about this incident can be made of. An incident without sentences has none. */
export function vocabularyOf(incident: Incident, recording: Trace): Vocabulary {
  const { tasks, notes, refusals, invariants, checks, continuity = [], answers = [] } = SENTENCES[incident.id]!;
  const rehearsed = [...incident.ordinary.events, ...incident.cleanRoom.events];
  const everything = [...incident.warmUp, ...recording.events, ...rehearsed];
  const names = new Set([recording.failure.subject, ...everything.flatMap(({ args }) => Object.values(args).filter((value) => typeof value === "string"))]);
  const events = recording.events.map(({ id }) => id);

  const name = anyOf(names);
  const subject = `${name}(?:#\\d{1,2})?`;
  const holes: Readonly<Record<string, string>> = { "<name>": name, "<ref>": `${name}#\\d{1,2}`, "<n>": "-?\\d{1,12}" };
  const fill = (sentence: string): string => sentence.split(/(<\w+>)/).map((part) => (part === "<task>" ? task : part === "<json>" ? "(.+)" : (holes[part] ?? escaped(part)))).join("");
  const task: string = `(?:${tasks.map(fill).join("|")})`;
  const refusal = `(?:${refusals.map(fill).join("|")})`;
  const event = anyOf(events);
  const failure = `${anyOf(invariants)} of ${subject}, found -?\\d{1,12}`;
  const own = `(?:${OWN_REASONS.join("|")}|${event} cannot happen: ${refusal}|${failure}(?:, ${failure})*)`;
  const reason = `(?:${own}|only \\d+ of \\d+ replays gave an answer: ${own})`;

  const words = new Set([...names, ...answers]);
  const forms = notes.map((note) => new RegExp(`^${fill(note)}$`));
  return {
    "run id": isGeneratedRunId,
    provider: among(LABELS),
    incident: among([incident.id]),
    "incident title": among([incident.title]),
    adapter: among([adapterOf(incident).id]),
    "trace title": among([recording.title]),
    event: among(events),
    "rehearsed event": among([...events, ...rehearsed.map(({ id }) => id)]),
    action: among(recording.events.map(({ action }) => action)),
    "argument name": among(recording.events.flatMap(({ args }) => Object.keys(args))),
    argument: among(names),
    invariant: among(invariants),
    subject: only(subject),
    task: only(task),
    note: (text) => forms.some((form) => form.exec(text)?.slice(1).every((json) => isAnswer(json, words)) ?? false),
    refusal: only(refusal),
    check: among(checks),
    continuity: among(continuity),
    reason: only(reason),
    missing: only(`only (?:the captured state|${event}(?: ${event})*): ${reason}|the search did not get this far|the search ended before every deletion of this witness was replayed|without ${event}: ${reason}|the witness itself: (?:${reason}|${VERDICT})`),
    stopped: only(ENDED),
    // What is said of a rehearsal that shows nothing. Its own reasons stand there only when they are the engine's, or the application's as known here.
    problem: only(`(?:the rehearsals without a repair|intervention ${anyOf(incident.interventions.map(({ id }) => id))}) could not be judged: ${reason}|the search ended early: ${ENDED}|the time limit of \\d+ ms is used up|whether a shorter trace gives the failure is not known: \\d+ of them gave no answer to rely on`),
    "search problem": () => false,
    repair: among(incident.interventions.map(({ id }) => id)),
    "repair title": among(incident.interventions.map(({ title }) => title)),
    hypothesis: among(incident.interventions.map(({ hypothesis }) => hypothesis)),
    provenance: among([...incident.interventions.map(({ provenance }) => provenance), "none"]),
  };
}

/** An answer in JSON, as `JSON.stringify` writes it, in which every text and every name of a field is one of these words. */
function isAnswer(text: string, words: ReadonlySet<string>): boolean {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return false;
  }
  const known = (value: unknown): boolean =>
    typeof value === "string" ? words.has(value) : typeof value !== "object" || value === null || Object.entries(value).every(([name, each]) => (Array.isArray(value) || words.has(name)) && known(each));
  // Anything written twice or in another way would be lost to `JSON.parse`, and so not have been looked at.
  return JSON.stringify(answer) === text && known(answer);
}
