/** The digest inside a reference such as `<image>@sha256:…`, which always means one image. A tag can be moved to another one. */
export const pinnedIn = (reference: string): string | null => /@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1] ?? null;

export const NOT_PINNED = "a tag can be moved to another image. Give the image by its digest, as <image>@sha256:…, to the smoke test and here";

/**
 * Throws unless a disk was made from the image that the smoke test passed on. `now` and `proven` are what the cluster said
 * the reference stood for, here and in that test, or null where it did not say. What was never said is no agreement.
 */
export function assertProven(image: string, now: string | null, proven: string | null): void {
  const known = proven ?? pinnedIn(image);
  if (known === null) throw new Error(`the cluster did not say what ${image} stood for in the smoke test, and ${NOT_PINNED}`);
  const found = now ?? pinnedIn(image);
  if (found === null) throw new Error(`the cluster does not say what ${image} stands for now, and ${NOT_PINNED}`);
  if (found !== known) throw new Error(`${image} now stands for ${found}, and the smoke test passed on ${known}. Run the smoke test again`);
}
