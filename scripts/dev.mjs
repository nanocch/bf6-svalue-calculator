import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import wrangler from 'wrangler/package.json' with { type: 'json' };

// Windows 下 workerd 可能无法在系统临时目录创建 Miniflare 存储。
if (process.platform === 'win32') {
  const tmp = resolve('.wrangler/tmp');
  mkdirSync(tmp, { recursive: true });
  process.env.TEMP = process.env.TMP = tmp;
}

const root = dirname(fileURLToPath(import.meta.resolve('wrangler/package.json')));
const cli = resolve(root, wrangler.bin.wrangler);
const result = spawnSync(process.execPath, [cli, 'dev', ...process.argv.slice(2)], {
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
