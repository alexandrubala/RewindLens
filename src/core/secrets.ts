import { formsOf } from "./redact.ts";

/**
 * Forms of secrets that have no other use. A key that has no form of its own, as a password, cannot be told from any other
 * word, so that nothing was found says no more than that.
 */
const FORMS: readonly (readonly [what: string, form: RegExp])[] = [
  ["a private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/],
  ["an access key of AWS", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a token of GitHub", /\b(?:gh[opsur]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["a token of GitLab", /\bglpat-[A-Za-z0-9_-]{16,}/],
  ["a token of Slack", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["a live key of Stripe", /\b(?:sk|rk)_live_[A-Za-z0-9]{10,}/],
  ["a key of Google", /\bAIza[A-Za-z0-9_-]{30,}/],
  ["a key of a language model's provider", /\bsk-(?:ant|proj|svcacct|or)-[A-Za-z0-9_-]{16,}/],
  ["a token of npm", /\bnpm_[A-Za-z0-9]{30,}/],
  ["a signed web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["an address with a password in it", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/"'`$]*:[^\s@/"'`$]+@/i],
];

/** Names under which programs keep a secret, however it looks. Asked of data alone, as code speaks of such things without holding one. */
const NAMED = /^(?:.*[-_.])?(?:pass(?:word|wd|phrase)?|secret|api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?secret|(?:access|auth|refresh|bearer|session)[-_]?token|token|credentials?|authorization|cookie)$/i;
const words = (name: string) => name.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2");

/** What kinds of secret stand in this text, and never which. `known` are values that are secret whatever they look like. */
export function secretsIn(text: string, known: readonly string[] = []): string[] {
  const found = FORMS.filter(([, form]) => form.test(text)).map(([what]) => what);
  return known.some((secret) => formsOf(secret).some((form) => text.includes(form))) ? ["the key of the cluster", ...found] : found;
}

/** The names in this data, at any depth, that say that a secret stands beside them. */
export function namesOfSecrets(data: unknown, path = ""): string[] {
  if (typeof data !== "object" || data === null) return [];
  return Object.entries(data).flatMap(([name, value]) => {
    const here = Array.isArray(data) ? `${path}[${name}]` : path === "" ? name : `${path}.${name}`;
    const held = (typeof value === "string" && value !== "") || typeof value === "number";
    return held && NAMED.test(words(name)) ? [here] : namesOfSecrets(value, here);
  });
}

/** A name for a secret, and what is given for it, as in `token=x`, `"password": "x"` or `Authorization: Bearer x`. */
const GIVEN = /(["']?)([A-Za-z][\w.-]*)\1(\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|(?:(?:Bearer|Basic|Token)\s+)?[^\s,;&"'()]+)/gi;

/**
 * What somebody else's program says of a failure, without what looks like a secret in it. For such words alone: evidence is
 * refused with a secret in it, and never changed.
 */
export function withoutSecrets(text: string): string {
  const named = text.replaceAll(GIVEN, (all, quote: string, name: string, between: string) => (NAMED.test(words(name)) ? `${quote}${name}${quote}${between}[redacted]` : all));
  const plain = named.replaceAll(/\bBearer\s+(?!\[redacted\])[\w.~+/=-]{8,}/gi, "Bearer [redacted]");
  return FORMS.reduce((left, [, form]) => left.replaceAll(new RegExp(form, `${form.flags}g`), "[redacted]"), plain);
}

/** Refuses a text with a secret in it. Says where and of what kind, and never repeats it. */
export function assertNoSecret(where: string, text: string, known: readonly string[] = []): void {
  const [found] = secretsIn(text, known);
  if (found !== undefined) throw new Error(`${where} holds what looks like ${found}. It was not sent, since everything in a machine is in every snapshot and every fork of it`);
}
