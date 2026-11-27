import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { errorMessage } from './shared';
import type { ExportOptions, Issue, Scope, Summary } from './shared';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const target = document.getElementById(id); if (!target) throw new Error(`UI 요소를 찾을 수 없습니다: ${id}`); return target as T;
}
function send(message: Record<string, unknown>): void { parent.postMessage({ pluginMessage: message }, '*'); }
interface Session {
  id: string; zip: Zip; entry: ZipPassThrough | ZipDeflate | null; chunks: BlobPart[]; paths: Set<string>;
  compressed: number; entrySize: number | null; received: number; fileId: number; nextChunk: number;
  final: boolean; stopped: boolean; error: Error | null;
}
let selectedCount = 0; let contextReceived = false; let contextAttempts = 0;
let contextTimer: ReturnType<typeof setTimeout> | undefined;
let watchdog: ReturnType<typeof setTimeout> | undefined;
let cancelTimer: ReturnType<typeof setTimeout> | undefined;
let busy = false; let cancelling = false; let jobId = ''; let session: Session | null = null;
let transferQueue: Promise<void> = Promise.resolve();
let downloadUrl: string | null = null; let downloadName = ''; const issues: Issue[] = [];
const ZIP_LIMIT = 0xffffffff - 1024 * 1024;
const TRANSFERS = new Set(['begin', 'file-start', 'file-chunk', 'file-end', 'finish']);
const MESSAGE_TYPES = new Set(['context', 'progress', 'layer-progress', 'issue', 'error', 'cancelled', ...TRANSFERS]);
function scope(): Scope { return (document.querySelector<HTMLInputElement>('input[name="scope"]:checked')?.value ?? 'selection') as Scope; }
function canExport(): boolean { return !busy && (scope() !== 'selection' || selectedCount > 0); }
function options(): ExportOptions {
  return { scope: scope(), scale: Number(element<HTMLSelectElement>('scale').value), png: element<HTMLInputElement>('png').checked,
    svg: element<HTMLInputElement>('svg').checked, images: element<HTMLInputElement>('images').checked,
    tokens: element<HTMLInputElement>('tokens').checked, components: element<HTMLInputElement>('components').checked, css: element<HTMLInputElement>('css').checked };
}
function requestContext(reset = false): void {
  if (contextTimer !== undefined) clearTimeout(contextTimer);
  if (reset) { contextReceived = false; contextAttempts = 0; }
  contextAttempts++; send({ type: 'ready' });
  if (!contextReceived && contextAttempts < 3) contextTimer = setTimeout(() => requestContext(), 500 * contextAttempts);
}
function update(): void {
  element<HTMLButtonElement>('export-button').disabled = !canExport();
  element('export-label').textContent = busy ? (cancelling ? '취소하고 있습니다…' : '추출하고 있습니다…') : 'ZIP으로 추출하기';
  element<HTMLFieldSetElement>('scope-fieldset').disabled = busy; element<HTMLFieldSetElement>('options-fieldset').disabled = busy;
  element<HTMLSelectElement>('scale').disabled = busy || !element<HTMLInputElement>('png').checked;
  element<HTMLButtonElement>('refresh').disabled = busy; element('cancel').hidden = !busy; element<HTMLButtonElement>('cancel').disabled = cancelling;
  element('scope-hint').textContent = scope() === 'selection'
    ? (selectedCount ? '선택한 레이어와 모든 하위 레이어를 포함합니다.' : 'Figma에서 추출할 프레임이나 레이어를 선택해 주세요.')
    : scope() === 'page' ? '최상위 레이어를 화면으로 분리하고, 섹션 안의 화면도 포함합니다.' : '전체 페이지를 불러옵니다. 문서 크기에 따라 시간이 걸릴 수 있습니다.';
}
function showError(message: string): void { element('error-panel').textContent = message; element('error-panel').hidden = false; }
function scrollToStatus(): void { element('main-content').scrollTo({ top: element('main-content').scrollHeight, behavior: 'auto' }); }
function clearTimers(): void { if (watchdog !== undefined) clearTimeout(watchdog); if (cancelTimer !== undefined) clearTimeout(cancelTimer); }
function releaseArchive(): void {
  if (session) { session.stopped = true; session.zip.terminate(); session.entry = null; session.chunks = []; } session = null;
}
function stop(message: string, notify = false): void {
  const id = jobId; clearTimers(); releaseArchive(); busy = false; cancelling = false;
  element('progress-panel').hidden = true; showError(message); update(); scrollToStatus();
  if (notify) send({ type: 'cancel', jobId: id });
}
function armWatchdog(): void {
  if (watchdog !== undefined) clearTimeout(watchdog);
  const id = jobId;
  watchdog = setTimeout(() => {
    if (busy && id === jobId) stop(`Figma에서 30초 동안 진행 응답을 받지 못했습니다. ${element('current-screen').textContent ?? ''} / ${element('current-type').textContent ?? ''}. 플러그인을 다시 실행해 주세요.`, true);
  }, 30000);
}
function stats(summary: Summary): void {
  element('live-stats').textContent = `${summary.layers.toLocaleString('ko-KR')}개 레이어 · ${summary.files.toLocaleString('ko-KR')}개 파일${summary.warnings ? ` · 주의 ${summary.warnings}건` : ''}`;
}
function appendIssue(issue: Issue, count: number): void {
  issues.push(issue); if (issues.length > 200) issues.shift();
  element('live-errors').hidden = false; element('live-error-summary').textContent = `오류·주의 ${count}건 (최근 200건 표시)`;
  const list = element('live-error-list'); const item = document.createElement('li');
  item.textContent = `[${issue.kind}] ${issue.nodeName ? `${issue.nodeName}: ` : ''}${issue.message}${issue.path ? ` · ${issue.path}` : ''}`;
  list.appendChild(item); if (list.children.length > 200) list.firstElementChild?.remove();
}
function download(): void {
  if (!downloadUrl) return;
  try {
    const anchor = document.createElement('a'); anchor.href = downloadUrl; anchor.download = downloadName; anchor.style.display = 'none';
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
  } catch (error) { showError(`ZIP은 생성되었지만 다운로드를 시작하지 못했습니다: ${errorMessage(error)}. 다시 다운로드 버튼을 이용해 주세요.`); }
}
function current(value: Session): void {
  if (!busy || cancelling || session !== value || value.id !== jobId || value.stopped) throw new Error('종료되었거나 취소된 ZIP 작업입니다.');
  if (value.error) throw value.error;
}
function finish(summary: Summary): void {
  const value = session; if (!value || value.entry) throw new Error('ZIP 파일 스트림이 완전하지 않습니다.');
  current(value); value.zip.end(); if (value.error) throw value.error;
  if (!value.final) throw new Error('ZIP 압축 완료 신호를 받지 못했습니다.');
  const blob = new Blob(value.chunks, { type: 'application/zip' });
  if (!blob.size) throw new Error('생성한 ZIP 파일이 비어 있습니다.');
  if (downloadUrl) URL.revokeObjectURL(downloadUrl); downloadUrl = URL.createObjectURL(blob);
  value.chunks = []; session = null; clearTimers(); busy = false; cancelling = false;
  element<HTMLProgressElement>('progress').value = 100; element('progress-percent').textContent = '100.0%';
  element('progress-panel').hidden = true; element('result-panel').hidden = false;
  element('result-summary').textContent = `${summary.screens}개 화면 · ${summary.layers.toLocaleString('ko-KR')}개 레이어 · ${summary.files}개 파일 · ${(blob.size / 1024 / 1024).toLocaleString('ko-KR', { maximumFractionDigits: 1 })} MB`;
  element('warnings').hidden = !summary.warnings;
  element('warning-summary').textContent = `${summary.warnings}건의 주의 사항 · 전체 내용은 report.json`;
  const list = element('warning-list'); list.replaceChildren();
  for (const issue of issues) { const item = document.createElement('li'); item.textContent = `${issue.nodeName ? `${issue.nodeName}: ` : ''}${issue.message}`; list.appendChild(item); }
  update(); scrollToStatus();
  // A blocked automatic download must not keep the job busy or remove the manual link.
  setTimeout(download, 0);
}
function bytesFromWire(input: unknown): Uint8Array {
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (bytes.length > 256 * 1024) throw new Error('파일 청크가 256KB 한도를 초과했습니다.');
    return bytes;
  }
  let values: unknown[];
  if (Array.isArray(input)) values = input;
  else if (input && typeof input === 'object') {
    const object = input as Record<string, unknown>;
    if (Array.isArray(object.data) && object.type === 'Buffer') values = object.data;
    else {
      const keys = Object.keys(object).sort((a, b) => Number(a) - Number(b));
      if (!keys.every((key, index) => key === String(index))) throw new Error('바이트 배열의 인덱스가 올바르지 않습니다.');
      values = keys.map(key => object[key]);
    }
  } else throw new Error('파일 바이트 배열이 올바르지 않습니다.');
  if (values.length > 256 * 1024 || !values.every(value => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255)) throw new Error('파일 청크가 너무 크거나 유효하지 않습니다.');
  return Uint8Array.from(values as number[]);
}
async function transfer(input: Record<string, unknown>): Promise<void> {
  const id = String(input.jobId); let failure: string | undefined;
  try {
    if (!busy || id !== jobId || cancelling) throw new Error('종료되었거나 취소된 추출 작업입니다.');
    if (input.type === 'begin') {
      releaseArchive(); downloadName = String(input.fileName);
      const value: Session = { id, zip: null as unknown as Zip, entry: null, chunks: [], paths: new Set(), compressed: 0, entrySize: 0, received: 0, fileId: 0, nextChunk: 0, final: false, stopped: false, error: null };
      value.zip = new Zip((error, data, final) => {
        if (value.stopped) return;
        if (error) { value.error = error; return; }
        value.compressed += data.length;
        if (value.compressed > ZIP_LIMIT) { value.error = new Error('ZIP이 약 4GB를 초과했습니다. 페이지별로 나누어 추출해 주세요.'); return; }
        value.chunks.push(new Uint8Array(data)); if (final) value.final = true;
      });
      session = value;
    } else {
      const value = session; if (!value) throw new Error('열린 ZIP 작업이 없습니다.'); current(value);
      switch (input.type) {
        case 'file-start': {
          if (value.entry) throw new Error('이전 파일 전송이 끝나지 않았습니다.');
          const path = String(input.path);
          if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => part === '..' || part === '.')) throw new Error('안전하지 않은 ZIP 경로입니다.');
          if (value.paths.has(path)) throw new Error(`중복 ZIP 파일 경로입니다: ${path}`);
          if (value.paths.size >= 65534) throw new Error('ZIP32 파일 개수 한도에 도달했습니다.');
          value.paths.add(path); value.entrySize = input.size === null ? null : Number(input.size); value.received = 0; value.nextChunk = 0;
          value.fileId = Number(input.fileId);
          if (!Number.isInteger(value.fileId) || (value.entrySize !== null && (!Number.isFinite(value.entrySize) || value.entrySize < 0 || value.entrySize > ZIP_LIMIT))) throw new Error('파일 ID 또는 크기가 올바르지 않습니다.');
          value.entry = /\.(json|svg|md|txt|css)$/i.test(path) ? new ZipDeflate(path, { level: 6 }) : new ZipPassThrough(path);
          value.zip.add(value.entry); break;
        }
        case 'file-chunk': {
          if (!value.entry || input.fileId !== value.fileId || input.index !== value.nextChunk || input.offset !== value.received) throw new Error('파일 청크의 ID·순서·오프셋이 맞지 않습니다.');
          const bytes = bytesFromWire(input.bytes); value.received += bytes.length; value.nextChunk++;
          if (value.received > ZIP_LIMIT || (value.entrySize !== null && value.received > value.entrySize)) throw new Error('파일 데이터 길이가 한도를 초과했습니다.');
          const entry = value.entry;
          for (let offset = 0; offset < bytes.length; offset += 65536) {
            current(value); entry.push(bytes.subarray(offset, offset + 65536), false); if (value.error) throw value.error;
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          current(value); break;
        }
        case 'file-end': {
          if (!value.entry || input.fileId !== value.fileId || input.size !== value.received || input.chunks !== value.nextChunk || (value.entrySize !== null && value.received !== value.entrySize)) throw new Error('파일이 완전히 전송되지 않았습니다.');
          value.entry.push(new Uint8Array(), true); value.entry = null; if (value.error) throw value.error; break;
        }
        case 'finish': finish(input.summary as Summary); break;
        default: throw new Error('알 수 없는 파일 전송 메시지입니다.');
      }
    }
  } catch (error) { failure = errorMessage(error); }
  finally { send({ type: 'ack', jobId: id, ackId: input.ackId, ...(failure && { error: failure }) }); }
  if (failure && busy && id === jobId && !cancelling) stop(`ZIP 파일 처리 실패: ${failure}`, true);
}
function receive(input: Record<string, unknown>): void {
  if (input.type === 'context') {
    contextReceived = true; if (contextTimer !== undefined) clearTimeout(contextTimer);
    selectedCount = Math.max(0, Number(input.selectedCount) || 0);
    element('file-name').textContent = String(input.fileName); element('file-name').title = String(input.fileName);
    element('page-name').textContent = `현재 페이지 · ${String(input.pageName)}`;
    element('selection-count').textContent = `선택 ${selectedCount}개`; element('page-count').textContent = `총 ${Number(input.pageCount)}개 페이지`; update(); return;
  }
  if (!busy || input.jobId !== jobId) return;
  armWatchdog();
  if (input.type === 'error' || input.type === 'cancelled') { stop(String(input.message)); return; }
  if (input.type === 'issue') { appendIssue(input.issue as Issue, Number(input.count)); return; }
  if (input.type === 'progress') {
    element('progress-phase').textContent = String(input.phase);
    element('progress-detail').textContent = String(input.detail);
    element('current-screen').textContent = String(input.screenName || '화면 탐색 중');
    element('current-screen').title = `${input.pageName || ''} / ${input.screenName || ''}`;
    element('current-type').textContent = String(input.dataType || '준비');
    element('progress-count').textContent = `완료 ${Number(input.completed)} / 전체 ${Number(input.total)} 화면`;
    const percent = Math.max(0, Math.min(100, Number(input.percent) || 0));
    element<HTMLProgressElement>('progress').max = 100; element<HTMLProgressElement>('progress').value = percent;
    element('progress-percent').textContent = `${percent.toFixed(1)}%`;
    element('item-progress').textContent = Number(input.itemTotal) > 0 ? `${input.itemCompleted} / ${input.itemTotal} 항목` : '';
    stats(input.summary as Summary); return;
  }
  if (TRANSFERS.has(String(input.type)) && typeof input.ackId === 'number') {
    transferQueue = transferQueue.then(() => transfer(input)).catch(error => { if (busy && input.jobId === jobId) stop(errorMessage(error), true); });
  }
}
window.addEventListener('message', event => {
  if (event.source !== parent && event.source !== window.top && event.source !== null) return;
  const envelope: unknown = event.data; if (!envelope || typeof envelope !== 'object') return;
  const message = (envelope as Record<string, unknown>).pluginMessage;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  const input = message as Record<string, unknown>;
  if (typeof input.type !== 'string' || !MESSAGE_TYPES.has(input.type)) return;
  try { receive(input); } catch (error) { stop(errorMessage(error), busy); }
});
element('export-button').addEventListener('click', () => {
  if (!canExport()) return;
  releaseArchive(); clearTimers(); transferQueue = Promise.resolve(); issues.length = 0;
  if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }
  busy = true; cancelling = false; jobId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  element('error-panel').hidden = true; element('result-panel').hidden = true; element('progress-panel').hidden = false;
  element('live-errors').hidden = true; element('live-error-list').replaceChildren();
  element('progress-phase').textContent = '추출 준비 중'; element('progress-detail').textContent = 'Figma 응답을 기다립니다.';
  element('current-screen').textContent = '화면 탐색 중'; element('current-type').textContent = '준비';
  element('progress-count').textContent = '완료 0 / 전체 0 화면'; element('progress-percent').textContent = '0.0%'; element('item-progress').textContent = '';
  element<HTMLProgressElement>('progress').value = 0; stats({ screens: 0, layers: 0, files: 0, warnings: 0 });
  update(); scrollToStatus(); armWatchdog();
  try { send({ type: 'export', jobId, options: options() }); } catch (error) { stop(errorMessage(error)); }
});
element('cancel').addEventListener('click', () => {
  if (!busy || cancelling) return; cancelling = true; if (session) session.stopped = true;
  update(); send({ type: 'cancel', jobId });
  const id = jobId; cancelTimer = setTimeout(() => { if (busy && id === jobId) stop('추출을 취소했습니다. 종료 응답을 받지 못해 UI 작업을 정리했습니다.'); }, 3000);
});
element('refresh').addEventListener('click', () => requestContext(true)); element('download').addEventListener('click', download);
document.querySelectorAll('input[name="scope"], #png').forEach(input => input.addEventListener('change', update));
window.addEventListener('error', event => { if (busy) stop(`UI 오류: ${event.message}`, true); });
window.addEventListener('unhandledrejection', event => { if (busy) { event.preventDefault(); stop(`UI 비동기 오류: ${errorMessage(event.reason)}`, true); } });
window.addEventListener('unload', () => { clearTimers(); if (contextTimer !== undefined) clearTimeout(contextTimer); if (downloadUrl) URL.revokeObjectURL(downloadUrl); releaseArchive(); });
update(); requestContext();
