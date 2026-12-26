/** Takes a secret out of every string inside a value, however deep. Keys and structure stay as they are. */
export function redact<Value>(value: Value, secret: string | undefined): Value {
  if (secret === undefined || secret === "") return value;
  const clean = (item: unknown): unknown => {
    if (typeof item === "string") return item.replaceAll(secret, "[redacted]");
    if (Array.isArray(item)) return item.map(clean);
    if (typeof item === "object" && item !== null) return Object.fromEntries(Object.entries(item).map(([key, each]) => [key, clean(each)]));
    return item;
  };
  return clean(value) as Value;
}
