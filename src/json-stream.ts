import { encodeUtf8 } from './utf8';

type YieldControl = () => Promise<void>;
interface Frame { value: object; keys: string[] | null; index: number; length: number }
function scalar(value: unknown): boolean { return value === null || typeof value !== 'object'; }
function included(value: unknown): boolean { return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol'; }

// Check before starting a ZIP entry; malformed data must never leave half a JSON
// document in an otherwise successful archive. Use depth, not recursion/size, as memory.
export async function validateJson(value: unknown, yieldControl: YieldControl): Promise<void> {
  const ancestors = new Set<object>();
  const stack: Frame[] = [];
  let next: unknown = value;
  let visit = true;
  let budget = 0;
  while (visit || stack.length) {
    if (visit) {
      if (typeof next === 'bigint') throw new Error('JSON에 BigInt 값이 있어 직렬화할 수 없습니다.');
      if (!scalar(next)) {
        const object = next as object;
        if (ancestors.has(object)) throw new Error('JSON 순환 참조를 발견했습니다.');
        ancestors.add(object);
        const keys = Array.isArray(object) ? null : Object.keys(object);
        stack.push({ value: object, keys, index: 0, length: keys?.length ?? (object as unknown[]).length });
      }
      visit = false;
    }
    const frame = stack[stack.length - 1];
    if (frame) {
      if (frame.index >= frame.length) { ancestors.delete(frame.value); stack.pop(); }
      else {
        const key = frame.keys ? frame.keys[frame.index++] : String(frame.index++);
        next = (frame.value as Record<string, unknown>)[key]; visit = included(next);
      }
    }
    if (++budget >= 256) { budget = 0; await yieldControl(); }
  }
}

function* quoted(value: string): Generator<string> {
  yield '"';
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(offset + 8192, value.length);
    // Do not split UTF-16 surrogate pairs before UTF-8 encoding.
    if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
    yield JSON.stringify(value.slice(offset, end)).slice(1, -1); offset = end;
  }
  yield '"';
}
function* tokens(value: unknown): Generator<string> {
  const stack: (Frame & { emitted: boolean })[] = [];
  let next = value;
  let visit = true;
  while (visit || stack.length) {
    if (visit) {
      if (typeof next === 'string') yield* quoted(next);
      else if (scalar(next)) yield JSON.stringify(next) ?? 'null';
      else {
        const object = next as object;
        const keys = Array.isArray(object) ? null : Object.keys(object);
        yield keys ? '{' : '[';
        stack.push({ value: object, keys, index: 0, length: keys?.length ?? (object as unknown[]).length, emitted: false });
      }
      visit = false;
    }
    const frame = stack[stack.length - 1];
    if (!frame) continue;
    if (frame.index >= frame.length) { yield frame.keys ? '}' : ']'; stack.pop(); continue; }
    const key = frame.keys ? frame.keys[frame.index++] : String(frame.index++);
    next = (frame.value as Record<string, unknown>)[key];
    if (frame.keys && !included(next)) continue;
    if (frame.emitted) yield ',';
    frame.emitted = true;
    if (frame.keys) { yield* quoted(key); yield ':'; }
    visit = true;
  }
}
export async function* jsonChunks(value: unknown, yieldControl: YieldControl): AsyncGenerator<Uint8Array> {
  let parts: string[] = [];
  let characters = 0;
  let budget = 0;
  for (const token of tokens(value)) {
    parts.push(token); characters += token.length;
    if (characters >= 32768) {
      yield encodeUtf8(parts.join('')); parts = []; characters = 0;
      await yieldControl();
    } else if (++budget % 512 === 0) await yieldControl();
  }
  if (characters) yield encodeUtf8(parts.join(''));
}
