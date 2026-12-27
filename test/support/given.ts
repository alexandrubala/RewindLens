// What a machine of the vendor's gives by itself, as it was read on a cluster. It stands here a second time, apart from the program that
// goes by it, so that a value put in there and not measured is noticed. `value` is null for as long as nobody has read it there: until
// then every value of that name is refused. These were read on 27 December 2026 in isolated machines, one from the Node image and one
// from the PostgreSQL image, by whoever runs the cluster. Both had the same: each in the one place that stands here, and in the other place it was absent.
import assert from "node:assert/strict";
import { LOOK_COMMAND } from "../../src/providers/virtax/inside.ts";

export type Place = "here" | "command";
export interface Measured {
  readonly name: string;
  readonly place: Place;
  readonly value: string | null;
}
export const MEASURED: readonly Measured[] = [
  { name: "SYSTEMD_IGNORE_CHROOT", place: "here", value: "1" },
  { name: "XDG_RUNTIME_DIR", place: "here", value: "/run/user/0" },
  { name: "container", place: "command", value: "docker" },
];

export const CANARY = "canary-value-that-must-not-show";
/** What somebody would guess, and what is close to a right one. */
export const wrongFor = ({ value }: Measured): readonly string[] =>
  ["", "0", "1", "true", "yes", "/run", "/run/user/0", "/run/user/1000", "docker", "oci", "virtax", "systemd-nspawn", CANARY, ...(value === null ? [] : [`${value} `, ` ${value}`, `${value}/${CANARY}`, value.toUpperCase(), `${value}\n`])]
    .filter((each) => each !== value);

const LINE = /^const GIVEN = .*;$/m;
/** The same program with another table, for the rule itself. The names and values in it are made up. */
export function lookWith(table: Readonly<Record<Place, Readonly<Record<string, string>>>>): readonly string[] {
  const program = LOOK_COMMAND.at(-1)!;
  assert.equal(program.match(new RegExp(LINE.source, "gm"))?.length, 1);
  return [...LOOK_COMMAND.slice(0, -1), program.replace(LINE, () => `const GIVEN = ${JSON.stringify(table)};`)];
}
