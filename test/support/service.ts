// A service for tests: a store of its own, two tenants with a token each, and a clock that the test can move.
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Broker } from "../../src/service/broker.ts";
import { ALL_TENANTS, ONE_TENANT, type Limits } from "../../src/service/limits.ts";
import { Store } from "../../src/service/store.ts";
import { temporary } from "./index.ts";

export const HOUR = 3_600_000;
/** The part of a token that nobody else may know. It can have a _ in it, as what stands before it does. */
export const secretOf = (token: string): string => token.slice("rwl_".length + 16 + 1);
/** As many credits as a tenant would need for a hundred of the usual jobs. */
export const RICH = 100 * 3 * 300_000;

export async function service(t: TestContext, { one = {}, all = {}, credits = RICH, clock = true }: { one?: Partial<Limits>; all?: Partial<Limits>; credits?: number; clock?: boolean } = {}) {
  const path = join(await temporary(t), "service.db");
  let ahead = 0;
  const now = clock ? () => 1_800_000_000_000 + ahead : Date.now;
  const store = new Store(path, now);
  t.after(() => store.close());
  store.limitAll({ ...ALL_TENANTS, ...all });
  const tenant = (name: string) => {
    store.addTenant(name, { ...ONE_TENANT, ...one }, credits);
    return store.issue(name, 24 * HOUR).token;
  };
  const [ana, ben] = [tenant("ana"), tenant("ben")];
  return { path, store, broker: new Broker(store), tenant, ana, ben, now, pass: (ms: number) => void (ahead += ms), usage: (name: string) => store.overview().tenants.find((each) => each.name === name)! };
}
