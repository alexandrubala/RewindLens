import { withoutPersonal } from "./personal.ts";
import { withoutSecrets } from "./secrets.ts";

/** What stands in the place of words that are not for a log. It says how much there was, and gives no digest: a short text is soon guessed from one. */
export const withheld = (characters: number): string => `[withheld: ${characters} characters]`;

/** Without what looks like a secret or like somebody's data. That goes by form and by name, so it finds what has one, and no more. */
export const told = (text: string): string => withoutPersonal(withoutSecrets(text));

/**
 * Words of a program that is not this one, to be put into a sentence of this one. As a string of JSON they cannot end it by
 * themselves, whatever is in them, so that `withoutForeign` finds where they begin and where they end.
 */
export const quoted = (text: string): string => JSON.stringify(told(text));

const QUOTED = /"(?:[^"\\]|\\[^])*(?:"|$)/g;

/** A sentence of this program without the words of others that stand in it. */
export const withoutForeign = (text: string): string => told(text.replaceAll(QUOTED, (found) => (found === '""' ? found : withheld(found.length - 2))));
