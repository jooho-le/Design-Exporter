import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { unzipSync, strFromU8 } from 'fflate';
import { fixture, runtime, png } from './fixtures.mjs';

test('실제 Chrome UI → 플러그인 → ZIP 다운로드, 압축 해제·취소·재추출·오프라인 검증', { timeout: 60000 }, async () => {
  await mkdir('test-artifacts', { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  let page;
  let run;
  let ui;
  try {
    page = await browser.newPage({ viewport: { width: 480, height: 740 }, acceptDownloads: true });
    page.setDefaultTimeout(10000);
    const errors = [];
    const externalRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
    const data = fixture({ largeImage: true });
    data.text.characters += ' 🧩🌈';
    run = runtime(data, { sink(message) {
      // Playwright's RPC does not preserve Uint8Array. Reconstruct it to match Figma's bridge.
      const wire = message.bytes ? { ...message, bytes: Array.from(message.bytes) } : message;
      void page.evaluate(message => {
        if (message.bytes) message.bytes = new Uint8Array(message.bytes);
        document.querySelector('iframe').contentWindow.postMessage({ pluginMessage: message }, '*');
      }, wire).catch(error => errors.push(error.message));
    } });
    await page.exposeFunction('__toPlugin', message => { void run.send(message).catch(error => errors.push(error.message)); });
    await page.addInitScript(() => {
      if (window !== window.top) return;
      window.addEventListener('message', event => {
        if (event.source !== window && ['ready', 'refresh', 'export', 'cancel', 'ack'].includes(event.data?.pluginMessage?.type)) {
          window.__toPlugin(event.data.pluginMessage);
        }
      });
    });
    await writeFile('test-artifacts/browser-host.html', '<!doctype html><html><body style="margin:0"><iframe id="plugin-ui" src="../ui.html" sandbox="allow-scripts allow-downloads" style="width:100vw;height:100vh;display:block;border:0"></iframe></body></html>');
    await page.goto(pathToFileURL(resolve('test-artifacts/browser-host.html')).href);
    ui = page.frameLocator('#plugin-ui');
    await ui.getByText('선택 2개', { exact: true }).waitFor();
    assert.equal(await ui.locator('html').getAttribute('lang'), 'ko');
    assert.equal(await ui.locator('#export-button').isEnabled(), true);
    assert.equal(await ui.locator('html').evaluate(root => root.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: 'test-artifacts/ui-initial.png' });
    const downloadPromise = page.waitForEvent('download');
    await ui.locator('#export-button').click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /테스트 디자인_디자인_.*\.zip$/);
    await download.saveAs('test-artifacts/design-export.zip');
    await ui.locator('#result-panel').waitFor({ state: 'visible' });
    const archive = unzipSync(new Uint8Array(await readFile('test-artifacts/design-export.zip')));
    const manifest = JSON.parse(strFromU8(archive['manifest.json']));
    assert.equal(manifest.summary.screens, 1);
    assert.equal(Object.keys(archive).length, manifest.summary.files);
    assert.equal(manifest.screens[0].path.includes('홈 _ 메인__10_1'), true);
    const path = manifest.screens[0].path;
    assert.deepEqual(archive[`${path}/screen.png`], png);
    const imageFiles = JSON.parse(strFromU8(archive[`${path}/images.json`]));
    assert.deepEqual(archive[imageFiles.find(image => image.hash === 'shared-image').path], data.image);
    assert.equal(archive[imageFiles.find(image => image.hash === 'text-image').path][0], 255);
    assert.ok(strFromU8(archive[`${path}/screen.svg`]).startsWith('<svg'));
    const layers = JSON.parse(strFromU8(archive[`${path}/layers.json`]));
    assert.ok(layers.children[0].textSegments);
    assert.equal(layers.children[0].characters, data.text.characters);
    assert.equal(JSON.parse(strFromU8(archive['tokens/variables.json'])).variables.length, 2);
    assert.ok(archive['components/components.json']);
    assert.match(strFromU8(archive['읽어주세요.md']), /외부 API/);
    assert.match(await ui.locator('#result-summary').textContent(), /1개 화면/);
    await page.screenshot({ path: 'test-artifacts/ui-complete.png' });

    const manualDownload = page.waitForEvent('download');
    await ui.locator('#download').click(); await manualDownload;

    // Cancel immediately during page planning, then verify the UI and runtime recover.
    await ui.locator('input[value="all"]').check();
    await ui.locator('#export-button').click();
    await ui.locator('#cancel').click();
    await ui.locator('#error-panel').waitFor({ state: 'visible' });
    assert.match(await ui.locator('#error-panel').textContent(), /취소/);
    await ui.locator('#export-button:enabled').waitFor();

    await ui.locator('input[value="page"]').check();
    await ui.locator('#png').uncheck(); await ui.locator('#svg').uncheck();
    assert.equal(await ui.locator('#scale').isDisabled(), true);
    const secondDownload = page.waitForEvent('download');
    await ui.locator('#export-button').click();
    const second = await secondDownload;
    await second.saveAs('test-artifacts/page-export.zip');
    const pageZip = unzipSync(new Uint8Array(await readFile('test-artifacts/page-export.zip')));
    assert.equal(JSON.parse(strFromU8(pageZip['manifest.json'])).summary.screens, 2);
    assert.equal(Object.keys(pageZip).some(path => path.endsWith('/screen.png') || path.endsWith('.svg')), false);
    assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
    await page.setViewportSize({ width: 360, height: 740 });
    assert.equal(await ui.locator('html').evaluate(root => root.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: 'test-artifacts/ui-narrow.png' });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await ui.locator('html').evaluate(root => {
      root.style.setProperty('--figma-color-bg', '#202124');
      root.style.setProperty('--figma-color-text', '#f3f3f4');
      root.style.setProperty('--figma-color-text-secondary', '#a0a1a7');
      root.style.setProperty('--figma-color-border', '#393a40');
      root.style.setProperty('--figma-color-bg-secondary', '#292a2e');
    });
    await page.screenshot({ path: 'test-artifacts/ui-dark.png' });
  } catch (error) {
    if (page && !page.isClosed()) {
      console.error('최근 전송:', run?.messages.slice(-5).map(({ type, path, message }) => ({ type, path, message })));
      console.error('UI 오류:', await ui?.locator('#error-panel').textContent({ timeout: 2000 }).catch(() => '읽을 수 없음'));
      await page.screenshot({ path: 'test-artifacts/ui-failure.png', timeout: 2000 }).catch(() => {});
    }
    throw error;
  } finally { await browser.close(); }
});

// Exercise the host's source-less relay separately from native iframe postMessage.
async function relayHarness({ selection = [], dropContexts = 0, mutate, dropMessage, wireMode = 'typed', timeoutScale = 1, fakeClock = false } = {}) {
  await mkdir('test-artifacts', { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  try {
    const page = await browser.newPage({ viewport: { width: 480, height: 740 }, acceptDownloads: true });
    page.setDefaultTimeout(10000);
    if (fakeClock) await page.clock.install();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const data = fixture({ nestedSections: true });
    mutate?.(data);
    data.page.selection = selection === 'selected' ? [data.home] : selection;
    let remainingDrops = dropContexts;
    const outgoing = [];
    const ui = page.frameLocator('#plugin-ui');
    const run = runtime(data, { timeoutScale, sink(message) {
      if (message.type === 'context' && remainingDrops > 0) { remainingDrops--; return; }
      if (dropMessage?.(message)) return;
      const wire = message.bytes ? { ...message, bytes: Array.from(message.bytes) } : message;
      void ui.locator('html').evaluate((_root, { input, mode }) => {
        if (input.bytes) input.bytes = mode === 'object' ? Object.fromEntries(input.bytes.map((byte, index) => [index, byte])) : new Uint8Array(input.bytes);
        window.dispatchEvent(new window.MessageEvent('message', { data: { pluginMessage: input }, source: null }));
      }, { input: wire, mode: wireMode }).catch(error => errors.push(error.message));
    } });
    await page.exposeFunction('__toPlugin', message => {
      outgoing.push(message);
      void run.send(message).catch(error => errors.push(error.message));
    });
    await page.addInitScript(() => {
      if (window !== window.top) return;
      window.addEventListener('message', event => {
        if (event.source === document.querySelector('iframe')?.contentWindow && event.data?.pluginMessage) window.__toPlugin(event.data.pluginMessage);
      });
    });
    await writeFile('test-artifacts/relay-host.html', '<!doctype html><html><body style="margin:0"><iframe id="plugin-ui" src="../ui.html" sandbox="allow-scripts allow-downloads" style="width:100vw;height:100vh;display:block;border:0"></iframe></body></html>');
    await page.goto(pathToFileURL(resolve('test-artifacts/relay-host.html')).href);
    return { browser, page, ui, data, run, outgoing, errors };
  } catch (error) { await browser.close(); throw error; }
}

test('선택 0개·초기 문서 정보 미수신 상태에서도 현재·전체 페이지 ZIP 추출 가능', { timeout: 45000 }, async () => {
  const { browser, page, ui, data, outgoing, errors } = await relayHarness({ dropContexts: Infinity });
  try {
    assert.equal(await ui.locator('#export-button').isDisabled(), true);
    assert.match(await ui.locator('#file-name').textContent(), /확인/);
    for (const scope of ['page', 'all']) {
      await ui.locator(`input[value="${scope}"]`).check();
      assert.equal(await ui.locator('#export-button').isEnabled(), true);
      const downloadPromise = page.waitForEvent('download');
      await ui.locator('#export-button').click();
      const download = await downloadPromise;
      await download.saveAs(`test-artifacts/no-selection-${scope}.zip`);
      const archive = unzipSync(new Uint8Array(await readFile(`test-artifacts/no-selection-${scope}.zip`)));
      const manifest = JSON.parse(strFromU8(archive['manifest.json']));
      assert.equal(manifest.options.scope, scope);
      assert.equal(manifest.summary.screens, scope === 'page' ? 2 : 3);
      assert.equal(outgoing.filter(message => message.type === 'export').at(-1).options.scope, scope);
      for (const screen of manifest.screens) assert.ok(archive[`${screen.path}/screen.png`]);
      const layers = JSON.parse(strFromU8(archive[`${manifest.screens[0].path}/layers.json`]));
      assert.ok(layers.children.some(node => node.id === data.nestedFrame.id));
      await ui.locator('#result-panel').waitFor({ state: 'visible' });
      await ui.locator('#export-button:enabled').waitFor();
    }
    await ui.locator('input[value="selection"]').check();
    assert.equal(await ui.locator('#export-button').isDisabled(), true);
    assert.deepEqual(data.page.selection, []);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: 'test-artifacts/no-selection-ui.png' });
  } finally { await browser.close(); }
});

test('첫 문서 정보 누락 재요청, source 없는 응답 수신, 선택·페이지 변경과 잘못된 메시지 처리', { timeout: 20000 }, async () => {
  const { browser, ui, data, outgoing, errors } = await relayHarness({ selection: 'selected', dropContexts: 1 });
  try {
    await ui.getByText('선택 1개', { exact: true }).waitFor();
    assert.equal(outgoing.filter(message => message.type === 'ready').length, 2);
    assert.equal(await ui.locator('#export-button').isEnabled(), true);
    data.page.selection = []; data.emit('selectionchange');
    await ui.getByText('선택 0개', { exact: true }).waitFor();
    assert.equal(await ui.locator('#export-button').isDisabled(), true);
    await ui.locator('input[value="page"]').check();
    assert.equal(await ui.locator('#export-button').isEnabled(), true);
    data.page2.name = '다른 페이지'; data.figma.currentPage = data.page2; data.emit('currentpagechange');
    await ui.getByText('현재 페이지 · 다른 페이지', { exact: true }).waitFor();
    assert.equal(await ui.locator('#export-button').isEnabled(), true);
    await ui.locator('html').evaluate(() => {
      window.dispatchEvent(new window.MessageEvent('message', { data: { pluginMessage: { type: 'context', selectedCount: 99 } }, source: window }));
      window.dispatchEvent(new window.MessageEvent('message', { data: { pluginMessage: { type: 'ack', ackId: 42 } }, source: null }));
      window.dispatchEvent(new window.MessageEvent('message', { data: { pluginMessage: null }, source: null }));
    });
    assert.equal(await ui.locator('#selection-count').textContent(), '선택 0개');
    data.page2.name = '새로고침한 페이지';
    await ui.locator('#refresh').click();
    await ui.getByText('현재 페이지 · 새로고침한 페이지', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('PNG 응답 대기 중 화면·종류·진행률 표시, 즉시 취소와 다시 추출', { timeout: 30000 }, async () => {
  let restore;
  const { browser, page, ui, data, errors, run } = await relayHarness({ selection: 'selected', mutate(data) {
    const original = data.home.exportAsync;
    data.home.exportAsync = function(settings) { return settings.format === 'PNG' ? new Promise(() => {}) : original.call(this, settings); };
    restore = () => { data.home.exportAsync = original; };
  } });
  let step = 'start';
  try {
    await ui.getByText('선택 1개', { exact: true }).waitFor();
    await ui.locator('#export-button').click();
    await ui.getByText('PNG', { exact: true }).waitFor();
    assert.equal(await ui.locator('#current-screen').textContent(), data.home.name);
    assert.match(await ui.locator('#progress-count').textContent(), /완료 0 \/ 전체 1/);
    assert.ok(Number((await ui.locator('#progress-percent').textContent()).replace('%', '')) > 0);
    await page.screenshot({ path: 'test-artifacts/extraction-progress.png' });
    step = 'cancel';
    await ui.locator('#cancel').click();
    await ui.locator('#error-panel').waitFor({ state: 'visible' });
    assert.match(await ui.locator('#error-panel').textContent(), /취소/);
    await ui.locator('#export-button:enabled').waitFor();
    step = 'retry';
    restore();
    const promise = page.waitForEvent('download'); await ui.locator('#export-button').click();
    const retryDownload = await promise; await retryDownload.saveAs('test-artifacts/cancel-retry.zip');
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('cancel/retry:', step, error.message, run.messages.slice(-5).map(({ type, dataType, message }) => ({ type, dataType, message })));
    console.error('UI:', await ui.locator('#error-panel').textContent({ timeout: 1000 }).catch(() => 'unavailable'));
    throw error;
  } finally { await browser.close(); }
});

test('숫자 객체로 중계된 바이트도 정상 ZIP, PNG 실패 오류를 UI에 표시하고 다음 화면 완료', { timeout: 30000 }, async () => {
  const { browser, page, ui, outgoing, errors } = await relayHarness({ wireMode: 'object', mutate(data) {
    const original = data.home.exportAsync;
    data.home.exportAsync = function(settings) { return settings.format === 'PNG' ? Promise.reject(new Error('테스트 PNG 렌더링 오류')) : original.call(this, settings); };
  } });
  try {
    await ui.locator('input[value="page"]').check();
    const promise = page.waitForEvent('download'); await ui.locator('#export-button').click();
    const download = await promise; await download.saveAs('test-artifacts/partial-success.zip');
    await ui.locator('#result-panel').waitFor({ state: 'visible' });
    assert.match(await ui.locator('#live-error-list').textContent(), /테스트 PNG 렌더링 오류/);
    assert.equal(await ui.locator('#export-button').isEnabled(), true);
    const archive = unzipSync(new Uint8Array(await readFile('test-artifacts/partial-success.zip')));
    const manifest = JSON.parse(strFromU8(archive['manifest.json']));
    assert.equal(manifest.summary.completedScreens, 2);
    assert.ok(archive[`${manifest.screens[1].path}/screen.png`]);
    assert.ok(archive[`${manifest.screens[0].path}/layers.json`]);
    assert.equal(Object.keys(archive).filter(path => path.endsWith('/shared-image.png')).length, 1);
    assert.ok(outgoing.some(message => message.type === 'ack'));
    assert.deepEqual(errors, []);
    await page.screenshot({ path: 'test-artifacts/extraction-errors.png' });
  } finally { await browser.close(); }
});

test('Blob URL 생성 예외와 청크 순서 오류 모두 즉시 busy 해제 및 UI 오류 표시', { timeout: 30000 }, async () => {
  const { browser, page, ui, errors, run } = await relayHarness();
  try {
    await ui.locator('input[value="page"]').check();
    await ui.locator('html').evaluate(() => {
      window.savedCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = () => { throw new Error('Blob URL 테스트 오류'); };
    });
    await ui.locator('#export-button').click();
    await ui.locator('#error-panel').waitFor({ state: 'visible' });
    assert.match(await ui.locator('#error-panel').textContent(), /Blob URL 테스트 오류/);
    await ui.locator('#export-button:enabled').waitFor();
    await ui.locator('html').evaluate(() => { URL.createObjectURL = window.savedCreateObjectURL; });
    const promise = page.waitForEvent('download'); await ui.locator('#export-button').click();
    const retryDownload = await promise; await retryDownload.saveAs('test-artifacts/blob-retry.zip');
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('blob/retry:', error.message, run.messages.slice(-5).map(({ type, dataType, message }) => ({ type, dataType, message })));
    console.error('UI:', await ui.locator('#error-panel').textContent({ timeout: 1000 }).catch(() => 'unavailable'));
    throw error;
  } finally { await browser.close(); }
  let changed = false;
  const bad = await relayHarness({ dropMessage(message) {
    if (!changed && message.type === 'file-chunk') { message.index = 99; changed = true; }
    return false;
  } });
  try {
    await bad.ui.locator('input[value="page"]').check(); await bad.ui.locator('#export-button').click();
    await bad.ui.locator('#error-panel').waitFor({ state: 'visible' });
    assert.match(await bad.ui.locator('#error-panel').textContent(), /순서/);
    await bad.ui.locator('#export-button:enabled').waitFor();
    assert.deepEqual(bad.errors, []);
  } finally { await bad.browser.close(); }
});

test('메인 코드가 완전히 응답하지 않아도 watchdog이 busy 해제', { timeout: 20000 }, async () => {
  const { browser, page, ui, outgoing, errors } = await relayHarness({ fakeClock: true, dropMessage(message) { return message.type !== 'context'; } });
  try {
    await ui.locator('input[value="page"]').check(); await ui.locator('#export-button').click();
    await page.clock.fastForward(31000);
    await ui.locator('#error-panel').waitFor({ state: 'visible' });
    assert.match(await ui.locator('#error-panel').textContent(), /진행 응답/);
    await ui.locator('#export-button:enabled').waitFor();
    assert.ok(outgoing.some(message => message.type === 'cancel'));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
