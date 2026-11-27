// Installed Figma typings are the source of truth; no network or REST calls.
import ts from 'typescript';
import { readFileSync, writeFileSync } from 'node:fs';

const path = 'node_modules/@figma/plugin-typings/plugin-api.d.ts';
const program = ts.createProgram([path], { target: ts.ScriptTarget.ES2020, skipLibCheck: true });
const checker = program.getTypeChecker();
const source = program.getSourceFile(path);
const excluded = new Set(['parent', 'children', 'mainComponent', 'removed', 'selection', 'selectedTextRange', 'consumers']);
const declarations = new Map();
for (const node of source.statements) {
  if (node.name) declarations.set(node.name.text, node);
}
function properties(name) {
  const declaration = declarations.get(name);
  if (!declaration) throw new Error(`Figma type missing: ${name}`);
  const type = checker.getTypeAtLocation(declaration);
  const result = new Set();
  for (const part of type.isUnion() ? type.types : [type]) {
    for (const symbol of checker.getPropertiesOfType(part)) {
      if (excluded.has(symbol.name) || symbol.getJsDocTags().some(tag => tag.name === 'deprecated')) continue;
      const valueType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
      if (valueType.getCallSignatures().length || symbol.flags & ts.SymbolFlags.Method) continue;
      result.add(symbol.name);
    }
  }
  return [...result].sort();
}
const groups = {
  NODE_PROPERTIES: 'SceneNode', PAGE_PROPERTIES: 'PageNode', STYLE_PROPERTIES: 'BaseStyle',
  VARIABLE_PROPERTIES: 'Variable', COLLECTION_PROPERTIES: 'VariableCollection', TEXT_SEGMENT_PROPERTIES: 'StyledTextSegment',
};
let output = '// Generated from @figma/plugin-typings by scripts/generate-properties.mjs.\n';
for (const [key, name] of Object.entries(groups)) {
  const keys = key === 'COLLECTION_PROPERTIES' ? [...new Set([...properties(name), ...properties('ExtendedVariableCollection')])].sort() : properties(name);
  output += `export const ${key}: readonly string[] = ${JSON.stringify(keys, null, 2)};\n\n`;
}
const destination = 'src/api-properties.ts';
let previous = '';
try { previous = readFileSync(destination, 'utf8'); } catch { /* First build. */ }
if (previous !== output) writeFileSync(destination, output);
