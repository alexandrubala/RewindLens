/** Names that are kept free for examples, by RFC 2606 and RFC 6761, so nobody can be written to there. */
const NOBODYS = /(?:^|\.)(?:example(?:\.(?:com|net|org))?|test|invalid|localhost)$/i;
/** Published by payment companies for tests, and nobody's. */
const TEST_CARDS: readonly string[] = ["4242424242424242", "4111111111111111", "5555555555554444", "378282246310005"];

const digitsOf = (text: string) => text.replaceAll(/\D/g, "");

/** The check digit that numbers of payment cards end with. */
function isLuhn(digits: string): boolean {
  let sum = 0;
  for (const [index, digit] of [...digits].reverse().entries()) {
    const twice = Number(digit) * (index % 2 === 0 ? 1 : 2);
    sum += twice > 9 ? twice - 9 : twice;
  }
  return sum % 10 === 0;
}

function isIban(text: string): boolean {
  const plain = text.replaceAll(" ", "");
  let rest = 0;
  for (const sign of plain.slice(4) + plain.slice(0, 4)) for (const digit of parseInt(sign, 36).toString()) rest = (rest * 10 + Number(digit)) % 97;
  return rest === 1;
}

/** The personal number of Romania, which has the day of birth and a check digit in it. */
function isCnp(digits: string): boolean {
  const [month, day] = [Number(digits.slice(3, 5)), Number(digits.slice(5, 7))];
  if (digits[0] === "0" || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const sum = [...digits.slice(0, 12)].reduce((all, digit, index) => all + Number(digit) * Number("279146358279"[index]), 0);
  return (sum % 11 === 10 ? 1 : sum % 11) === Number(digits[12]);
}

const FORMS: readonly (readonly [what: string, form: RegExp, is: (found: string) => boolean])[] = [
  ["somebody's e-mail address", /(?<![\w.%+-])[\w.%+-]{1,64}@(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}(?![\w-])/gi, (found) => !NOBODYS.test(found.slice(found.lastIndexOf("@") + 1))],
  // North American numbers with 555-01 in them are kept free for fiction.
  ["somebody's phone number", /(?<![\w+])\+[1-9][\d ().-]{7,20}\d(?!\w)/g, (found) => digitsOf(found).length >= 9 && digitsOf(found).length <= 15 && !/^1\d{3}55501/.test(digitsOf(found))],
  ["the number of a bank account", /(?<!\w)[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?!\w)/g, isIban],
  ["the number of a payment card", /(?<![\w.-])[3-6]\d{3}(?:[ -]?\d{4}){2}[ -]?\d{2,7}(?![\w-])/g, (found) => isLuhn(digitsOf(found)) && !TEST_CARDS.includes(digitsOf(found))],
  ["somebody's personal number", /(?<![\w.-])[1-9]\d{12}(?![\w-])/g, isCnp],
  ["somebody's social security number", /(?<![\w.-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])/g, () => true],
];

/**
 * What in this text looks as if it were about a real person, named by its kind and never repeated, or null. It knows a few forms
 * with little other use. A name, an address of a street or a story about somebody has no form, so that nothing was found is no
 * sign that a text is about nobody.
 */
export function personalIn(text: string): string | null {
  for (const [what, form, is] of FORMS) for (const [found] of text.matchAll(form)) if (is(found)) return what;
  return null;
}

/** The same text with a word in the place of each of them. */
export const withoutPersonal = (text: string): string =>
  FORMS.reduce((left, [, form, is]) => left.replaceAll(form, (found) => (is(found) ? "[personal]" : found)), text);
