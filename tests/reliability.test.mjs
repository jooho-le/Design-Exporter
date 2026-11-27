import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fixture, runtime } from './fixtures.mjs';

const never = () => new Promise(() => {});
const getJson = (run, suffix) => JSON.parse([...run.files].find(([path]) => path.endsWith(suffix))[1]);

test('응답하지 않는 PNG·CSS·컴포넌트 API를 시간 초과로 기록한 뒤 다음 작업 완료', async () => {
  const data = fixture(); data.page.selection = [];
  const original = data.home.exportAsync;
  data.home.exportAsync = function(settings) { return settings.format === 'PNG' ? never() : original.call(this, settings); };
  data.text.getCSSAsync = never; data.instance.getMainComponentAsync = never;
  const run = runtime(data, { timeoutScale: .005 }); await run.run({ scope: 'page' });
  const report = getJson(run, 'report.json');
  for (const kind of ['png', 'css', 'main-component']) assert.ok(report.warnings.some(issue => issue.kind === kind && issue.message.includes('응답')));
  const manifest = getJson(run, 'manifest.json');
  assert.equal(manifest.summary.completedScreens, 2);
  assert.ok(run.files.has(`${manifest.screens[1].path}/screen.png`));
  assert.ok(run.files.has(`${manifest.screens[0].path}/screen.svg`));
  assert.ok(run.files.has(`${manifest.screens[0].path}/layers.json`));
  assert.ok(getJson(run, '/css.json')['10:3']);
});

test('네이티브 PNG 대기 중 즉시 취소, 늦은 응답 격리, 재실행', async () => {
  const data = fixture(); let enter; let complete;
  const entered = new Promise(resolve => { enter = resolve; });
  const original = data.home.exportAsync;
  data.home.exportAsync = function(settings) {
    if (settings.format !== 'PNG') return original.call(this, settings);
    enter(); return new Promise(resolve => { complete = resolve; });
  };
  const run = runtime(data); const pending = run.run({}, 'cancel-native');
  await entered; await run.send({ type: 'cancel', jobId: 'cancel-native' });
  await pending;
  assert.ok(run.messages.some(message => message.type === 'cancelled'));
  data.home.exportAsync = original;
  await run.run({}, 'after-cancel');
  const count = run.files.size; complete(new Uint8Array([1, 2, 3])); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(run.files.size, count);
  assert.ok(run.messages.some(message => message.type === 'finish' && message.jobId === 'after-cancel'));
});

test('페이지 로딩의 무응답도 취소되고, 로딩 시간 초과는 명확한 종료 오류 전달', async () => {
  const data = fixture(); data.figma.loadAllPagesAsync = never;
  const run = runtime(data, { timeoutScale: .0001 }); await run.run({ scope: 'all' });
  assert.match(run.messages.find(message => message.type === 'error').message, /페이지 로딩.*응답/);
  assert.equal(run.messages.some(message => message.type === 'finish'), false);
  await run.run({ scope: 'page' }, 'load-retry'); assert.ok(run.files.has('manifest.json'));
});

test('누락된 파일 ACK는 전송 오류로 종료하며 다음 작업을 막지 않음', async () => {
  let drop = true;
  const run = runtime(fixture(), { ackTimeoutScale: .001, intercept(message) {
    if (drop && message.type === 'file-start') { drop = false; return false; }
  } });
  await run.run();
  assert.match(run.messages.find(message => message.type === 'error').message, /ZIP UI 응답 시간 초과/);
  await run.run({}, 'ack-retry'); assert.ok(run.files.has('manifest.json'));
});

test('여러 화면의 같은 원본 이미지는 한 번만 읽고 저장, 화면별 참조는 모두 유지', async () => {
  const data = fixture(); const original = data.figma.getImageByHash; const reads = new Map();
  data.figma.getImageByHash = hash => { reads.set(hash, (reads.get(hash) ?? 0) + 1); return original(hash); };
  const run = runtime(data); await run.run({ scope: 'page' });
  assert.equal(reads.get('shared-image'), 1);
  assert.equal([...run.files.keys()].filter(path => path.endsWith('/shared-image.png')).length, 1);
  const manifest = getJson(run, 'manifest.json');
  for (const screen of manifest.screens) {
    const images = JSON.parse(run.files.get(`${screen.path}/images.json`));
    const image = images.find(value => value.hash === 'shared-image');
    assert.ok(run.files.has(image.path)); assert.deepEqual(image.nodeIds, [screen.id]);
  }
  assert.deepEqual(manifest.images.find(image => image.hash === 'shared-image').nodeIds, ['10:1', '10:5']);
});

test('중복·순환 Section과 레이어는 무한 탐색 없이 ID 참조와 오류 기록으로 보존', async () => {
  const data = fixture({ nestedSections: true });
  data.page.children[0].children[0].children.push(data.page.children[0]);
  data.home.children.push(data.home);
  const run = runtime(data); await run.run({ scope: 'page' });
  assert.equal(getJson(run, 'manifest.json').summary.screens, 2);
  const layers = getJson(run, '/layers.json');
  assert.equal(layers.children.at(-1).$ref, '#10:1');
  assert.ok(getJson(run, 'report.json').warnings.some(issue => issue.kind === 'duplicate-screen'));
});

test('잘못된 원본 JSON은 ZIP 엔트리 생성 전에 감지하고 다른 추출을 계속함', async () => {
  const data = fixture(); const original = data.home.exportAsync;
  data.home.exportAsync = function(settings) {
    if (settings.format !== 'JSON_REST_V1') return original.call(this, settings);
    const cyclic = {}; cyclic.self = cyclic; return Promise.resolve(cyclic);
  };
  const run = runtime(data); await run.run();
  assert.equal([...run.files.keys()].some(path => path.endsWith('/figma.json')), false);
  assert.ok([...run.files.keys()].some(path => path.endsWith('/screen.png')));
  assert.ok(getJson(run, 'report.json').warnings.some(issue => issue.kind === 'json-serialization'));
});

test('실시간 상태는 화면·데이터 종류·완료 수를 포함하고 진행률이 역행하지 않음', async () => {
  const run = runtime(); await run.run({ scope: 'page' });
  const updates = run.messages.filter(message => message.type === 'progress');
  assert.ok(updates.some(message => message.screenName === '홈 / 메인' && message.dataType === 'PNG'));
  assert.ok(updates.some(message => message.completed === 2 && message.total === 2));
  assert.ok(updates.some(message => message.dataType === 'CSS'));
  for (let index = 1; index < updates.length; index++) assert.ok(updates[index].percent >= updates[index - 1].percent);
});

test('분할 JSON 직렬화는 큰 문자열·정밀 숫자·유니코드·깊은 구조의 값을 유지', async () => {
  const result = await build({ entryPoints: ['src/json-stream.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
  const { validateJson, jsonChunks } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  let yields = 0; const tick = async () => { yields++; };
  const text = `${'가'.repeat(8191)}🧩\n\t"\\${'디자인🌈'.repeat(200000)}\ud800`;
  const value = { text, number: 0.1234567890123456, array: [undefined, null, true, false], skip: undefined };
  await validateJson(value, tick); const chunks = [];
  for await (const chunk of jsonChunks(value, tick)) { assert.ok(chunk.length <= 256 * 1024); chunks.push(Buffer.from(chunk)); }
  const decoded = JSON.parse(Buffer.concat(chunks));
  assert.equal(decoded.text, text); assert.equal(decoded.number, value.number); assert.deepEqual(decoded.array, [null, null, true, false]);
  assert.ok(chunks.length > 20 && yields > 20);
  const deep = {}; let cursor = deep;
  for (let index = 0; index < 6000; index++) { cursor.next = {}; cursor = cursor.next; } cursor.leaf = '끝';
  await validateJson(deep, tick); const encoded = [];
  for await (const chunk of jsonChunks(deep, tick)) encoded.push(Buffer.from(chunk));
  cursor = JSON.parse(Buffer.concat(encoded)); for (let index = 0; index < 6000; index++) cursor = cursor.next;
  assert.equal(cursor.leaf, '끝');
});

test('큰 Figma 원본 JSON도 스트리밍 파일 전송 후 전체 값과 참조 보존', async () => {
  const data = fixture(); const original = data.home.exportAsync;
  const native = { document: { id: data.home.id, text: '디자인🧩'.repeat(200000), geometry: Array.from({ length: 10000 }, (_, index) => ({ x: index / 3, y: index ? -index / 7 : 0 })) } };
  data.home.exportAsync = function(settings) { return settings.format === 'JSON_REST_V1' ? Promise.resolve(native) : original.call(this, settings); };
  const run = runtime(data); await run.run({ png: false, svg: false, images: false, tokens: false, components: false, css: false });
  const actual = getJson(run, '/figma.json');
  assert.ok(actual.document.text === native.document.text, 'TextEncoder 없는 메인 환경에서도 전체 유니코드 문자열이 동일해야 합니다.');
  assert.deepEqual(actual.document.geometry, native.document.geometry);
  assert.ok(run.messages.some(message => message.type === 'file-start' && message.path.endsWith('/figma.json') && message.size === null));
  assert.ok(run.maxChunk <= 256 * 1024);
  assert.equal(getJson(run, 'manifest.json').summary.files, run.files.size);
});

test('전용 UTF-8 인코더는 한글·보조 평면 문자·단독 surrogate를 표준과 동일하게 처리', async () => {
  const result = await build({ entryPoints: ['src/utf8.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
  const { encodeUtf8 } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  for (const value of ['', 'ASCII', '한글 디자인', '🧩🌈𝄞𠮷', '\ud800x\udc00', '가'.repeat(8191) + '🧩']) {
    assert.deepEqual(Buffer.from(encodeUtf8(value)), Buffer.from(value, 'utf8'));
  }
});
