// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const pagesFiles = (pattern) => readdirSync(new URL('../pages/', import.meta.url))
  .filter((name) => pattern.test(name))
  .map((name) => `pages/${name}`);
const criticalCss = () => [...read('index.html').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');

// 画面に貼り付く部品（position: fixed / sticky）が、アンカー広告（スマホは画面の上・PCは下）に隠れないか。
// 余白や位置に --top-band / --bottom-band を使い、開くときに shogi.js の setModalOpen などで
// 帯の高さを入れる。よける必要がないもの（全画面の演出など）は、ルールの直前に「広告よけ不要: 理由」と書く
test('画面に貼り付く部品は広告の帯をよける', () => {
  const sources = [
    ['style.css', read('style.css')],
    ['index.html', criticalCss()],
    ...pagesFiles(/^records-.*\.css$/).map((path) => [path, read(path)]),
  ];
  const problems = [];
  for (const [label, css] of sources) {
    for (const rule of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, head, body] = rule;
      if (!/position\s*:\s*(fixed|sticky)/.test(body)) continue;
      if (/--(top|bottom)-band/.test(body) || /広告よけ不要[:：]/.test(head + body)) continue;
      const selector = head.replace(/\/\*[\s\S]*?\*\//g, '').trim().split('\n').at(-1).trim();
      problems.push(`${label}: ${selector}`);
    }
  }
  assert.deepEqual(problems, [], '広告の帯をよけていない部品があります');
});

// 画面のアイコンに絵文字を使わない（端末ごとに絵柄が変わり、サイトの見た目とそろわない）。
// アイコンは SVG で描く。シェアする文など画面のアイコンでないものや、了承済みのものは、
// その行に「絵文字可: 理由」と書く。✕☗☖☆★✓ は記号として使っているので対象外
test('画面に出す文やマークアップに絵文字のアイコンが無い', () => {
  const EMOJI = /[\u{1F000}-\u{1FAFF}☀-⛿✀-➿⭐⭕⏰-⏺⌚⌛]/u;
  const ALLOWED = new Set([...'✕☗☖☆★✓✔']);
  const files = [
    'index.html', 'shogi.js', 'online-match.js', 'shogi-tsume.js',
    ...pagesFiles(/\.(html|mjs)$/),
  ];
  const problems = [];
  for (const path of files) {
    let inBlock = false;
    read(path).split('\n').forEach((line, index) => {
      const trimmed = line.trim();
      if (inBlock) {
        if (trimmed.includes('*/') || trimmed.includes('-->')) inBlock = false;
        return;
      }
      if (/^(\/\*|<!--)/.test(trimmed) && !/\*\/|-->/.test(trimmed)) { inBlock = true; return; }
      if (/^(\/\/|\*|\/\*|<!--)/.test(trimmed) || line.includes('絵文字可:')) return;
      const code = line.replace(/(^|[^:])\/\/.*$/, '$1');
      const found = [...code].find((ch) => EMOJI.test(ch) && !ALLOWED.has(ch));
      if (found) problems.push(`${path}:${index + 1}: ${found} ${trimmed.slice(0, 80)}`);
    });
  }
  assert.deepEqual(problems, [], '絵文字のアイコンがあります');
});

function declarations(css) {
  const found = new Set();
  const walk = (code, scope) => {
    const nested = /(@[^{};]*)\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/g;
    for (const [, at, inner] of code.matchAll(nested)) {
      if (/^@(media|supports|container)/.test(at)) walk(inner, `${at} `);
    }
    for (const [, selectors, body] of code.replace(nested, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      for (const selector of selectors.split(',')) {
        for (const declaration of body.split(';').filter(Boolean)) found.add(`${scope}${selector.trim()}{${declaration}}`);
      }
    }
  };
  walk(transformSync(css, { loader: 'css', minify: true }).code, '');
  return found;
}

test('index.html の Critical CSS と style.css に同じ指定を重ねない', () => {
  const critical = declarations(criticalCss());
  const problems = [...declarations(read('style.css'))].filter((declaration) => critical.has(declaration));
  assert.deepEqual(problems, [], 'style.css 側を消してください（二重だと片方だけ直して表示がずれる）');
});

// 直接開くと広告の帯の高さが入らず、✕が広告の下に潜って閉じられない
test('モーダルの開閉は setModalOpen を通す', () => {
  const ALLOWED = new Map([
    ['promoteDialog', '画面の真ん中に出る小さな選択肢で、端の広告に届かない'],
    ['gameOverDialog', 'watchDialogBands が帯の高さを入れる'],
  ]);
  const problems = [];
  for (const path of ['shogi.js', 'online-match.js', 'shogi-tsume.js']) {
    const code = read(path)
      .replace(/function setModalOpen\([\s\S]*?\n\}/, (body) => body.replace(/[^\n]/g, ''))
      .replace(/\.id = '[^']+';\s*\w+\.hidden = true;/g, (created) => created.replace(/[^\n]/g, ''));
    code.split('\n').forEach((line, index) => {
      const found = line.match(/([\w$]*(?:modal|dialog))(?:['"]\))?[?!]?\.(?:style\.display\s*=(?!=)|hidden\s*=(?!=)|(?:remove|set|toggle)Attribute\(\s*['"]hidden)/i);
      if (found && !ALLOWED.has(found[1])) problems.push(`${path}:${index + 1}: ${line.trim().slice(0, 80)}`);
    });
  }
  assert.deepEqual(problems, [], 'shogi.js の setModalOpen() で開閉してください');
});

test('詰将棋の記録は、日付ナビで選べる日数より短く切らない', () => {
  const days = (path, name) => Number(read(path).match(new RegExp(`const ${name} = (\\d+);`))[1]);
  assert.ok(days('shogi-tsume.js', 'TSUME_PROGRESS_KEEP_DAYS') >= days('build-pages.mjs', 'TSUME_ARCHIVE_DAYS'),
    'shogi-tsume.js の TSUME_PROGRESS_KEEP_DAYS を build-pages.mjs の TSUME_ARCHIVE_DAYS 以上にしてください');
});
