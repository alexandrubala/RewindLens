/**
 * Turns being told to stop into a request, so that what was made is removed first: Ctrl-C, `kill`, and the end of the
 * terminal or of the connection that it runs in.
 *
 * A second Ctrl-C or `kill` ends the process at once. A second hang-up does not: a terminal that is closed sends one, and so
 * does the shell in it.
 */
export async function interruptible<Result>(work: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) return;
    stop.abort(new Error("the run was stopped"));
    console.error("\nStopping: running commands end first, then everything is removed.");
  };
  process.once("SIGINT", onSignal).once("SIGTERM", onSignal).on("SIGHUP", onSignal);
  try {
    return await work(stop.signal);
  } finally {
    process.off("SIGINT", onSignal).off("SIGTERM", onSignal).off("SIGHUP", onSignal);
  }
}

/** Whoever read the output may be gone, as with a closed terminal or `| head`. That is no reason to leave machines behind. */
export function outliveReaders(): void {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
}
