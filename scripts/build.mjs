import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// 在构建时展开片段，让首次响应包含完整页面。
const template = readFileSync('public/index.html', 'utf8');
const html = template.replace(/<!-- include ([\w-]+) -->/g, (_, name) =>
  readFileSync(`public/partials/${name}.html`, 'utf8').trim()
);
if (html.includes('<!-- include')) throw new Error('存在无法解析的 HTML 片段引用');

mkdirSync('dist', { recursive: true });
for (const dir of ['js', 'css']) {
  cpSync(`public/${dir}`, `dist/${dir}`, { recursive: true });
}
writeFileSync('dist/index.html', html);
