/**
 * Makes one directory look as if it were on a device of its own, for a process that loads this with `--import`: a test cannot count
 * on a second disk. Only the number that the system gives for it is changed. What is written there is written.
 */
export const anotherDevice = (directory: string): string => `data:text/javascript,${encodeURIComponent(`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const { statSync } = fs;
  fs.statSync = (path, ...rest) => {
    const found = statSync(path, ...rest);
    if (path === ${JSON.stringify(directory)}) found.dev += 1;
    return found;
  };
  syncBuiltinESMExports();
`)}`;
