import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, sha256 } from "../core/canonical.ts";
import type { Check, JudgeContext, Scenario, Step, Subject } from "../experiment/subject.ts";

const FIXTURE = join(import.meta.dirname, "../../fixtures/checkout");
const FILES = ["app/checkout.mjs", "harness/drive.mjs", "state/gateway.json", "state/shop.json"];
const STATE = ["state/gateway.json", "state/shop.json"];
const COMMAND = ["node", "harness/drive.mjs"];

type Sku = "LAMP" | "MUG" | "TEAPOT";

interface Request {
  readonly key: string;
  readonly customer: string;
  readonly sku: Sku;
  readonly quantity: number;
  readonly fault?: "lose-response" | "decline";
}

/** What the books have to say once the requests are done, for one customer and one product. */
interface Expected {
  readonly responses: readonly string[];
  readonly customer: string;
  readonly orders: number;
  readonly charges: number;
  /** In cents. Worked out here by hand, never read from the program under test. */
  readonly charged: number;
  readonly sku: Sku;
  readonly stock: number;
}

interface Observation {
  readonly responses: string[];
  readonly stock: Record<string, number>;
  readonly orders: { customer: string; amount: number }[];
  readonly charges: { customer: string; amount: number }[];
}

/**
 * The incident: customer-a buys a lamp, the gateway takes the money, and its answer is lost. The shop is captured with
 * that payment in doubt, before the customer tries again. customer-b's finished order is there to be left alone.
 */
const incident = step(
  "incident",
  "A payment is taken and the gateway's answer is lost",
  [
    { key: "K-0900", customer: "customer-b", sku: "MUG", quantity: 1 },
    { key: "K-1001", customer: "customer-a", sku: "LAMP", quantity: 1, fault: "lose-response" },
  ],
  { responses: ["confirmed", "pending"], customer: "customer-a", orders: 0, charges: 1, charged: 4200, sku: "LAMP", stock: 4 },
  { persist: true },
);

const teapot = (key: string, customer: string, fault?: Request["fault"]): Request => ({
  key,
  customer,
  sku: "TEAPOT",
  quantity: 1,
  ...(fault === undefined ? {} : { fault }),
});

const scenarios: Scenario[] = [
  {
    kind: "defect",
    ...step(
      "lost-response-from-clean-order",
      "A new order whose first answer is lost is charged once",
      [teapot("K-2001", "customer-c", "lose-response"), teapot("K-2001", "customer-c")],
      { responses: ["pending", "confirmed"], customer: "customer-c", orders: 1, charges: 1, charged: 3000, sku: "TEAPOT", stock: 9 },
    ),
  },
  {
    kind: "regression",
    ...step(
      "two-identical-orders",
      "One customer placing the same order twice pays twice",
      [teapot("K-3001", "customer-d"), teapot("K-3002", "customer-d")],
      { responses: ["confirmed", "confirmed"], customer: "customer-d", orders: 2, charges: 2, charged: 6000, sku: "TEAPOT", stock: 8 },
    ),
  },
  {
    kind: "regression",
    ...step(
      "repeat-of-finished-order",
      "Sending a finished order again changes nothing",
      [{ key: "K-0900", customer: "customer-b", sku: "MUG", quantity: 1 }],
      { responses: ["confirmed"], customer: "customer-b", orders: 1, charges: 1, charged: 1200, sku: "MUG", stock: 9 },
    ),
  },
  {
    kind: "regression",
    ...step(
      "declined-then-paid",
      "A declined order gives its stock back and can be paid later",
      [teapot("K-4001", "customer-e", "decline"), teapot("K-4001", "customer-e")],
      { responses: ["rejected", "confirmed"], customer: "customer-e", orders: 1, charges: 1, charged: 3000, sku: "TEAPOT", stock: 9 },
    ),
  },
  {
    kind: "regression",
    ...step(
      "out-of-stock",
      "An order larger than the stock is refused and not charged",
      [{ key: "K-5001", customer: "customer-f", sku: "TEAPOT", quantity: 99 }],
      { responses: ["rejected"], customer: "customer-f", orders: 0, charges: 0, charged: 0, sku: "TEAPOT", stock: 10 },
    ),
  },
  {
    kind: "defect",
    ...step(
      "captured-incident-retry",
      "The customer from the incident retries and is charged once in all",
      [{ key: "K-1001", customer: "customer-a", sku: "LAMP", quantity: 1 }],
      { responses: ["confirmed"], customer: "customer-a", orders: 1, charges: 1, charged: 4200, sku: "LAMP", stock: 4 },
      { persist: true },
    ),
  },
];

export async function checkoutSubject(): Promise<Subject> {
  const files = await Promise.all(FILES.map(async (path) => [path, await readFile(join(FIXTURE, path))] as const));
  return {
    id: "synthetic-checkout",
    synthetic: true,
    files: new Map(files),
    editable: ["app/"],
    runtimeState: ["state/"],
    incident,
    // The digest covers this whole module: the scenarios, the expectations and the judging.
    oracle: { id: "checkout-books", sha256: sha256(readFileSync(import.meta.filename)), scenarios },
  };
}

function step(id: string, title: string, requests: Request[], expected: Expected, options: { persist?: boolean } = {}): Step {
  return {
    id,
    title,
    command: COMMAND,
    input: (nonce) => JSON.stringify({ nonce, persist: options.persist ?? false, requests }),
    judge: (stdout, context) => compare(expected, readObservation(stdout, context)),
  };
}

function compare(expected: Expected, seen: Observation): Check[] {
  const ofCustomer = (rows: { customer: string; amount: number }[]) => rows.filter((row) => row.customer === expected.customer);
  const total = (rows: { amount: number }[]) => rows.reduce((sum, row) => sum + row.amount, 0);
  const orders = ofCustomer(seen.orders);
  const charges = ofCustomer(seen.charges);
  const check = (id: string, wanted: unknown, actual: unknown): Check => ({
    id,
    pass: canonicalJson(wanted) === canonicalJson(actual),
    expected: wanted,
    actual,
  });
  return [
    check("responses", expected.responses, seen.responses),
    check("orders", expected.orders, orders.length),
    check("charges", expected.charges, charges.length),
    check("cents-charged", expected.charged, total(charges)),
    check(`stock-of-${expected.sku}`, expected.stock, seen.stock[expected.sku] ?? null),
  ];
}

/** Takes the harness's one line out of the output. Anything missing, doubled or malformed is refused, not guessed at. */
function readObservation(stdout: string, { nonce, baseline }: JudgeContext): Observation {
  const prefix = `FORKLAB-OBSERVATION ${nonce} `;
  const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`expected one observation in the output, found ${lines.length}`);
  let seen: unknown;
  try {
    seen = JSON.parse(lines[0]!.slice(prefix.length));
  } catch {
    throw new Error("the observation is not valid JSON");
  }
  const startedFrom = isRecord(seen) && isRecord(seen["startedFrom"]) ? seen["startedFrom"] : {};
  for (const path of STATE) {
    const captured = baseline.entries.find((entry) => entry.path === path)?.sha256;
    if (captured === undefined || startedFrom[path] !== captured) throw new Error(`${path} was not the captured state when the scenario began`);
  }
  if (!isObservation(seen)) throw new Error("the observation does not have the expected shape");
  return seen;
}

function isObservation(value: unknown): value is Observation {
  if (!isRecord(value)) return false;
  const { responses, stock, orders, charges } = value;
  const isRow = (row: unknown) => isRecord(row) && typeof row["customer"] === "string" && Number.isFinite(row["amount"]);
  return (
    Array.isArray(responses) &&
    responses.every((response) => typeof response === "string") &&
    isRecord(stock) &&
    Object.values(stock).every(Number.isFinite) &&
    Array.isArray(orders) &&
    orders.every(isRow) &&
    Array.isArray(charges) &&
    charges.every(isRow)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
