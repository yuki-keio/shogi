// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const pagesFiles = (pattern) => readdirSync(new URL('../pages/', import.meta.url))
  .filter((name) => pattern.test(name))
  .map((name) => `pages/${name}`);

// 画面に貼り付く部品（position: fixed / sticky）が、アンカー広告（スマホは画面の上・PCは下）に隠れないか。
// 余白や位置に --top-band / --bottom-band を使い、開くときに shogi.js の setModalOpen などで
// 帯の高さを入れる。よける必要がないもの（全画面の演出など）は、ルールの直前に「広告よけ不要: 理由」と書く
test('画面に貼り付く部品は広告の帯をよける', () => {
  const sources = [
    ['style.css', read('style.css')],
    ['index.html', [...read('index.html').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')],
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
