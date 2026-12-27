const TAKEN = "[redacted]";

/** Encoded forms that are shorter than this could be a part of any word. */
const LEAST_ENCODED = 8;

/** The secret as it is, and as it looks in a header, an address, a JSON text or a dump of bytes. The longest first. */
export function formsOf(secret: string): string[] {
  const text = secret.trim();
  if (text === "") return [];
  const bytes = Buffer.from(text);
  const percent = encodeURIComponent(text);
  // In base64 it looks another way depending on what stands before it, as in `user:key`. The ends are left out, since they
  // mix with what stands beside it.
  const base64 = [0, 1, 2].flatMap((before) => {
    const all = Buffer.concat([Buffer.alloc(before), bytes, Buffer.alloc(2)]).toString("base64");
    const inside = all.slice(Math.ceil((before * 4) / 3), Math.floor(((before + bytes.length) * 4) / 3));
    return [inside, inside.replaceAll("+", "-").replaceAll("/", "_")];
  });
  const encoded = [
    percent, percent.replaceAll(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()), new URLSearchParams({ "": text }).toString().slice(1), encodeURIComponent(percent),
    JSON.stringify(text).slice(1, -1), bytes.toString("hex"), bytes.toString("hex").toUpperCase(), ...base64,
  ].filter((form) => form.length >= LEAST_ENCODED);
  return [...new Set([text, ...encoded])].sort((one, other) => other.length - one.length);
}

let last: { secret: string; pattern: RegExp | null } | undefined;

function patternOf(secret: string): RegExp | null {
  if (last?.secret !== secret) {
    const forms = formsOf(secret).map((form) => form.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"));
    last = { secret, pattern: forms.length === 0 ? null : new RegExp(`(?:${forms.join("|")})`, "g") };
  }
  return last!.pattern;
}

/** Takes a secret out of every string inside a value, however deep, names of fields included. All else stays as it is. */
export function redact<Value>(value: Value, secret: string | undefined): Value {
  const pattern = patternOf(secret ?? "");
  return pattern === null ? value : replaced(value, pattern, TAKEN);
}

/**
 * Takes the address of the cluster out in the same way, since evidence names it by a digest alone. An address of this computer
 * says nothing about anybody, and it is in many other places. Only a whole name counts, so `10.0.0.1` is not found in `10.0.0.12`.
 */
export function withoutAddress<Value>(value: Value, api: string | undefined): Value {
  const host = (api ?? "").trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/s, "").replace(/^\[(.*)\](?::\d+)?$/, "$1").replace(/^([^:]*):\d+$/, "$1");
  if (host === "" || /^(?:localhost|127\..*|::1)$/i.test(host)) return value;
  const plain = host.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
  const whole = host.includes(":") ? `(?<![\\w:])${plain}(?![\\w:])` : `(?<![\\w.-])${plain}(?![\\w-]|\\.\\w)`;
  return replaced(value, new RegExp(whole, "gi"), "[cluster]");
}

function replaced<Value>(value: Value, pattern: RegExp, by: string): Value {
  const without = (text: string) => text.replaceAll(pattern, by);
  const clean = (item: unknown): unknown => {
    if (typeof item === "string") return without(item);
    if (Array.isArray(item)) return item.map(clean);
    if (typeof item !== "object" || item === null) return item;
    const fields = new Map<string, unknown>();
    for (const [key, each] of Object.entries(item)) {
      let name = without(key);
      // Two names can become the same one, and neither value may be lost.
      if (name !== key) for (let n = 2; fields.has(name) || Object.hasOwn(item, name); n++) name = `${without(key)} ${n}`;
      fields.set(name, clean(each));
    }
    return Object.fromEntries(fields);
  };
  return clean(value) as Value;
}
