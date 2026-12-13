import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { deflateRawSync } from 'node:zlib';

// Browser QA only: node --test tests/persistence.test.mjs with Playwright
// installed (or PLAYWRIGHT_MODULE set to an existing install).
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const key = 'loopforge16-v4';
const local = JSON.stringify({ version: 5, bpm: 240, swing: 18, chain: 'C A',
  currentPattern: 'A', state: { patterns: { A: [{ steps: [{ v: 1 }] }] } } });
const project = { version: 5, bpm: 120, swing: 18, currentPattern: 'A',
  state: { patterns: { A: [{ steps: [{ v: 0 }, { v: 3 }] }] } } };
const packed = '#p=z' + deflateRawSync(JSON.stringify(project)).toString('base64url');
const plain = '#p=p' + Buffer.from(encodeURIComponent(JSON.stringify(project))).toString('base64url');
const invalid = '#p=p' + Buffer.from(encodeURIComponent(JSON.stringify({
  state: { patterns: { A: { invalid: true } } },
}))).toString('base64url');
const kick = step => `.step[data-track="0"][data-step="${step}"]`;
const saved = p => p.evaluate(k => localStorage.getItem(k), key);
const expectOriginalDraft = async page => assert.ok((await saved(page)) === local, 'original saved bytes must stay unchanged');
const writes = p => p.evaluate(() => window.projectWrites);
const settle = () => new Promise(resolve => setTimeout(resolve, 850));
const expectStep = (page, step, v) => page.waitForSelector(kick(step) +
  (v ? `.v${v}` : ':not(.v1,.v2,.v3)'));
let browser, server, url;
before(async () => {
  const html = await readFile(process.env.LOOPFORGE_HTML || new URL('../index.html', import.meta.url));
  server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/loop-forge/`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
});
after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.close(resolve) ?? resolve());
});

async function open(t, { fragment = '', denied = false, writeDenied = false } = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(({ key, local, denied, writeDenied }) => {
    if (denied) {
      Object.defineProperty(window, 'localStorage', { get() {
        throw new DOMException('Storage denied', 'SecurityError');
      } });
      return;
    }
    if (!sessionStorage.seeded) {
      if (local != null) localStorage.setItem(key, local);
      sessionStorage.seeded = 'yes';
    }
    window.projectWrites = 0;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (this === localStorage && k === key) {
        if (writeDenied) throw new DOMException('Storage full', 'QuotaExceededError');
        window.projectWrites++;
      }
      return setItem.call(this, k, value);
    };
  }, { key, local, denied, writeDenied });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(url + fragment);
  await page.waitForSelector(kick(0));
  return page;
}
async function savePanel(page) {
  await page.locator('[data-show="project"]').click();
}

test('opening, playing, editing and refreshing a shared loop never replace a local draft', async t => {
  const page = await open(t, { fragment: packed });
  await expectStep(page, 1, 3);
  await settle();
  await expectOriginalDraft(page);
  await page.locator('#playBtn').click();
  await page.locator('#playBtn').click();
  await page.locator(kick(2)).click();
  await expectStep(page, 2, 2);
  await settle();
  await expectOriginalDraft(page);
  assert.equal(await writes(page), 0);
  await page.reload();
  await expectStep(page, 1, 3);
  await expectStep(page, 2, 0);
  assert.equal(new URL(page.url()).hash, packed);
  await savePanel(page);
  await page.locator('#loadLocal').click();
  await expectStep(page, 0, 1);
  assert.equal(new URL(page.url()).hash, '');
  await expectOriginalDraft(page);
});

test('legacy share can deliberately replace a saved draft after confirmation only', async t => {
  const page = await open(t, { fragment: plain });
  await expectStep(page, 1, 3);
  await savePanel(page);
  page.once('dialog', d => d.dismiss());
  await page.locator('#saveLocal').click();
  assert.equal(new URL(page.url()).hash, plain);
  await expectOriginalDraft(page);
  page.once('dialog', d => d.accept());
  await page.locator('#saveLocal').click();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(JSON.parse(await saved(page)).state.patterns.A[0].steps[1].v, 3);
  await page.reload();
  await expectStep(page, 1, 3);
  await page.locator(kick(2)).click();
  await settle();
  assert.equal(JSON.parse(await saved(page)).state.patterns.A[0].steps[2].v, 2);
});

test('blocked browser writes do not falsely adopt a shared loop', async t => {
  const page = await open(t, { fragment: packed, writeDenied: true });
  await savePanel(page);
  page.once('dialog', d => d.accept());
  await page.locator('#saveLocal').click();
  assert.equal(new URL(page.url()).hash, packed);
  await expectOriginalDraft(page);
  assert.match(await page.locator('#toast').textContent(), /Could not save in browser/);
});

test('refresh flushes a pending edit without redundant idle or reverted writes', async t => {
  const page = await open(t);
  await settle();
  assert.equal(await writes(page), 0);
  await page.locator(kick(2)).click();
  await expectStep(page, 2, 2);
  await page.reload();
  await expectStep(page, 2, 2);
  await page.locator(kick(3)).click();
  await page.keyboard.press('Control+z');
  await expectStep(page, 3, 0);
  await settle();
  assert.equal(await writes(page), 0);
});

test('denied storage does not stop the sequencer or the mode toggle', async t => {
  const page = await open(t, { denied: true });
  await expectStep(page, 0, 0);
  await page.locator(kick(0)).click();
  await expectStep(page, 0, 2);
  await page.locator('#moreBtn').click();
  assert.equal(await page.locator('#moreBtn').textContent(), 'Less');
  await savePanel(page);
  await page.locator('#saveLocal').click();
  assert.match(await page.locator('#toast').textContent(), /Could not save in browser/);
});

test('invalid share and project file preserve the existing loop', async t => {
  const page = await open(t, { fragment: invalid });
  await expectStep(page, 0, 1);
  await savePanel(page);
  await page.locator('#importJson').setInputFiles({ name: 'invalid-project.json',
    mimeType: 'application/json', buffer: Buffer.from('{"state":{"patterns":{"A":{}}}}') });
  await expectStep(page, 0, 1);
  await settle();
  assert.equal(new URL(page.url()).hash, invalid);
  await expectOriginalDraft(page);
});

test('Play all cycles A–D without changing the custom chain or browser draft', async t => {
  const page = await open(t);
  assert.equal(await page.locator('#chain').inputValue(), 'C A');
  await page.locator('#playAllBtn').click();
  await page.waitForFunction(() => document.querySelector('#transportPos').textContent.startsWith('B ·'));
  await page.locator('#playAllBtn').click();
  assert.equal(await page.locator('#chain').inputValue(), 'C A');
  await settle();
  await expectOriginalDraft(page);
  assert.equal(await writes(page), 0);
});

function wavFixture(name = 'test-tone.wav', amplitude = 16000) {
  const rate = 22050, frames = rate / 5, wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(
    Math.round(amplitude * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return { name, mimeType: 'audio/wav', buffer: wav };
}
const sampleProject = name => ({ name: name + '.json', mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({ version: 5, bpm: 240, chain: 'A',
    currentPattern: 'A', state: { patterns: { A: [{ name, type: 'sample',
      role: 'sample', steps: [{ v: 3 }] }] } } })) });
async function chooseProject(page, file, accept = true) {
  await savePanel(page);
  await page.locator('#exportMidi').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'openProjectFile');
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const opening = once(cdp, 'Page.fileChooserOpened', { signal: AbortSignal.timeout(4000) });
    await page.keyboard.press('Enter');
    const [{ backendNodeId, mode }] = await opening;
    assert.equal(mode, 'selectSingle');
    const { node } = await cdp.send('DOM.describeNode', { backendNodeId });
    assert.ok(node.attributes.includes('importJson'));
  } finally {
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
    await cdp.detach();
  }
  const confirmation = page.waitForEvent('dialog', { timeout: 4000 });
  const selecting = page.locator('#importJson').setInputFiles(file);
  const prompt = await confirmation;
  assert.match(prompt.message(), /replaces the current project and will be autosaved/);
  await (accept ? prompt.accept() : prompt.dismiss());
  await selecting;
  if (accept) await expectProject(page, file.name.replace(/\.json$/, ''));
}
async function expectProject(page, name) {
  await page.waitForFunction(name =>
    document.querySelector('#seq .trackname')?.textContent === name, name);
}
async function expectSampleLoaded(page) {
  await page.locator('[data-show="sound"]').click();
  await page.locator('#sampleFile').setInputFiles(wavFixture());
  await page.waitForFunction(() => document.querySelector('#toast').textContent === 'Sample loaded: test-tone.wav');
}
async function wavPeak(page) {
  if (await page.locator('body').evaluate(el => el.classList.contains('easy'))) await page.locator('#moreBtn').click();
  const download = page.waitForEvent('download');
  await page.locator('#exportWavBtn').click();
  const wav = await readFile(await (await download).path());
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  let peak = 0;
  for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
  return peak;
}

test('keyboard file import, cancel, and invalid file leave prior work intact until a valid replacement', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await expectProject(page, 'FIRST SAMPLE');
  await expectSampleLoaded(page);
  assert.ok(await wavPeak(page) > 1000, 'valid upload must produce audible PCM before replacement');
  await savePanel(page);
  await page.locator('#saveLocal').click();
  assert.equal(JSON.parse(await saved(page)).state.patterns.A[0].name, 'FIRST SAMPLE');
  assert.ok(await wavPeak(page) > 1000, 'explicit Save must not discard loaded audio');
  await page.locator('#importJson').setInputFiles({ name: 'broken.json',
    mimeType: 'application/json', buffer: Buffer.from('invalid') });
  await page.waitForFunction(() => document.querySelector('#toast').textContent === 'Could not open project file');
  await expectProject(page, 'FIRST SAMPLE');
  assert.ok(await wavPeak(page) > 1000, 'invalid JSON must not clear samples');
  await chooseProject(page, sampleProject('SECOND SAMPLE'), false);
  await expectProject(page, 'FIRST SAMPLE');
  assert.ok(await wavPeak(page) > 1000, 'cancelled replacement must not clear samples');
  await chooseProject(page, sampleProject('SECOND SAMPLE'));
  await expectProject(page, 'SECOND SAMPLE');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  assert.equal(await wavPeak(page), 0, 'new file without audio must not reuse the former sample');
});

test('a completed stale decode cannot attach audio after project replacement', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await delayDecodes(page);
  await queueSample(page);
  await chooseProject(page, sampleProject('SECOND SAMPLE'));
  await releaseSample(page);
  await expectProject(page, 'SECOND SAMPLE');
  assert.equal(await wavPeak(page), 0);
});

test('Open saved and Start over discard runtime samples, while ordinary Undo keeps them', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await expectSampleLoaded(page);
  await page.locator(kick(1)).click();
  await page.keyboard.press('Control+z');
  assert.ok(await wavPeak(page) > 1000, 'Undo must keep the loaded sample');
  await savePanel(page);
  await page.locator('#saveLocal').click();
  page.once('dialog', d => d.accept());
  await page.locator('#loadLocal').click();
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  assert.equal(await wavPeak(page), 0, 'saved project does not contain the sample');
  await expectSampleLoaded(page);
  await savePanel(page);
  page.once('dialog', d => d.accept());
  await page.locator('#clearProject').click();
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  assert.equal(await wavPeak(page), 0);
});

async function delayDecodes(page) {
  await page.evaluate(() => {
    const decode = AudioContext.prototype.decodeAudioData;
    window.releaseDecodes = [];
    AudioContext.prototype.decodeAudioData = async function (...args) {
      const audio = await decode.apply(this, args);
      return new Promise(resolve => window.releaseDecodes.push(() => resolve(audio)));
    };
  });
}
async function queueSample(page, fixture = wavFixture(), count = 1) {
  await page.locator('[data-show="sound"]').click();
  await page.locator('#sampleFile').setInputFiles(fixture);
  await page.waitForFunction(n => window.releaseDecodes.length === n, count);
}
const releaseSample = (page, i = 0) => page.evaluate(i => window.releaseDecodes[i](), i);

test('sample decode refuses a track locked while loading', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await delayDecodes(page);
  await queueSample(page);
  await page.locator('#moreBtn').click();
  await page.locator('#trackLock').selectOption('true');
  await releaseSample(page);
  await page.waitForFunction(() => document.querySelector('#toast').textContent === 'Track is locked');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  assert.equal(await wavPeak(page), 0);
});

test('sample decode refuses a track replaced by Copy during a load', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await delayDecodes(page);
  await queueSample(page);
  await page.locator('[data-pattern="D"]').click();
  await page.locator('#copyPattern').click();
  await expectProject(page, 'KICK');
  await releaseSample(page);
  assert.equal(await page.locator('#soundType').inputValue(), 'kick');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
});

test('a slower earlier sample selection cannot overwrite the newer buffer', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await delayDecodes(page);
  await queueSample(page, wavFixture('earlier.wav', 16000));
  await queueSample(page, wavFixture('newer.wav', 4000), 2);
  await releaseSample(page, 1);
  await page.waitForFunction(() => document.querySelector('#toast').textContent === 'Sample loaded: newer.wav');
  const peak = await wavPeak(page);
  assert.ok(peak > 0);
  await releaseSample(page);
  assert.equal(await wavPeak(page), peak);
  assert.match(await page.locator('#sampleFile').inputValue(), /newer\.wav$/);
});

test('Undo and Redo across Open project isolate sample bytes and in-flight decoding', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await chooseProject(page, sampleProject('SECOND SAMPLE'));
  await expectSampleLoaded(page);
  await page.keyboard.press('Control+z');
  assert.ok(await wavPeak(page) > 1000, 'Undoing Load sample keeps audio in the same workspace');
  await page.keyboard.press('Control+z');
  await expectProject(page, 'FIRST SAMPLE');
  assert.equal(await wavPeak(page), 0, 'Undoing Open project must not bring the other project’s audio back');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  await delayDecodes(page);
  await queueSample(page);
  await page.locator('#playBtn').click();
  await page.locator('#playBtn[aria-pressed="true"]').waitFor();
  await page.keyboard.press('Control+Shift+z');
  await expectProject(page, 'SECOND SAMPLE');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  assert.equal(await page.locator('#playBtn').getAttribute('aria-pressed'), 'false');
  await releaseSample(page);
  assert.equal(await wavPeak(page), 0, 'a decode from the older workspace must not attach after Redo');
});

test('Undo and Redo across Start over clear the sample workspace', async t => {
  const page = await open(t);
  await chooseProject(page, sampleProject('FIRST SAMPLE'));
  await savePanel(page);
  page.once('dialog', d => d.accept());
  await page.locator('#clearProject').click();
  await expectSampleLoaded(page);
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expectProject(page, 'FIRST SAMPLE');
  assert.equal(await wavPeak(page), 0);
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  await delayDecodes(page);
  await queueSample(page);
  await page.keyboard.press('Control+Shift+z');
  await expectProject(page, 'KICK');
  assert.equal(await page.locator('#sampleFile').inputValue(), '');
  await releaseSample(page);
  assert.equal(await page.locator('#soundType').inputValue(), 'kick');
  assert.equal(await wavPeak(page), 0);
});
