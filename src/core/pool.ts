/**
 * Runs `work` over `items`, at most `limit` at a time, and answers in the order of `items`.
 * Once `signal` aborts, nothing new starts and the items not started answer `undefined`.
 * Once `work` fails nothing new starts either, and it rejects only when all that was started has ended: whoever cleans up
 * afterwards would otherwise do so while machines are still being made.
 */
export async function mapLimit<Item, Result>(
  items: readonly Item[],
  limit: number,
  work: (item: Item, index: number) => Promise<Result>,
  signal?: AbortSignal,
): Promise<(Result | undefined)[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be a whole number of at least 1, not ${limit}`);
  const results = new Array<Result | undefined>(items.length).fill(undefined);
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async () => {
    while (next < items.length && !signal?.aborted && failure === undefined) {
      const index = next++;
      try {
        results[index] = await work(items[index]!, index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return results;
}
