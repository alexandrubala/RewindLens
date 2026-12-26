// The two pages in a real Chromium: the evidence viewer with reports made here, and the public demo. What a page works out
// is tested in test/unit without one. This is about what only a browser shows: files, focus, keys, width and colour.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { Browser, withoutBrowser, type Page } from "../support/browser.ts";
import { ROOT, temporary } from "../support/index.ts";
import { diagnosisOf, inProcess, RUN } from "../support/page.ts";
import { AUDIT } from "../support/page-audit.ts";

const VIEWER = join(ROOT, "viewer/index.html");
const DEMO = join(ROOT, "docs/index.html");
const PHONE = { width: 375, height: 740 };

describe("the pages in a real browser", { skip: withoutBrowser, timeout: 90_000 }, () => {
  let browser: Browser;
  let reports: Readonly<Record<"checkout" | "inventory" | "benchmark", string>>;
  before(async () => {
    const measured = async () => {
      const [incident, trace] = [incidentOf("payouts"), readTrace(tracePath("payouts"))];
      const source = { info: inProcess().info, forks: "rebuilt", open: inProcess } as const;
      const { body, evidence } = await benchmark({ source, incident, trace, workloads: [0], pairs: 2, parallel: 2, maxMs: 60_000, execTimeoutMs: 20_000, emit: () => {} });
      return sealBenchmark(RUN, body, evidence);
    };
    const [opened, ...made] = await Promise.all([Browser.launch(), diagnosisOf("checkout", { exact: true }), diagnosisOf("inventory"), measured()]);
    browser = opened;
    const [checkout, inventory, times] = made.map((report) => JSON.stringify(report)) as [string, string, string];
    reports = { checkout, inventory, benchmark: times };
  });
  after(() => browser?.close());

  const files = async (t: TestContext, contents: Readonly<Record<string, string>>): Promise<string[]> => {
    const directory = await temporary(t);
    return await Promise.all(Object.entries(contents).map(async ([name, text]) => {
      await writeFile(join(directory, name), text);
      return join(directory, name);
    }));
  };
  const opened = async (t: TestContext, contents: Readonly<Record<string, string>>, options?: Parameters<Browser["open"]>[1]): Promise<Page> => {
    const page = await browser.open(VIEWER, options);
    await page.choose(...(await files(t, contents)));
    await page.until(`document.querySelector("main section") || !document.getElementById("problems").hidden`);
    return page;
  };
  /** Nothing went out, and the page complained about nothing. */
  const quiet = ({ requests, errors }: Page) => assert.deepEqual({ requests, errors }, { requests: [], errors: [] });
  const focused = (page: Page) => page.evaluate<string>(`document.activeElement === document.body ? "nothing" : (document.activeElement.id || document.activeElement.getAttribute("aria-label") || (document.activeElement.closest("label") ?? document.activeElement).textContent).trim()`);

  test("the viewer opens reports from the disk, under its own policy and without a network", async (t) => {
    const page = await opened(t, { "diagnosis.json": reports.checkout, "benchmark.json": reports.benchmark });
    const text = await page.evaluate<string>("document.getElementById('main').innerText");
    assert.match(text, /3 events of 13 are enough to give the failure/);
    assert.match(text, /matches both digests/);
    assert.match(text, /Benchmark: fork a warm program/);
    assert.equal(await page.evaluate("document.getElementById('problems').hidden"), true);
    // The policy holds: neither a script nor a request that is not the page's own goes through.
    assert.equal(await page.evaluate(`fetch("https://example.invalid/").then(() => "sent", () => "blocked")`), "blocked");
    assert.equal(await page.evaluate(`(() => { const made = document.createElement("script"); made.textContent = "window.injected = true"; document.body.append(made); return window.injected ?? "blocked"; })()`), "blocked");
    assert.deepEqual(page.requests, []);
  });

  test("a report with markup in it stays text", async (t) => {
    const changed = JSON.parse(reports.checkout);
    changed.body.trace.title = `<img src=x onerror="window.hurt=1"><b>bold</b>`;
    const page = await opened(t, { "diagnosis.json": JSON.stringify(changed) });
    assert.match(await page.evaluate("document.querySelector('h1').textContent"), /<img src=x/);
    assert.equal(await page.evaluate("window.hurt ?? document.querySelectorAll('main img, main h1 b').length"), 0);
    assert.match(await page.evaluate("document.querySelector('.seal').textContent"), /Changed file/);
    quiet(page);
  });

  test("the check that the next tests rest on finds what it looks for", async (t) => {
    const [bad] = await files(t, { "bad.html": `<!doctype html><title>x</title><body style="background:#fff"><h1>One</h1><h3>Three</h3><p id="a" style="color:#999">pale</p><p id="a" aria-labelledby="nobody">x</p>
      <div style="background:linear-gradient(#fff,#000)">on a pattern</div><button></button><button style="width:9px;height:9px;padding:0;overflow:hidden">x</button>
      <div style="width:90px;overflow:auto;white-space:nowrap">much too long for a box as narrow as this one</div><div style="width:3000px">wide</div>` });
    const found = (await (await browser.open(bad!)).evaluate<string[]>(AUDIT)).join("\n");
    for (const each of [/h1 is followed by h3/, /contrast of only 2\.8\d: <p> a/, /contrast of only 1\.00: <div> on a pattern/, /two elements have the id a/, /labelled by nothing/, /has no name: <button>/, /smaller than 24 by 24: <button> x/, /cannot be reached with the keyboard: <div> much too long/, /wider than the window/]) assert.match(found, each);
  });

  for (const [name, options] of [["a desktop", {}], ["a dark desktop", { dark: true }], ["a phone", PHONE], ["a dark phone", { ...PHONE, dark: true }]] as const) {
    test(`on ${name} both pages can be read, reached and operated`, async (t) => {
      const [empty, viewer, demo] = await Promise.all([browser.open(VIEWER, options), opened(t, { "diagnosis.json": reports.checkout, "benchmark.json": reports.benchmark }, options), browser.open(DEMO, options)]);
      await Promise.all([viewer, demo].map((page) => page.evaluate("for (const each of document.querySelectorAll('details')) each.open = true")));
      // Each card and each repair has its own colours and headings.
      await demo.evaluate("document.querySelector('#choices button').click(), document.querySelector('#repairs button').click()");
      assert.deepEqual({ empty: await empty.evaluate(AUDIT), viewer: await viewer.evaluate(AUDIT), demo: await demo.evaluate(AUDIT) }, { empty: [], viewer: [], demo: [] });
      for (const page of [empty, viewer, demo]) quiet(page);
    });
  }

  test("a file that cannot be read is named, and the others are opened", async () => {
    const page = await browser.open(VIEWER);
    // As when a file is moved away between the dialog and the reading of it.
    await page.evaluate(`(() => {
      const good = new File([${JSON.stringify(reports.checkout)}], "good.json");
      const gone = new File(["{}"], "gone.json");
      Object.defineProperty(gone, "text", { value: () => Promise.reject(new DOMException("The file could not be found", "NotFoundError")) });
      const handed = new DataTransfer();
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: handed });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [gone, good] } });
      document.dispatchEvent(drop);
    })()`);
    await page.until(`document.querySelector("main section")`);
    const problems = await page.evaluate<string>("document.getElementById('problems').innerText");
    assert.match(problems, /gone\.json was not opened\. It could not be read from the disk/);
    assert.match(await page.evaluate("document.querySelector('h1').textContent"), /./);
    quiet(page);
  });

  test("two diagnoses at once, or more files than it takes, are not dropped without a word", async (t) => {
    const two = await opened(t, { "a.json": reports.checkout, "b.json": reports.inventory });
    const said = await two.evaluate<string>("document.getElementById('problems').innerText");
    assert.match(said, /a\.json is not shown\. The page shows one diagnosis at a time, and b\.json came after it/);
    assert.match(await two.evaluate("document.querySelector('h1').textContent"), new RegExp(JSON.parse(reports.inventory).body.trace.title));
    const many = await opened(t, Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`file-${index}.json`, "{}"])));
    assert.match(await many.evaluate("document.getElementById('problems').innerText"), /file-8\.json was not opened\. The page takes 8 files at once[^]*file-9\.json was not opened/);
  });

  test("whoever opens a file is told, and does not lose the place", async (t) => {
    const page = await browser.open(VIEWER);
    assert.equal(await page.evaluate("document.querySelector('[role=status]:not(.tip)').textContent"), "");
    // The large button of the empty page, which goes away with it.
    await page.evaluate("document.querySelector('main input[type=file]').focus()");
    const [path] = await files(t, { "diagnosis.json": reports.checkout });
    const { result } = await page.send("Runtime.evaluate", { expression: "document.querySelector('main input[type=file]')" });
    await page.send("DOM.setFileInputFiles", { files: [path], objectId: result.objectId });
    await page.until(`document.querySelector("main section")`);
    await page.until(`document.querySelector("[role=status]:not(.tip)").textContent !== ""`);
    assert.equal(await page.evaluate("document.querySelector('[role=status]:not(.tip)').textContent"), "Opened diagnosis.json");
    assert.equal(await page.evaluate("document.activeElement.id"), "main");
  });

  test("the search that plays by itself is not read out, and what a person asks for is", async (t) => {
    const page = await opened(t, { "diagnosis.json": reports.checkout }, { calm: false });
    const live = () => page.evaluate<string | null>("document.querySelector('.answer').getAttribute('aria-live')");
    await page.until(`document.querySelector(".steps .button").textContent === "Pause"`);
    assert.equal(await live(), "off");
    const before = await page.evaluate<string>("document.querySelector('.answer').innerText");
    await page.until(`document.querySelector(".answer").innerText !== ${JSON.stringify(before)}`);
    assert.equal(await live(), "off");
    await page.evaluate("document.querySelector('.event input').click()");
    assert.equal(await live(), "polite");
    assert.equal(await page.evaluate(`document.querySelector(".steps .button").textContent`), "Play the search");
    // The table of repairs starts with one open, which is no answer to anybody yet.
    assert.equal(await page.evaluate("document.querySelector('.detail').getAttribute('aria-live')"), "off");
    await page.evaluate("document.querySelector('.cell').click()");
    assert.equal(await page.evaluate("document.querySelector('.detail').getAttribute('aria-live')"), "polite");
  });

  test("everything in the viewer can be done with the keyboard, the measured values included", async (t) => {
    const page = await opened(t, { "diagnosis.json": reports.checkout });
    await page.evaluate("document.querySelector('.event input').focus()");
    await page.press("Space");
    assert.equal(await page.evaluate("document.querySelector('.event input').checked"), true);
    await page.evaluate("document.querySelector('.repairs .cell').focus()");
    await page.press("Enter");
    assert.equal(await page.evaluate("document.querySelector('.repairs .cell').getAttribute('aria-pressed')"), "true");
    // One stop for each lane, and the arrow keys go from value to value.
    const lanes = await page.evaluate<number>("document.querySelectorAll('.lane').length");
    assert.ok(lanes > 0);
    assert.equal(await page.evaluate("document.querySelectorAll('.dot[tabindex=\"0\"]').length"), lanes);
    await page.evaluate("document.querySelector('.dot[tabindex=\"0\"]').focus()");
    const first = await focused(page);
    assert.match(first, /^replay \d+: [\d.]+ ms$/);
    assert.equal(await page.evaluate("document.getElementById('tip').hidden ? '' : document.getElementById('tip').textContent"), first);
    await page.press("ArrowRight");
    assert.match(await focused(page), /^replay \d+: /);
    assert.equal(await page.evaluate("document.querySelectorAll('.lane')[0].querySelectorAll('.dot[tabindex=\"0\"]').length"), 1);
    // With Tab once through the whole page: every stop can be seen and has a name.
    await page.evaluate("document.querySelector('.top input').focus()");
    const stops = new Set<string>();
    for (let count = 0; count < 200; count++) {
      await page.press("Tab");
      const stop = await focused(page);
      if (stop === "nothing") break;
      assert.notEqual(stop, "");
      const outline = await page.evaluate<string>("(() => { const seen = (each) => getComputedStyle(each).outlineStyle !== 'none' || getComputedStyle(each, '::before').inset === '5px'; return String(seen(document.activeElement) || seen(document.activeElement.closest('label') ?? document.activeElement)); })()");
      assert.equal(outline, "true", `${stop} does not show that it has the focus`);
      stops.add(stop);
    }
    assert.ok(stops.size > 20, String(stops.size));
    quiet(page);
  });

  test("the demo can be found through on a phone, and answers a click without a jump of the headings", async () => {
    const page = await browser.open(DEMO, PHONE);
    const links = await page.evaluate<{ name: string; shown: boolean; there: boolean }[]>(`[...document.querySelectorAll("nav a")].map((each) => ({ name: each.textContent, shown: each.checkVisibility(), there: document.querySelector(each.getAttribute("href")) !== null }))`);
    assert.ok(links.length >= 5);
    for (const { name, shown, there } of links) assert.deepEqual([name, shown, there], [name, true, true]);
    await page.evaluate(`document.querySelector('nav a[href="#evidence"]').focus()`);
    const { left, right } = await page.evaluate<{ left: number; right: number }>("(() => { const { left, right } = document.activeElement.getBoundingClientRect(); return { left, right }; })()");
    assert.ok(left >= 0 && right <= PHONE.width, `the last link is at ${left} to ${right}`);
    await page.press("Enter");
    await page.until("location.hash === '#evidence'");
    // The heading that was asked for is under the bar and not behind it.
    await page.until("document.querySelector('#evidence h2').getBoundingClientRect().top >= document.querySelector('.bar').getBoundingClientRect().bottom && document.querySelector('#evidence h2').getBoundingClientRect().top < innerHeight");
    quiet(page);
  });
});
