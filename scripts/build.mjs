import { build, context } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import './generate-properties.mjs';

for (const config of ['tsconfig.json', 'tsconfig.ui.json']) {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', config], { stdio: 'inherit' });
}
const common = { bundle: true, target: 'es2017', format: 'iife', legalComments: 'inline', logLevel: 'info' };
const main = { ...common, entryPoints: ['src/main.ts'], outfile: 'code.js', platform: 'neutral' };
const ui = {
  ...common, entryPoints: ['src/ui.ts'], outfile: 'dist/ui.js', platform: 'browser', write: false,
  plugins: [{ name: 'inline-ui', setup(builder) {
    builder.onEnd(async result => {
      if (result.errors.length) return;
      const template = await readFile('src/ui.html', 'utf8');
      const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
      await writeFile('ui.html', template.replace('<!-- APP_SCRIPT -->', `<script>${script}</script>`));
    });
  } }],
};
if (process.argv.includes('--watch')) {
  const contexts = await Promise.all([context(main), context(ui)]);
  await Promise.all(contexts.map(item => item.watch()));
  console.log('파일 변경을 감시합니다. code.js와 ui.html을 자동 생성합니다.');
} else {
  await build(main);
  await build(ui);
  const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
  if (manifest.id !== '1707892748781731848') throw new Error('기존 플러그인 ID가 변경되었습니다.');
  if (JSON.stringify(manifest.networkAccess.allowedDomains) !== '["none"]') throw new Error('네트워크 차단 설정을 유지해야 합니다.');
  console.log('빌드 완료: code.js, ui.html · 플러그인 ID 유지 · 외부 통신 차단');
}
