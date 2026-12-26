/**
 * Checks a path inside a machine: relative, forward slashes, no `.` or `..` segments.
 * Every provider and the candidate loader go through here before touching a file.
 */
export function assertRelativePath(path: string): string {
  const segments = path.split("/");
  const bad =
    path === "" ||
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..");
  if (bad) throw new Error(`unsafe path ${JSON.stringify(path)}: use a relative path without "." or ".." segments`);
  return path;
}

/** Whether `path` lies under one of the directory prefixes, each written with a trailing slash. */
export function isUnder(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix));
}
