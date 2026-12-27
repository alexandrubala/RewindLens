/**
 * Characters that a terminal obeys, that turn text around, or that nobody sees: C0 and C1 controls but tab and new line, the
 * direction marks, separators and joiners, and the tag characters. A report, a trace or a cluster can hold any of them.
 */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;

/** A text to print, with such characters written out as `\u001b`. In JSON that is the same value in other letters. */
export const visible = (text: string): string => text.replace(UNSEEN, (found) => [...Array(found.length).keys()].map((at) => `\\u${found.charCodeAt(at).toString(16).padStart(4, "0")}`).join(""));

/** The same for a part of a line, which then cannot begin a line of its own and pass for something that was said here. */
export const oneLine = (text: string): string => visible(text).replaceAll("\n", "\\n");

/** Lines to print, one for each text that is given. */
export const asLines = (lines: readonly string[]): string => lines.map(oneLine).join("\n");
