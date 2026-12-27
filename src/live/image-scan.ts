import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { pipeline, Readable } from "node:stream";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { personalIn } from "../core/personal.ts";
import { isKeptForSecrets, secretIn, secretInData, secretInWords, secretsIn } from "../core/secrets.ts";
import { UsageError } from "../core/usage-error.ts";
import { asLines } from "../core/visible.ts";
import { DEFAULT_IMAGE, GUEST_IMAGE } from "./images.ts";

const BLOCK = 512;
const MiB = 1024 * 1024;
/** Of a manifest, a configuration or a list of files. None of the real ones comes near it. */
const MOST_JSON = 8 * MiB;
const MOST_ENTRIES = 1_000_000;
/** All layers together, unpacked. An archive can be made to unpack to more than any disk has. */
const MOST_UNPACKED = 16 * 1024 * MiB;
/** Looked through at once, and how much of it is looked at again with what follows, so that nothing is missed where two meet. */
const WINDOW = 4 * MiB;
const OVERLAP = 16 * 1024;
/** Up to this, a file that is no part of a package is read as a configuration as well: a name such as DB_PASSWORD with a value beside it. */
const MOST_SETTINGS = 256 * 1024;
const PACKAGES = /^(?:usr\/(?:lib|libexec|share|include|bin|sbin|local\/(?:lib|share|include|bin))|lib|bin|sbin)\//;
const SHOWN = 200;

export interface Finding {
  /** The layer, counted from 1, or null where it is in the configuration or the history of the image. */
  readonly layer: number | null;
  readonly where: string;
  readonly what: string;
  /** In the image all the same, though a later layer has removed or replaced it. */
  readonly buried: boolean;
}

export interface ImageScan {
  readonly schema: "forklab.image-scan/1";
  /** From the archive's own list down to each manifest that was looked at. Each was worked out here and is what it is named by. */
  readonly digests: readonly string[];
  /** Which of the images that are known here has one of those digests, or null. */
  readonly known: string | null;
  readonly platforms: readonly { readonly platform: string; readonly manifest: string; readonly config: string; readonly layers: readonly { readonly digest: string; readonly files: number; readonly bytes: number }[] }[];
  readonly variables: readonly string[];
  readonly findings: readonly Finding[];
  /** Files with what looks like an address, a number of a card, an account or a telephone. Every image with programs in it has some, of their authors. */
  readonly personal: { readonly files: number; readonly some: readonly string[] };
  /** What could not be looked at. With any of these nobody can say that all of the image was. */
  readonly unseen: readonly string[];
}

interface Descriptor {
  readonly mediaType?: string;
  readonly digest: string;
  readonly size: number;
  readonly platform?: { readonly os?: string; readonly architecture?: string };
}
interface Entry {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

const refuse = (why: string): never => {
  throw new UsageError(`${why}. Nothing was changed, and nothing was sent`);
};

const text = (block: Buffer, from: number, length: number): string => {
  const end = block.indexOf(0, from);
  return block.toString("utf8", from, end === -1 || end > from + length ? from + length : end);
};
function numberIn(block: Buffer, from: number, length: number): number {
  if ((block[from]! & 0x80) === 0) {
    const octal = text(block, from, length).trim();
    return octal === "" ? 0 : /^[0-7]+$/.test(octal) ? Number.parseInt(octal, 8) : Number.NaN;
  }
  let value = BigInt(block[from]! & 0x7f);
  for (let at = from + 1; at < from + length; at++) value = value * 256n + BigInt(block[at]!);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Number.NaN;
}

/** A block that says what follows it, or null for one of zeros, with which an archive ends. */
function headerIn(block: Buffer): Entry | null {
  if (block.every((byte) => byte === 0)) return null;
  const sum = block.reduce((all, byte, at) => all + (at >= 148 && at < 156 ? 32 : byte), 0);
  const size = numberIn(block, 124, 12);
  if (sum !== numberIn(block, 148, 8) || !Number.isSafeInteger(size)) throw new Error("it is no tar archive, or a damaged one");
  const prefix = block.toString("latin1", 257, 262) === "ustar" ? text(block, 345, 155) : "";
  return { name: prefix === "" ? text(block, 0, 100) : `${prefix}/${text(block, 0, 100)}`, type: block[156] === 0 ? "0" : String.fromCharCode(block[156]!), size };
}

/** What a list before an entry says of it instead of its own header: `<length> <name>=<value>\n`, over and over. */
function saidIn(list: Buffer): { readonly path?: string; readonly size?: number } {
  const said: { path?: string; size?: number } = {};
  for (let at = 0; at < list.length; ) {
    const space = list.indexOf(32, at);
    const length = Number(list.toString("latin1", at, space));
    if (space === -1 || !Number.isSafeInteger(length) || length < 5 || at + length > list.length) throw new Error("a list in it cannot be read");
    const [, name, value] = /^([^=]*)=([^]*)\n$/.exec(list.toString("utf8", space + 1, at + length)) ?? [];
    if (name === "path") said.path = value!;
    if (name === "size") said.size = Number(value);
    at += length;
  }
  return said;
}

/** Takes so many bytes at a time from what comes in pieces of any length. */
class Bytes {
  readonly #from: AsyncIterator<Buffer>;
  #left: Buffer = Buffer.alloc(0);

  constructor(from: AsyncIterable<Buffer>) {
    this.#from = from[Symbol.asyncIterator]();
  }

  /** At most so many, and none only at the end. */
  async some(most: number): Promise<Buffer | null> {
    while (this.#left.length === 0) {
      const next = await this.#from.next();
      if (next.done === true) return null;
      this.#left = next.value;
    }
    const taken = this.#left.subarray(0, most);
    this.#left = this.#left.subarray(taken.length);
    return taken;
  }

  async exactly(length: number): Promise<Buffer | null> {
    const parts: Buffer[] = [];
    let missing = length;
    while (missing > 0) {
      const part = await this.some(missing);
      if (part === null) {
        if (missing === length) return null;
        throw new Error("it ends in the middle of a file");
      }
      parts.push(part);
      missing -= part.length;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
}

/** Each file of an archive as it comes by, with its content for whoever wants it. What is not taken is passed over. */
async function* entriesOf(from: AsyncIterable<Buffer>): AsyncGenerator<Entry & { readonly content: () => AsyncGenerator<Buffer> }> {
  const bytes = new Bytes(from);
  let said: ReturnType<typeof saidIn> = {};
  for (let count = 0; ; count++) {
    if (count > MOST_ENTRIES) throw new Error(`it has more than ${MOST_ENTRIES} files`);
    const block = await bytes.exactly(BLOCK);
    if (block === null) throw new Error("it has no end");
    const header = headerIn(block);
    if (header === null) {
      for (let rest = await bytes.some(MiB); rest !== null; rest = await bytes.some(MiB)) if (rest.some((byte) => byte !== 0)) throw new Error("something follows its end");
      return;
    }
    const { type } = header;
    const isList = type === "x" || type === "g" || type === "L" || type === "K";
    const size = isList ? header.size : (said.size ?? header.size);
    if (!Number.isSafeInteger(size) || size < 0 || (isList && size > MOST_JSON)) throw new Error("a length in it cannot be");
    let left = size;
    const content = async function* () {
      while (left > 0) {
        const part = await bytes.some(left);
        if (part === null) throw new Error("it ends in the middle of a file");
        left -= part.length;
        yield part;
      }
    };
    if (isList) {
      const parts: Buffer[] = [];
      for await (const part of content()) parts.push(Buffer.from(part));
      const list = Buffer.concat(parts);
      if (type === "x") said = { ...said, ...saidIn(list) };
      if (type === "L") said = { ...said, path: text(list, 0, list.length) };
    } else {
      yield { ...header, size, name: said.path ?? header.name, content };
      for await (const _ of content());
      said = {};
    }
    const odd = size % BLOCK;
    if (odd !== 0 && (await bytes.exactly(BLOCK - odd)) === null) throw new Error("it ends in the middle of a file");
  }
}

/** Where each file of the archive itself is. Nothing is unpacked: it is read where it lies. */
function placesIn(file: number): ReadonlyMap<string, { readonly from: number; readonly size: number }> {
  const places = new Map<string, { from: number; size: number }>();
  const whole = fstatSync(file).size;
  const block = Buffer.alloc(BLOCK);
  let said: ReturnType<typeof saidIn> = {};
  for (let at = 0; at + BLOCK <= whole; ) {
    readSync(file, block, 0, BLOCK, at);
    const header = headerIn(block);
    if (header === null) break;
    const from = at + BLOCK;
    const size = /[xgLK]/.test(header.type) ? header.size : (said.size ?? header.size);
    if (!Number.isSafeInteger(size) || size < 0 || from + size > whole || places.size > MOST_ENTRIES) throw new Error("it ends in the middle of a file");
    const list = () => {
      if (header.size > MOST_JSON) throw new Error("a length in it cannot be");
      const bytes = Buffer.alloc(header.size);
      readSync(file, bytes, 0, bytes.length, from);
      return bytes;
    };
    if (header.type === "x") said = { ...said, ...saidIn(list()) };
    else if (header.type === "L") said = { ...said, path: text(list(), 0, header.size) };
    else if (!/[gK]/.test(header.type)) {
      if (header.type === "0") places.set((said.path ?? header.name).replace(/^\.\//, ""), { from, size });
      said = {};
    }
    at = from + Math.ceil(size / BLOCK) * BLOCK;
  }
  return places;
}

/** The first lines of a key are in every program that can read one. A key has something after them. */
const KEY_WITH_BODY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----\s+(?:[A-Za-z-]+: [^\n]*\s+)*[A-Za-z0-9+/=]{40}/;
const formsIn = (piece: string, known: readonly string[]): string[] => secretsIn(piece, known).filter((what) => what !== "a private key" || KEY_WITH_BODY.test(piece));

/** By what a name shows it is safe to repeat. It is somebody else's, and a secret can stand in one too. */
const shownPath = (path: string): string => (secretsIn(path).length > 0 ? "a file whose name is not shown" : path.replace(/[^\x20-\x7e]/g, "?").slice(0, 200));

async function lookInto(name: string, content: AsyncGenerator<Buffer>, known: readonly string[]): Promise<{ readonly found: ReadonlySet<string>; readonly personal: boolean }> {
  const found = new Set<string>();
  let personal = false;
  let kept = Buffer.alloc(0);
  let pieces: Buffer[] = [];
  let length = 0;
  let isWhole = true;
  const look = (last: boolean) => {
    const window = Buffer.concat([kept, ...pieces]);
    pieces = [];
    length = 0;
    const isProgram = window.subarray(0, 8192).includes(0);
    const piece = window.toString("latin1");
    for (const what of formsIn(piece, known)) found.add(`holds what looks like ${what}`);
    if (!isProgram && !personal) personal = personalIn(piece) !== null;
    if (last && isWhole && !isProgram && window.length <= MOST_SETTINGS && !PACKAGES.test(name)) {
      const why = secretIn(window.toString("utf8"));
      if (why !== null && found.size === 0) found.add(why);
    }
    isWhole = last;
    kept = Buffer.from(window.subarray(Math.max(0, window.length - OVERLAP)));
  };
  for await (const part of content) {
    pieces.push(Buffer.from(part));
    length += part.length;
    if (length >= WINDOW) look(false);
  }
  if (length > 0) look(true);
  return { found, personal };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Reads an image from an archive, as `docker save` writes one: its lists, its configuration and history, and every file of every layer,
 * also those that a later layer has removed. Each part has to be what its digest says, or it is not looked at any further.
 *
 * It asks nobody for anything, unpacks nothing onto a disk, and changes nothing. That it finds nothing says that there is nothing of
 * the forms it knows. It does not say that there is nothing: a password has no form, and neither has a name. And it is about this
 * archive. `secrets` are looked for as they are, and are not repeated. What a cluster gets from a registry is the same only if somebody there compares the digest.
 */
export async function scanImage(path: string, secrets: readonly string[] = []): Promise<ImageScan> {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return refuse(`${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? "no reason given"})`);
  }
  try {
    if (!fstatSync(file).isFile()) refuse(`${path} is no file`);
    let places: ReturnType<typeof placesIn>;
    try {
      places = placesIn(file);
    } catch (error) {
      return refuse(`${path} cannot be used: ${(error as Error).message}. It takes an archive as \`docker save\` writes it, and not a packed one`);
    }
    const placeOf = (digest: string) => places.get(`blobs/${digest.replace(":", "/")}`);
    const streamOf = ({ from, size }: { from: number; size: number }): Readable => (size === 0 ? Readable.from([]) : createReadStream("", { fd: file, autoClose: false, start: from, end: from + size - 1, highWaterMark: MiB }));
    /** Why a part is not what it is called, or null. */
    const problemWith = async ({ digest, size }: Descriptor): Promise<string | null> => {
      if (!DIGEST.test(digest)) return "has a digest that cannot be compared";
      const place = placeOf(digest);
      if (place === undefined) return "is not in the archive";
      const hash = createHash("sha256");
      for await (const part of streamOf(place)) hash.update(part as Buffer);
      return place.size === size && `sha256:${hash.digest("hex")}` === digest ? null : "is not what its digest says";
    };
    const jsonAt = (place: { from: number; size: number } | undefined, what: string): any => {
      if (place === undefined || place.size > MOST_JSON) throw new Error(`${what} is not there, or too long`);
      const bytes = Buffer.alloc(place.size);
      readSync(file, bytes, 0, bytes.length, place.from);
      try {
        return JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new Error(`${what} is no JSON`);
      }
    };

    const digests: string[] = [];
    const platforms: { platform: string; manifest: string; config: string; layers: { digest: string; files: number; bytes: number }[] }[] = [];
    const variables = new Set<string>();
    const findings: Finding[] = [];
    const unseen: string[] = [];
    const personal: string[] = [];
    let personalFiles = 0;
    let unpacked = 0;
    const seen = new Set<string>();

    const layer = async (at: number, { digest, mediaType = "" }: Descriptor) => {
      const place = placeOf(digest)!;
      const start = Buffer.alloc(4);
      readSync(file, start, 0, Math.min(4, place.size), place.from);
      const raw = streamOf(place);
      const by = start.readUInt16BE(0) === 0x1f8b ? createGunzip() : start.readUInt32LE(0) === 0xfd2fb528 ? createZstdDecompress() : null;
      // Whatever goes wrong is told to who reads it, and ends both.
      const plain = by === null ? raw : pipeline(raw, by, () => {});
      const mine: { finding: Omit<Finding, "buried">; path: string }[] = [];
      const [there, gone] = [new Set<string>(), [] as string[]];
      let [files, bytes] = [0, 0];
      const counted = (async function* () {
        for await (const part of plain) {
          unpacked += (part as Buffer).length;
          if (unpacked > MOST_UNPACKED) throw new Error(`it unpacks to more than ${MOST_UNPACKED} bytes`);
          yield part as Buffer;
        }
      })();
      const look = async (name: string, content: AsyncGenerator<Buffer>) => {
        const { found, personal: isPersonal } = await lookInto(name, content, secrets);
        const named = secretsIn(name, secrets).map((what) => `has what looks like ${what} in its name`);
        for (const what of [...(isKeptForSecrets(name) ? ["is a file that programs keep secrets in"] : []), ...named, ...found]) mine.push({ finding: { layer: at, where: shownPath(name), what }, path: name });
        if (isPersonal && ++personalFiles && personal.length < 5) personal.push(`layer ${at}: ${shownPath(name)}`);
      };
      // What was built is not all that is in here: how it was built can be too, and that is no archive.
      if (/json/.test(mediaType) && start[0] === 0x7b) {
        jsonAt(place, "the statement");
        await look(`a statement about the image (${mediaType.slice(0, 80)})`, counted as AsyncGenerator<Buffer>);
      } else {
        for await (const { name: given, type, size, content } of entriesOf(counted)) {
          if (!/^[0-7]$/.test(type)) throw new Error("it has something in it that is neither a file, a folder nor a link");
          const name = given.replace(/^(?:\.?\/)+/, "").replace(/\/+$/, "");
          const [, folder = "", own = ""] = /^(.*\/)?([^/]*)$/.exec(name) ?? [];
          if (own === ".wh..wh..opq") gone.push(folder);
          else if (own.startsWith(".wh.")) gone.push(`${folder}${own.slice(4)}`);
          else there.add(name);
          if (type !== "0" && type !== "7") continue;
          files++;
          bytes += size;
          await look(name, content());
        }
      }
      return { files, bytes, mine, there, gone };
    };

    const manifest = async (named: Descriptor, body: any) => {
      let { os = "unknown", architecture = "unknown" } = named.platform ?? {};
      const config = body.config as Descriptor;
      const layers = body.layers as Descriptor[];
      if (typeof config?.digest !== "string" || !Array.isArray(layers) || layers.length > 500) return void unseen.push(`the manifest ${named.digest} does not have the form of one`);
      const wrong = await problemWith(config);
      if (wrong !== null) unseen.push(`the configuration ${config.digest} ${wrong}`);
      else {
        const { config: set = {}, history = [], ...rest } = jsonAt(placeOf(config.digest), "the configuration") as { os?: string; architecture?: string; config?: { Env?: string[]; Cmd?: string[]; Entrypoint?: string[]; Labels?: object }; history?: { created_by?: string; comment?: string }[] };
        if (named.platform === undefined) ({ os = os, architecture = architecture } = rest);
        const add = (where: string, what: string | null) => void (what !== null && findings.push({ layer: null, where, what, buried: false }));
        const env = Object.fromEntries((set.Env ?? []).map((each) => [each.slice(0, Math.max(0, each.indexOf("="))), each.slice(each.indexOf("=") + 1)]));
        for (const name of Object.keys(env)) variables.add(shownPath(name));
        add("the environment", secretInData(env, secrets));
        add("the command", secretInWords([...(set.Entrypoint ?? []), ...(set.Cmd ?? [])], secrets));
        add("the labels", secretInData(set.Labels ?? {}, secrets));
        history.forEach(({ created_by: by = "", comment = "" }, step) => add(`step ${step + 1} of the history`, secretIn(`${by}\n${comment}`, secrets)));
      }
      const all = [];
      for (const [index, each] of layers.entries()) {
        const problem = await problemWith(each);
        if (problem !== null) {
          unseen.push(`layer ${index + 1} (${each.digest}) ${problem}`);
          continue;
        }
        try {
          all.push({ digest: each.digest, ...(await layer(index + 1, each)) });
        } catch (error) {
          unseen.push(`layer ${index + 1} (${each.digest}) could not be read to its end: ${(error as Error).message}`);
        }
      }
      for (const [index, { mine }] of all.entries()) {
        const later = all.slice(index + 1);
        const isBuried = (path: string) => later.some(({ there, gone }) => there.has(path) || gone.some((each) => path === each || path.startsWith(each.endsWith("/") || each === "" ? each : `${each}/`)));
        for (const { finding, path } of mine) findings.push({ ...finding, buried: isBuried(path) });
      }
      platforms.push({ platform: `${os}/${architecture}`, manifest: named.digest, config: config.digest, layers: all.map(({ digest, files, bytes }) => ({ digest, files, bytes })) });
    };

    const follow = async (each: Descriptor, depth: number): Promise<void> => {
      if (seen.has(each.digest)) return;
      seen.add(each.digest);
      const { os = "", architecture = "" } = each.platform ?? {};
      const problem = depth > 4 ? "is too deep in its lists" : await problemWith(each);
      if (problem !== null) return void unseen.push(`${os === "" ? "a part" : `the image for ${os}/${architecture}`} (${each.digest}) ${problem}`);
      const body = jsonAt(placeOf(each.digest), "a manifest");
      digests.push(each.digest);
      if (Array.isArray(body.manifests)) for (const next of body.manifests as Descriptor[]) await follow(next, depth + 1);
      else await manifest(each, body);
    };
    try {
      const index = jsonAt(places.get("index.json"), "index.json, the list that such an archive begins with,");
      if (!Array.isArray(index.manifests) || index.manifests.length === 0) throw new Error("its list names no image");
      for (const each of index.manifests as Descriptor[]) await follow(each, 0);
    } catch (error) {
      return refuse(`${path} cannot be used: ${(error as Error).message}`);
    }
    const known = [DEFAULT_IMAGE, GUEST_IMAGE].find((image) => digests.includes(image.split("@")[1]!)) ?? null;
    return { schema: "forklab.image-scan/1", digests, known, platforms, variables: [...variables].sort(), findings, personal: { files: personalFiles, some: personal }, unseen };
  } finally {
    closeSync(file);
  }
}

export function formatScan({ digests, known, platforms, variables, findings, personal, unseen }: ImageScan): string {
  return asLines([
    `Image      ${digests[0] ?? "none that could be read"}`,
    known === null ? "Known      no. It is none of the images that a cluster is given from here, and this look does not make it one" : `Known      yes, by its digest: ${known}`,
    ...platforms.map(({ platform, layers }) => `Looked at  ${platform}: ${layers.length} layer${layers.length === 1 ? "" : "s"}, ${layers.reduce((sum, { files }) => sum + files, 0)} files, ${layers.reduce((sum, { bytes }) => sum + bytes, 0)} bytes unpacked. Each part is what its digest says`),
    `Variables  ${variables.length === 0 ? "none" : variables.join(", ")}`,
    ...findings.slice(0, SHOWN).map(({ layer, where, what, buried }) => `FOUND      ${layer === null ? "" : `layer ${layer}: `}${where} ${what}${buried ? ". A later layer hides it, and it is in the image all the same" : ""}`),
    ...(findings.length > SHOWN ? [`FOUND      ${findings.length - SHOWN} more`] : []),
    ...(personal.files === 0 ? [] : [`Personal   ${personal.files} files hold what looks like an address or a number of somebody's, as those of authors do. Not counted as found. For example ${personal.some.join(", ")}`]),
    ...unseen.map((what) => `NOT SEEN   ${what}`),
    unseen.length > 0 ? "NOT WHOLE  so nothing is said of the image as a whole" : findings.length > 0 ? "Read each of these. Which are secrets, and which only look like it, is for somebody to say" : "Nothing of the forms that are known here was found. That is not the same as that there is nothing: a password has no form, a name has none, and an archive inside a file was not opened",
    "This is about the archive on this computer. Whether a cluster compares what a registry sends it with the digest, nobody has shown",
  ]);
}
