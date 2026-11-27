export type Scope = 'selection' | 'page' | 'all';
export interface ExportOptions {
  scope: Scope;
  png: boolean;
  svg: boolean;
  images: boolean;
  tokens: boolean;
  components: boolean;
  css: boolean;
  scale: number;
}
export interface Issue {
  kind: string;
  message: string;
  nodeId?: string;
  nodeName?: string;
  path?: string;
}
export interface Summary {
  screens: number;
  layers: number;
  files: number;
  warnings: number;
  completedScreens?: number;
  failedScreens?: number;
}
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function safeName(value: string, maxLength = 72): string {
  const sanitized = Array.from(value.normalize('NFC'), character => {
    const code = character.codePointAt(0)!;
    return code < 32 || code === 127 || /[<>:"/\\|?*]/.test(character) ? '_' : character;
  }).join('').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  const shortened = Array.from(sanitized).slice(0, maxLength).join('').replace(/[. ]+$/g, '') || '이름 없음';
  return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(shortened) ? `_${shortened}` : shortened;
}
export function nodeFolder(node: { name: string; id: string }): string {
  return `${safeName(node.name)}__${safeName(node.id, 64)}`;
}
export function imageExtension(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'gif';
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'webp';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp') {
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    return brand === 'avif' || brand === 'avis' ? 'avif' : 'heic';
  }
  return 'bin';
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function validateOptions(value: unknown): ExportOptions {
  if (!value || typeof value !== 'object') throw new Error('추출 설정을 확인해 주세요.');
  const input = value as Record<string, unknown>;
  if (!['selection', 'page', 'all'].includes(String(input.scope))) throw new Error('올바른 추출 범위를 선택해 주세요.');
  if (![1, 2, 3, 4].includes(Number(input.scale))) throw new Error('PNG 배율은 1~4배를 선택해 주세요.');
  return {
    scope: input.scope as Scope, scale: Number(input.scale),
    png: input.png === true, svg: input.svg === true, images: input.images === true,
    tokens: input.tokens === true, components: input.components === true, css: input.css === true,
  };
}
