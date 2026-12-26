// SPDX-License-Identifier: GPL-3.0-only
import { initialize, getSummary, getTsumeSummary, getGames, applyBackupProfile, restoreRecords, syncBackup } from './store.ts';
import { detectLostStorage, postBackup, UID_KEY } from './backup.ts';
import { emptyCounts, gameHandicapLabel } from './model.ts';
import { WAZA_CATALOG, articlePath, statisticsPath } from './catalog.ts';
import { finalBoardSvg } from './final_board.ts';
import { writeUsedWaza } from './used.ts';
import { encodeKifuParam } from '../kifu/url.ts';
import { openFeedback } from './feedback.ts';
import type { GameCursor, GameRecord, RecordMode, Summary, TsumeSummary } from './types.ts';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const escape = (value: unknown) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const statsIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4v16h16M8 16v-4M13 16V7M18 16v-7"/></svg>';
const arrow = '<svg class="arrow" viewBox="0 0 10 16" aria-hidden="true"><path d="m2 2 6 6-6 6"/></svg>';
const page = document.body.dataset.page;
const wazaId = document.body.dataset.waza || '';
const bootAt = Date.now();
const number = (n: number) => n.toLocaleString('ja-JP');
const percentage = (count: number, total: number) => total ? (100 * count / total).toFixed(1) : null;
/** 帯の中の数字1つ（ページのHTMLに最初から書いてあるものと同じ形） */
const figure = (label: string, value: string | null, unit: string) => `<div><dt>${label}</dt><dd>${value === null ? '—' : `${value}<small>${unit}</small>`}</dd></div>`;
const hiddenRank = () => { try { return localStorage.getItem('shogi_rank_hidden') === '1'; } catch { return false; } };

// 保存データが消えていたら、サーバーの控えから戻してから記録を描く（消えていない人は何も待たない）。
// 待つのは3秒まで。間に合わなければ先に描き、戻し終わったときに描き直す
const RESTORE_WAIT_MS = 3000;
let restoreSettled = false;
const restoring = restoreLostStorage().finally(() => { restoreSettled = true; });
function waitRestore(redraw: () => void): Promise<void> {
  if (restoreSettled) return Promise.resolve();
  return Promise.race([restoring, new Promise<void>(resolve => setTimeout(resolve, RESTORE_WAIT_MS))]).then(() => {
    if (!restoreSettled) void restoring.then(redraw);
  });
}
async function restoreLostStorage(): Promise<void> {
  const lost = detectLostStorage();
  if (!lost) return;
  let profile: unknown;
  if (lost.local) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RESTORE_WAIT_MS);
    try {
      const response = await postBackup('/api/backup/restore', { uid: lost.uid, part: 'profile' }, controller.signal);
      if (!response) return;
      profile = response.profile;
      applyBackupProfile(profile);
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
  }
  await restoreRecords(lost.uid, profile).catch(() => false);
}

function event(name: string, data: Record<string, string> = {}) {
  const analytics = window as unknown as { gtag?: (...args: unknown[]) => void };
  analytics.gtag?.('event', name, data);
}
function analytics() {
  if (location.hostname !== 'shogi.yuki-lab.com') return;
  const w = window as unknown as { dataLayer: unknown[]; gtag: (...args: unknown[]) => void };
  w.dataLayer = w.dataLayer || [];
  w.gtag = w.gtag || function () { w.dataLayer.push(arguments); };
  w.gtag('js', new Date());
  w.gtag('config', 'G-KH9HBZ92L4');
  event(page === 'article' || page === 'category' ? 'waza_article_open' : 'records_open', { page: page || '', waza: wazaId });
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtag/js?id=G-KH9HBZ92L4';
  document.head.append(script);
}
// 広告は技図鑑（一覧と解説と居飛車・振り飛車）だけ。戦績は個人の記録なので出さない。
// 表示が終わってから読み込むのは対局ページと同じ（最初の表示を遅くしない）。出し方はAdSenseの自動広告の設定に任せる
function ads() {
  if (location.hostname !== 'shogi.yuki-lab.com' || !['article', 'catalog', 'category'].includes(page || '')) return;
  const script = document.createElement('script');
  script.async = true;
  script.crossOrigin = 'anonymous';
  script.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1918692579240633';
  document.head.append(script);
}
const afterLoad = () => { analytics(); ads(); };
if (document.readyState === 'complete') afterLoad();
else window.addEventListener('load', afterLoad, { once: true });

const menuButton = el<HTMLButtonElement>('menu-icon');
const menu = el('menu-panel');
function closeMenu() { menu.hidden = true; menuButton.setAttribute('aria-expanded', 'false'); }
menuButton.addEventListener('click', () => { menu.hidden = !menu.hidden; menuButton.setAttribute('aria-expanded', String(!menu.hidden)); });
document.addEventListener('click', e => { if (!menu.parentElement!.contains(e.target as Node)) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { closeMenu(); menuButton.focus(); } });
// 他のゲームは別タブで開くので、元のタブに開きっぱなしのメニューが残らないよう閉じる
menu.addEventListener('click', e => { if ((e.target as Element).closest('a[target="_blank"]')) closeMenu(); });
// 公式Xの「New」。押したら消え、2026年末で全員から消える（過ぎたら印ごと消してよい）。対局ページのメニューと同じ保存値
const xNew = el('menu-x-new');
const xSeen = () => { try { return localStorage.getItem('shogi_x_follow_seen') === '1'; } catch { return false; } };
if (xSeen() || Date.now() >= Date.parse('2027-01-01T00:00:00+09:00')) xNew.hidden = true;
el('menu-x').addEventListener('click', () => {
  xNew.hidden = true;
  try { localStorage.setItem('shogi_x_follow_seen', '1'); } catch { /* The badge is hidden for this page anyway. */ }
});
// 公式Discordの「New」。X と同じく押したら消え、2026年末で全員から消える。対局ページのメニューと同じ保存値
const discordNew = el('menu-discord-new');
const discordSeen = () => { try { return localStorage.getItem('shogi_discord_seen') === '1'; } catch { return false; } };
if (discordSeen() || Date.now() >= Date.parse('2027-01-01T00:00:00+09:00')) discordNew.hidden = true;
el('menu-discord').addEventListener('click', () => {
  discordNew.hidden = true;
  try { localStorage.setItem('shogi_discord_seen', '1'); } catch { /* The badge is hidden for this page anyway. */ }
});
// メニューの「フィードバック」と、記事の最後の「この解説の内容についてフィードバック」
document.addEventListener('click', e => {
  const trigger = (e.target as Element).closest<HTMLElement>('[data-feedback]');
  if (!trigger) return;
  const inMenu = menu.contains(trigger);
  closeMenu();
  // メニューの中のボタンは閉じると見えなくなるので、閉じたあとはメニューのボタンへ戻す
  openFeedback(inMenu ? menuButton : trigger, trigger.dataset.feedback);
});
const settings = el<HTMLDialogElement>('record-settings');
const rank = el<HTMLInputElement>('show-rank');
rank.checked = !hiddenRank();
el('settings-icon').addEventListener('click', () => { rank.checked = !hiddenRank(); settings.showModal(); });
rank.addEventListener('change', () => {
  try { localStorage.setItem('shogi_rank_hidden', rank.checked ? '0' : '1'); } catch { /* The visible setting still works for this page. */ }
  document.querySelectorAll<HTMLElement>('.opponent-rating').forEach(node => { node.hidden = !rank.checked; });
  sendRankHidden();
});
const storedUid = () => { try { return localStorage.getItem(UID_KEY); } catch { return null; } };
// shogi.js の setRankHidden と同じく、設定をサーバーに伝えて控えも更新する
function sendRankHidden() {
  const uid = storedUid();
  if (!uid) return;
  void fetch('/api/rank-profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid, hidden: !rank.checked }),
    keepalive: true,
  }).catch(() => {});
  void syncBackup(uid, () => uid).catch(() => false);
}
window.addEventListener('storage', e => {
  if (e.key === 'shogi_rank_hidden') {
    rank.checked = !hiddenRank();
    document.querySelectorAll<HTMLElement>('.opponent-rating').forEach(node => { node.hidden = !rank.checked; });
  }
});

const reasons: Record<string, string> = { checkmate: '詰み', sennichite: '千日手', perpetual_check: '連続王手の千日手', resign: '投了', disconnect: '切断', timeout: '時間切れ', no_legal_move: '指し手なし' };
const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
function dateLabel(d: Date): string {
  const now = new Date(), days = Math.round((midnight(now) - midnight(d)) / 864e5);
  const day = days === 0 ? '今日' : days === 1 ? '昨日' : `${d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '/'}${d.getMonth() + 1}/${d.getDate()}`;
  return `${day} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}
/** 対局の1行。latest は一覧のいちばん上の1局で、終局図を添えて大きく出す */
function renderGame(game: GameRecord, latest: boolean): string {
  const { mode, winner, player, moves, initialPosition } = game;
  const encoded = encodeKifuParam(moves, initialPosition);
  const handicap = gameHandicapLabel(game);
  const boardWinner = winner === 'sente' ? handicap ? '下手' : '先手' : handicap ? '上手' : '後手';
  const [result, tone] = winner === null ? ['引き<br>分け', ' split'] : mode === 'board' ? [`${boardWinner}<br>勝ち`, ' split'] : winner === player ? ['勝ち', ' win'] : ['負け', ''];
  const opponent = mode === 'board' ? '将棋盤' : mode === 'ai' ? `AI${game.aiLevel ? ' ' + game.aiLevel : ''}` : game.opponentName;
  const reason = reasons[game.reason] || '終局';
  const date = new Date(game.endedAt);
  const when = dateLabel(date);
  const time = `<time datetime="${date.toISOString()}">${when}</time>`;
  const end = `<span class="end">${moves.length}手 ${reason}</span>`;
  // 相手は段級位ではなく実力値だけを出す（段級位は降格しない最高到達点で、実力値と食い違うため。保存は今までどおり両方）
  const details = (mode === 'friend' ? '<span>友達対戦</span>' : mode === 'online' ? '<span>だれかと対戦</span>' : '')
    + (mode === 'online' && game.opponentRating != null ? `<span class="opponent-rating"${rank.checked ? '' : ' hidden'}>実力値 ${number(game.opponentRating)}</span>` : '')
    + (handicap ? `<span>${escape(handicap)}</span>` : '');
  const plainResult = result.replace('<br>', '');
  const who = `<span class="who">${escape(opponent)}</span>`;
  const body = latest
    ? `${finalBoardSvg(moves, initialPosition, player === 'gote')}<span><span class="latest-top"><b class="result${tone}">${plainResult}</b>${end}</span>${who}${details && `<span class="meta">${details}</span>`}${time}${encoded ? `<span class="go">棋譜を見る${arrow}</span>` : ''}</span>`
    : `<b class="result${tone}">${result}</b>${who}${time}<span class="meta">${details}${end}</span>${encoded ? arrow : ''}`;
  const name = latest ? 'latest' : 'game';
  const accessible = `${opponent}${mode === 'board' ? 'の' : 'との'}棋譜、${handicap ? handicap + '、' : ''}${plainResult}、${reason}、${when}`;
  return encoded ? `<li><a class="${name}" href="/?k=${encoded}&amp;m=${moves.length}" target="_blank" rel="noopener" data-kifu-mode="${mode}" aria-label="${escape(accessible)}">${body}</a></li>` : `<li><div class="${name}">${body}<span class="sr-only">棋譜を開けません</span></div></li>`;
}

async function setupRecords() {
  let mode: RecordMode | 'tsume' = 'all';
  const params = new URLSearchParams(location.search);
  const initial = params.get('tab') || params.get('mode');
  if (['ai', 'online', 'board'].includes(initial || '')) mode = initial as RecordMode;
  else if (page === 'records' && initial === 'tsume') mode = 'tsume';
  let generation = 0;
  let cursor: GameCursor | null = null;
  let moreBusy = false;
  const more = el<HTMLButtonElement>('records-more');
  const main = document.querySelector('main')!;
  const summaryBox = el('record-summary');
  const gamesPanel = el('games-panel');
  const tsumePanel = document.getElementById('tsume-panel'); // 技ごとの統計のページには無い
  function busy(value: boolean) { main.setAttribute('aria-busy', String(value)); el('records-loading').hidden = !value; }
  function fail() { el('records-error').hidden = false; }
  function showPanel(panel?: HTMLElement | null) {
    gamesPanel.hidden = panel !== gamesPanel;
    if (tsumePanel) tsumePanel.hidden = panel !== tsumePanel;
  }
  function renderSummary(summary: Summary) {
    const count = wazaId ? summary.waza[wazaId] || emptyCounts() : summary;
    summaryBox.innerHTML = (wazaId ? figure('使った対局', number(count.games), '局') + figure('使用率', percentage(count.games, summary.games), '%') : figure('対局数', number(count.games), '局'))
      + figure('勝率', percentage(count.wins, count.eligible), '%');
    if (!wazaId) {
      const used = WAZA_CATALOG.map(w => ({ ...w, count: summary.waza[w.id]?.games || 0 })).filter(w => w.count > 0).sort((a, b) => b.count - a.count).slice(0, 3);
      const emblems = el<HTMLTemplateElement>('tech-emblems').content;
      el('tech-usage').innerHTML = used.map(w => {
        const stat = statisticsPath(w.id) + (mode === 'all' ? '' : '?mode=' + mode);
        return `<li><a class="to-stats" href="${stat}">${emblems.querySelector(`[data-id=${w.id}]`)!.outerHTML}<span><b class="tech-name">${w.name}</b><span class="count">${number(w.count)}回</span></span></a><a class="link" href="${stat}" aria-label="${w.name}の統計を見る" title="統計を見る">${statsIcon}</a><a class="link" href="${articlePath(w.id)}" aria-label="${w.name}の解説を読む">解説</a></li>`;
      }).join('');
      el('usage-empty').hidden = used.length > 0;
    }
    el('records-empty').hidden = count.games !== 0;
  }
  function renderTsume(summary: TsumeSummary) {
    summaryBox.innerHTML = figure('クリア', number(summary.cleared), '問') + figure('一発正解', number(summary.firstTry), '問');
    el('tsume-records').hidden = summary.cleared === 0;
    el('tsume-empty').hidden = summary.cleared !== 0;
    const most = Math.max(...Object.values(summary.byMoves));
    el('tsume-breakdown').innerHTML = Object.entries(summary.byMoves).sort(([a], [b]) => +a - +b).map(([moves, count]) => `<div><dt>${escape(moves)}手詰</dt><dd><i style="--v:${(count / most).toFixed(3)}"></i><span>${number(count)}<small>問</small></span></dd></div>`).join('');
  }
  async function load() {
    const request = ++generation;
    moreBusy = false;
    cursor = null;
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      b.setAttribute('aria-selected', String(b.dataset.mode === mode));
      b.tabIndex = b.dataset.mode === mode ? 0 : -1;
    }
    // 記録はふつうすぐ読み終わるので、いまの表示を残したまま待つ（切り替えのたびに画面が空になるとちらつく）
    const slow = setTimeout(() => { el('records-error').hidden = true; busy(true); }, 500);
    try {
      await waitRestore(() => void load());
      await initialize(bootAt);
      if (mode === 'tsume') {
        const summary = await getTsumeSummary();
        if (request !== generation) return;
        renderTsume(summary);
        showPanel(tsumePanel);
      } else {
        const [summary, history] = await Promise.all([getSummary(mode), getGames({ mode, wazaId, limit: 4 })]);
        if (request !== generation) return;
        if (mode === 'all') rememberUsed(summary);
        renderSummary(summary);
        el('record-list').innerHTML = history.games.map((game, i) => renderGame(game, i === 0)).join('');
        cursor = history.nextCursor;
        more.hidden = !cursor;
        more.disabled = false;
        more.textContent = 'すべての棋譜';
        gamesPanel.setAttribute('aria-labelledby', 'tab-' + mode);
        showPanel(gamesPanel);
      }
      el('records-error').hidden = true;
    } catch {
      if (request !== generation) return;
      summaryBox.innerHTML = '';
      showPanel();
      fail();
    } finally {
      clearTimeout(slow);
      if (request === generation) busy(false);
    }
  }
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-mode]')];
  buttons.forEach((button, i) => {
    button.addEventListener('click', () => {
      mode = button.dataset.mode as typeof mode;
      params.delete('mode'); params.set('tab', mode);
      history.replaceState(null, '', '?' + params);
      event('records_mode_select', { mode, page: page || '' });
      void load();
    });
    button.addEventListener('keydown', e => {
      const next = e.key === 'ArrowRight' ? (i + 1) % buttons.length : e.key === 'ArrowLeft' ? (i + buttons.length - 1) % buttons.length : e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : -1;
      if (next >= 0) { e.preventDefault(); buttons[next].focus(); buttons[next].click(); }
    });
  });
  more.addEventListener('click', async () => {
    if (!cursor || moreBusy || mode === 'tsume') return;
    const request = generation;
    moreBusy = true; more.disabled = true;
    try {
      const result = await getGames({ mode, wazaId, cursor, limit: 20 });
      if (request !== generation) return;
      el('record-list').insertAdjacentHTML('beforeend', result.games.map(game => renderGame(game, false)).join(''));
      cursor = result.nextCursor;
      more.hidden = !cursor;
      more.textContent = 'もっと見る';
    } catch { if (request === generation) { more.textContent = '再読み込み'; fail(); } }
    finally { if (request === generation) { moreBusy = false; more.disabled = false; } }
  });
  el('records-retry').addEventListener('click', () => void load());
  window.addEventListener('pageshow', e => { if (e.persisted) void load(); });
  await load();
}

/** 次に開いたとき、使った回数などの欄の場所を最初から取れるように控える */
const rememberUsed = (summary: Summary) => writeUsedWaza(summary.games ? Object.keys(summary.waza).filter(id => summary.waza[id].games > 0) : null);

let usageBound = false;
/** 押されている絞り込み（すべて／使った技／未使用）で、一覧の行を出し分ける */
function filterUsage() {
  const usage = document.querySelector<HTMLButtonElement>('[data-usage][aria-pressed="true"]')?.dataset.usage || 'all';
  const items = [...document.querySelectorAll<HTMLElement>('[data-catalog-id]')];
  for (const item of items) item.hidden = usage === 'used' ? item.dataset.used !== 'true' : usage === 'unused' ? item.dataset.used === 'true' : false;
  el('collection-empty').hidden = items.some(item => !item.hidden);
  // 戦法一覧の末尾の居飛車・振り飛車は使った回数を数えないので、絞り込んでいる間は隠す
  const categories = document.getElementById('waza-categories');
  if (categories) categories.hidden = usage !== 'all';
}

async function personalContent() {
  try {
    await waitRestore(() => void personalContent());
    await initialize(bootAt);
    const summary = await getSummary();
    rememberUsed(summary);
    if (!summary.games) return;
    if (page === 'article') {
      // この技をまだ使っていない人には何も足さず、解説だけのページとして見せる
      const count = summary.waza[wazaId]?.games || 0;
      el('personal-count').innerHTML = `${number(count)}<small>回</small>`;
      el('personal-tech').hidden = !count;
      return;
    }
    // 数えるのは、このタブ（戦法・囲い・手筋のどれか）に並んでいる技だけ
    let used = 0;
    for (const item of document.querySelectorAll<HTMLElement>('[data-catalog-id]')) {
      const count = summary.waza[item.dataset.catalogId!]?.games || 0;
      if (count) used++;
      item.dataset.used = String(count > 0);
      item.classList.toggle('unused', !count);
      const times = item.querySelector<HTMLElement>('.times')!;
      times.textContent = count ? number(count) + '回使用' : '未使用';
      times.hidden = false;
    }
    el('collection-used').textContent = String(used);
    [...el('usage-cells').children].forEach((cell, i) => cell.classList.toggle('on', i < used));
    el('collection-personal').hidden = el('usage-filter').hidden = false;
    filterUsage();
    if (usageBound) return;
    usageBound = true;
    document.querySelectorAll<HTMLButtonElement>('[data-usage]').forEach(button => button.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('[data-usage]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
      filterUsage();
    }));
  } catch { /* Public explanations remain readable when browser storage is unavailable. */ }
  // 出すものは出し終えたので、場所取りをやめる（記録が消えていた人に空きを残さない）
  finally { document.documentElement.classList.remove('waza-used'); }
}

let stepped = false;
// 「使われたかどうか」だけ知りたいので、図が何枚あっても1ページにつき1回だけ数える
const countStep = () => { if (!stepped) { stepped = true; event('waza_step', { waza: wazaId }); } };

/**
 * 技の解説図の送り。HTMLには最初に見せる1枚だけが入っていて、残りの図は
 * 図の中の <script type="application/json"> から受け取る。ボタンは最初からHTMLにあるので、
 * ここでは押したときの動きを付けるだけ（後から出すと本文が下へずれる）。
 */
function wazaSteps(figure: HTMLElement) {
  const data = figure.querySelector('script[type="application/json"]');
  const steps = figure.querySelector<HTMLElement>('.steps');
  if (!data || !steps) return;
  type Figure = { n: string; c: string; h: string; p: string; t?: [number, number] };
  const { mark, main, wide, figures } = JSON.parse(data.textContent || 'null') as
    { mark: 'pieces' | 'moved'; main: number; wide: boolean; figures: Figure[] };
  if (!figures?.length) return;
  const board = figure.querySelector<HTMLElement>('.diagram-board')!;
  const move = figure.querySelector<HTMLElement>('figcaption .step-move')!;
  const captionText = figure.querySelector<HTMLElement>('figcaption span')!;
  const cells = [...board.querySelectorAll<HTMLElement>('.square')];
  const hand = steps.querySelector<HTMLElement>('.step-hand');
  const now = steps.querySelector<HTMLElement>('.step-now')!;
  const buttons = [...steps.querySelectorAll<HTMLButtonElement>('[data-go]')];
  const ranks = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  // 盤の1文字表記（対局画面と同じ）を、読み上げ用の呼び名に直す
  const reading: Record<string, string> = { 竜: '龍', 全: '成銀', 圭: '成桂', 杏: '成香', と: 'と金' };
  const promoted = '竜馬全圭杏と';
  let current = main;

  function render() {
    const shown = figures[current];
    const pieces = (shown.p ? shown.p.split('/') : []).map(token => ({
      file: +token[0], rank: +token[1], type: token.replace('*', '').slice(2), gote: token.endsWith('*'),
    }));
    for (const cell of cells) {
      const file = +cell.dataset.file!, rank = +cell.dataset.rank!;
      const p = pieces.find(p => p.file === file && p.rank === rank);
      const lit = mark === 'pieces' ? Boolean(p) : Boolean(shown.t && shown.t[0] === file && shown.t[1] === rank);
      cell.className = lit ? (mark === 'pieces' ? 'square marked' : 'square moved') : 'square';
      cell.innerHTML = p ? `<span class="piece${p.gote ? ' gote' : ''}${promoted.includes(p.type) ? ' promoted' : ''}">${escape(p.type)}</span>` : '';
    }
    // 部分図は駒が数枚なので読み上げる。40枚近い盤で全部読み上げると要点にたどり着けない
    board.setAttribute('aria-label', wide ? (shown.n ? shown.n + ' ' : '') + shown.c
      : pieces.map(p => `${p.gote ? '後手' : '先手'}の${p.file}${ranks[p.rank]}の${reading[p.type] || p.type}`).join('、'));
    move.textContent = shown.n;
    captionText.textContent = shown.c;
    if (hand) hand.textContent = shown.h;
    now.textContent = `${current + 1} / ${figures.length}`;
    for (const button of buttons) {
      const back = button.dataset.go === 'first' || button.dataset.go === 'prev';
      button.disabled = back ? current === 0 : current === figures.length - 1;
    }
  }
  for (const button of buttons) button.addEventListener('click', () => {
    const go = button.dataset.go;
    current = go === 'first' ? 0 : go === 'last' ? figures.length - 1 : go === 'prev' ? current - 1 : current + 1;
    render();
    // 押したボタンが無効になるとフォーカスが外れてしまうので、反対側のボタンへ移す
    if (button.disabled) steps.querySelector<HTMLButtonElement>(`[data-go="${go === 'first' || go === 'prev' ? 'next' : 'prev'}"]`)?.focus();
    countStep();
  });
  // 盤を押しても next と同じに進める。最後まで来たら最初の図へ戻す（押し続けて見比べられるように）
  board.addEventListener('click', () => {
    current = current === figures.length - 1 ? 0 : current + 1;
    render();
    countStep();
  });
  render();
}
document.addEventListener('click', e => {
  const a = (e.target as Element).closest('a');
  if (!a) return;
  if (a.hasAttribute('data-kifu-mode')) event('records_kifu_open', { mode: a.dataset.kifuMode!, waza: wazaId });
  else if (a.classList.contains('play-link')) event('waza_play_click', { page: page || '', waza: wazaId });
});
document.querySelectorAll<HTMLElement>('[data-waza-board]').forEach(wazaSteps);
if (page === 'records' || page === 'statistics') void setupRecords();
else if (page !== 'category') { // 居飛車・振り飛車のページには個人の記録を出す欄が無い
  void personalContent();
  window.addEventListener('pageshow', e => { if (e.persisted) void personalContent(); });
}
