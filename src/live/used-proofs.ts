import { Database } from "../core/database.ts";
import { UsageError } from "../core/usage-error.ts";

const SCHEMA = "CREATE TABLE used (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT";

/**
 * Takes a proof that is good for one run, and refuses it the second time, also when two runs come with it at the same moment. It
 * knows only of this one file: on another computer, or in another data directory, the same proof would be taken once more.
 */
export function useOnce(path: string, { nonce, expires }: { readonly nonce: string; readonly expires: number }, now = Date.now()): void {
  const db = new Database(path, { schema: SCHEMA, version: 1 });
  try {
    db.change(() => {
      // Long over, so they are refused for that.
      db.run("DELETE FROM used WHERE expires < ?", now - 86_400_000);
      if (db.run("INSERT INTO used VALUES (?, ?) ON CONFLICT DO NOTHING", nonce, expires) !== 1) throw new UsageError("this signed proof was used before, and it is good for one run. Nothing was made");
    });
  } finally {
    db.close();
  }
}
