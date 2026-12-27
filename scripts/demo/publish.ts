// Puts a projection into the page, and looks at every byte once more before it may be written anywhere public.
import { createHash } from "node:crypto";
import { NOT_PUBLIC } from "../../src/evidence/not-public.ts";
import { Refused } from "./forms.ts";
import type { Projection, Sources } from "./projection.ts";

const POLICY = /(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)/;
const EMPTY = '<script id="projection" type="application/json">null</script>';
const FILLED = /<script id="projection" type="application\/json">([^<]*)<\/script>/;

/** The only addresses the page may name. All of them are links for a reader, and none is loaded by the page. */
export const LINKS: readonly string[] = [
  "https://github.com/alexandrubala/RewindLens",
  "https://github.com/alexandrubala/RewindLens.git",
  "https://github.com/alexandrubala/RewindLens/releases/tag/demo-v7",
  // Where others reported the race that one of the cases is modelled on.
  "https://github.com/woocommerce/woocommerce/issues/70974",
];
/** Names that stand in the source of an SVG and are no address that anything goes to. */
const NAMESPACES: readonly string[] = ["http://www.w3.org/2000/svg"];

/** The published copy of the data, made to be read. */
export const asFile = (projection: Projection): string => `${JSON.stringify(projection, null, 2)}\n`;

/** One file that needs nothing else. Its policy allows just this style and these scripts, and no request to anywhere. */
export function render(template: string, projection: Projection): string {
  if (template.split(EMPTY).length !== 2) throw new Error("the template has no place for the projection");
  // No `<` can end the block of data, whatever is in it.
  const data = JSON.stringify(projection).replaceAll("<", "\\u003c");
  const page = template.replace(EMPTY, () => EMPTY.replace("null", () => data));
  const digests = (element: RegExp) => [...page.matchAll(element)].map(([, text]) => `'sha256-${createHash("sha256").update(text!).digest("base64")}'`).join(" ");
  const policy = `default-src 'none'; script-src ${digests(/<script id="(?:model|app)">([^]*?)<\/script>/g)}; style-src ${digests(/<style>([^]*?)<\/style>/g)}; img-src data:; base-uri 'none'; form-action 'none'`;
  if (!POLICY.test(page)) throw new Error("the template has no policy");
  return page.replace(POLICY, (_, before: string, after: string) => before + policy + after);
}

/** What a published page holds, read back from its own block of data. */
export function projectionIn(page: string): Projection {
  const found = FILLED.exec(page);
  if (found === null) throw new Error("this page holds no projection");
  return JSON.parse(found[1]!) as Projection;
}

/**
 * Refuses a text with anything in it that has no place in public. It says what kind of thing it found and never the thing
 * itself. `digests` are the ones that may be there, and `secrets` the private values of the very reports it came from.
 */
export function refuseUnfit(name: string, text: string, { digests, secrets }: { readonly digests: ReadonlySet<string>; readonly secrets: ReadonlySet<string> }): void {
  const refuse = (what: string): never => {
    throw new Refused(`${name} would hold ${what}, so nothing was written`);
  };
  for (const [what, form] of NOT_PUBLIC) if (form.test(text)) refuse(what);
  for (const [found] of text.matchAll(/(?<![0-9a-f])[0-9a-f]{40,}(?![0-9a-f])/gi)) if (!digests.has(found)) refuse("a digest that is not that of a source report");
  for (const [found] of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\\]+/gi)) if (!LINKS.includes(found) && !NAMESPACES.includes(found)) refuse("an address that is not on the list of links");
  const lower = text.toLowerCase();
  // Twelve characters of a digest are enough to find it again, so no part that long may be there either.
  for (const secret of secrets) if (!digests.has(secret) && (lower.includes(secret.toLowerCase()) || (secret.length === 64 && lower.includes(secret.slice(0, 12).toLowerCase())))) refuse("a private value of a source report");
}

/** The same for the demo, whose projection names the digests of its sources. */
export function assertPublic(name: string, text: string, projection: Projection, sources?: Sources): void {
  const { incidents, smoke, audited, prepared, benchmark } = projection;
  const digests = new Set([...[...incidents, audited, prepared, benchmark].map(({ origin }) => origin.sourceDigest), smoke.sourceDigest, audited.smoke.sourceDigest, prepared.smoke.sourceDigest]);
  refuseUnfit(name, text, { digests, secrets: sources === undefined ? new Set() : privateValues(Object.values(sources)) });
}

/** Every value of the reports that names the cluster, a machine of it or a process in one. Kept in memory, and never printed. */
export function privateValues(reports: readonly object[]): Set<string> {
  const found = new Set<string>();
  const PRIVATE = new Set(["apiSha256", "instance", "sourceInstance", "disk", "machine", "imageDigest", "codeSha256", "label", "build", "nonce", "fingerprint", "capturedFingerprint", "diagnosisDigest"]);
  const ID = /^(?:mch|dsk|pnt|net)_/;
  // The marks of a captured database are private by their values: when it started, its own number, when a connection was made.
  // Their names are not, and the conclusions list those under the same word that each fork has a digest of the values under.
  const visit = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (value.length >= 8 && ((PRIVATE.has(key) && value !== "Virtax cluster") || (key === "continuity" && /^[0-9a-f]{64}$/.test(value)) || ID.test(value))) found.add(value);
    } else if (Array.isArray(value)) for (const each of value) visit(each, key);
    else if (typeof value === "object" && value !== null) for (const [name, each] of Object.entries(value)) visit(each, key === "sourceContinuity" ? "instance" : name);
  };
  for (const report of reports) visit(report, "");
  // Without the one value it is really about, a search for private values proves nothing.
  for (const { run } of reports as readonly { run?: { live?: { apiSha256?: string } } }[]) if (run !== undefined && !found.has(run.live?.apiSha256 ?? "")) throw new Refused("a report does not hold the private field that is looked for");
  return found;
}
