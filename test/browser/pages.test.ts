// The two pages in a real Chromium: the evidence viewer with reports made here, and the public demo. What a page works out
// is tested in test/unit without one. This is about what only a browser shows: files, focus, keys, width and colour.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Projection } from "../../scripts/demo/projection.ts";
import { RUNS } from "../../scripts/evidence/projection.ts";
import { benchmark } from "../../src/benchmark/benchmark.ts";
import { sealBenchmark } from "../../src/benchmark/report.ts";
import { incidentOf } from "../../src/incidents/index.ts";
import { readTrace, tracePath } from "../../src/incidents/incident.ts";
import { Browser, withoutBrowser, type Page } from "../support/browser.ts";
import { ROOT, temporary } from "../support/index.ts";
import { holdsFrom, ordersFrom } from "../support/made-up-orders.ts";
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

  /** Reports in the shape that version 7 writes on a cluster: made up here from what is published, and the recorded ones too where they are at hand. */
  const PUBLISHED = JSON.parse(readFileSync(join(ROOT, "docs/projection.json"), "utf8")) as Projection;
  const ids = { machine: "mch_0badc0de0badc0de", disk: "dsk_0badc0de0badc0de", instance: "0badc0de-0bad-4bad-8bad-0badc0de0bad" };
  const live = { ...RUN, live: { build: "made-up-build", apiSha256: "5ec4e7".padEnd(64, "ab"), memoryProof: { runId: "20260101T000000Z-0000000b", digest: "0".repeat(64), finishedAt: "2026-01-01T00:00:00.000Z" } } };
  const given = { smoke: undefined as never, ids, run: live };
  const recorded = RUNS.filter(({ version, file }) => version === "I" && file === "diagnosis.json").map(({ name, file }) => join(ROOT, ".forklab/evidence", name, file)).filter((path) => existsSync(path));
  const SHOWN = { orders: { shorter: 70, asked: 22, repairs: 4 }, holds: { shorter: 49, asked: 26, repairs: 5 } } as const;

  for (const [name, options] of [["a desktop", {}], ["a phone", PHONE]] as const) {
    test(`on ${name} the viewer opens the PostgreSQL reports of version 7, and counts their replays again`, async (t) => {
      const made = [ordersFrom(PUBLISHED, given), holdsFrom(PUBLISHED, given)].map((report) => JSON.stringify(report));
      for (const source of [...made, ...recorded.map((path) => readFileSync(path, "utf8"))]) {
        const { incident, search } = JSON.parse(source).body;
        const page = await opened(t, { "diagnosis.json": source }, options);
        await page.evaluate("for (const each of document.querySelectorAll('details')) each.open = true");
        const text = await page.evaluate<string>("document.getElementById('main').innerText");
        assert.match(text, /matches both digests/, incident.id);
        assert.equal(await page.evaluate("document.getElementById('problems').hidden"), true);
        // The run of `reproduce` has no witness, and nothing is claimed of it.
        if (search.witness.length === 3) {
          const { shorter, asked, repairs } = SHOWN[incident.id as keyof typeof SHOWN];
          assert.match(text, /3 events of 14 are enough to give the failure/);
          assert.match(text, new RegExp(`Of ${shorter} shorter traces that can happen, ${shorter} were replayed with at least 2 replays that agree, each on a branch of its own`));
          assert.match(text, new RegExp(`Counted again on this page: ${asked} of ${asked} rehearsals`));
          assert.equal(await page.evaluate("document.querySelectorAll('.repairs tbody tr').length"), repairs);
        } else assert.doesNotMatch(text, /are enough to give the failure/);
        assert.deepEqual(await page.evaluate(AUDIT), [], incident.id);
        quiet(page);
      }
    });
  }

  test("a report of version 7 that says more than its replays is not opened, or is told apart from them", async (t) => {
    const problems = async (source: string) => {
      const page = await opened(t, { "diagnosis.json": source });
      quiet(page);
      return await page.evaluate<string[]>("[document.getElementById('problems').innerText, document.getElementById('main').innerText, document.querySelector('.seal')?.textContent ?? '']") as [string, string, string];
    };
    const sealed = (change: Parameters<typeof holdsFrom>[2]) => JSON.stringify(holdsFrom(PUBLISHED, given, change));
    const refused = /was not opened[^]*the report claims what its own replays do not show/;
    // A false fix that calls itself one, with the seal broken, with it made anew, and with its tests changed to fit.
    const broken = JSON.parse(sealed(() => {}));
    broken.body.interventions[3].verdict = "fixes";
    for (const source of [
      JSON.stringify(broken),
      sealed(({ body }) => (body.interventions[3].verdict = "fixes")),
      sealed(({ body }) => (body.interventions[3].verdict = "fixes", ["witness", "recorded"].forEach((test) => Object.assign(body.interventions[3][test], { pass: true, reproduces: false, failedChecks: [] })))),
      sealed(({ evidence }) => evidence.counterfactuals.pop()),
      sealed(({ evidence }) => (evidence.counterfactuals.at(-1).branch.id = evidence.counterfactuals[0].branch.id)),
    ]) assert.match((await problems(source))[0], refused);
    // One replay of a shorter trace is gone. The page counts again, and leaves the claim to the report.
    const [, lost] = await problems(sealed(({ evidence }) => evidence.counterfactuals.splice(evidence.counterfactuals.findIndex(({ purpose }: { purpose: string }) => purpose === "exact"), 1)));
    assert.match(lost, /each by 2 replays that agreed, says the report\./);
    assert.match(lost, /Of 49 shorter traces that can happen, 48 were replayed with at least 2 replays that agree/);
    const titled = JSON.parse(sealed(() => {}));
    titled.body.interventions[3].title = "Another title";
    assert.match((await problems(JSON.stringify(titled)))[2], /Changed file/);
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
      <div style="width:90px;overflow:auto;white-space:nowrap">much too long for a box as narrow as this one</div><div style="width:3000px">wide</div><div style="width:40px;background:#fff"><span>unbreakable</span></div>` });
    const found = (await (await browser.open(bad!)).evaluate<string[]>(AUDIT)).join("\n");
    for (const each of [/h1 is followed by h3/, /contrast of only 2\.8\d: <p> a/, /contrast of only 1\.00: <div> on a pattern/, /two elements have the id a/, /labelled by nothing/, /has no name: <button>/, /smaller than 24 by 24: <button> x/, /cannot be reached with the keyboard: <div> much too long/, /reaches out of its card: <span> unbreakable/, /wider than the window/]) assert.match(found, each);
  });

  for (const [name, options] of [["a desktop", {}], ["a dark desktop", { dark: true }], ["a phone", PHONE], ["a dark phone", { ...PHONE, dark: true }]] as const) {
    test(`on ${name} both pages can be read, reached and operated`, async (t) => {
      const [empty, viewer, demo] = await Promise.all([browser.open(VIEWER, options), opened(t, { "diagnosis.json": reports.checkout, "benchmark.json": reports.benchmark }, options), browser.open(DEMO, options)]);
      await Promise.all([viewer, demo].map((page) => page.evaluate("for (const each of document.querySelectorAll('details')) each.open = true")));
      // Each card and each repair has its own colours and headings.
      await demo.evaluate("document.querySelector('#choices button').click(), document.querySelector('#repairs button').click()");
      // The other half of what can be switched: a story at its end, the other tests of the repairs, and answers of another kind.
      const other = await browser.open(DEMO, options);
      await other.evaluate(`document.querySelectorAll('details').forEach((each) => (each.open = true)), document.querySelector('#stage .ticks button:last-child').click(), document.querySelector('#board-switch [data-view=captured]').click(), document.querySelectorAll('.lab').forEach((each) => each.querySelector('input').click())`);
      assert.deepEqual(await other.evaluate(AUDIT), []);
      quiet(other);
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

  for (const [name, source] of [["a report made here", () => reports.checkout], ["a report of version 7 on PostgreSQL", () => JSON.stringify(holdsFrom(PUBLISHED, given))]] as const) test(`everything in the viewer can be done with the keyboard, the measured values included: ${name}`, async (t) => {
    const page = await opened(t, { "diagnosis.json": source() });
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

  const told = (page: Page) => page.evaluate<{ step: string | null; title: string; button: string; live: string; now: string[] }>(`(() => { const stage = document.getElementById("stage"); return {
    step: stage.dataset.step ?? null, title: stage.querySelector(".tells h3").textContent, button: stage.querySelector(".tells .main").textContent, live: stage.querySelector("[aria-live]").getAttribute("aria-live"),
    now: [...stage.querySelectorAll(".ticks [aria-current=step]")].map((each) => each.getAttribute("aria-label")) }; })()`);
  /** The page asks for its own pauses. They are written down, and are over at once. */
  const FAST = `window.asked = []; { const real = window.setTimeout; window.setTimeout = (work, ms, ...rest) => (window.asked.push(ms), real(work, ms === 5000 ? 60 : ms, ...rest)); }`;

  test("the story of the open transaction takes 30 seconds, tells six steps, and is not read out over the reader", async () => {
    const page = await browser.open(DEMO, { calm: false });
    const { step, title, button } = await told(page);
    assert.deepEqual([step, title, button], [null, "One captured moment, and all that came of it.", "Play, 30 s"]);
    await page.evaluate(`${FAST} window.titles = []; new MutationObserver(() => { const now = document.querySelector("#stage .tells h3").textContent; if (window.titles.at(-1) !== now) window.titles.push(now); }).observe(document.querySelector("#stage .tells h3"), { childList: true, characterData: true, subtree: true });`);
    // It is on the screen already: at this speed the page would not have come to it, and the story stops when nobody sees it.
    await page.evaluate("document.getElementById('stage').scrollIntoView({ behavior: 'instant' }), document.getElementById('see').focus({ preventScroll: true })");
    await page.press("Enter");
    // The button that pauses it has the focus, wherever it was started.
    assert.equal(await focused(page), "Pause");
    assert.equal((await told(page)).live, "off");
    await page.until(`document.querySelector("#stage .tells .main").textContent === "Play again"`);
    assert.deepEqual(await page.evaluate("window.titles"), ["An order is caught in the middle.", "The whole machine is captured.", "Every fork goes on with that transaction.", "Same moment, different events.", "A restart loses the bug.", "Exact, with a repair that holds."]);
    assert.equal(await page.evaluate("window.asked.filter((ms) => ms === 5000).length * 5"), 30);
    assert.deepEqual([(await told(page)).step, (await told(page)).live], ["6", "polite"]);
    const words = await page.evaluate<string>("document.getElementById('stage').innerText");
    for (const said of [/17 marks/, /70 \/ 70/, /1 \/ 4/, /idle in transaction/, /VASE 1 left/]) assert.match(words, said);
    quiet(page);
  });

  test("the story waits when it is told to, goes step by step with the keyboard, and does not move for those who want none of it", async () => {
    const page = await browser.open(DEMO, { calm: false });
    await page.evaluate("document.getElementById('see').focus()");
    await page.press("Enter");
    await page.until("(({ top, bottom }) => top >= 0 && bottom <= innerHeight)(document.querySelector('#stage .tells').getBoundingClientRect())");
    assert.deepEqual([(await told(page)).step, (await told(page)).button, (await told(page)).live], ["1", "Pause", "off"]);
    await page.press("Space");
    assert.deepEqual([(await told(page)).step, (await told(page)).button, (await told(page)).live], ["1", "Go on", "polite"]);
    // The same with the button beside it: on its own it is silent again, until somebody stops it.
    await page.press("Space");
    assert.deepEqual([(await told(page)).button, (await told(page)).live], ["Pause", "off"]);
    await page.press("Space");
    assert.deepEqual([(await told(page)).button, (await told(page)).live], ["Go on", "polite"]);
    await page.press("Tab");
    assert.equal(await focused(page), "Step on");
    await page.press("Enter");
    assert.deepEqual([(await told(page)).step, (await told(page)).now], ["2", ["Step 2 of 6: The whole machine is captured."]]);
    await page.press("Tab");
    for (let count = 0; count < 5; count++) await page.press("Tab");
    assert.match(await focused(page), /^Step 6 of 6/);
    await page.press("Space");
    assert.deepEqual([(await told(page)).step, (await told(page)).button], ["6", "Play again"]);
    // Every part of the drawing is there without a story, and nothing in it moves by itself.
    const still = await browser.open(DEMO);
    const moving = "document.getAnimations().filter((each) => each.playState === 'running' && each.effect.getComputedTiming().duration > 1).length";
    assert.equal(await still.evaluate(`[...document.querySelectorAll("#stage .origin, #stage .lanes, #stage .fresh, #stage .tried")].every((each) => each.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))`), true);
    await still.evaluate("document.querySelector('#stage .ticks button:nth-child(4)').click()");
    assert.deepEqual([(await told(still)).step, await still.evaluate("document.getElementById('stage').classList.contains('live')"), await still.evaluate(moving)], ["4", false, 0]);
    quiet(page);
    quiet(still);
  });

  for (const [name, options] of [["a desktop", {}], ["a phone", PHONE]] as const) {
    test(`on ${name} the events of the open transaction can be picked, and each answer says what kind it is`, async () => {
      const page = await browser.open(DEMO, options);
      const answer = () => page.evaluate<string[]>("[...document.querySelectorAll('#lab-orders .says [role=status] > *')].map((each) => each.textContent)");
      const press = async (selector: string, key = "Space") => {
        await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
        await page.press(key);
      };
      const box = (id: string) => `#lab-orders li:nth-child(${Number(id.slice(1))}) input`;
      assert.deepEqual((await answer()).slice(0, 2), ["Recorded", "Sold twice"]);
      await press("#lab-orders .pushes button:nth-child(2)", "Enter");
      assert.deepEqual((await answer()).slice(0, 2), ["Recorded", "Not sold twice"]);
      // An event that needs another, and the way out of it that the page offers.
      await press(box("p08"));
      const [kind, title, why] = await answer();
      assert.deepEqual([kind, title], ["Cannot happen", "Not a possible story"]);
      assert.match(why!, /p08 needs p06.*never tried/);
      await press("#lab-orders .says .push", "Enter");
      assert.equal(await focused(page), (await answer())[1]);
      assert.equal(await page.evaluate(`document.querySelector('${box("p06")}').checked`), true);
      await press(box("p11"));
      assert.deepEqual((await answer()).slice(0, 2), ["Recorded", "Sold twice"]);
      assert.match(await page.evaluate("document.querySelector('#lab-orders .best').textContent"), /You found it: 3 events\. All 70 shorter selections were replayed too, and none still sells/);
      // The three are in it, and the page still does not say what nobody has seen.
      await press(box("p13"));
      assert.deepEqual(await answer(), ["Not tried", "Nobody tried this", "No recorded replay has exactly these 4 events, so there is no answer. This page does not guess."]);
      await press("#lab-orders .says .push", "Enter");
      assert.equal((await answer())[0], "Recorded");
      quiet(page);
    });
  }

  test("three of the four repairs look fixed, and one holds on the captured moment", async () => {
    const page = await browser.open(DEMO, PHONE);
    const board = () => page.evaluate<{ sum: string; says: string[] }>("({ sum: document.getElementById('sum').textContent, says: [...document.querySelectorAll('#board li')].map((each) => each.querySelector('b').textContent + ': ' + each.querySelector('.says').textContent) })");
    const usual = await board();
    assert.equal(usual.sum, "3 of 4 look fixed.");
    assert.equal(usual.says.filter((each) => each.endsWith(": Looks fixed")).length, 3);
    await page.evaluate("document.querySelector('#board-switch [data-view=captured]').focus()");
    await page.press("Enter");
    const captured = await board();
    assert.equal(captured.sum, "1 of 4 holds.");
    assert.deepEqual(captured.says.map((each) => each.split(": ").at(-1)), ["Holds", "Still sold twice", "Still sold twice", "Breaks something else"]);
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#board-switch button')].map((each) => each.getAttribute('aria-pressed'))"), ["false", "true"]);
    assert.equal(await focused(page), "The captured moment");
    quiet(page);
  });

  for (const [name, options] of [["a desktop", {}], ["a phone", PHONE]] as const) {
    test(`on ${name} the five stops for judges lead where they say, with the keyboard alone`, async () => {
      const page = await browser.open(DEMO, options);
      const stops = await page.evaluate<{ to: string; name: string; shown: boolean }[]>(`[...document.querySelectorAll("#path a")].map((each) => ({ to: each.getAttribute("href"), name: each.querySelector("b").textContent, shown: each.checkVisibility() }))`);
      assert.deepEqual(stops.map(({ to, name, shown }) => [to, name, shown]), [["#stage", "Watch one captured transaction", true], ["#try", "Break it yourself", true], ["#fixes", "Catch a false fix", true], ["#holds", "See a second race", true], ["#evidence", "Check us", true]]);
      const words = await page.evaluate<string>("document.getElementById('path').innerText");
      for (const said of [/All 184 forks carry it on/, /Three of four repairs pass the usual tests\. One holds/]) assert.match(words, said);
      // One after the other with Tab, and each brings its part of the page into view, under the bar.
      await page.evaluate("document.querySelector('#path a').focus()");
      for (const [index, { to }] of stops.entries()) {
        assert.equal(await page.evaluate("document.activeElement.getAttribute('href')"), to);
        await page.press("Enter");
        await page.until(`location.hash === ${JSON.stringify(to)}`);
        const heading = `document.querySelector(${JSON.stringify(to)}).querySelector("h2, h3")`;
        await page.until(`${heading}.getBoundingClientRect().bottom > 0 && ${heading}.getBoundingClientRect().top < innerHeight`);
        await page.evaluate(`document.querySelectorAll("#path a")[${index}].focus({ preventScroll: true })`);
        if (index + 1 < stops.length) await page.press("Tab");
      }
      quiet(page);
    });

    test(`on ${name} the held lamp has its counts, its controls, its false fixes, and what did not run on Virtax`, async () => {
      const page = await browser.open(DEMO, options);
      const text = await page.evaluate<string>("document.getElementById('holds').innerText");
      for (const said of [
        /Recorded on version 7 \(4de835e\)/, /All 49 shorter selections were ruled out, each by two replays that agree\. 152 of 152 forks had all 17 marks/, /Five repairs\. Two hold\./, /Two of the others pass the race on a fresh start/,
        /26 of 26 tests[^.]*were each replayed twice on machines of their own/, /That is no probability/, /It is what ran on Virtax\. WooCommerce did not\./, /WooCommerce 11\.3\.0, in local containers and without RewindLens/, /The second customer was refused, 6 of 6/, /The last unit was sold twice, 6 of 6/,
      ]) assert.match(text, said);
      const board = await page.evaluate<string[][]>("[...document.querySelectorAll('#holds-board > li')].map((each) => [each.querySelector('.says').textContent, ...[...each.querySelectorAll('.seen > span')].map((test) => test.textContent.split(': ')[1])])");
      assert.deepEqual(board, [
        ["Holds", "passes", "passes", "passes", "passes"], ["Holds", "passes", "passes", "passes", "passes"], ["Does not fix it", "sold twice", "sold twice", "passes", "sold twice"],
        ["Does not fix it", "sold twice", "fails", "passes", "passes"], ["Breaks something else", "passes", "passes", "fails", "passes"],
      ]);
      for (const id of ["orders", "holds"]) assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('#${id}-controls use')].map((each) => each.getAttribute('href'))`), ["#no", "#yes", "#no"], id);
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#holds a')].map((each) => each.href)"), ["https://github.com/woocommerce/woocommerce/issues/70974"]);

      // The drawers open with the keyboard, and the events in them can be taken away.
      const answer = () => page.evaluate<string[]>("[...document.querySelectorAll('#lab-holds .says [role=status] > *')].map((each) => each.textContent)");
      const press = async (selector: string, key = "Space") => {
        await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
        await page.press(key);
      };
      await press("#holds details:nth-of-type(1) > summary", "Enter");
      assert.equal(await page.evaluate("document.querySelector('#lab-holds').checkVisibility()"), true);
      assert.deepEqual((await answer()).slice(0, 2), ["Recorded", "Sold twice"]);
      await press("#lab-holds .pushes button:nth-child(2)", "Enter");
      for (const at of [5, 7, 11]) await press(`#lab-holds li:nth-child(${at}) input`);
      assert.deepEqual((await answer()).slice(0, 2), ["Recorded", "Sold twice"]);
      assert.match(await page.evaluate("document.querySelector('#lab-holds .best').textContent"), /You found it: 3 events\. All 49 shorter selections were replayed too, and none still sells the held lamp twice/);
      await press("#lab-holds li:nth-child(5) input");
      assert.equal((await answer())[0], "Recorded");
      assert.match((await answer()).join(" "), /nothing was waiting at order:H-204:card/);
      await press("#holds details:nth-of-type(2) > summary", "Enter");
      assert.deepEqual(await page.evaluate("[document.querySelectorAll('#holds-tiles li').length, document.querySelectorAll('#holds-tiles li.not').length, document.querySelectorAll('#holds-tiles li.hot').length]"), [49, 1, 0]);
      quiet(page);
    });
  }

  test("light and dark can be chosen, start as the system has them, and leave nothing behind", async () => {
    const page = await browser.open(DEMO, { dark: true });
    const look = () => page.evaluate<{ name: string; dark: boolean }>(`(() => { const probe = new OffscreenCanvas(1, 1).getContext("2d"); probe.fillStyle = getComputedStyle(document.body).backgroundColor; probe.fillRect(0, 0, 1, 1); const [r, g, b] = probe.getImageData(0, 0, 1, 1).data; return { name: document.getElementById("theme").getAttribute("aria-label"), dark: r + g + b < 384 }; })()`);
    assert.deepEqual(await look(), { name: "Use light colours", dark: true });
    await page.evaluate("document.getElementById('theme').focus()");
    await page.press("Enter");
    assert.deepEqual(await look(), { name: "Use dark colours", dark: false });
    // Chosen against the system: every text can still be read.
    assert.deepEqual(await page.evaluate(AUDIT), []);
    assert.deepEqual(await page.evaluate("[localStorage.length, sessionStorage.length, document.cookie]"), [0, 0, ""]);
    quiet(page);
  });

  test("the demo can be gone through with the keyboard alone, and shows where one is", async () => {
    const page = await browser.open(DEMO);
    const stops = new Set<string>();
    let ended = false;
    for (let count = 0; count < 260; count++) {
      await page.press("Tab");
      const stop = await focused(page);
      if (stop === "nothing") {
        ended = true;
        break;
      }
      assert.notEqual(stop, "");
      const outline = await page.evaluate<boolean>("(() => { const seen = (each) => getComputedStyle(each).outlineStyle !== 'none'; return seen(document.activeElement) || seen(document.activeElement.closest('label') ?? document.activeElement); })()");
      assert.equal(outline, true, `${stop} does not show that it has the focus`);
      stops.add(stop);
    }
    assert.ok(ended && stops.size > 60, String(stops.size));
    for (const wanted of ["see", "Play, 30 s", "The captured moment"]) assert.ok(stops.has(wanted), wanted);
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
