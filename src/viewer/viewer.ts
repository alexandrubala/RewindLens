import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const VIEWER = join(import.meta.dirname, "../../viewer/index.html");
export const readViewer = (): string => readFileSync(VIEWER, "utf8");

const POLICY = /(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)/;
const DATA = '<script id="embedded" type="application/json">null</script>';

const contentsOf = (page: string, element: RegExp): string[] => [...page.matchAll(element)].map((found) => found[1]!);
const digest = (text: string): string => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/** Allows exactly the style and the scripts that are in the page, by their digests. Nothing can be loaded or sent. */
export function policyOf(page: string): string {
  const scripts = contentsOf(page, /<script id="(?:model|app)">([^]*?)<\/script>/g).map(digest);
  const styles = contentsOf(page, /<style>([^]*?)<\/style>/g).map(digest);
  return `default-src 'none'; script-src ${scripts.join(" ")}; style-src ${styles.join(" ")}; base-uri 'none'; form-action 'none'`;
}

export const sealed = (page: string): string => page.replace(POLICY, (_, before: string, after: string) => before + policyOf(page) + after);

/**
 * The same page with reports in it, so that one file shows them. They go into a block of data that no browser runs, with
 * every `<` written as an escape, so nothing in a report can end the block.
 */
export function withReports(page: string, reports: readonly { readonly name: string; readonly source: string }[]): string {
  if (page.split(DATA).length !== 2) throw new Error("the viewer has no place for reports");
  const data = JSON.stringify(reports).replaceAll("<", "\\u003c");
  return page.replace(DATA, () => DATA.replace("null", () => data));
}
