import { UsageError } from "../core/usage-error.ts";

/** The Official Image `node:22-alpine` with Node 22.24.0, the one that guest/postgres is built from. By its digest, since a tag can be moved. */
export const DEFAULT_IMAGE = "public.ecr.aws/docker/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";

/** What guest/postgres came to for x86-64 once it was hardened, as it was published and as the recorded runs of version C used it. */
export const GUEST_IMAGE = "ghcr.io/alexandrubala/rewindlens-guest-postgres@sha256:f16352aa77253f9f6410219f78924dc1aa107c44253e2fad099a578447e50ea5";

/**
 * The only images that are taken without a word: it is known what they were made from, and nobody's data was in it. Each by
 * its digest, and from the place it was published at. Nothing in the SDK says that a worker compares what a registry sends with
 * the digest it asked for, so the same digest from somewhere else counts as an image of your own.
 */
const FOR_TESTS: readonly string[] = [DEFAULT_IMAGE, DEFAULT_IMAGE.replace("public.ecr.aws/docker/library/", "docker.io/library/"), GUEST_IMAGE];

/** Whose image it is. `own`: somebody gave their word for it, and nobody has looked at its files. */
export type ImageKind = "test" | "own";

/** `[<host>[:<port>]/]<name>[/<name>…][:<tag>][@sha256:<digest>]`, and neither a scheme nor a login nor a query. */
const REFERENCE =
  /^(?:(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?\/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*(?::\w[\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;

/**
 * Decides on an image before a cluster hears of it. A snapshot has all of its files and its environment in it, and nobody here
 * has looked at them. So any image but those above takes a word of its own: that a trace is made up says nothing of an image.
 * What is refused is not repeated, since it could be anything.
 */
export function imageKindOf(image: string, ownAllowed: boolean): ImageKind {
  if (image.length > 512 || !REFERENCE.test(image)) {
    throw new UsageError("what was given for --image is no image reference: it takes <registry>/<name>@sha256:<digest>, without a scheme, a login or a query. Nothing was sent");
  }
  if (FOR_TESTS.includes(image.replace(/:\w[\w.-]*(?=@)/, ""))) return "test";
  if (ownAllowed) return "own";
  throw new UsageError(
    `${image} is none of the images that are known here, so nobody can say what its files and its environment hold. All of that would be in every snapshot. Nothing was sent.\n` +
      "If you know what is in it and may put it on that cluster, say so with --own-image. It is not scanned: only what it sets for its environment and its command is\n" +
      "looked at, once the cluster has fetched it and before a machine starts from it. That is apart from --own-data, which is about a trace or candidates.\n" +
      `Known are, by these digests:\n${FOR_TESTS.map((known) => `  ${known}`).join("\n")}`,
  );
}
