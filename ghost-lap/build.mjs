// Builds the app into single self-contained HTML files.
//
//   dist/ghost-lap.html   page content only (title, styles, markup, script).
//                         This is the file published as a Claude artifact,
//                         which adds its own document skeleton around it.
//   dist/index.html       the same page as a complete document, for opening
//                         from disk or serving from any static host.
//
// Usage: node build.mjs [--watch]

import { build, context } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const src = (p) => join(root, 'src', p);
const dist = (p) => join(root, 'dist', p);

const FONTS =
  'https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@600;700;800;900&family=Hanken+Grotesk:wght@400;500;600;700&display=swap';

// Tab icon for the standalone page: the ghost mark, as an inline SVG.
const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#0c1020"/><path d="M5.5 20.5V10.4a6.5 6.5 0 0 1 13 0v10.1l-2.3-1.9-2.1 1.9-2.1-1.9-2.1 1.9-2.1-1.9z" fill="#ffb21f"/><circle cx="9.7" cy="10.6" r="1.3" fill="#0c1020"/><circle cx="14.3" cy="10.6" r="1.3" fill="#0c1020"/></svg>',
  );

// The same small reset the artifact host applies, so both files render alike.
const RESET = `html{color-scheme:light}:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}`;

const esbuildOptions = {
  entryPoints: [src('main.jsx')],
  bundle: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  format: 'iife',
  target: ['es2020'],
  write: false,
  charset: 'utf8',
  legalComments: 'none',
};

async function assemble(js) {
  const [css, body] = await Promise.all([readFile(src('styles.css'), 'utf8'), readFile(src('body.html'), 'utf8')]);
  const page = [
    '<title>Ghost Lap</title>',
    '<meta name="claude:viewport-fit-sides" content="cover">',
    `<link rel="stylesheet" href="${FONTS}">`,
    `<style>\n${css}\n</style>`,
    body.trim(),
    `<script>\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`,
    '',
  ].join('\n');
  const standalone = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Ghost Lap">
<meta name="theme-color" content="#0c1020" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#eef0f5" media="(prefers-color-scheme: light)">
<link rel="icon" href="${ICON}">
<style>${RESET}</style>
</head>
<body>
${page}</body>
</html>
`;
  await mkdir(dist(''), { recursive: true });
  await Promise.all([writeFile(dist('ghost-lap.html'), page), writeFile(dist('index.html'), standalone)]);
  return page.length;
}

async function once() {
  const result = await build(esbuildOptions);
  const size = await assemble(result.outputFiles[0].text);
  console.log(`built dist/ghost-lap.html and dist/index.html (${(size / 1024).toFixed(1)} KB)`);
}

if (process.argv.includes('--watch')) {
  const ctx = await context(esbuildOptions);
  let timer = null;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const result = await ctx.rebuild();
        const size = await assemble(result.outputFiles[0].text);
        console.log(`${new Date().toLocaleTimeString()} rebuilt (${(size / 1024).toFixed(1)} KB)`);
      } catch (err) {
        console.error(err.message);
      }
    }, 80);
  };
  watch(join(root, 'src'), { recursive: true }, rebuild);
  rebuild();
} else {
  await once();
}
