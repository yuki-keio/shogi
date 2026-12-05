// SPDX-License-Identifier: GPL-3.0-only
//
// 画面のモックを、ローカルで配信した本物のページに差分を差し込んで撮り、
// 画像を埋め込んだ1つの HTML にまとめる。案はボタンで切り替えられる（JavaScript なし）。
//
//   DIST_DIR=dev/claude-dist ./build.sh && python3 -m http.server 8794 --directory dev/claude-dist
//   node scripts/mock/shoot.mjs <案の定義.mjs> <出力.html> [--base=http://localhost:8794]
//
// /api/* が要る画面は --base=http://localhost:8795（npm run cf:dev:claude）を使う。
//
// 案の定義は次の形の default export:
//   export default {
//     title: '設定の見た目', lead: '…',
//     variants: [                                   // 先頭は「今」にする
//       { id: 'now', label: '今' },
//       { id: 'a', label: '案A', css: '.foo{gap:4px}', apply: (page, scene) => page.evaluate(() => { … }) },
//     ],
//     scenes: [{ id: 'open', title: '開いたところ', path: '/', prepare: (page) => page.click('#settings-icon'), target: '#settings-modal',
//                zoom: '#settings-modal .settings-modal-header' }],   // zoom を書くと、その周りを拡大した切り抜きも並べる
//     devices: …,                                   // DEVICES を差し替えたいときだけ
//   };
// css は差し込む CSS、apply はマークアップを差し替える処理。承認された案はこれをそのまま本体へ移す。
// アンカー広告は配信されないので、実測した高さの帯を同じ位置（<html> 直下の fixed）に置く。
// 画面の広告よけ（setModalOpen など）はこの帯を本物の広告と同じように測る。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 実測したアンカー広告の高さ（スマホは画面の上、PCは下）。小さめの端末で見ないと判断を誤る
export const DEVICES = [
  { id: 'sp', label: 'スマホ 375×667', width: 375, height: 667, band: { edge: 'top', height: 119 }, mobile: true },
  { id: 'small', label: '小さいスマホ 320×568', width: 320, height: 568, band: { edge: 'top', height: 100 }, mobile: true },
  { id: 'pc', label: 'PC 1366×598', width: 1366, height: 598, band: { edge: 'bottom', height: 129, width: 1005 }, mobile: false },
];

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    return import(pathToFileURL(`${root}/playwright/index.mjs`).href);
  }
}

function bandScript(band) {
  // 本物の広告と同じく <html> の直下に置く（body の子ではない）
  return `(() => {
    const add = () => {
      if (document.getElementById('mock-ad-band')) return;
      const el = document.createElement('div');
      el.id = 'mock-ad-band';
      el.textContent = '広告';
      el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);z-index:2147483647;'
        + 'display:flex;align-items:center;justify-content:center;font:12px sans-serif;color:#777;'
        + 'background:repeating-linear-gradient(135deg,#e4e4e4 0 10px,#d8d8d8 10px 20px);'
        + '${band.edge}:0;height:${band.height}px;width:${band.width ? `${band.width}px` : '100%'};';
      document.documentElement.appendChild(el);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add);
    else add();
  })();`;
}

async function shoot(spec, base) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
  const shots = {};
  try {
    for (const device of spec.devices || DEVICES) {
      for (const variant of spec.variants) {
        for (const scene of spec.scenes) {
          const context = await browser.newContext({
            viewport: { width: device.width, height: device.height },
            deviceScaleFactor: 3, // 拡大の切り抜きでも細部がつぶれないように
            isMobile: device.mobile,
            hasTouch: device.mobile,
          });
          await context.addInitScript(bandScript(device.band));
          const page = await context.newPage();
          await page.goto(base + scene.path);
          if (variant.css) await page.addStyleTag({ content: variant.css });
          if (scene.prepare) await scene.prepare(page);
          if (variant.apply) await variant.apply(page, scene);
          if (scene.target) {
            await page.locator(scene.target).first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
          }
          // 画面の広告よけは開いたあとも測り直すので、落ち着くまで待つ。通信の途中で閉じると
          // wrangler dev ごと落ちることがあるので、通信が止むのも待つ
          await page.waitForTimeout(1200);
          await page.waitForLoadState('networkidle').catch(() => {});
          const image = await page.screenshot({ type: 'jpeg', quality: 82 });
          shots[`${device.id}/${variant.id}/${scene.id}`] = image.toString('base64');
          if (scene.zoom) {
            const box = await page.locator(scene.zoom).first().boundingBox();
            if (box) {
              const pad = scene.zoomPad ?? 16;
              const x = Math.max(0, box.x - pad);
              const y = Math.max(0, box.y - pad);
              const clip = { x, y, width: Math.min(device.width - x, box.width + pad * 2), height: Math.min(device.height - y, box.height + pad * 2) };
              const zoomed = await page.screenshot({ type: 'png', clip });
              shots[`${device.id}/${variant.id}/${scene.id}/zoom`] = { data: zoomed.toString('base64'), width: clip.width };
            }
          }
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return shots;
}

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function render(spec, shots) {
  const devices = spec.devices || DEVICES;
  const radios = spec.variants.map((v, i) => `<input type="radio" name="v" id="v-${v.id}"${i === 0 ? ' checked' : ''}>`).join('');
  const tabs = spec.variants.map((v) => `<label for="v-${v.id}">${escapeHtml(v.label)}</label>`).join('');
  const toggles = spec.variants.map((v) => `#v-${v.id}:checked~.tabs label[for=v-${v.id}]{background:var(--accent);border-color:var(--accent);color:#fff}#v-${v.id}:checked~.p-${v.id}{display:block}`).join('');
  const panels = spec.variants.map((v) => `<section class="panel p-${v.id}">${spec.scenes.map((s) => `
<h2>${escapeHtml(s.title)}</h2>${s.note ? `<p class="note">${escapeHtml(s.note)}</p>` : ''}
${s.zoom ? `<div class="zoom">${devices.map((d) => {
    const z = shots[`${d.id}/${v.id}/${s.id}/zoom`];
    // 実寸の3倍で並べる（撮影も3倍なので、画面の1pxが画像の1pxに当たり、ぼやけない）
    return z ? `<figure><figcaption>${escapeHtml(d.label)}・3倍に拡大</figcaption><img src="data:image/png;base64,${z.data}" style="width:${Math.round(z.width * 3)}px" alt=""></figure>` : '';
  }).join('')}</div>` : ''}
<div class="row">${devices.map((d) => `<figure style="--w:${d.width}"><figcaption>${escapeHtml(d.label)}（${d.band.edge === 'top' ? '上' : '下'}に広告${d.band.height}px）</figcaption><img src="data:image/jpeg;base64,${shots[`${d.id}/${v.id}/${s.id}`]}" alt=""></figure>`).join('')}</div>`).join('')}</section>`).join('');
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(spec.title)}</title><style>
:root{--bg:#faf8f3;--fg:#3b2a20;--sub:#7a5c47;--line:#d4c8b6;--accent:#9d4829}
@media (prefers-color-scheme:dark){:root{--bg:#1f1a17;--fg:#f1e9e1;--sub:#c3ad9c;--line:#4a3d33;--accent:#c8643c}}
body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif;line-height:1.6}
main{max-width:1400px;margin:0 auto}h1{font-size:20px;margin:0 0 6px}.lead{color:var(--sub);font-size:14px;margin:0 0 10px}
main>input{position:absolute;opacity:0;pointer-events:none}
.tabs{display:flex;flex-wrap:wrap;gap:8px;position:sticky;top:0;background:var(--bg);padding:8px 0;z-index:1}
.tabs label{padding:8px 14px;border:1px solid var(--line);border-radius:999px;cursor:pointer;font-size:14px}
.panel{display:none}${toggles}
h2{font-size:16px;margin:22px 0 2px}.note{margin:0 0 8px;color:var(--sub);font-size:13px}
.row{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}
figure{margin:0;flex:0 1 calc(var(--w) * 1px);min-width:0;max-width:100%}
.zoom{display:flex;flex-direction:column;gap:12px;margin-bottom:14px;overflow-x:auto}.zoom figure{flex:none;max-width:none}.zoom img{max-width:none}figcaption{font-size:12px;color:var(--sub);margin-bottom:4px}
img{display:block;width:100%;height:auto;border:1px solid var(--line);border-radius:8px}
</style></head><body><main>
<h1>${escapeHtml(spec.title)}</h1>${spec.lead ? `<p class="lead">${escapeHtml(spec.lead)}</p>` : ''}
${radios}<nav class="tabs">${tabs}</nav>${panels}
</main></body></html>`;
}

const [specPath, outPath] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
if (!specPath || !outPath) {
  console.error('使い方: node scripts/mock/shoot.mjs <案の定義.mjs> <出力.html> [--base=http://localhost:8794]');
  process.exit(1);
}
const base = (process.argv.find((arg) => arg.startsWith('--base=')) || '--base=http://localhost:8794').slice(7);
const spec = (await import(pathToFileURL(resolve(specPath)).href)).default;
const shots = await shoot(spec, base);
writeFileSync(outPath, render(spec, shots));
console.log(`${outPath} に ${Object.keys(shots).length} 枚をまとめました（${Math.round(readFileSync(outPath).length / 1024)}KB）`);
