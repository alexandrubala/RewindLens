import type { Emit, EventType } from "../../src/experiment/events.ts";

/** What a result says that was made while its log could not be written any more. */
export const FULL = /not everything that happened could be written down.*no space left on device/;

/** A log that takes everything until the `nth` event of `type`, and nothing from there on. It counts what is still sent. */
export function fullAt(type: EventType, nth = 1): { emit: Emit; full: () => boolean; seen: EventType[] } {
  let left = nth;
  const seen: EventType[] = [];
  return {
    seen,
    full: () => left <= 0,
    emit: (each) => {
      seen.push(each);
      if (each === type) left--;
      if (left <= 0) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    },
  };
}
