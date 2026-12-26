/**
 * The oldest Node that this runs on. On MOCK the application is kept to its folder by Node's permission model alone, and
 * releases before this one have known ways around it.
 */
export const OLDEST_NODE = "22.24.0";

/** Why this version of Node will not do, or null. */
export function runtimeProblem(version: string): string | null {
  const [least, given] = [OLDEST_NODE, version].map((each) => each.split(".").map(Number)) as [number[], number[]];
  const differs = least.findIndex((part, index) => part !== given[index]);
  // Of the same line, and no part of it lower. A preview such as 22.24.0-rc.1 is not the release.
  if (given[0] === least[0] && (differs === -1 || given[differs]! > least[differs]!)) return null;
  return `this needs Node ${OLDEST_NODE} or later in the ${least[0]} line, and this is ${version}. Older ones have known holes in the permission model that keeps an application to its folder`;
}
