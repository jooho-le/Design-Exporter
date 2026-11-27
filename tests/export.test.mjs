import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { fixture, runtime, png } from './fixtures.mjs';

const dataAt = (files, suffix) => {
  const match = [...files].find(([path]) => path.endsWith(suffix));
  assert.ok(match, `Missing ${suffix}`); return JSON.parse(match[1]);
};
const manifestAt = files => JSON.parse(files.get('manifest.json'));

test('선택 범위: 부모·자식 중복 제거, 숨김 레이어, 혼합 텍스트, 원본 바이트, 컴포넌트와 속성 보존', async () => {
  const run = runtime();
  const originalSelection = [...run.data.page.selection];
  await run.run();
  assert.equal(run.messages.at(-2).type, 'finish');
  assert.equal(manifestAt(run.files).summary.screens, 1);
  const layers = dataAt(run.files, '/layers.json');
  assert.equal(layers.layoutMode, 'VERTICAL'); assert.equal(layers.itemSpacing, 16);
  assert.equal(layers.children.length, 3);
  assert.deepEqual(layers.children[0].fontSize, { $figma: 'mixed' });
  assert.equal(layers.children[0].textSegments[1].fontSize, 24);
  assert.equal(layers.children[1].visible, false);
  assert.equal(layers.children[2].mainComponentId, 'library:1');
  assert.deepEqual(layers.exposedInstances[0], { $figma: 'node-reference', id: '10:4', name: '버튼 인스턴스', type: 'INSTANCE' });
  assert.ok(layers.unavailableProperties.inferredVariables);
  const image = [...run.files].find(([path]) => path.endsWith('/shared-image.png'));
  assert.deepEqual(new Uint8Array(image[1]), png);
  assert.ok([...run.files.keys()].some(path => path.endsWith('/text-image.jpg')));
  assert.ok([...run.files.keys()].some(path => path.includes('/assets/svg/')));
  assert.ok(dataAt(run.files, '/css.json')['10:2']);
  const components = JSON.parse(run.files.get('components/components.json'));
  assert.equal(components.definitions[0].key, 'component-key');
  assert.equal(components.componentSets[0].id, 'library:0');
  assert.equal(components.instances.length, 1);
  assert.deepEqual(run.data.page.selection, originalSelection);
  assert.equal(run.data.figma.currentPage, run.data.page);
  assert.equal(run.data.figma.skipInvisibleInstanceChildren, false);
  assert.equal(run.data.loaded, false);
});

test('현재 페이지: 섹션을 화면으로 펼치고 같은 이름의 화면도 고유 경로로 저장', async () => {
  const run = runtime(); await run.run({ scope: 'page' });
  const manifest = manifestAt(run.files);
  assert.equal(manifest.summary.screens, 2);
  assert.equal(new Set(manifest.screens.map(value => value.path)).size, 2);
  const page = dataAt(run.files, '/page.json');
  assert.equal(page.structure[0].type, 'SECTION');
  assert.equal(page.structure[0].children.length, 2);
  assert.ok(page.structure[0].children[1].screenPath);
  assert.equal(run.data.loaded, false);
});

test('전체 페이지: 동적 페이지 로드, 이름이 같은 페이지 구분, 페이지와 선택 유지', async () => {
  const run = runtime(); await run.run({ scope: 'all' });
  const manifest = manifestAt(run.files);
  assert.equal(manifest.pages.length, 2); assert.equal(manifest.summary.screens, 3);
  assert.equal(new Set(manifest.pages.map(value => value.path)).size, 2);
  assert.equal(run.data.loaded, true);
  assert.equal(run.data.figma.currentPage, run.data.page);
  assert.equal(run.data.page.selection.length, 2);
});

test('페이지 범위는 선택 없이 중첩 Section의 화면과 화면 내부 Frame을 보존', async () => {
  for (const scope of ['page', 'all']) {
    const data = fixture({ nestedSections: true });
    data.page.selection = [];
    const run = runtime(data);
    await run.run({ scope });
    const manifest = manifestAt(run.files);
    assert.equal(manifest.summary.screens, scope === 'page' ? 2 : 3);
    assert.deepEqual(manifest.screens.slice(0, 2).map(screen => screen.id), ['10:1', '10:5']);
    const page = dataAt(run.files, '/page.json');
    assert.equal(page.structure[0].children[0].type, 'SECTION');
    assert.equal(page.structure[0].children[0].children[0].screenPath, manifest.screens[0].path);
    const layers = JSON.parse(run.files.get(`${manifest.screens[0].path}/layers.json`));
    assert.ok(layers.children.some(child => child.id === data.nestedFrame.id && child.type === 'FRAME'));
    for (const screen of manifest.screens) assert.ok(run.files.has(`${screen.path}/screen.png`));
    assert.deepEqual(data.page.selection, []);
    assert.equal(data.figma.currentPage, data.page);
    assert.deepEqual(data.loadedPages, scope === 'page' ? ['1:1'] : []);
  }
});

test('현재 페이지가 비어 있어도 전체 페이지 범위는 다른 페이지를 탐색', async () => {
  const data = fixture(); data.page.selection = []; data.page.children = [];
  const run = runtime(data); await run.run({ scope: 'all' });
  assert.equal(manifestAt(run.files).summary.screens, 1);
  assert.equal(manifestAt(run.files).screens[0].pageId, data.page2.id);
});

test('UI 표시 전에 수신기를 등록하고 ready·선택 변경·페이지 변경에 문서 정보를 응답', async () => {
  const data = fixture();
  data.page.selection = [];
  let receiverInstalled = false;
  data.figma.showUI = () => {
    receiverInstalled = typeof data.figma.ui.onmessage === 'function';
    assert.equal(receiverInstalled, true);
    void data.figma.ui.onmessage({ type: 'ready' });
  };
  const run = runtime(data);
  assert.equal(receiverInstalled, true);
  assert.equal(run.messages.at(-1).type, 'context');
  assert.equal(run.messages.at(-1).selectedCount, 0);
  data.page.selection = [data.home]; data.emit('selectionchange');
  assert.equal(run.messages.at(-1).selectedCount, 1);
  data.figma.currentPage = data.page2; data.emit('currentpagechange');
  assert.equal(run.messages.at(-1).pageName, data.page2.name);
  assert.equal(run.messages.at(-1).selectedCount, 0);
});

test('토큰: 로컬·참조 스타일, 모든 모드, 외부 컬렉션과 순환 별칭을 중복 없이 저장', async () => {
  const run = runtime(); await run.run();
  const tokens = JSON.parse(run.files.get('tokens/variables.json'));
  assert.equal(tokens.variables.length, 2); assert.equal(tokens.collections.length, 2);
  assert.equal(tokens.variables.find(value => value.id === 'variable-a').valuesByMode.dark, 24);
  assert.equal(tokens.variables.find(value => value.id === 'variable-b').valuesByMode.default.id, 'variable-a');
  assert.equal(JSON.parse(run.files.get('tokens/styles.json')).styles.length, 2);
  const observed = JSON.parse(run.files.get('tokens/observed.json')).values;
  assert.ok(observed.some(value => value.token.property === 'fontSize' && value.token.value === 24));
});

test('선택 없음·빈 문서·잘못된 설정은 ZIP 전송 없이 한국어 오류 표시', async () => {
  const run = runtime(); run.data.page.selection = [];
  await run.run(); assert.match(run.messages.find(message => message.type === 'error').message, /선택/);
  assert.equal(run.files.size, 0);
  run.data.page.children = [];
  await run.run({ scope: 'page' }); assert.equal(run.files.size, 0);
  await run.run({ scope: 'bad', scale: 99 }); assert.equal(run.files.size, 0);
});

test('PNG·원본 이미지 실패 후에도 JSON과 ZIP을 끝내고 report에 원인 기록', async () => {
  const run = runtime(fixture({ renderFailure: true, missingImage: true }));
  await run.run();
  assert.ok(run.files.has('manifest.json')); assert.ok(dataAt(run.files, '/layers.json'));
  const report = JSON.parse(run.files.get('report.json'));
  assert.ok(report.warnings.some(issue => issue.kind === 'png'));
  assert.ok(report.warnings.some(issue => issue.kind === 'original-image'));
  assert.equal(report.summary.files, run.files.size);
  assert.equal(manifestAt(run.files).summary.files, run.files.size);
});

test('선택 해제한 옵션은 추출하지 않고 기본 JSON은 유지, PNG 배율 반영', async () => {
  const run = runtime();
  await run.run({ svg: false, images: false, tokens: false, components: false, css: false, scale: 3 });
  assert.ok(dataAt(run.files, '/layers.json')); assert.ok(dataAt(run.files, '/figma.json'));
  assert.equal([...run.files.keys()].some(path => /\.(svg|jpg)$/.test(path) || path.startsWith('tokens/') || path.startsWith('components/') || path.endsWith('/css.json')), false);
  assert.equal(run.data.renders.find(value => value.format === 'PNG').constraint.value, 3);
});

test('대용량 이미지는 256KB 이하 청크로 순차 전송하고 원본 바이트 보존', async () => {
  const run = runtime(fixture({ largeImage: true })); await run.run();
  assert.ok(run.maxChunk <= 256 * 1024); assert.equal(run.maxChunk, 256 * 1024);
  const bytes = [...run.files].find(([path]) => path.endsWith('/shared-image.png'))[1];
  assert.deepEqual(new Uint8Array(bytes), run.data.image);
});

test('취소 시 전송 중단, 다음 추출 작업 정상 실행', async () => {
  let cancelled = false;
  const run = runtime(fixture(), { intercept(message, figma) {
    if (!cancelled && message.type === 'file-chunk') {
      cancelled = true; queueMicrotask(() => figma.ui.onmessage({ type: 'cancel', jobId: message.jobId })); return false;
    }
  } });
  await run.run();
  assert.ok(run.messages.some(message => message.type === 'cancelled'));
  assert.equal(run.messages.some(message => message.type === 'finish'), false);
  await run.run({}, 'retry-job');
  assert.ok(run.messages.some(message => message.type === 'finish' && message.jobId === 'retry-job'));
});

test('ZIP 측 오류는 전체 작업 실패로 전달하며 일부 파일만 성공으로 표시하지 않음', async () => {
  const run = runtime(fixture(), { intercept(message, figma) {
    if (message.type === 'file-start') {
      queueMicrotask(() => figma.ui.onmessage({ type: 'ack', jobId: message.jobId, ackId: message.ackId, error: 'ZIP 저장 오류' })); return false;
    }
  } });
  await run.run();
  assert.equal(run.messages.some(message => message.type === 'finish'), false);
  assert.match(run.messages.find(message => message.type === 'error').message, /ZIP 저장 오류/);
});

test('한국어 경로·OS 예약 이름·이미지 형식 처리 및 manifest ID와 외부 통신 차단 검증', async () => {
  const result = await build({ entryPoints: ['src/shared.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
  const shared = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  assert.equal(shared.safeName('../홈/화면:*'), '_홈_화면__');
  assert.equal(shared.safeName('CON'), '_CON'); assert.equal(shared.safeName('...'), '이름 없음');
  assert.equal(shared.imageExtension(png), 'png');
  assert.equal(shared.imageExtension(new Uint8Array([255, 216, 255])), 'jpg');
  assert.equal(shared.imageExtension(new Uint8Array([1])), 'bin');
  const original = JSON.parse(readFileSync('backups/original/manifest.json', 'utf8'));
  const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
  assert.deepEqual(manifest, original); assert.deepEqual(manifest.networkAccess.allowedDomains, ['none']);
  for (const path of ['code.js', 'ui.html']) assert.doesNotMatch(readFileSync(path, 'utf8'), /\bfetch\s*\(|XMLHttpRequest|https:\/\/api\.figma\.com/);
});
