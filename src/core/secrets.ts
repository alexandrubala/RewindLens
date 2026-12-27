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
  ["a token of this program's service", /\brwl_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/],
  ["a token of npm", /\bnpm_[A-Za-z0-9]{30,}/],
  ["a signed web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["an address with a password in it", /\b[a-z][a-z0-9+.-]{0,40}:\/\/[^\s:@/"'`$]*:[^\s@/"'`$]+@/i],
  ["a login of a .netrc file", /\bmachine\s+\S+\s+login\s+\S+\s+password\s+\S/],
];

/** Names under which programs keep a secret, however it looks. */
const NAMED = new RegExp(
  `^(?:.*[-_.])?(?:${[
    "pass|(?:pg|db|my|sql|root|user|admin|app|smtp|redis)?pass(?:words?|wd|phrase)",
    "secret|client[-_]?secret",
    "(?:api|private|access|secret|signing|encryption|master|account)[-_]?key(?:[-_]?base)?",
    "(?:access|auth|refresh|bearer|session|id)[-_]?token|token",
    "credentials?|authorization|cookie|(?<=[-_.])pwd",
  ].join("|")})$`,
  "i",
);
const words = (name: string) => name.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2");
/** Without the sign that some languages begin a variable with, and without what tells one of several apart, as in `DB_PASSWORD_PROD`. */
const isNamed = (name: string) => NAMED.test(words(name).replace(/^[$@]/, "").replace(/[-_.]?(?:\d{1,3}|(?<=[-_.])(?:prod|production|staging|stage|dev|development|test|live))$/i, ""));

/** What somebody has put in the place of a secret. It is the same for everybody, so nothing is given away by it. */
const TAKEN_OUT = /^(?:\*{3,}|x{3,}|[<[(]?redacted[>\])]?)$/i;
/** A place in a template of this project, as in the body of an action, that an event's argument is put into. */
const PLACE = /^\{\w+\}$/;
const isHeld = (value: unknown) => typeof value === "number" || (typeof value === "string" && value.trim() !== "" && !TAKEN_OUT.test(value.trim()) && !PLACE.test(value.trim()));

/** Says where the value comes from, and not what it is: `${NAME}`, `${NAME:?has to be set}`, `$NAME`, `$1`, `$(command)`, `{{ name }}`, `<your password>`, `process.env.NAME`. */
const REFERRED = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{\w+(?::?\?[^}]*|:?-)?\}|\$[A-Z_][A-Z0-9_]*|\$\d|\$\([^)]*\)?|\{\{[^}]*\}\}|<[A-Za-z][A-Za-z _-]{0,40}>|(?:await\s+)?(?:process|globalThis|import|os|env|this)\.[\w.$[\]"'(), ]*;?)$/;
/** What stands there where a shape is declared and no value is given. */
const DECLARED = /^(?:string|text|varchar|char|number|integer|int|boolean|bool|bytes|any|unknown|null|nil|none|undefined|true|false|required|optional|Bearer|Basic|Token|Digest|~)[;,]?$/i;

/** Whether what a text gives for the name of a secret is one. `code` speaks of such things without holding them more often than not. */
function isGiven(name: string, value: string, code: boolean, quote = ""): boolean {
  const given = value.trim().replace(/^\\+/, "").replace(/\\+$/, "");
  if (!isHeld(given) || REFERRED.test(given) || DECLARED.test(given)) return false;
  // `PGPASSWORD=$password psql`, where a command comes after it.
  const [first = ""] = given.split(/\s/);
  if (first.startsWith("$") && (REFERRED.test(first) || isNamed(first.slice(1)))) return false;
  // A template that has something put into it, as in `Bearer ${token}` or `?token=${encodeURIComponent(token)}`.
  if ((quote.endsWith("`") && given.includes("${")) || (code && given.startsWith("${"))) return false;
  // A bracket or a sign, or a kind of thing that has its own name, as in `{ token: "token" }`.
  const plain = (text: string) => text.replaceAll(/[^a-z0-9]/gi, "").toLowerCase();
  return !(code && (plain(given) === "" || plain(given) === plain(name)));
}

/**
 * Where a name begins, so that each is looked at once and a long word costs no more than its length. What is given for it is
 * looked at and not passed over below, since it can hold a name again.
 */
const NAME = String.raw`(?<![\w.$-])(?<name>[\w.$-]{1,120})`;
const LINE = String.raw`^[ \t]*(?:(?:export|set|ENV|ARG)[ \t]+|-[ \t]+)?`;

/**
 * `password: "x"`, `"apiKey":"x"`, `const token: string = 'x'`, also where all of it is quoted once more. The end of
 * `is ? token : "none"` is not meant, nor a type that is one of some words, nor a sentence that ends with such a name.
 */
const QUOTED = new RegExp(
  String.raw`(?<!\?[ \t]{1,4}|\btype[ \t]{1,4})(?:(?<quote>\\{0,16}["'\x60])(?<inside>[\w.$-]{1,120})\k<quote>\]?|(?<![\w.$-]|\?[ \t]{1,4}["'\x60])(?<name>[\w.$-]{1,120}))\??\s{0,8}(?::[ \t]{0,8}[A-Za-z][\w.<>[\] |]{0,60}=|:=|[:=]|(?<=["'\x60]\s{0,8})=>)\s{0,8}(?=(?<by>\\{0,16}["'\x60])(?<value>(?:(?!\k<by>)[^\n]){0,400}))`,
  "g",
);
/** `process.env.DB_PASSWORD ?? "x"`: what is taken when nothing else is given. */
const FALLBACK = new RegExp(String.raw`${NAME}\s{0,8}(?:\?\?|\|\|)\s{0,8}(?=(?<by>\\{0,16}["'\x60])(?<value>(?:(?!\k<by>)[^\n]){0,400}))`, "g");
/** `DB_PASSWORD=x` on a line of its own, as in a `.env` file. */
const ALONE = new RegExp(String.raw`${LINE}(?<name>[\w.$-]{1,120})=(?<value>[^\s"'\x60][^\n]{0,400})`, "gm");
/** `password: x` and `password = x`, as in YAML, in the head of an HTTP request and in an INI file. */
const SETTING = new RegExp(String.raw`${LINE}["']?(?<name>[\w.$-]{1,120})["']?[ \t]{0,40}[:=][ \t]{0,40}(?<value>[^\s"'\x60#{[][^\n]{0,400})`, "gm");
/** `password=x` among other words, as in a connection string or before a command. */
const INLINE = new RegExp(String.raw`${NAME}=(?=(?<value>\$\{[^}\n]{0,200}\}|[^\s;&"'\x60]{1,400}))`, "g");
/** `ENV DB_PASSWORD x`, the older way to write that in a Dockerfile. */
const IN_IMAGE = /^[ \t]*ENV[ \t]+(?<name>[\w.-]{1,120})[ \t]+(?=(?<value>[^\s=][^\n]{0,400}))/gim;
/** A variable whose name and value stand on two lines, as in the description of a pod. */
const LISTED = /\bname:[ \t]*["']?(?<name>[\w.-]{1,120})["']?[ \t]*\r?\n[ \t]*value:[ \t]*["']?(?<value>[^\s"'][^\n"']{0,400})/g;
/** The same in code, where it stands in a text: `"PGPASSWORD=x psql"`. */
const INLINE_IN_CODE = new RegExp(String.raw`(?<!\b(?:const|let|var)[ \t]{1,8}|,[ \t]{0,8})${NAME}=(?=(?<value>[^\s;,&"'\x60()[\]{}]{1,400})(?:[\s"'\x60&\\]|$))`, "g");
const FLAG = /(?:^|\s)--?(?<name>[A-Za-z][\w-]{0,120})[ \t]+(?=(?<value>[^\s-][^\s]{0,400}))/g;
const QUERY = /[?&](?<name>[\w.$-]{1,120})=(?=(?<value>[^\s&"'`#<>\\]{1,400}))/g;
const ELEMENT = /<(?:\w{1,40}:)?(?<name>[\w.-]{1,120})>\s{0,8}(?<value>[^<\s][^<]{0,400})<\//g;
const IN_SQL = /\b(?<name>password|identified\s{1,8}by)\s{1,8}(?<by>\\{0,16}')(?<value>(?:(?!\k<by>)[^\n]){1,400})/gi;
const HEADER = /\b(?<name>authorization)\\{0,16}["'`]?\s{0,8}[:=]\s{0,8}\\{0,16}["'`]?(?:Bearer|Basic|Token|Digest)\s{1,8}(?<value>[^\s"'`,;\\]{1,400})/gi;
const BEARER = /\bBearer\s{1,8}[\w.~+/=-]{16,}/;

/** By what stands at the beginning of its lines. Then only what is a value without a doubt is taken for one. */
const SCRIPT = new RegExp(
  String.raw`^[ \t]*(?:import\b[^\n]*["'(]|export[ \t]+(?:const|let|var|function|class|default|async|type|interface|enum|\{|\*)|(?:const|let|var)[ \t]+[\w$[{]|(?:async[ \t]+)?function\b|class[ \t]+\w+|interface[ \t]+\w+|type[ \t]+\w+[ \t]*=|(?:export[ \t]+)?(?:declare|enum)[ \t]+\w+|return\b[^\n]*;|def[ \t]+\w+\()|=>`,
  "m",
);
const SQL = /^[ \t]*(?:create[ \t]+(?:or[ \t]+replace[ \t]+)?(?:table|role|user|view|function|unique|index|type|schema)\b|alter[ \t]+(?:table|role|user)\b|insert[ \t]+into\b|update[ \t]+\w+[ \t]+set\b|select\b[^\n]*\bfrom\b)/im;
const isCode = (text: string) => SCRIPT.test(text) || SQL.test(text);

/** The name in this text that has a value that looks like a secret, or null. */
function nameIn(text: string, code: boolean): string | null {
  const first = (form: RegExp, taken: (name: string) => boolean = isNamed, inCode = code): string | undefined => {
    for (const { groups } of text.matchAll(form)) {
      const { name = "", inside: said = name, value = "", by } = groups!;
      if (taken(said) && isGiven(said, value, inCode, by)) return said;
    }
    return undefined;
  };
  const loud = (name: string) => /^[A-Z][A-Z0-9_]*$/.test(name) && isNamed(name);
  const always = first(QUOTED) ?? first(FALLBACK, (name) => loud(name.replace(/^.*\./, ""))) ?? first(ALONE, code ? loud : isNamed) ?? first(INLINE_IN_CODE, loud) ?? first(QUERY) ?? first(HEADER) ?? first(IN_SQL, () => true, false);
  return always ?? (code ? undefined : first(SETTING) ?? first(LISTED) ?? first(IN_IMAGE) ?? first(INLINE) ?? first(FLAG) ?? first(ELEMENT)) ?? null;
}

/** What kinds of secret stand in this text by their form alone, and never which. `known` are values that are secret whatever they look like. */
export function secretsIn(text: string, known: readonly string[] = []): string[] {
  const found = FORMS.filter(([, form]) => form.test(text)).map(([what]) => what);
  return known.some((secret) => formsOf(secret).some((form) => text.includes(form))) ? ["the key of the cluster", ...found] : found;
}

/** The names in this data, at any depth, that say that a secret stands beside them. */
export function namesOfSecrets(data: unknown, path = ""): string[] {
  if (typeof data !== "object" || data === null) return [];
  const { name: said, key, value: beside } = data as { name?: unknown; key?: unknown; value?: unknown };
  // As in a list of variables: `{ "name": "DB_PASSWORD", "value": "x" }`.
  const listed = !Array.isArray(data) && isHeld(beside) && [said, key].some((each) => typeof each === "string" && isNamed(each)) ? [path === "" ? "value" : `${path}.value`] : [];
  return listed.concat(Object.entries(data).flatMap(([name, value]) => {
    const here = below(path, name, data);
    return isNamed(name) && (Array.isArray(value) ? value : [value]).some(isHeld) ? [here] : namesOfSecrets(value, here);
  }));
}

/** A name can hold anything where the data is somebody else's, and it is repeated in a refusal. */
const below = (path: string, name: string, data: object) => {
  const shown = /^[\w ./@$-]{1,80}$/.test(name) ? name : "…";
  return Array.isArray(data) ? `${path}[${name}]` : path === "" ? shown : `${path}.${shown}`;
};

const KEPT_IN: readonly RegExp[] = [
  /(?:^|\/)[^/]*\.env$/, /(?:^|\/)\.env(?:rc|\.(?!(?:example|sample|template|dist)$)[^/]*)$/, /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/, /\.(?:key|p12|pfx|pkcs12|jks|keystore|kdbx|ppk|tfstate|tfvars)$/,
  /(?:^|\/)(?:\.npmrc|\.pypirc|[._]netrc|\.pgpass|pgpass\.conf|\.my\.cnf|\.htpasswd|\.git-credentials|\.dockercfg|kubeconfig|application_default_credentials\.json)$/,
  /(?:^|\/)(?:\.aws|\.ssh|\.gnupg|\.kube|\.azure|\.config\/gcloud|\.virtax-state)\/./, /(?:^|\/)\.docker\/config\.json$/, /(?:^|\/)(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt))?$/, /(?:^|\/)service[-_]?account[^/]*\.json$/,
];

/** Whether a file of this name is one that programs keep secrets in. A `.pem` is not: a certificate is no secret, and a key says in its first line that it is one. */
export const isKeptForSecrets = (path: string): boolean => KEPT_IN.some((form) => form.test(path.replaceAll("\\", "/").toLowerCase()));

/** Whether a name in data is that of such a file, with what is in it beside it. `order.key` can be the name of anything, unless a whole file stands there. */
const isFileOfSecrets = (name: string, text: string) => text !== "" && isKeptForSecrets(name) && (/^\.|\/|^id_/.test(name) || text.includes("\n"));

/** Texts in texts in texts. Further down they are looked at as they stand, and not taken apart. */
const DEEPEST = 6;

/**
 * Why this text must not get into a machine, in words that can stand after what it is, or null. Data in it is taken apart, and
 * so is what is kept as text inside that data, as the files of an application are. It names what it found and never its value.
 *
 * It goes by forms and names. A password that has neither goes unnoticed, and so does what is packed, encoded or encrypted.
 */
export function secretIn(text: string, known: readonly string[] = [], depth = 0): string | null {
  const [form] = secretsIn(text, known);
  if (form !== undefined) return `holds what looks like ${form}`;
  if (BEARER.test(text)) return "holds what looks like a bearer token";
  const data = depth < DEEPEST ? dataIn(text) : undefined;
  if (data !== undefined) return secretInData(data, known, depth + 1) ?? underName(nameIn(text, true));
  // Data can stand on a line of its own: in a log, or as the last word of a command that was put together.
  const [lines, rest]: [string[], string[]] = [[], []];
  if (depth < DEEPEST) for (const line of text.split("\n")) (dataIn(line) === undefined ? rest : lines).push(line);
  for (const line of lines) {
    const inside = secretIn(line, known, depth + 1);
    if (inside !== null) return inside;
  }
  const own = lines.length === 0 ? text : rest.join("\n");
  return underName(nameIn(own, isCode(own)));
}

function underName(name: string): string;
function underName(name: string | null): string | null;
function underName(name: string | null): string | null {
  return name === null ? null : `has a value under the name ${name}`;
}

/** The same for data: its names, its texts, and the files that are in it by their path. */
export function secretInData(data: unknown, known: readonly string[] = [], depth = 0): string | null {
  const [name] = namesOfSecrets(data);
  if (name !== undefined) return underName(name);
  const inside = (value: unknown, path: string): string | null => {
    if (typeof value === "string") {
      const why = secretIn(value, known, depth);
      return why === null || path === "" ? why : `${why}, in ${path}`;
    }
    if (typeof value !== "object" || value === null) return null;
    for (const [name, each] of Object.entries(value)) {
      const here = below(path, name, value);
      if (typeof each === "string" && !Array.isArray(value) && isFileOfSecrets(name, each)) return `has a file that programs keep secrets in, ${here}`;
      const why = inside(each, here);
      if (why !== null) return why;
    }
    return null;
  };
  return inside(data, "");
}

/** The words of a command. One can be the name of what the next one is, as in `--password x`. */
export function secretInWords(all: readonly string[], known: readonly string[] = []): string | null {
  for (const [index, word] of all.entries()) {
    const why = secretIn(word, known);
    if (why !== null) return why;
    const next = all[index + 1];
    if (next !== undefined && !next.startsWith("-") && /^--?[A-Za-z][\w-]*$/.test(word) && isNamed(word) && isGiven(word, next, false)) return underName(word);
  }
  return null;
}

function dataIn(text: string): unknown {
  if (!/^\s*[[{"][^]*[\]}"]\s*$/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A name for a secret, and what is given for it, as in `token=x`, `"password": "x"` or `Authorization: Bearer x`. */
const GIVEN = /(["']?)([A-Za-z][\w.-]*)\1(\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|(?:(?:Bearer|Basic|Token)\s+)?[^\s,;&"'()]+)/gi;

/**
 * What somebody else's program says of a failure, without what looks like a secret in it. For such words alone: evidence is
 * refused with a secret in it, and never changed.
 */
export function withoutSecrets(text: string): string {
  const named = text.replaceAll(GIVEN, (all, quote: string, name: string, between: string) => (isNamed(name) ? `${quote}${name}${quote}${between}[redacted]` : all));
  const plain = named.replaceAll(/\bBearer\s+(?!\[redacted\])[\w.~+/=-]{8,}/gi, "Bearer [redacted]");
  return withoutForms(plain);
}

const EVERY = FORMS.map(([, form]) => new RegExp(form, `${form.flags}g`));
/** The same by form alone, for a text in which `token = x` can be a line of a program. */
export const withoutForms = (text: string): string => EVERY.reduce((left, form) => left.replaceAll(form, "[redacted]"), text);

/** Refuses a text, or the words of a command, with a secret in it. Says where and of what kind, and never repeats it. */
export function assertNoSecret(where: string, content: string | readonly string[], known: readonly string[] = []): void {
  const why = typeof content === "string" ? secretIn(content, known) : secretInWords(content, known);
  if (why !== null) throw new Error(`${where} ${why}. It was not sent, since everything in a machine is in every snapshot and every fork of it`);
}
