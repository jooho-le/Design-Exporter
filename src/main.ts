import { encodeUtf8 } from './utf8';
import { COLLECTION_PROPERTIES, NODE_PROPERTIES, PAGE_PROPERTIES, STYLE_PROPERTIES, TEXT_SEGMENT_PROPERTIES, VARIABLE_PROPERTIES } from './api-properties';
import { errorMessage, imageExtension, nodeFolder, safeName, validateOptions } from './shared';
import type { ExportOptions, Issue, Json, Summary } from './shared';
import { Cancelled, JobControl, TransportError } from './control';
import { jsonChunks, validateJson } from './json-stream';
import { archiveReadme } from './archive-readme';

const CHUNK_SIZE = 256 * 1024;
const VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON', 'RECTANGLE']);
const TEXT_FIELDS = TEXT_SEGMENT_PROPERTIES.filter(key => !['characters', 'start', 'end'].includes(key)) as (keyof Omit<StyledTextSegment, 'characters' | 'start' | 'end'>)[];
const LABELS: Record<string, string> = { 'page-load': '페이지 로딩', 'figma-json': 'Figma 원본 JSON', png: 'PNG', svg: 'SVG', css: 'CSS', 'original-image': '원본 이미지', 'main-component': '메인 컴포넌트', 'text-segments': '텍스트 서식' };
interface Task { node: SceneNode; page: PageNode; path: string }
interface FileRecord { path: string; bytes: number }
interface State { phase: string; dataType: string; screenName: string; pageName: string; detail: string; completed: number; total: number; percent: number; itemCompleted: number; itemTotal: number }
interface Job {
  id: string; options: ExportOptions; control: JobControl; issues: Issue[]; files: FileRecord[]; summary: Summary;
  state: State; stageIndex: number; stageCount: number; lastYield: number; lastProgress: number;
  styleIds: Set<string>; variableIds: Set<string>; imageHashes: Map<string, Set<string>>;
  imageFiles: Map<string, { path: string; bytes: number }>; definitions: Map<string, Json>; componentSets: Map<string, Json>;
  instances: Map<string, Json>; observed: Map<string, { value: Json; nodeIds: Set<string> }>;
  propertyCache: Map<string, Record<string, Json>>; cssCache: Map<string, Json>; exportedVectors: Set<string>;
}
let active: Job | null = null;
let sequence = 0;
const waiting = new Map<number, { jobId: string; resolve: () => void; reject: (error: Error) => void }>();
figma.skipInvisibleInstanceChildren = false;
function send(message: Record<string, unknown>): void { figma.ui.postMessage(message); }
function check(job: Job): void { job.control.check(); }
async function breathe(job: Job, force = false): Promise<void> {
  check(job);
  if (force || Date.now() - job.lastYield >= 8) { await new Promise(resolve => setTimeout(resolve, 0)); job.lastYield = Date.now(); check(job); }
}
function progress(job: Job, patch: Partial<State> = {}, force = true): void {
  check(job); Object.assign(job.state, patch);
  if (force || Date.now() - job.lastProgress >= 100) {
    job.lastProgress = Date.now(); send({ type: 'progress', jobId: job.id, ...job.state, summary: job.summary });
  }
}
function fraction(job: Job, completed: number, total: number): void {
  const sub = total > 0 ? Math.min(1, completed / total) : 0;
  const percent = job.state.total ? 90 * (job.state.completed + (job.stageIndex + sub) / job.stageCount) / job.state.total : 0;
  progress(job, { itemCompleted: completed, itemTotal: total, percent: Math.max(job.state.percent, percent) }, false);
}
function stage(job: Job, dataType: string, detail: string): void {
  progress(job, { dataType, detail, itemCompleted: 0, itemTotal: 0 }, job.state.dataType !== dataType);
}
function issue(job: Job, kind: string, error: unknown, node?: { id: string; name: string }, path?: string): void {
  const value: Issue = { kind, message: errorMessage(error), ...(node && { nodeId: node.id, nodeName: node.name }), ...(path && { path }) };
  job.issues.push(value); job.summary.warnings = job.issues.length;
  send({ type: 'issue', jobId: job.id, issue: value, count: job.issues.length });
}
async function attempt<T>(job: Job, kind: string, operation: () => Promise<T>, node?: { id: string; name: string }, path?: string, timeout = 20000): Promise<T | undefined> {
  check(job);
  try { const value = await job.control.wait(LABELS[kind] ?? kind, operation, timeout); check(job); return value; }
  catch (error) { if (error instanceof Cancelled || error instanceof TransportError) throw error; issue(job, kind, error, node, path); return undefined; }
}
async function acknowledged(job: Job, message: Record<string, unknown>): Promise<void> {
  check(job); const ackId = ++sequence;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(ackId); reject(new TransportError(`ZIP UI 응답 시간 초과: ${String(message.type)} (${String(message.path ?? job.state.detail)})`)); }, 30000);
    waiting.set(ackId, { jobId: job.id,
      resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } });
    try { send({ ...message, jobId: job.id, ackId }); }
    catch (error) { waiting.get(ackId)?.reject(new TransportError(errorMessage(error))); waiting.delete(ackId); }
  });
  check(job);
}
async function transfer(job: Job, path: string, chunks: AsyncIterable<Uint8Array>, size: number | null): Promise<void> {
  const fileId = ++sequence;
  await acknowledged(job, { type: 'file-start', fileId, path, size });
  let bytes = 0; let index = 0;
  for await (const chunk of chunks) for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE) {
    check(job); const data = chunk.subarray(offset, offset + CHUNK_SIZE);
    await acknowledged(job, { type: 'file-chunk', fileId, index: index++, offset: bytes, bytes: data }); bytes += data.length;
    progress(job, { detail: `${path} · ${(bytes / 1024).toFixed(0)} KB 전송` }, false);
    await breathe(job);
  }
  await acknowledged(job, { type: 'file-end', fileId, size: bytes, chunks: index });
  job.files.push({ path, bytes }); job.summary.files = job.files.length;
}
async function* byteChunks(bytes: Uint8Array): AsyncGenerator<Uint8Array> { yield bytes; }
async function file(job: Job, path: string, input: string | Uint8Array): Promise<void> {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : input;
  await transfer(job, path, byteChunks(bytes), bytes.length);
}
async function json(job: Job, path: string, value: unknown): Promise<boolean> {
  try { await validateJson(value, () => breathe(job)); }
  catch (error) { if (error instanceof Cancelled) throw error; issue(job, 'json-serialization', error, undefined, path); return false; }
  try { await transfer(job, path, jsonChunks(value, () => breathe(job)), null); }
  catch (error) { if (error instanceof Cancelled || error instanceof TransportError) throw error; throw new TransportError(`JSON 파일 전송 실패 (${path}): ${errorMessage(error)}`); }
  return true;
}

async function plain(value: unknown, job: Job): Promise<Json> {
  interface Copy { input: object; output: Record<string, Json> | Json[]; keys: string[] | null; index: number; length: number }
  const ancestors = new Set<object>(); const stack: Copy[] = [];
  const convert = (input: unknown): Json => {
    if (input === figma.mixed) return { $figma: 'mixed' };
    if (input === null || input === undefined) return null;
    if (typeof input === 'string' || typeof input === 'boolean') return input;
    if (typeof input === 'number') return Number.isFinite(input) ? input : String(input);
    if (typeof input === 'symbol') return String(input);
    if (typeof input !== 'object') return null;
    if ('id' in input && 'name' in input && 'type' in input && 'parent' in input) {
      const node = input as { id: string; name: string; type: string };
      return { $figma: 'node-reference', id: node.id, name: node.name, type: node.type };
    }
    if (ancestors.has(input)) return { $figma: 'circular-reference' };
    const isArray = Array.isArray(input) || input instanceof Uint8Array;
    const output: Record<string, Json> | Json[] = isArray ? [] : Object.create(null);
    const keys = isArray ? null : Object.keys(input);
    ancestors.add(input); stack.push({ input, output, keys, index: 0, length: keys?.length ?? (input as unknown[]).length });
    return output;
  };
  const result = convert(value); let count = 0;
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index >= frame.length) { ancestors.delete(frame.input); stack.pop(); continue; }
    const key = frame.keys ? frame.keys[frame.index++] : String(frame.index++);
    const input = (frame.input as Record<string, unknown>)[key];
    if (!frame.keys || (input !== undefined && typeof input !== 'function')) (frame.output as Record<string, Json>)[key] = convert(input);
    if (++count % 256 === 0) await breathe(job);
  }
  return result;
}
async function properties(target: object, keys: readonly string[], job: Job): Promise<Record<string, Json>> {
  const result: Record<string, Json> = Object.create(null); const unavailable: Record<string, Json> = Object.create(null);
  for (const key of keys) {
    check(job);
    try { if (key in target) { const value = (target as Record<string, unknown>)[key]; if (value !== undefined && typeof value !== 'function') result[key] = await plain(value, job); } }
    catch (error) { if (error instanceof Cancelled) throw error; unavailable[key] = errorMessage(error); }
    await breathe(job);
  }
  if (Object.keys(unavailable).length) { result.unavailableProperties = unavailable; issue(job, 'property-read', `일부 속성을 읽을 수 없습니다: ${Object.keys(unavailable).join(', ')}`, target as { id: string; name: string }); }
  return result;
}
async function nodeProperties(node: SceneNode, job: Job): Promise<Record<string, Json>> {
  let data = job.propertyCache.get(node.id);
  if (!data) { data = await properties(node, NODE_PROPERTIES, job); job.propertyCache.set(node.id, data); }
  return { ...data };
}
async function references(value: Json, job: Job, nodeId?: string, images?: Set<string>): Promise<void> {
  const stack = [value]; let count = 0;
  while (stack.length) {
    const current = stack.pop(); if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) { for (const item of current) stack.push(item); }
    else {
      if (current.type === 'VARIABLE_ALIAS' && typeof current.id === 'string') job.variableIds.add(current.id);
      for (const [key, item] of Object.entries(current)) {
        if (/StyleId$/.test(key) && typeof item === 'string' && item) job.styleIds.add(item);
        if (key === 'imageHash' && typeof item === 'string' && item) {
          images?.add(item); if (!job.imageHashes.has(item)) job.imageHashes.set(item, new Set());
          if (nodeId) job.imageHashes.get(item)!.add(nodeId);
        }
        if (item && typeof item === 'object') stack.push(item);
      }
    }
    if (++count % 256 === 0) await breathe(job);
  }
}
function observe(data: Record<string, Json>, job: Job, nodeId: string): void {
  const fields = ['fills', 'strokes', 'effects', 'fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'itemSpacing', 'counterAxisSpacing'];
  for (const field of fields) {
    const value = data[field]; if (value === undefined || value === null || (Array.isArray(value) && !value.length)) continue;
    const token = { property: field, value }; const key = JSON.stringify(token); const existing = job.observed.get(key);
    if (existing) existing.nodeIds.add(nodeId); else job.observed.set(key, { value: token, nodeIds: new Set([nodeId]) });
  }
}
async function rememberDefinition(node: ComponentNode | ComponentSetNode, job: Job): Promise<void> {
  const store = node.type === 'COMPONENT' ? job.definitions : job.componentSets;
  if (store.has(node.id)) return;
  store.set(node.id, { id: node.id });
  const data = await nodeProperties(node, job); data.parentId = node.parent?.id ?? null; data.childIds = node.children.map(child => child.id);
  store.set(node.id, data); await references(data, job, node.id);
  if (node.parent?.type === 'COMPONENT_SET') await rememberDefinition(node.parent, job);
}
interface Tree { root: Record<string, Json>; nodes: SceneNode[]; records: Map<string, Record<string, Json>>; nodeIds: Set<string> }
async function snapshot(root: SceneNode, job: Job, images: Set<string>, vectors: SceneNode[]): Promise<Tree> {
  const nodes: SceneNode[] = []; const records = new Map<string, Record<string, Json>>();
  const stack: { node: SceneNode; parent?: Record<string, Json> }[] = [{ node: root }];
  let tree: Record<string, Json> = {};
  while (stack.length) {
    check(job); const { node, parent } = stack.pop()!;
    let record: Record<string, Json>;
    if (records.has(node.id)) {
      record = { id: node.id, $ref: `#${node.id}` };
      issue(job, 'duplicate-layer', '중복 또는 순환 레이어 참조를 ID 참조로 보존했습니다.', node);
      if (parent) (parent.children as Json[]).push(record);
      continue;
    }
    record = { id: node.id, name: node.name, type: node.type, parentId: node.parent?.id ?? null };
    records.set(node.id, record); if (parent) (parent.children as Json[]).push(record); else tree = record;
    if (node.removed) { record.unavailable = true; issue(job, 'layer', '추출 중 삭제된 레이어입니다.', node); continue; }
    nodes.push(node);
    if ('children' in node) {
      record.children = [];
      for (let index = node.children.length - 1; index >= 0; index--) stack.push({ node: node.children[index], parent: record });
    }
    if (nodes.length % 128 === 0) { stage(job, '레이어 탐색', `${nodes.length}개 레이어 발견`); await breathe(job, true); }
  }
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]; const data = records.get(node.id)!;
    stage(job, '레이어 JSON', node.name);
    const read = await attempt(job, 'layer', () => nodeProperties(node, job), node);
    if (read) Object.assign(data, read); else data.unavailable = true;
    job.summary.layers++;
    if (node.type === 'TEXT') {
      const segments = await attempt(job, 'text-segments', async () => plain(node.getStyledTextSegments(TEXT_FIELDS), job), node);
      if (segments !== undefined) {
        data.textSegments = segments;
        if (job.options.tokens && Array.isArray(segments)) for (const segment of segments) if (segment && !Array.isArray(segment) && typeof segment === 'object') observe(segment, job, node.id);
      }
    }
    // children are processed independently; do not rescan whole descendant trees.
    const ownData = { ...data }; delete ownData.children;
    await references(ownData, job, node.id, images);
    if (job.options.tokens) observe(ownData, job, node.id);
    if (job.options.svg && VECTOR_TYPES.has(node.type)) vectors.push(node);
    if (job.options.components) {
      if (node.type === 'COMPONENT' || node.type === 'COMPONENT_SET') await rememberDefinition(node, job);
      if (node.type === 'INSTANCE') {
        const main = await attempt(job, 'main-component', () => node.getMainComponentAsync(), node);
        data.mainComponentId = main?.id ?? null; if (main) await rememberDefinition(main, job);
        job.instances.set(node.id, { id: node.id, name: node.name, mainComponentId: main?.id ?? null, componentProperties: data.componentProperties ?? null, overrides: data.overrides ?? null, variantProperties: data.variantProperties ?? null, exposedInstances: data.exposedInstances ?? null });
      }
    }
    fraction(job, index + 1, nodes.length); await breathe(job);
  }
  return { root: tree, nodes, records, nodeIds: new Set(records.keys()) };
}
function roots(nodes: readonly SceneNode[]): SceneNode[] {
  const selected = new Set(nodes.map(node => node.id)); const added = new Set<string>();
  return nodes.filter(node => {
    if (added.has(node.id)) return false; added.add(node.id);
    let parent = node.parent; const seen = new Set<string>([node.id]);
    while (parent && parent.type !== 'PAGE' && parent.type !== 'DOCUMENT') {
      if (seen.has(parent.id) || selected.has(parent.id)) return false;
      seen.add(parent.id); parent = parent.parent;
    }
    return true;
  });
}
async function screens(nodes: readonly SceneNode[], job: Job): Promise<SceneNode[]> {
  const result: SceneNode[] = []; const stack = [...nodes].reverse(); const seen = new Set<string>();
  while (stack.length) {
    check(job); const node = stack.pop()!;
    if (seen.has(node.id)) { issue(job, 'duplicate-screen', '중복 또는 순환 화면 참조를 건너뛰었습니다.', node); continue; }
    seen.add(node.id); if (node.removed) continue;
    if (node.type === 'SECTION') for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
    else result.push(node);
    await breathe(job);
  }
  return result;
}
async function pageOutline(nodes: readonly SceneNode[], paths: Map<string, string>, job: Job): Promise<Json[]> {
  const result: Json[] = []; const seen = new Set<string>();
  const stack = [...nodes].reverse().map(node => ({ node, parent: result }));
  while (stack.length) {
    const { node, parent } = stack.pop()!;
    if (seen.has(node.id)) { parent.push({ id: node.id, $ref: `#${node.id}` }); continue; } seen.add(node.id);
    if (node.type === 'SECTION') {
      const children: Json[] = []; parent.push({ ...await nodeProperties(node, job), children });
      for (let index = node.children.length - 1; index >= 0; index--) stack.push({ node: node.children[index], parent: children });
    } else parent.push({ id: node.id, name: node.name, type: node.type, screenPath: paths.get(node.id) ?? null });
    await breathe(job);
  }
  return result;
}
async function plan(job: Job): Promise<{ tasks: Task[]; pages: PageNode[]; selection: readonly SceneNode[] }> {
  const initialPage = figma.currentPage; const selection = [...initialPage.selection];
  if (job.options.scope === 'selection' && !selection.length) throw new Error('추출할 프레임이나 레이어를 먼저 선택해 주세요.');
  let pages = [initialPage];
  if (job.options.scope === 'all') {
    stage(job, '페이지 로딩', '전체 페이지를 불러오고 있습니다.');
    await job.control.wait('전체 페이지 로딩', () => figma.loadAllPagesAsync(), 120000); pages = [...figma.root.children];
  }
  const tasks: Task[] = []; const ids = new Set<string>();
  for (const page of pages) {
    stage(job, '화면 탐색', page.name);
    if (job.options.scope === 'page') await job.control.wait('현재 페이지 로딩', () => page.loadAsync(), 120000);
    const nodes = job.options.scope === 'selection' ? roots(selection) : [...page.children];
    for (const node of await screens(nodes, job)) if (!ids.has(node.id)) {
      ids.add(node.id); tasks.push({ node, page, path: `pages/${nodeFolder(page)}/screens/${nodeFolder(node)}` });
    }
    await breathe(job);
  }
  if (!tasks.length) throw new Error('추출할 화면이 없습니다. 프레임이나 레이어가 있는 페이지를 선택해 주세요.');
  progress(job, { total: tasks.length, completed: 0 }); return { tasks, pages, selection };
}
async function render(job: Job, node: SceneNode, path: string, format: 'PNG' | 'SVG'): Promise<void> {
  stage(job, format, node.name);
  if (!('exportAsync' in node)) { issue(job, format.toLowerCase(), '이 레이어는 이미지 내보내기를 지원하지 않습니다.', node, path); return; }
  const bytes = await attempt(job, format.toLowerCase(), () => node.exportAsync(format === 'PNG'
    ? { format: 'PNG', constraint: { type: 'SCALE', value: job.options.scale }, contentsOnly: true }
    : { format: 'SVG', svgIdAttribute: true, svgOutlineText: false, svgSimplifyStroke: false }), node, path, 120000);
  if (bytes !== undefined) await file(job, path, bytes);
}
async function exportScreen(task: Task, job: Job): Promise<void> {
  const { node, path } = task; const images = new Set<string>(); const vectors: SceneNode[] = [];
  const stages: (() => Promise<void>)[] = [];
  let tree: Tree | undefined;
  stages.push(async () => {
    stage(job, '레이어 JSON', node.name); tree = await snapshot(node, job, images, vectors);
    await json(job, `${path}/layers.json`, tree.root);
    // The ZIP now owns the serialized data. Keep node IDs/API handles for later
    // formats, and release the full layer model before requesting native JSON.
    tree.root = {}; tree.records.clear(); job.propertyCache.clear();
  });
  stages.push(async () => {
    stage(job, 'Figma 원본 JSON', node.name);
    if ('exportAsync' in node) {
      const native = await attempt(job, 'figma-json', () => node.exportAsync({ format: 'JSON_REST_V1' }), node, `${path}/figma.json`, 120000);
      if (native !== undefined) await json(job, `${path}/figma.json`, native);
    }
  });
  if (job.options.png) stages.push(() => render(job, node, `${path}/screen.png`, 'PNG'));
  if (job.options.svg) stages.push(async () => {
    await render(job, node, `${path}/screen.svg`, 'SVG'); job.exportedVectors.add(node.id);
    for (let index = 0; index < vectors.length; index++) {
      const vector = vectors[index];
      if (!job.exportedVectors.has(vector.id)) { await render(job, vector, `${path}/assets/svg/${nodeFolder(vector)}.svg`, 'SVG'); job.exportedVectors.add(vector.id); }
      fraction(job, index + 1, vectors.length); await breathe(job);
    }
  });
  if (job.options.images) stages.push(async () => {
    const list: Json[] = []; let index = 0;
    for (const hash of images) {
      stage(job, '원본 이미지', hash);
      let saved = job.imageFiles.get(hash);
      if (!saved) {
        const bytes = await attempt(job, 'original-image', async () => {
          const image = figma.getImageByHash(hash); if (!image) throw new Error(`이미지를 찾을 수 없습니다: ${hash}`); return image.getBytesAsync();
        }, node, undefined, 60000);
        if (bytes !== undefined) {
          const imagePath = `assets/images/${safeName(hash, 128)}.${imageExtension(bytes)}`; await file(job, imagePath, bytes);
          saved = { path: imagePath, bytes: bytes.length }; job.imageFiles.set(hash, saved);
        }
      }
      if (saved) list.push({ hash, path: saved.path, nodeIds: [...(job.imageHashes.get(hash) ?? [])].filter(id => tree?.nodeIds.has(id)) });
      fraction(job, ++index, images.size); await breathe(job);
    }
    await json(job, `${path}/images.json`, list);
  });
  if (job.options.css) stages.push(async () => {
    const css: Record<string, Json> = Object.create(null); const nodes = tree?.nodes ?? [];
    for (let index = 0; index < nodes.length; index++) {
      const layer = nodes[index]; stage(job, 'CSS', layer.name);
      let value = job.cssCache.get(layer.id);
      if (value === undefined) {
        const result = await attempt(job, 'css', () => layer.getCSSAsync(), layer);
        if (result !== undefined) { value = await plain(result, job); job.cssCache.set(layer.id, value); }
      }
      if (value !== undefined) css[layer.id] = value;
      fraction(job, index + 1, nodes.length); await breathe(job);
    }
    await json(job, `${path}/css.json`, css);
  });
  job.stageCount = stages.length;
  const before = job.issues.length;
  for (let index = 0; index < stages.length; index++) {
    job.stageIndex = index;
    try { await stages[index](); }
    catch (error) { if (error instanceof Cancelled || error instanceof TransportError) throw error; issue(job, 'screen-stage', error, node); }
    fraction(job, 1, 1); await breathe(job, true);
  }
  job.summary.screens++; if (job.issues.length > before) job.summary.failedScreens = (job.summary.failedScreens ?? 0) + 1;
}
async function tokens(job: Job): Promise<void> {
  stage(job, '디자인 토큰', '로컬 스타일과 변수 참조를 정리합니다.');
  const styles = new Map<string, BaseStyle>(); const variables = new Map<string, Variable>(); const collections = new Map<string, VariableCollection>();
  for (const getter of [() => figma.getLocalPaintStylesAsync(), () => figma.getLocalTextStylesAsync(), () => figma.getLocalEffectStylesAsync(), () => figma.getLocalGridStylesAsync()]) {
    for (const style of await attempt<BaseStyle[]>(job, 'local-styles', getter) ?? []) styles.set(style.id, style);
  }
  for (const variable of await attempt(job, 'local-variables', () => figma.variables.getLocalVariablesAsync()) ?? []) variables.set(variable.id, variable);
  for (const collection of await attempt(job, 'local-collections', () => figma.variables.getLocalVariableCollectionsAsync()) ?? []) collections.set(collection.id, collection);
  const styleData: Json[] = [];
  for (const style of styles.values()) { const data = await properties(style, STYLE_PROPERTIES, job); await references(data, job); styleData.push(data); }
  for (const id of job.styleIds) {
    if (styles.has(id)) continue;
    const style = await attempt(job, 'referenced-style', async () => { const value = await figma.getStyleByIdAsync(id); if (!value) throw new Error(`참조 스타일을 읽을 수 없습니다: ${id}`); return value; });
    if (style) { styles.set(id, style); const data = await properties(style, STYLE_PROPERTIES, job); await references(data, job); styleData.push(data); }
  }
  for (const variable of variables.values()) await references(await properties(variable, VARIABLE_PROPERTIES, job), job);
  const variableData: Json[] = []; const pending = new Set([...variables.keys(), ...job.variableIds]);
  for (const id of pending) {
    stage(job, '디자인 변수', id);
    const variable = variables.get(id) ?? await attempt(job, 'referenced-variable', async () => { const value = await figma.variables.getVariableByIdAsync(id); if (!value) throw new Error(`참조 변수를 읽을 수 없습니다: ${id}`); return value; });
    if (!variable) continue;
    const data = await properties(variable, VARIABLE_PROPERTIES, job); await references(data, job); variableData.push(data);
    for (const alias of job.variableIds) pending.add(alias);
    if (!collections.has(variable.variableCollectionId)) {
      const collection = await attempt(job, 'referenced-collection', async () => { const value = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId); if (!value) throw new Error(`컬렉션을 읽을 수 없습니다: ${variable.variableCollectionId}`); return value; });
      if (collection) collections.set(collection.id, collection);
    }
    await breathe(job);
  }
  const collectionData: Json[] = [];
  for (const collection of collections.values()) collectionData.push(await properties(collection, COLLECTION_PROPERTIES, job));
  await json(job, 'tokens/styles.json', { scope: 'all-local-and-referenced', styles: styleData });
  await json(job, 'tokens/variables.json', { scope: 'all-local-and-referenced', collections: collectionData, variables: variableData });
  await json(job, 'tokens/observed.json', { scope: 'exported-layers', values: [...job.observed.values()].map(item => ({ token: item.value, nodeIds: [...item.nodeIds] })) });
}
async function run(job: Job): Promise<void> {
  const { tasks, pages, selection } = await plan(job);
  const fileName = `${safeName(figma.root.name, 70)}_디자인_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.zip`;
  await acknowledged(job, { type: 'begin', fileName, total: tasks.length });
  const paths = new Map(tasks.map(task => [task.node.id, task.path]));
  for (const page of pages) {
    stage(job, '페이지 JSON', page.name);
    const outline = await pageOutline(job.options.scope === 'selection' ? roots(selection) : page.children, paths, job);
    await json(job, `pages/${nodeFolder(page)}/page.json`, { ...await properties(page, PAGE_PROPERTIES, job), structure: outline });
  }
  for (const task of tasks) {
    progress(job, { phase: '화면 추출', screenName: task.node.name, pageName: task.page.name });
    await exportScreen(task, job);
    job.state.completed++; job.summary.completedScreens = job.state.completed;
    progress(job, { completed: job.state.completed, percent: 90 * job.state.completed / tasks.length });
    job.propertyCache.clear(); job.cssCache.clear(); await breathe(job, true);
  }
  progress(job, { phase: '공통 데이터', screenName: '공통 데이터', pageName: '', percent: 90 });
  if (job.options.tokens) await tokens(job);
  if (job.options.components) {
    stage(job, '컴포넌트 JSON', '컴포넌트·인스턴스 참조 저장');
    await json(job, 'components/components.json', { scope: 'exported-layers-and-referenced-main-components', definitions: [...job.definitions.values()], componentSets: [...job.componentSets.values()], instances: [...job.instances.values()] });
  }
  progress(job, { phase: 'ZIP 마무리', dataType: '보고서 JSON', percent: 95 });
  await file(job, '읽어주세요.md', archiveReadme(job.options));
  await json(job, 'report.json', { warnings: job.issues, summary: { ...job.summary, files: job.files.length + 2 } });
  await json(job, 'manifest.json', {
    schemaVersion: '1.1.0', generator: 'Design Exporter', exportedAt: new Date().toISOString(), source: { name: figma.root.name, id: figma.root.id }, options: job.options,
    pages: pages.map(page => ({ id: page.id, name: page.name, path: `pages/${nodeFolder(page)}` })),
    screens: tasks.map(task => ({ id: task.node.id, name: task.node.name, type: task.node.type, pageId: task.page.id, path: task.path })),
    summary: { ...job.summary, files: job.files.length + 1 }, files: [...job.files, { path: 'manifest.json', bytes: null }],
    images: [...job.imageFiles].map(([hash, value]) => ({ hash, ...value, nodeIds: [...(job.imageHashes.get(hash) ?? [])] })),
  });
  progress(job, { dataType: 'ZIP 압축 완료', detail: '다운로드 파일을 준비합니다.', percent: 99 });
  await acknowledged(job, { type: 'finish', summary: job.summary });
}
function context(): void { send({ type: 'context', fileName: figma.root.name, pageName: figma.currentPage.name, selectedCount: figma.currentPage.selection.length, pageCount: figma.root.children.length }); }
figma.on('selectionchange', context); figma.on('currentpagechange', context);
figma.ui.onmessage = async (message: unknown) => {
  if (!message || typeof message !== 'object') return;
  const input = message as Record<string, unknown>;
  if (input.type === 'ack') {
    const entry = waiting.get(Number(input.ackId)); if (!entry || entry.jobId !== input.jobId) return;
    waiting.delete(Number(input.ackId)); if (typeof input.error === 'string') entry.reject(new TransportError(input.error)); else entry.resolve(); return;
  }
  if (input.type === 'ready' || input.type === 'refresh') { context(); return; }
  if (input.type === 'cancel') {
    if (active && input.jobId === active.id) {
      active.control.cancel();
      for (const [id, entry] of waiting) if (entry.jobId === active.id) { entry.reject(new Cancelled()); waiting.delete(id); }
    }
    return;
  }
  if (input.type !== 'export') return;
  if (active) { send({ type: 'error', jobId: input.jobId, message: '이전 추출을 종료하고 있습니다. 잠시 후 다시 실행해 주세요.' }); return; }
  let job: Job | null = null; let pulse: ReturnType<typeof setTimeout> | undefined;
  try {
    const options = validateOptions(input.options);
    if (typeof input.jobId !== 'string' || input.jobId.length > 128) throw new Error('작업 ID가 올바르지 않습니다.');
    job = { id: input.jobId, options, control: new JobControl(), issues: [], files: [], summary: { screens: 0, layers: 0, files: 0, warnings: 0, completedScreens: 0, failedScreens: 0 },
      state: { phase: '추출 준비', dataType: '화면 탐색', screenName: '', pageName: '', detail: '문서를 읽고 있습니다.', completed: 0, total: 0, percent: 0, itemCompleted: 0, itemTotal: 0 },
      stageIndex: 0, stageCount: 1, lastYield: Date.now(), lastProgress: 0, styleIds: new Set(), variableIds: new Set(), imageHashes: new Map(), imageFiles: new Map(), definitions: new Map(), componentSets: new Map(), instances: new Map(), observed: new Map(), propertyCache: new Map(), cssCache: new Map(), exportedVectors: new Set() };
    active = job; const current = job;
    const heartbeat = () => { if (active === current && !current.control.cancelled) { progress(current); pulse = setTimeout(heartbeat, 1000); } };
    heartbeat(); await run(job);
  } catch (error) {
    send({ type: error instanceof Cancelled ? 'cancelled' : 'error', jobId: input.jobId, message: `${errorMessage(error)}${job?.state.screenName ? ` (${job.state.screenName} · ${job.state.dataType})` : ''}` });
  } finally {
    if (pulse !== undefined) clearTimeout(pulse);
    if (job) {
      job.control.cancel();
      for (const [id, entry] of waiting) if (entry.jobId === job.id) { entry.reject(new Cancelled()); waiting.delete(id); }
    }
    active = null; context();
  }
};
figma.showUI(__html__, { width: 480, height: 740, themeColors: true, title: '디자인 추출기' });
