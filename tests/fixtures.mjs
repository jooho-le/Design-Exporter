import vm from 'node:vm';
import { readFileSync } from 'node:fs';

export const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII=', 'base64'));
export function fixture({ renderFailure = false, largeImage = false, missingImage = false, nestedSections = false } = {}) {
  const mixed = Symbol('mixed');
  const renders = [];
  const image = largeImage ? new Uint8Array(600000).fill(42) : new Uint8Array(png);
  if (largeImage) image.set(png.subarray(0, 8));
  function node(id, name, type, extra = {}, children) {
    const value = {
      id, name, type, parent: null, removed: false, visible: true, width: 320, height: 640,
      x: 10, y: 20, opacity: 1, fills: [], strokes: [], effects: [],
      async getCSSAsync() { return { width: `${this.width}px`, display: 'flex' }; },
      async exportAsync(settings) {
        renders.push({ id, ...settings });
        if (settings.format === 'JSON_REST_V1') return { document: { id, name, type }, components: {} };
        if (renderFailure && settings.format === 'PNG') throw new Error('PNG 크기 제한');
        if (settings.format === 'PNG') return new Uint8Array(png);
        return new Uint8Array(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="640"><title>${id}</title></svg>`));
      }, ...extra,
    };
    if (children) { value.children = children; for (const child of children) child.parent = value; }
    return value;
  }
  const text = node('10:2', '한글 / Title', 'TEXT', {
    fontSize: mixed, fontName: mixed, characters: '안녕 Figma',
    getStyledTextSegments() { return [
      { start: 0, end: 3, characters: '안녕 ', fontSize: 16, fontName: { family: 'Inter', style: 'Regular' }, fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }], textStyleId: 'remote-style' },
      { start: 3, end: 8, characters: 'Figma', fontSize: 24, fontName: { family: 'Inter', style: 'Bold' }, fills: [{ type: 'IMAGE', imageHash: 'text-image', scaleMode: 'FILL' }] },
    ]; },
  });
  const hidden = node('10:3', '숨겨진 아이콘', 'VECTOR', { visible: false, vectorPaths: [{ windingRule: 'NONZERO', data: 'M0 0L10 10' }] });
  const definition = node('library:1', '버튼', 'COMPONENT', { remote: true, key: 'component-key', description: '공용 버튼', componentPropertyDefinitions: { Label: { type: 'TEXT', defaultValue: '버튼' } } }, []);
  const set = node('library:0', '버튼 세트', 'COMPONENT_SET', { remote: true, key: 'set-key', variantGroupProperties: { State: { values: ['Default'] } } }, [definition]);
  const instance = node('10:4', '버튼 인스턴스', 'INSTANCE', {
    componentProperties: { Label: { type: 'TEXT', value: '계속' } }, overrides: [],
    async getMainComponentAsync() { return definition; },
  }, []);
  const home = node('10:1', '홈 / 메인', 'FRAME', {
    layoutMode: 'VERTICAL', itemSpacing: 16, paddingTop: 24, cornerRadius: 12,
    fills: [{ type: 'IMAGE', imageHash: missingImage ? 'missing' : 'shared-image', scaleMode: 'FILL' }],
    boundVariables: { itemSpacing: { type: 'VARIABLE_ALIAS', id: 'variable-a' } },
    reactions: [{ actions: [{ type: 'NODE', destinationId: '20:1', navigation: 'NAVIGATE' }], trigger: { type: 'ON_CLICK' } }],
    exposedInstances: [instance],
  }, [text, hidden, instance]);
  Object.defineProperty(home, 'inferredVariables', { get() { throw new Error('이 속성은 현재 접근할 수 없습니다.'); }, enumerable: true });
  const duplicate = node('10:5', '홈 / 메인', 'FRAME', { fills: [{ type: 'IMAGE', imageHash: 'shared-image' }] }, []);
  let sectionChildren = [home, duplicate];
  let nestedFrame;
  if (nestedSections) {
    nestedFrame = node('10:7', '화면 안의 하위 프레임', 'FRAME', {}, []);
    home.children.push(nestedFrame); nestedFrame.parent = home;
    const inner = node('10:6', '중첩 섹션', 'SECTION', {}, [home]);
    sectionChildren = [inner, duplicate];
  }
  const section = node('10:0', '모바일', 'SECTION', {}, sectionChildren);
  const other = node('20:1', '홈 / 메인', 'FRAME', {}, []);
  const loadedPages = [];
  const page = node('1:1', '화면 / 모바일', 'PAGE', { selection: [home, text], backgrounds: [], guides: [], async loadAsync() { loadedPages.push('1:1'); } }, [section]);
  const page2 = node('2:1', '화면 / 모바일', 'PAGE', { selection: [], async loadAsync() { loadedPages.push('2:1'); } }, [other]);
  const root = { id: '0:0', name: '테스트 디자인', type: 'DOCUMENT', children: [page, page2], parent: null };
  page.parent = root; page2.parent = root;
  const localStyle = { id: 'local-style', name: '색상/주요', type: 'PAINT', key: 'local-key', remote: false,
    paints: [{ type: 'SOLID', color: { r: .2, g: .3, b: .9 }, boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'variable-a' } } }] };
  const variableA = { id: 'variable-a', name: 'spacing/base', key: 'a', resolvedType: 'FLOAT', variableCollectionId: 'collection-local', remote: false,
    valuesByMode: { light: { type: 'VARIABLE_ALIAS', id: 'variable-b' }, dark: 24 } };
  const variableB = { id: 'variable-b', name: 'spacing/remote', key: 'b', resolvedType: 'FLOAT', variableCollectionId: 'collection-remote', remote: true,
    valuesByMode: { default: { type: 'VARIABLE_ALIAS', id: 'variable-a' } } };
  const collection = { id: 'collection-local', name: '기본 토큰', modes: [{ modeId: 'light', name: '라이트' }, { modeId: 'dark', name: '다크' }], defaultModeId: 'light', variableIds: ['variable-a'], key: 'local-collection', isExtension: false };
  let loaded = false;
  const listeners = new Map();
  const figma = {
    mixed, root, currentPage: page, skipInvisibleInstanceChildren: true,
    ui: { postMessage() {}, onmessage: null },
    showUI() {}, on(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    async loadAllPagesAsync() { loaded = true; },
    getImageByHash(hash) { return hash === 'missing' ? null : { async getBytesAsync() { return hash === 'text-image' ? Uint8Array.from([255, 216, 255, 224, 0, 0]) : new Uint8Array(image); } }; },
    async getLocalPaintStylesAsync() { return [localStyle]; },
    async getLocalTextStylesAsync() { return []; },
    async getLocalEffectStylesAsync() { return []; },
    async getLocalGridStylesAsync() { return []; },
    async getStyleByIdAsync(id) { return id === 'remote-style' ? { id, name: '텍스트/제목', type: 'TEXT', remote: true, fontSize: 16 } : null; },
    variables: {
      async getLocalVariablesAsync() { return [variableA]; },
      async getLocalVariableCollectionsAsync() { return [collection]; },
      async getVariableByIdAsync(id) { return id === 'variable-b' ? variableB : variableA; },
      async getVariableCollectionByIdAsync(id) { return { id, name: '외부 컬렉션', modes: [{ modeId: 'default', name: '기본' }], defaultModeId: 'default', variableIds: ['variable-b'], remote: true }; },
    },
    createRectangle() { throw new Error('문서를 수정하면 안 됩니다.'); },
  };
  return { figma, page, page2, root, home, text, hidden, instance, definition, set, renders, image, nestedFrame, loadedPages,
    emit(type) { for (const callback of listeners.get(type) ?? []) callback(); }, get loaded() { return loaded; } };
}
export function runtime(data = fixture(), { sink, intercept, timeoutScale = 1, ackTimeoutScale = 1 } = {}) {
  const messages = [];
  const files = new Map();
  let current = null;
  let maxChunk = 0;
  const sandbox = vm.createContext({ figma: data.figma, __html__: '<html></html>',
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds * (milliseconds === 30000 ? ackTimeoutScale : milliseconds >= 10000 ? timeoutScale : 1)), clearTimeout, Uint8Array, console });
  data.figma.ui.postMessage = message => {
    messages.push(structuredClone(message));
    if (sink) { sink(message); return; }
    if (intercept?.(message, data.figma) === false) return;
    if (message.type === 'file-start') current = { path: message.path, chunks: [] };
    if (message.type === 'file-chunk') { current.chunks.push(Buffer.from(message.bytes)); maxChunk = Math.max(maxChunk, message.bytes.length); }
    if (message.type === 'file-end') { if (files.has(current.path)) throw new Error('중복 파일'); files.set(current.path, Buffer.concat(current.chunks)); current = null; }
    if (message.ackId) queueMicrotask(() => data.figma.ui.onmessage({ type: 'ack', jobId: message.jobId, ackId: message.ackId }));
  };
  vm.runInContext(readFileSync('code.js', 'utf8'), sandbox, { filename: 'code.js' });
  return { data, messages, files, get maxChunk() { return maxChunk; },
    async send(message) { return data.figma.ui.onmessage(message); },
    async run(options = {}, id = 'test-job') {
      files.clear();
      await data.figma.ui.onmessage({ type: 'export', jobId: id, options: {
        scope: 'selection', scale: 1, png: true, svg: true, images: true, tokens: true, components: true, css: true, ...options,
      } });
      return { files, messages };
    },
  };
}
