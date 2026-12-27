import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A certificate that names `localhost` and that nobody has signed but itself. Its key is made here and goes with the directory. */
export function selfSigned(directory: string): { readonly path: string; readonly cert: Buffer; readonly key: Buffer } {
  const [path, key] = [join(directory, "cert.pem"), join(directory, "key.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", path], { stdio: "ignore" });
  return { path, cert: readFileSync(path), key: readFileSync(key) };
}

/**
 * An address of a cluster has no port, and the SDK dials 7400. Somebody may need that one, so a command of a test is led to the
 * port that was free: loaded with `--import`, this changes the SDK's own constant as the SDK is read, and no file. Which
 * addresses may be called stays the business of the command.
 */
export const anotherPort = (port: number): string => `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/virtax/dist/internal/wire.js")) return loaded;
      const source = Buffer.from(loaded.source).toString("utf8");
      const changed = source.replace("export const apiPort = 7400;", "export const apiPort = ${port};").replace("export const outsidePort = 443;", "export const outsidePort = 443, otherPort = ${port};").replace("const theWeb = { port: outsidePort };", "const theWeb = { port: otherPort };");
      if (changed.split("${port}").length !== 3 || !changed.includes("{ port: otherPort }")) throw new Error("the SDK's port is not where this test looks for it");
      return { ...loaded, source: changed };
    },
  });
`)}`;
