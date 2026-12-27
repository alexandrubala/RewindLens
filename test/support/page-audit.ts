/**
 * What a page has to be for people who do not use a mouse, a large window or their eyes. It runs in the page, on what the
 * browser really drew, and names what is wrong.
 */
export const AUDIT = `(() => {
  const wrong = [];
  const nameOf = (element) => (element.id || element.getAttribute("aria-label") || element.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 60);
  const say = (what, element) => wrong.push(what + ": <" + element.tagName.toLowerCase() + (element.className && typeof element.className === "string" ? "." + element.className.split(" ").join(".") : "") + "> " + nameOf(element));
  const shown = (element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });

  // Headings: one first, and none that skips a level.
  const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].filter(shown);
  if (headings.filter(({ tagName }) => tagName === "H1").length !== 1) wrong.push("there is not one h1");
  headings.reduce((before, heading) => { const level = Number(heading.tagName[1]); if (level > before + 1) say("h" + before + " is followed by h" + level, heading); return level; }, 0);

  const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
  for (const id of ids.filter((id, index) => ids.indexOf(id) !== index)) wrong.push("two elements have the id " + id);
  for (const element of document.querySelectorAll("[aria-labelledby]")) for (const id of element.getAttribute("aria-labelledby").split(" ")) if (document.getElementById(id) === null) say("is labelled by nothing", element);

  // Whatever can be operated has a name, and is large enough to hit.
  for (const element of document.querySelectorAll("a[href],button,input,summary,[tabindex='0']")) {
    if (!shown(element)) continue;
    const label = element.getAttribute("aria-label") || element.getAttribute("aria-labelledby") || element.closest("label")?.textContent || element.textContent;
    if (!label?.trim()) say("has no name", element);
    const { width, height } = (element.closest("label") ?? element).getBoundingClientRect();
    if (element.matches("button,input") && (width < 24 || height < 24)) say("is smaller than 24 by 24", element);
  }

  // What scrolls has to scroll with the keyboard too.
  for (const element of document.querySelectorAll("body *")) {
    if (!shown(element) || element.matches(".sr,.unseen,input")) continue;
    const { overflowX, overflowY } = getComputedStyle(element);
    const scrolls = (/auto|scroll/.test(overflowX) && element.scrollWidth > element.clientWidth + 1) || (/auto|scroll/.test(overflowY) && element.scrollHeight > element.clientHeight + 1);
    if (scrolls && element.tabIndex < 0) say("scrolls, and cannot be reached with the keyboard", element);
    if (scrolls && element.tabIndex >= 0 && !(element.getAttribute("role") && (element.getAttribute("aria-label") || element.getAttribute("aria-labelledby")))) say("scrolls, and has no role and name", element);
  }
  if (document.scrollingElement.scrollWidth > innerWidth) wrong.push("the page is wider than the window: " + document.scrollingElement.scrollWidth + " in " + innerWidth);

  // Text that reaches out of the card it is on. The page cuts it off at its own edge, so the width above does not tell.
  const lines = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (lines.nextNode()) {
    const element = lines.currentNode.parentElement;
    if (lines.currentNode.data.trim() === "" || !shown(element) || element.closest("svg,script,style,noscript,.sr,.unseen")) continue;
    const range = document.createRange();
    range.selectNodeContents(lines.currentNode);
    const { left, right } = range.getBoundingClientRect();
    for (let card = element; card !== document.body; card = card.parentElement) {
      const { overflowX, backgroundColor, borderLeftWidth, borderRightWidth } = getComputedStyle(card);
      if (/auto|scroll/.test(overflowX)) break;
      if (backgroundColor === "rgba(0, 0, 0, 0)" && (borderLeftWidth === "0px" || borderRightWidth === "0px")) continue;
      const box = card.getBoundingClientRect();
      if (left < box.left - 1 || right > box.right + 1) say("reaches out of its card", element);
      break;
    }
  }

  // Contrast of every text against what is painted behind it. Of a pattern, against each of its colours.
  const probe = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const rgba = (color) => { probe.clearRect(0, 0, 1, 1); probe.fillStyle = color; probe.fillRect(0, 0, 1, 1); const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const over = ([r, g, b, a], under) => [r, g, b].map((each, index) => each * a + under[index] * (1 - a)).concat(1);
  const luminance = (color) => { const [r, g, b] = color.slice(0, 3).map((each) => { const part = each / 255; return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const behind = (element) => {
    const layers = [];
    for (let each = element; each !== null; each = each.parentElement) {
      const { backgroundColor, backgroundImage } = getComputedStyle(each);
      const pattern = backgroundImage === "none" ? [] : [...new Set(backgroundImage.match(/(?:rgba?|oklab|oklch|color|lab|lch)\\([^()]*\\)/g) ?? [])].map(rgba);
      if (pattern.length > 0) { layers.push(pattern); if (pattern.every(([, , , a]) => a === 1)) break; }
      const color = rgba(backgroundColor);
      if (color[3] > 0) { layers.push([color]); if (color[3] === 1) break; }
    }
    return layers.reverse().reduce((under, layer) => under.flatMap((each) => layer.map((color) => over(color, each))), [[255, 255, 255, 1]]);
  };
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const element = walker.currentNode.parentElement;
    if (walker.currentNode.data.trim() === "" || seen.has(element) || !shown(element) || element.closest("[aria-hidden='true'],script,style,noscript,.sr,.unseen,[disabled],:disabled")) continue;
    seen.add(element);
    const { color, fontSize, fontWeight } = getComputedStyle(element);
    const large = parseFloat(fontSize) >= 24 || (parseFloat(fontSize) >= 18.66 && Number(fontWeight) >= 700);
    const least = Math.min(...behind(element).map((under) => { const [a, b] = [luminance(over(rgba(color), under)), luminance(under)].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05); }));
    if (least < (large ? 3 : 4.5)) say("has a contrast of only " + least.toFixed(2), element);
  }
  return [...new Set(wrong)];
})()`;
