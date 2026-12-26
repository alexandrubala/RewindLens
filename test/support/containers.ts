// For tests on a real PostgreSQL, in containers on this computer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Adapter } from "../../src/causal/adapter.ts";
import { ContainerLab, LOCAL_GUEST_IMAGE } from "../../src/providers/container/container-lab.ts";

function missing(): string | false {
  try {
    execFileSync("docker", ["image", "inspect", LOCAL_GUEST_IMAGE], { stdio: "ignore", timeout: 20_000 });
    return false;
  } catch {
    return `NOT TESTED: no real PostgreSQL here. It takes Docker, and once: npm run guest:build`;
  }
}

/** Why these tests are left out, or false. `npm run test:postgres` leaves none out: there, they fail without Docker. */
export const withoutPostgres: string | false = process.env["REWIND_POSTGRES"] === "required" ? false : missing();

export const containerLab = (adapter: Adapter): ContainerLab => new ContainerLab({ adapter, runId: `test-${randomUUID().slice(0, 8)}` });

/** Removed when the test ends, and it is an error when anything stays. */
export function containersFor(t: TestContext, adapter: Adapter): ContainerLab {
  const lab = containerLab(adapter);
  t.after(async () => assert.deepEqual((await lab.cleanup()).left, []));
  return lab;
}

export const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
