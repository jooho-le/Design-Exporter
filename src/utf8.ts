// The Figma main sandbox has no browser TextEncoder. Encode code points directly
// rather than using fflate 0.8.2's broken surrogate-pair fallback.
export function encodeUtf8(value: string): Uint8Array {
  const output = new Uint8Array(value.length * 3);
  let position = 0;
  for (let index = 0; index < value.length; index++) {
    let code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) { code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00); index++; }
      else code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) output[position++] = code;
    else if (code < 0x800) { output[position++] = 0xc0 | (code >> 6); output[position++] = 0x80 | (code & 0x3f); }
    else if (code < 0x10000) {
      output[position++] = 0xe0 | (code >> 12); output[position++] = 0x80 | ((code >> 6) & 0x3f); output[position++] = 0x80 | (code & 0x3f);
    } else {
      output[position++] = 0xf0 | (code >> 18); output[position++] = 0x80 | ((code >> 12) & 0x3f);
      output[position++] = 0x80 | ((code >> 6) & 0x3f); output[position++] = 0x80 | (code & 0x3f);
    }
  }
  return output.slice(0, position);
}
