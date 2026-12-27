import type { OciImage, OciMachine } from "virtax";
import { secretsIn } from "../../core/secrets.ts";

/** What a machine runs with, by what it was asked for with and by what its image says. A fork has that of the machine it comes from. */
export interface Asked {
  /** The program and its arguments in one, since where the one ends and the others begin is told in more than one way. */
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly workdir: string | null;
  readonly user: string | null;
  readonly stopSignal: string | null;
}

export function askedOf({ defaults }: Pick<OciImage, "defaults">, [program, ...args]: readonly string[]): Asked {
  if (program === undefined) throw new Error("a machine was given no command");
  // A machine that is asked for without arguments is given those of its image.
  return { command: [program, ...(args.length > 0 ? args : defaults.args)], env: { ...defaults.env }, workdir: defaults.workdir ?? null, user: defaults.user ?? null, stopSignal: defaults.stopSignal ?? null };
}

/** A name can hold anything where somebody else gave it. One that looks like a secret itself is not repeated. */
export const nameShown = (name: string): string | null => (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) && secretsIn(name).length === 0 ? name : null);

/**
 * What the cluster says this machine runs with and nobody asked for, or null. `Fence` compares a machine with itself, so whatever
 * was there before the first look would count as its own from then on. This compares it with what was asked for, before that look.
 *
 * Every variable has to be one of the image, with the very value that the image gives it. So it does not matter whether a name or
 * a value looks like a secret. One of the image that the cluster does not repeat is no difference: nothing came in by that.
 *
 * It names what it found and never a value. And it goes by what the cluster says, which is not all: the SDK does not say of a
 * machine that it takes variables from a whole store of secrets (`envFrom`), or files from one. `inside.ts` looks for the first.
 */
export function notAskedFor(machine: OciMachine, asked: Asked): string | null {
  const found = Object.entries(machine.env).flatMap(([name, value]) => {
    const shown = nameShown(name);
    const what = shown === null ? "a variable whose name is not shown" : `the variable ${shown}`;
    if (typeof value !== "string") return [`${what}, from a store of secrets`];
    if (!Object.hasOwn(asked.env, name)) return [what];
    return asked.env[name] === value ? [] : [`${what}, with another value than in its image`];
  });
  const command = [...machine.command, ...machine.args];
  if (command.length !== asked.command.length || command.some((word, index) => word !== asked.command[index])) found.push("another command");
  // Left out means what the image says, and so does an empty text.
  const differs = (now: string | undefined, then: string | null) => (now ?? "") !== "" && now !== then;
  if (differs(machine.user, asked.user)) found.push("another user");
  if (differs(machine.workdir, asked.workdir)) found.push("another directory");
  if (differs(machine.stopSignal, asked.stopSignal)) found.push("another signal to stop it");
  if (machine.services.length > 0) found.push(`${machine.services.length} guest service${machine.services.length === 1 ? "" : "s"}`);
  return found.length === 0 ? null : found.join(", ");
}

export function assertAsAsked(machine: OciMachine, asked: Asked, name: string): void {
  const found = notAskedFor(machine, asked);
  if (found !== null) throw new Error(`machine ${name} (${machine.id}) has what was not asked for: ${found}. No value is shown. The machine is not used, since all that it holds would be in every snapshot and every fork of it`);
}
