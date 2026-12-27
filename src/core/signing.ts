import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { canonicalJson, sha256 } from "./canonical.ts";
import { UsageError } from "./usage-error.ts";
import { writeAll } from "./write-all.ts";

/** Something that somebody with a key has said. The key is not in it: whoever reads it has to have it from somewhere else. */
export interface Signed<Statement> {
  readonly statement: Statement;
  /** Which key, by its digest. It only says which one to look for, and proves nothing. */
  readonly keyId: string;
  /** Ed25519, in base64. */
  readonly signature: string;
}

const MOST_BYTES = 16 * 1024;

/** The digest of a public key, by which people can compare two. */
export const keyIdOf = (key: KeyObject): string => sha256((key.type === "public" ? key : createPublicKey(key)).export({ type: "spki", format: "der" }));

/** `purpose` is signed too, so that a statement of one kind can never be taken for one of another. */
const wordsOf = (purpose: string, statement: unknown): Buffer => Buffer.from(`${purpose}\n${canonicalJson(statement)}`);

export function signed<Statement>(purpose: string, statement: Statement, key: KeyObject): Signed<Statement> {
  return { statement, keyId: keyIdOf(key), signature: sign(null, wordsOf(purpose, statement), key).toString("base64") };
}

/** The statement, once it is known that whoever has the other half of `trusted` has made it, for this purpose. Else it throws. */
export function assertSigned<Statement>(purpose: string, given: unknown, trusted: KeyObject): Statement {
  const { statement, keyId, signature } = (given ?? {}) as Partial<Signed<Statement>>;
  if (typeof statement !== "object" || statement === null || typeof signature !== "string" || typeof keyId !== "string") throw new UsageError("it is not signed");
  if (keyId !== keyIdOf(trusted)) throw new UsageError("it was signed with another key than the one that is trusted here");
  const bytes = Buffer.from(signature, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== signature || !verify(null, wordsOf(purpose, statement), trusted, bytes)) throw new UsageError("its signature does not hold: it was changed, or somebody else has made it");
  return statement;
}

/** Two new files that were not there: the key for its owner alone, and its public half beside it. Nothing is ever written over. */
export function newKeys(path: string): { readonly keyId: string; readonly publicPath: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicPath = `${path}.pub`;
  for (const [to, text, mode] of [[path, privateKey.export({ type: "pkcs8", format: "pem" }), 0o600], [publicPath, publicKey.export({ type: "spki", format: "pem" }), 0o644]] as const) {
    let file: number;
    try {
      file = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw new UsageError(code === "EEXIST" ? `${to} is there already, and no key is ever written over` : `${to} cannot be written: ${code}`);
    }
    try {
      writeAll(file, text as string);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }
  return { keyId: keyIdOf(publicKey), publicPath };
}

function pemIn(path: string, secret: boolean): string {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new UsageError(`the key in ${path} cannot be read: ${(error as NodeJS.ErrnoException).code}`);
  }
  try {
    const { mode, size, uid } = fstatSync(file);
    if (size > MOST_BYTES) throw new UsageError(`${path} is no key`);
    // One that somebody else may have read, or may have put there, says nothing of who signs with it.
    if (secret && ((mode & 0o077) !== 0 || uid !== process.getuid?.())) throw new UsageError(`the key in ${path} is not for you alone. Whoever else can read it can sign with it, so it is not used`);
    if (!secret && (mode & 0o022) !== 0) throw new UsageError(`others can write to ${path}, so which key is trusted would be for them to say`);
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

function keyIn(path: string, secret: boolean): KeyObject {
  const pem = pemIn(path, secret);
  // Node would take the public half out of a private key, and then a secret would lie where only a public key belongs.
  if (secret !== /-----BEGIN PRIVATE KEY-----/.test(pem)) throw new UsageError(`${path} has no ${secret ? "private" : "public"} key in it`);
  let key: KeyObject;
  try {
    key = secret ? createPrivateKey(pem) : createPublicKey(pem);
  } catch {
    throw new UsageError(`${path} has no key in it that can be read`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new UsageError(`the key in ${path} is no Ed25519 key`);
  return key;
}

export const readPrivateKey = (path: string): KeyObject => keyIn(path, true);
export const readTrustedKey = (path: string): KeyObject => keyIn(path, false);
