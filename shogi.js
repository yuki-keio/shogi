// SPDX-License-Identifier: GPL-3.0-only
// Copyright 2025~ Yuki Lab

const boardElement = document.getElementById('shogi-board');
const capturedWhiteLaneElement = document.getElementById('captured-white');
const capturedBlackLaneElement = document.getElementById('captured-black');
const capturedWhiteElement = document.getElementById('captured-white').querySelector('.pieces-container');
const capturedBlackElement = document.getElementById('captured-black').querySelector('.pieces-container');
const currentTurnElement = document.getElementById('current-turn');
const moveCountElement = document.getElementById('move-count');
const boardNoticeElement = document.getElementById('board-notice');
const boardNoticeTextElement = boardNoticeElement?.querySelector('.bn-text');
const promoteDialog = document.getElementById('promote-dialog');
const promoteYesButton = document.getElementById('promote-yes');
const promoteNoButton = document.getElementById('promote-no');
const resetButton = document.getElementById('reset-button');
const aiThinkingIndicator = document.getElementById('ai-thinking-indicator');

// ゲームモード。モードはURLのパスで表現し、1モード=1ページとして配信している
// （pages/pages.mjs と pages/legacy-redirect.mjs の定義と揃えること）。
// AI Worker を作るかどうかの判断に使うので、ここで先に確定させる。
const MODE_PATHS = {
    ai: '/',
    pvp: '/board/',
    online: '/online/',
    tsume: '/tsume/'
};

// MODE_PATHS から判定を導出するので、パスを変えるときは MODE_PATHS だけ直せばよい
function detectGameModeFromPath(pathname = window.location.pathname) {
    for (const [mode, path] of Object.entries(MODE_PATHS)) {
        if (path === '/') continue;
        const base = path.replace(/\/$/, '');
        if (pathname === base || pathname.startsWith(`${base}/`)) return mode;
    }
    return 'ai';
}

let gameMode = detectGameModeFromPath(); // 'ai' | 'pvp' | 'online'

// 共有リンク（/?k=…）で開いたときは、モードタブと難易度パネルを隠して
// 「共有された棋譜」の見出しに差し替える（設計書 §6）。
// ここで body にクラスを付けるのは、defer のスクリプトが最初の描画より前に走るため。
// bootGame まで待つと、タブが一瞬見えてから消えることがある。
(function markSharedKifuBodyClass() {
    try {
        const params = new URLSearchParams(window.location.search);
        // 棋譜を受けるのは AI対戦 と 将棋盤 だけ（通信対戦・詰将棋は棋譜バーを使わない）。
        // start=1 は「この局面から指す」で将棋盤ページへ移ってきた場合。閲覧画面にはしない
        const kifuPage = gameMode === 'ai' || gameMode === 'pvp';
        if (kifuPage && params.has('k') && params.get('start') !== '1' && document.body) {
            document.body.classList.add('kifu-shared');
        }
    } catch (error) {
        /* URL が読めないだけなら、ふつうの画面のままでよい */
    }
})();

// --- 計測（GA4） ------------------------------------------------------------
// 受け皿（dataLayer と gtag）だけをここで用意する。gtag.js 本体の読み込みは
// window.load のまま（ファーストビューを邪魔しないための措置）で、ここでやるのは
// 「配列を1つ作って関数を1つ定義する」だけなので通信も描画も発生しない。
// 受け皿が無いと、タグが読み込まれるまでの間に起きたことがどこにも溜まらず消える。
const GA_MEASUREMENT_ID = 'G-KH9HBZ92L4';

/** 共有URLのどれで来たか。パラメータの有無だけで判定するのでURLは汚さない */
function detectEntrySource() {
    try {
        const params = new URLSearchParams(window.location.search);
        if (params.has('room')) return 'invite';
        if (params.has('k')) return 'kifu';
        if (params.has('date')) return 'tsume';
    } catch (error) {
        /* URL が読めないだけなら none 扱いでよい */
    }
    return 'none';
}

window.dataLayer = window.dataLayer || [];
window.gtag = window.gtag || function () { dataLayer.push(arguments); };
gtag('js', new Date());
gtag('config', GA_MEASUREMENT_ID);
gtag('set', 'user_properties', {
    // インストールした人が実際に遊んでいるかを、ブラウザ利用者と比べるための印
    pwa: (window.matchMedia('(display-mode: standalone)').matches
        || window.navigator.standalone === true) ? 'standalone' : 'browser',
    entry: detectEntrySource(),
});

/**
 * 記録の入口はここ1つ。値は必ず決まった選択肢に丸めてから渡すこと
 * （部屋コードや生の秒数を入れるとGA4が「その他」にまとめてしまい、レポートが読めなくなる）。
 * undefined のパラメータは送らない。計測が転んでも対局は絶対に止めない。
 */
function track(name, params) {
    try {
        const clean = {};
        for (const [key, value] of Object.entries(params || {})) {
            if (value !== undefined && value !== null) clean[key] = value;
        }
        gtag('event', name, clean);
    } catch (error) {
        /* 計測の失敗は握りつぶす */
    }
}

// 不具合の記録は1ページ3件まで。広告など外部スクリプト由来の例外で溢れさせないため
const APP_ERROR_TRACK_MAX = 3;
let appErrorTracked = 0;

function trackAppError(kind, signature) {
    if (appErrorTracked >= APP_ERROR_TRACK_MAX) return;
    appErrorTracked++;
    try {
        track('app_error', {
            error_kind: kind,
            error_sig: signature,
            mode: gameMode,
            difficulty: gameMode === 'ai' ? aiDifficulty : undefined,
        });
    } catch (error) {
        /* 初期化前に呼ばれた場合など。記録できないだけで実害はない */
    }
}

// フィードバック送信時に添付する直近エラーの記録。記録するだけで挙動は一切変えない。
// 「コマが反応しない」系の報告で、裏で起きたJSエラーを特定するための仕組み。
const RECENT_ERRORS_MAX = 5;
const recentErrors = [];

function recordDiagnosticError(source, message, signature) {
    recentErrors.push({
        at: Date.now(),
        source,
        message: String(message || 'unknown error').slice(0, 300),
    });
    if (recentErrors.length > RECENT_ERRORS_MAX) recentErrors.shift();

    // エンジンが落ちたことだけは計測にも上げる。
    // 「駒が動かなくなる」報告の実在と発生条件を測るための手がかりになる
    if (source === 'ai-worker' || source === 'yaneuraou-worker') {
        trackAppError('engine_fail', signature);
    }
}

/**
 * 計測に上げてよい例外か。広告（AdSense）は毎回のように例外を投げるので、
 * そのまま数えると不具合の件数が広告のノイズで埋まり、肝心の
 * 「駒が動かなくなる」不具合が見えなくなる。自分のコード由来だけを数える。
 * 別ドメインのスクリプトは message も "Script error." になり中身が分からないので、
 * どのみち記録する値がない。
 */
function isOwnScriptError(filename) {
    if (!filename) return false;
    try {
        return new URL(filename, window.location.href).origin === window.location.origin;
    } catch (error) {
        return false;
    }
}

/**
 * 計測に載せてよい形にエラーの文言を整える。
 * 二重引用符の中身は捨てる。JSON.parse の例外は渡した文字列の断片を
 * メッセージに含めるので、表示名などが混ざる余地がある
 * （"reading 'dataset'" のような一重引用符は残す）。
 */
function normalizeErrorMessage(value) {
    return String(value)
        .replace(/^Uncaught\s+/, '')
        .replace(/"[^"]*"/g, '"…"')
        .replace(/\s+/g, ' ');
}

/**
 * 例外の正体を1つの短い文字列にまとめる。これが無いと計測では
 * 「どこかで例外が起きた」しか分からず、直しようがない。
 * ページの例外にも Worker（AIエンジン）の例外にも同じ形で使う。
 * 例: "shogi.js:2:145678 Cannot read properties of null (reading 'dataset')"
 * ・ファイル名のハッシュ（shogi.5426fa77.js）は毎デプロイ変わるので落とす
 * ・配るコードは minify 済みでほぼ1行なので、位置の手がかりは行より列(colno)
 *
 * fallbackFile は、ファイル名が取れないとき（Workerの読み込み自体が失敗した場合など）に使う名前。
 */
function buildErrorSignature(e, fallbackFile = '?') {
    let file = fallbackFile;
    if (e.filename) {
        try {
            const path = new URL(e.filename, window.location.href).pathname;
            // .js 以外＝HTMLに直接書いたスクリプト（ブラウザ拡張が差し込んだものも含む）。
            // ページURLはクエリ（共有棋譜の ?k= など）で際限なく増えるので名前は固定にする
            file = path.slice(-3) === '.js'
                ? path.split('/').pop().replace(/\.[a-f0-9]{8}\.js$/, '.js')
                : '(inline)';
        } catch (error) {
            /* URLとして読めないときは ? のままでよい */
        }
    }
    const message = normalizeErrorMessage(e.message || 'error');
    // GA4 のパラメータ値は100文字まで。長い分は切っても頭だけで判別できる
    return `${file}:${e.lineno || 0}:${e.colno || 0} ${message}`.slice(0, 90);
}

window.addEventListener('error', (e) => {
    // リソース読み込みエラーはbubbleしないので、ここに来るのはスクリプト実行エラーのみ
    const where = e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno || 0})` : '';
    recordDiagnosticError('page', `${e.message || 'error'}${where}`);
    if (isOwnScriptError(e.filename)) trackAppError('js_error', buildErrorSignature(e));
});

window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    recordDiagnosticError('promise', reason instanceof Error ? reason.message : String(reason));
    // Promise の失敗にはファイル名も行番号も付かないので、文言だけを送る。
    // String() を通すのは、そうすると型（TypeError / QuotaExceededError など）が頭に付くため。
    // 場所が取れない失敗（音・保存容量・権限まわり）でも、これで何系かは分かる
    trackAppError('promise_error', normalizeErrorMessage(reason).slice(0, 90));
});

// AI Workerの初期化
let aiWorker = null;
let yaneuraouWorker = null;
let yaneuraouReady = false;
// やねうら王が答えを返していない、いま有効な依頼の番号。止めたとき通常AIへ引き継ぐのに使う（handOffYaneuraouRequest）
let yaneuraouAwaitingId = null;

// AI思考リクエストの管理（古い思考結果を無視するため）
let aiRequestId = 0;

// AIの応手は「自分が指してから最低 MIN_AI_THINK_MS 経ってから」盤に載せる。
// 探索を先に走らせて足りない分だけ待つ形なので、待ち時間は
// 「固定待ち＋探索時間」ではなく max(MIN_AI_THINK_MS, 探索時間) になる。
// 定跡手や軽い難易度で応手が一瞬になり、駒音が自分の手と重なるのを防ぐのが狙い。
const MIN_AI_THINK_MS = 600;
let aiThinkStartedAt = 0;
let aiMoveDelayTimerId = null;

// 難易度レベルの単一定義元（value・表示名・エンジン種別・解放条件）。
// エンジンの強さ設定は ai-worker.js / yaneuraou-worker.js 側が持つ。
const DIFFICULTY_LEVELS = [
    { value: 'novice', label: '入門', engine: 'standard' },
    { value: 'easy', label: '初級', engine: 'standard' },
    { value: 'medium', label: '中級', engine: 'standard' },
    { value: 'hard', label: '上級', engine: 'standard' },
    { value: 'super', label: '超級', engine: 'standard' },
    { value: 'master', label: '達人級', engine: 'yaneuraou' },
    { value: 'great', label: '偉人級', engine: 'yaneuraou' },
    { value: 'transcendent', label: '超越級', engine: 'yaneuraou' },
    { value: 'legendary1', label: '伝説1', engine: 'yaneuraou', unlockedBy: 'transcendent' },
    { value: 'legendary2', label: '伝説2', engine: 'yaneuraou', unlockedBy: 'legendary1' },
    { value: 'legendary3', label: '伝説3', engine: 'yaneuraou', unlockedBy: 'legendary2' },
];

function getDifficultyDef(value) {
    return DIFFICULTY_LEVELS.find(l => l.value === value) || null;
}

function getDifficultyLabel(value) {
    const def = getDifficultyDef(value);
    return def ? def.label : value;
}

function isValidDifficulty(value) {
    return getDifficultyDef(value) !== null;
}

function isYaneuraouDifficulty(difficulty) {
    return getDifficultyDef(difficulty)?.engine === 'yaneuraou';
}

function getStandardAiDifficulty(difficulty) {
    return isYaneuraouDifficulty(difficulty) ? 'super' : difficulty;
}

function requestStandardAiMove(requestId, difficulty = aiDifficulty) {
    if (!aiWorker) return;

    aiWorker.postMessage({
        type: 'getBestMove',
        data: {
            board,
            capturedPieces,
            currentPlayer,
            moveCount,
            aiDifficulty: getStandardAiDifficulty(difficulty),
            aiPlayer: getAIPlayer(),
            plan: aiPlan,
            requestId
        }
    });
}

// AI思考中インジケータの表示/非表示。
// text を渡すと文言を差し替えられる（詰将棋の「玉方が応じています…」などに使う）。
// 省略時は対局用の「思考中」に戻すので、モードをまたいでも前の文言が残らない。
const AI_THINKING_DEFAULT_TEXT = '思考中';

function showAIThinkingIndicator(text) {
    if (!aiThinkingIndicator) return;
    const label = aiThinkingIndicator.querySelector('.thinking-text');
    if (label) label.textContent = text || AI_THINKING_DEFAULT_TEXT;
    aiThinkingIndicator.classList.add('visible');
}

function hideAIThinkingIndicator() {
    if (aiThinkingIndicator) {
        aiThinkingIndicator.classList.remove('visible');
    }
}

// やねうら王のWASMは 1.4MB あり、エンジンを起こすと 72MB のWASMメモリ確保と
// 評価テーブルの初期化まで走る。達人級以上を選ばない人にそれを払わせないため、
// アイドル時はダウンロードだけにして、起動は難易度が達人級以上に確定してから行う。
// 起動が間に合わなくても、指し手の依頼はワーカー側が initEngine を待ってから処理する。
let yaneuraouWarmupDone = false;
let yaneuraouInitRequested = false;

function requestYaneuraouEngineBoot() {
    if (!yaneuraouWorker || yaneuraouInitRequested) return;
    yaneuraouInitRequested = true;
    yaneuraouWorker.postMessage({ type: 'init' });
}

// 難易度が確定するたびに呼ぶ（renderDifficultyUi から一括で面倒を見る）。
// 起動直後の分は scheduleYaneuraouWarmup が判断するので、ここでは何もしない。
function ensureYaneuraouEngine() {
    if (!yaneuraouWarmupDone) return;
    if (!isYaneuraouDifficulty(aiDifficulty)) return;
    requestYaneuraouEngineBoot();
}

function scheduleYaneuraouWarmup() {
    const warmup = () => {
        // これ以降の難易度変更は ensureYaneuraouEngine が拾う
        yaneuraouWarmupDone = true;
        if (!yaneuraouWorker) return;

        // 前回の続きが達人級以上なら、指し始める前に起こしておく。
        // そうでなければダウンロードだけ済ませておく。
        if (isYaneuraouDifficulty(aiDifficulty)) {
            requestYaneuraouEngineBoot();
        } else {
            yaneuraouWorker.postMessage({ type: 'prefetch' });
        }
    };

    const schedule = () => {
        if ('requestIdleCallback' in window) {
            window.requestIdleCallback(() => {
                warmup();
            }, { timeout: 3000 });
            return;
        }

        window.setTimeout(warmup, 1500);
    };

    if (document.readyState === 'complete') {
        schedule();
        return;
    }

    window.addEventListener('load', schedule, { once: true });
}

// AIを使うのはAI対戦ページだけ。将棋盤・オンライン対戦のページでWorkerを起動すると、
// やねうら王のWASM（約1.4MB）を無駄にダウンロード・初期化してしまう。
if (window.Worker && gameMode === 'ai') {
    aiWorker = new Worker('/ai-worker.js');
    // 記録のみ。通常AIのworker例外は現状「無音の停止」になるため、
    // せめてフィードバックに乗るようにしておく（復旧処理は別課題）。
    aiWorker.onerror = function (error) {
        recordDiagnosticError(
            'ai-worker',
            error && error.message ? error.message : 'worker error',
            buildErrorSignature(error || {}, 'ai-worker.js')
        );
        // 達人級以上の「次の作戦の手」を待っていたら、作戦を使わない手番としてやねうら王に頼む
        if (pendingPlanMove) settlePlanMove(pendingPlanMove.requestId, null);
    };
    aiWorker.onmessage = function (e) {
        const { type, data } = e.data;
        if (type === 'bestMove') {
            // リクエストIDをチェックして古い思考結果を無視
            if (data.requestId !== undefined && data.requestId !== aiRequestId) {
                console.log('Ignoring outdated AI response (requestId mismatch)');
                return;
            }

            const { move, plan } = data;

            // 作戦の状態も応手と同じタイミングで反映する。
            // 先に代入すると、待っている間に「待った」されたとき作戦だけ進んでしまう。
            finishAiTurnAfterMinThinkTime(data.requestId, () => {
                aiPlan = plan ?? null;

                if (move) {
                    executeAIMove(move);
                } else {
                    // 合法手がない場合（詰み）
                    gameOver = true;
                    markLatestStateGameOver();
                    const winner = currentPlayer === SENTE ? '後手' : '先手';
                    updateHistoryButtons();
                    showGameOverDialog(winner, '詰み');
                    captureCompletedRecord();
                }
            });
        } else if (type === 'planMove') {
            settlePlanMove(data.requestId, data);
        }
    };

    // YaneuraOu WASM Worker（高レベルAI用）
    try {
        yaneuraouWorker = new Worker('/yaneuraou-worker.js');
        yaneuraouWorker.onmessage = function (e) {
            const { type, data, error, requestId } = e.data;
            if (type === 'ready') {
                yaneuraouReady = true;
                console.log('YaneuraOu WASM initialized');
            } else if (type === 'bestMove') {
                // リクエストIDをチェックして古い思考結果を無視
                if (data.requestId !== undefined && data.requestId !== aiRequestId) {
                    console.log('Ignoring outdated YaneuraOu response (requestId mismatch)');
                    return;
                }
                yaneuraouAwaitingId = null;

                const { move } = data;
                const choice = pendingPlanChoice?.requestId === data.requestId ? pendingPlanChoice : null;
                pendingPlanChoice = null;
                finishAiTurnAfterMinThinkTime(data.requestId, () => {
                    // 作戦の手を指した・見送った・使わなかった、のどれかで次の状態を選ぶ（ai-worker が用意したもの）
                    if (choice) aiPlan = data.plan === 'used' ? choice.ifUsed : data.plan === 'skipped' ? choice.ifSkipped : choice.ifNone;
                    if (move) {
                        // 🔴 盤に置く前に、いまの局面で指せる手か確かめる。指せなければ通常AIに指させる
                        // （答えの取り違えやエンジンとのルールの食い違いで、盤を壊したり手番を止めたりしない）
                        if (!isAiMovePlayable(move)) {
                            trackAppError('ai_unplayable_move', toUsiMoveString(move));
                            showAIThinkingIndicator();
                            startAiWatchdog(data.requestId);
                            requestStandardAiMove(data.requestId, aiDifficulty);
                            return;
                        }
                        executeAIMove(move);
                    } else {
                        // 合法手がない場合（詰み）
                        gameOver = true;
                        markLatestStateGameOver();
                        const winner = currentPlayer === SENTE ? '後手' : '先手';
                        updateHistoryButtons();
                        showGameOverDialog(winner, '詰み');
                        captureCompletedRecord();
                    }
                });
            } else if (type === 'error') {
                console.error('YaneuraOu error:', error);

                if (requestId === undefined) {
                    // 起動の失敗。以後は通常AIが指す
                    trackAppError('yaneuraou_init_failed', normalizeErrorMessage(error).slice(0, 90));
                    yaneuraouReady = false;
                    if (yaneuraouWorker) {
                        yaneuraouWorker.terminate();
                        yaneuraouWorker = null;
                    }
                    // 起動を待っていた依頼の失敗の知らせはこのあとに届くが、上の terminate で捨てられる
                    handOffYaneuraouRequest();
                    return;
                }

                if (requestId !== aiRequestId) {
                    console.log('Ignoring outdated YaneuraOu error (requestId mismatch)');
                    return;
                }
                yaneuraouAwaitingId = null;

                // 通常AIに引き継ぐ。インジケータは出したままにして、
                // 最低思考時間の起点（aiThinkStartedAt）も引き継ぐので待ちは自分の手からの通算になる。
                requestStandardAiMove(requestId, aiDifficulty);
            }
        };
        yaneuraouWorker.onerror = function (error) {
            recordDiagnosticError(
                'yaneuraou-worker',
                error && error.message ? error.message : 'worker error',
                buildErrorSignature(error || {}, 'yaneuraou-worker.js')
            );
            console.error('YaneuraOu Worker error:', error.message, error.filename, error.lineno);
            hideAIThinkingIndicator();
            yaneuraouReady = false;
            if (yaneuraouWorker) {
                yaneuraouWorker.terminate();
            }
            yaneuraouWorker = null; // Disable yaneuraou worker
            handOffYaneuraouRequest();
        };

        // YaneuraOuの事前初期化は初期表示を邪魔しないタイミングで行う
        scheduleYaneuraouWarmup();
    } catch (e) {
        console.error('Failed to create YaneuraOu worker:', e);
        yaneuraouWorker = null;
    }
}

// ゲーム終了ダイアログの要素
const gameOverDialog = document.getElementById('game-over-dialog');
const gameOverContent = gameOverDialog.querySelector('.game-over-content');
const gameResultTitle = document.getElementById('game-result-title');
const gameResultSub = document.getElementById('game-result-sub');
const gameResultStrip = document.getElementById('game-result-strip');
const gameResultRank = document.getElementById('game-result-rank');
const gameResultRankBadge = document.getElementById('game-result-rank-badge');
const gameResultRankName = document.getElementById('game-result-rank-name');
const gameResultRankNote = document.getElementById('game-result-rank-note');
const gameResultRankRating = document.getElementById('game-result-rank-rating');
const gameResultRankDelta = document.getElementById('game-result-rank-delta');
const ratingHelpButton = document.getElementById('rating-help-open');
const ratingHelpDialog = document.getElementById('rating-help-dialog');
const gameResultRankProgress = document.getElementById('game-result-rank-progress');
const gameResultRankFill = document.getElementById('game-result-rank-fill');
const gameResultRankTrack = gameResultRank ? gameResultRank.querySelector('.result-rank-track') : null;
const gameResultRankNext = document.getElementById('game-result-rank-next');
const gameResultScroll = document.getElementById('game-result-scroll');
const gameResultBoardPanel = document.getElementById('game-result-board-panel');
const gameResultBoardMount = document.getElementById('game-result-board-mount');
const gameResultWazaElement = document.getElementById('game-result-waza');
const gameResultWazaChipsElement = document.getElementById('game-result-waza-chips');
const gameResultRecordsElement = document.getElementById('game-result-records');
// 札の列は横スクロール。送るたびに、続きがある側の端のぼかしを付け替える
gameResultWazaChipsElement?.addEventListener('scroll', syncResultWazaFade, { passive: true });
// キーボードで端の札を選んだとき、ぼかしの下で半分隠れたままにしない（Chrome は半分見えていれば送らない）。
// 🔴 タップでは送らない。押した瞬間に列が動くと、指を離したときに隣の札が押されうる
gameResultWazaChipsElement?.addEventListener('focusin', (event) => {
    try {
        if (!event.target.matches(':focus-visible')) return;
    } catch (error) {
        return; // :focus-visible を知らない古いブラウザ
    }
    event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
const shareTwitterButton = document.getElementById('share-twitter');
const shareFacebookButton = document.getElementById('share-facebook');
const shareLineButton = document.getElementById('share-line');
const copyLinkButton = document.getElementById('copy-link');
const newGameButton = document.getElementById('new-game-button');
const closeGameOverButton = document.getElementById('close-game-over');
/** 結果ダイアログの広告よけの見張りを止める関数。閉じるときに必ず呼ぶ */
let gameOverBandStop = null;
/** 貼り付ける形にするかを、開いている間に決め直さないための印 */
let resultSplitDecided = false;
/** 結果ダイアログのあいだ「次のゲームへ」の上へ移したインストールの案内の、元の置き場所 */
let pwaBannerHome = null;

let currentResultDialogState = createEmptyResultDialogState();
let resultCopyFeedbackTimerId = null;

// AI関連の要素
// #ai-settings の表示はページ生成時の body クラスで決まるためJSからは触らない
const modeTabs = document.querySelectorAll('.mode-tab');
const difficultyTrigger = document.getElementById('difficulty-trigger');
const difficultyTriggerValue = document.getElementById('difficulty-trigger-value');
const difficultyModal = document.getElementById('difficulty-modal');
const difficultyOptionsContainer = document.getElementById('difficulty-options');
const matchSettingsSection = document.getElementById('match-settings-section');
const matchResetWarning = document.getElementById('match-reset-warning');
const matchHandicapSelect = document.getElementById('match-handicap');
const matchTimeSelect = document.getElementById('match-time');
const matchStrategySelect = document.getElementById('match-strategy');
const matchHandicapByRadios = document.querySelectorAll('input[name="match-handicap-by"]');
const friendHandicapSelect = document.getElementById('friend-handicap');
const friendHandicapByRadios = document.querySelectorAll('input[name="friend-handicap-by"]');
const friendInviteModal = document.getElementById('friend-invite-modal');

// オンライン対戦関連の要素（友達対戦カード）
const onlineSettingsElement = document.getElementById('online-settings');
const onlineStatusElement = document.getElementById('online-status');
const friendCopyInviteButton = document.getElementById('friend-copy-invite');
const friendQrButton = document.getElementById('friend-qr-button');
const friendInfoButton = document.getElementById('friend-info-button');
const friendActionsElement = document.querySelector('.friend-actions');
const friendSettingsElement = document.getElementById('friend-settings');
const friendSideRadios = document.querySelectorAll('input[name="friend-side"]');
const friendTimeTrigger = document.getElementById('friend-time-trigger');
const friendTimeTriggerValue = document.getElementById('friend-time-trigger-value');
const friendTimeModal = document.getElementById('friend-time-modal');
const friendTimeOptionButtons = friendTimeModal
    ? Array.from(friendTimeModal.querySelectorAll('.friend-time-option'))
    : [];
const friendQrModal = document.getElementById('friend-qr-modal');
const friendGuideModal = document.getElementById('friend-guide-modal');
const friendClockSente = document.getElementById('friend-clock-sente') || document.getElementById('local-clock-sente');
const friendClockGote = document.getElementById('friend-clock-gote') || document.getElementById('local-clock-gote');
const timeDangerOverlay = document.getElementById('time-danger-overlay');

// 設定関連の要素
const pieceImageCheckbox = document.getElementById('piece-image-checkbox');
const moveHintCheckbox = document.getElementById('move-hint-checkbox');
const wazaFxSelect = document.getElementById('waza-fx-select');
const botFallbackCheckbox = document.getElementById('bot-fallback-checkbox');
const showRankCheckbox = document.getElementById('show-rank-checkbox');
const soundMoveCheckbox = document.getElementById('sound-move-checkbox');
const soundJoinCheckbox = document.getElementById('sound-join-checkbox');
const byoyomiSelect = document.getElementById('byoyomi-select');
const moveHintElement = document.getElementById('move-hint');
const boardStageElement = document.getElementById('board-stage');
const wazaFxElement = document.getElementById('waza-fx');
const wazaFudaSlotElement = document.getElementById('waza-fuda-slot');
const aiPlayerSideRadios = document.querySelectorAll('input[name="player-side"]');
const resetUndoElement = document.getElementById('reset-undo');
const resetUndoApplyButton = document.getElementById('reset-undo-apply');
const resetUndoCloseButton = document.getElementById('reset-undo-close');
const settingsIconButton = document.getElementById('settings-icon');
const settingsModal = document.getElementById('settings-modal');
const settingsModalCloseButton = document.getElementById('settings-modal-close');
const settingsModalBackdrop = settingsModal.querySelector('.settings-modal-backdrop');
const resignButton = document.getElementById('resign-button');

// メニュー・フィードバック関連の要素
const menuIconButton = document.getElementById('menu-icon');
const menuPanel = document.getElementById('menu-panel');
const menuFeedbackItem = document.getElementById('menu-feedback');
const feedbackModal = document.getElementById('feedback-modal');
const feedbackModalBackdrop = document.getElementById('feedback-modal-backdrop');
const feedbackModalCloseButton = document.getElementById('feedback-modal-close');
const feedbackForm = document.getElementById('feedback-form');
const feedbackTextarea = document.getElementById('feedback-message');
const feedbackCharCount = document.getElementById('feedback-char-count');
const feedbackErrorElement = document.getElementById('feedback-error');
const feedbackHoneypot = document.getElementById('feedback-website');
const feedbackSubmitButton = document.getElementById('feedback-submit');
const feedbackThanks = document.getElementById('feedback-thanks');
const feedbackThanksCloseButton = document.getElementById('feedback-thanks-close');


// AI対戦でAIが持つ作戦（戦法）の状態。{ id, rests, misses, off }（中身は ai-worker.js が決める）。
// 作戦なしの対局（駒落ち・指し継ぎ・達人級以上のおまかせ）は null
let aiPlan = null;

const SENTE = 'sente'; // 先手
const GOTE = 'gote'; // 後手

// 対局者バー（オンライン対戦のみ）。盤の上下に「相手：〜」と自分の名前を出す。
// SENTE / GOTE をキーにするので、この2定数より後ろで宣言する
const playerBarElements = {
    [SENTE]: document.getElementById('player-bar-sente'),
    [GOTE]: document.getElementById('player-bar-gote'),
};
const playerBarNameElements = {
    [SENTE]: document.getElementById('player-name-sente'),
    [GOTE]: document.getElementById('player-name-gote'),
};
const playerBarAlertElements = {
    [SENTE]: document.getElementById('player-alert-sente'),
    [GOTE]: document.getElementById('player-alert-gote'),
};
// 相手の名前の横の「︙」（ブロックの入口）。押したあとの処理は online-match.js
const playerBarMenuElements = {
    [SENTE]: document.getElementById('player-menu-sente'),
    [GOTE]: document.getElementById('player-menu-gote'),
};

// 玉位置キャッシュ（探索高速化用）
// board を直接置き換える箇所では recomputeKingPosCache() を呼ぶこと。
let kingPosCache = {
    [SENTE]: null,
    [GOTE]: null
};

function recomputeKingPosCache() {
    kingPosCache[SENTE] = null;
    kingPosCache[GOTE] = null;
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = board[y][x];
            if (piece && piece.type === KING) {
                kingPosCache[piece.owner] = { x, y };
            }
        }
    }
}

function getKingPosCached(player, currentBoard = board) {
    if (currentBoard === board) {
        const cached = kingPosCache[player];
        if (cached) return cached;
        const pos = findKing(player, currentBoard);
        kingPosCache[player] = pos;
        return pos;
    }
    return findKing(player, currentBoard);
}

let aiDifficulty = 'medium'; // 'novice', 'easy', 'medium', 'hard', 'super', 'master', 'great', 'transcendent', 'legendary1', 'legendary2', 'legendary3'
let aiPlayerSide = SENTE; // AI対戦でプレイヤーが担当する手番
let currentInitialPosition = { handicap: 'none', handicapSide: GOTE, firstPlayer: SENTE };
let localMatchPrefs = {
    ai: { handicap: 'none', dropSide: 'opponent', time: 'none', side: SENTE, strategy: 'auto' },
    pvp: { handicap: 'none', dropSide: 'opponent', time: 'none', side: SENTE, strategy: 'auto' },
};
// 設定を開いている間だけ持つ。draft は欄で選んでいる条件、base は開いたときの対局の条件
let matchSettingsDraft = null;
let matchSettingsBase = null;
// 終局後に次の対局のために読み直している最中か。消した対局をページを離れる途中で保存し直さないための印
let leavingForNextGame = false;
let localClock = null;
let friendInvitePreview = null;
const MATCH_SETTINGS_KEY = 'shogi_match_settings';
const FRIEND_HANDICAP_KEY = 'shogi_friend_handicap';
const FRIEND_HANDICAP_BY_KEY = 'shogi_friend_handicap_by';

// 駒の表示モード
let pieceDisplayMode = 'text'; // 'text' or 'image'

// --- オンライン対戦 (online) ---
// Backend: Cloudflare Workers + Durable Objects (same origin, /api/*).
// Sync: WebSocket push (with HTTP polling as an automatic fallback).
const ONLINE_MODE = 'online';
const TSUME_MODE = 'tsume';

// --- 詰将棋との接点 ---
// 詰将棋のロジックは別ファイル（shogi-tsume.js）で、/tsume/ でしか読み込まない。
// 読み込まれていないページでも壊れないよう、このファイルからの呼び出しは必ずここを通す。
// 中身は shogi-tsume.js が末尾で Object.assign して埋める。
const tsumeBridge = {
    /** 詰将棋モードの起動 */
    start: null,
    /** 攻方が指したあとの判定と玉方の応手 */
    afterMove: null,
    /** 「待った」などで局面を戻したあとの状態合わせ */
    syncFromHistory: null,
    /** 「待った」「進む」で飛ぶ先の履歴インデックス */
    historyTargetIndex: null,
    /** 玉方の応手待ちなど、盤の操作を受け付けない状態か */
    isBusy: () => false,
};

// --- だれかと対戦（マッチング）との接点 ---
// ロジックは online-match.js（/online/ でしか読み込まない）。tsumeBridge と同じ流儀で、
// 読み込まれていないページでも壊れないよう、呼び出しは必ずオプショナル（?.）にする。
const matchmakingBridge = {
    /** ロビーUIの初期化（/online/ の bootGame から呼ぶ） */
    start: null,
    /** オンライン対戦の終局時。マッチング対戦なら「もう一度」への差し替えなどを行う */
    onGameOver: null,
    /** 終局ダイアログの「次のゲームへ」を横取りして再キューする（trueなら処理済み） */
    handleNewGame: null,
    /** ローカル対局（COM戦・チュートリアル）や詰めチャレンジの指し手を横取りする（trueなら処理済み） */
    interceptMove: null,
    /** ローカル対局の投了を横取りする（trueなら処理済み） */
    interceptResign: null,
    /** 相手を探している最中か（待機中はロビー扱いにしない） */
    isSeeking: () => false,
    /** 待機中の詰めチャレンジが盤を使っているか */
    claimsBoard: null,
    /** 詰めチャレンジ中に盤入力を受け付けるか */
    boardInputAllowed: null,
    /** 計測用。いまの通信対戦の種類 'random' | 'invite' | 'bot' */
    matchKind: null,
    /** 計測用。相手が見つかるまでの待ち時間の段階（だれかと対戦のみ） */
    waitBucket: null,
    /** 計測用。部屋を離れたことを知らせる（次の対局に前の対局の素性を持ち越さないため） */
    onLeaveRoom: null,
    /** 段級位の表示/非表示が切り替わった。ロビーのカードを出し直す */
    onRankHiddenChange: null,
    /** ロビーの実表示と、別ページへの移動中であることを伝える */
    onLobbyVisibilityChange: null,
    onNavigationChange: null,
    /** 対局記録用。新しい手が盤に乗ったときと対局が始まったときに、画面離れの数を数え直させる */
    onPly: null,
    /** 対局記録用。自分の手番中に別の画面へ切り替えた回数と時間 { away, awayMs } */
    awayStats: null,
    /** いまの相手をブロックできるか。'blockable' | 'blocked' | null（人の相手でない・符号が届いていない） */
    opponentBlockState: null,
    hasOpponentMenu: null,
};

const ONLINE_API_BASE = '/api';
// 遅延ロードするQRライブラリ（build.shがハッシュ付きファイル名へ書き換える）
const QR_LIB_SRC = '/qrcode.js';
const FRIEND_SIDE_KEY = 'shogi_friend_side';
const FRIEND_TC_KEY = 'shogi_friend_tc';
// 表示名（表示名ダイアログで選択・online-match.js が保存する）。
// マッチング対戦でも友達対戦でも同じ名前を使う。相手に出してよいかはサーバーが決める
const PLAYER_NAME_KEY = 'shogi_player_name';
// 段級位・実力値を出さない設定（設定 or ロビーのカードの×）。'1' = 非表示。
// 🔴 同じキーを index.html 先頭のインラインscriptが読んで <html class="rank-hidden"> を付けている。
//    ロビーのカードは HTML に直書きしてあるので、JSが動くより前に消さないとCTAが跳ねる（設計書 §6）
const RANK_HIDDEN_KEY = 'shogi_rank_hidden';
// 生存確認。黙って死んだ接続では相手の手が届かないので、1手30秒より十分早く気づいて張り直す（設計書 §14）
const ONLINE_WS_PING_INTERVAL_MS = 5000;   // answered by the server without waking the room
const ONLINE_WS_PONG_TIMEOUT_MS = 12000;   // silence longer than this -> reconnect
const ONLINE_WS_MAX_BACKOFF_MS = 15000;
const ONLINE_WS_FAILS_BEFORE_POLLING = 2;
const ONLINE_POLL_INTERVAL_MS = 3000;
// 接続待ちの見切り。開きも閉じもしないまま止まると、そのあいだ相手の参加も手も届かない
// （学校の時間帯は通信の失敗が多い。止まる形が実際にあるかは未確認）。過ぎたら問い合わせを並行して始める
const ONLINE_WS_CONNECT_TIMEOUT_MS = 5000;
// 通信対戦で最後につまずいたこと。別のページ（将棋盤など）から送られたフィードバックにも添える
const ONLINE_ISSUE_KEY = 'shogi_online_issue';
const ONLINE_ISSUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// 指した手の返事をこれだけ待って来なければ、予備の経路（HTTP）で送り直す。普段の返事は0.05秒前後
const ONLINE_MOVE_ACK_TIMEOUT_MS = 2000;
// 指した手の返事がこれより遅れたら、自分の対局者バーに「送信中…」を出す
const ONLINE_MOVE_SENDING_HINT_MS = 1000;

const onlineState = {
    roomCode: null,
    match: null,
    userId: null,
    side: null, // 'sente' | 'gote'
    token: null, // signed playerToken from the server
    appliedRevision: -1,
    ws: null,
    wsReady: false,
    wsFailures: 0,
    wsBackoffMs: 1000,
    wsReconnectTimer: null,
    wsPingTimer: null,
    wsLastPongAt: 0,
    wsReqCounter: 0,
    pendingWsRequests: new Map(),
    pollTimer: null,
    dcTicker: null,
    // Incremented whenever we leave a room (or otherwise invalidate online async work).
    // Used to ignore stale poll/WS/API results that can arrive after a room switch.
    roomEpoch: 0,
    // 対局成立を数えたか（同じ部屋の state は何度も届くので二重計上を防ぐ）
    matchFoundTracked: false,
    submitting: false,
    // 指した手1つぶんの返事待ち（onlineSubmitMove）。返事より先に別の経路で決着したら settlePendingMoveBy が外す
    pendingMove: null,
    // 指した手の返事が遅れて「送信中…」を出しているあいだ true（setMoveSending）
    moveSending: false,
    lastUsiLen: 0,
    // サーバーが確定した指し手（USI）。通信対戦は手元の usiMoveHistory が育たないので、
    // 対局後の共有URLはこれを使う。先読み表示（optimistic）では触らない
    usiMoves: [],
    lastGameOverRevisionShown: null,
    matchStartShown: false,
    disconnectInfo: { side: null, deadline: null },
    // Optimistic UI: snapshot of board state before an optimistic move, for rollback if server rejects.
    optimisticSnapshot: null,
    // 友達対戦: 時計とロビー設定
    serverSkewMs: 0,      // Date.parse(match.server_now) - 受信時のDate.now()
    clockTicker: null,    // 持ち時間表示の更新タイマー（~250ms）
    settingsBusy: false,  // /settings POST の直列化＋コントロール無効化
    joining: false,       // 招待URLからの参加処理中
};

let _onlineStatusDotsTimer = null;

function isOnlineMode() {
    return gameMode === ONLINE_MODE;
}

/**
 * 詰将棋の盤か（マッチング待ちのあいだ詰めチャレンジを出しているときも含む）。
 * 毎手が王手になるので、王手の知らせ・盤の印・対局としての終局はここでは出さない。
 */
function isTsumeBoard() {
    return gameMode === TSUME_MODE || Boolean(matchmakingBridge.claimsBoard?.());
}

// 両席が埋まっていれば対局開始済み（作成者が後手席の場合があるため、
// gote_joined 単独では開始判定にならない）
function isMatchStarted(match) {
    return Boolean(match?.sente_joined && match?.gote_joined);
}

function _clearOnlineStatusDots() {
    if (_onlineStatusDotsTimer) {
        clearInterval(_onlineStatusDotsTimer);
        _onlineStatusDotsTimer = null;
    }
}

function setOnlineStatus(text) {
    if (!onlineStatusElement) return;
    _clearOnlineStatusDots();
    if (text === '接続中…') {
        let dotCount = 1;
        onlineStatusElement.textContent = '接続中.';
        _onlineStatusDotsTimer = setInterval(() => {
            dotCount = (dotCount % 3) + 1;
            onlineStatusElement.textContent = '接続中' + '.'.repeat(dotCount);
        }, 800);
    } else {
        onlineStatusElement.textContent = text || '';
    }
}

function getInviteUrl(roomCode) {
    const url = new URL(MODE_PATHS[ONLINE_MODE], window.location.href);
    url.searchParams.set('room', roomCode);
    return url.toString();
}

// ---- 友達対戦: 手番/持ち時間の設定コントロール ----

function getFriendSidePref() {
    for (const r of friendSideRadios) {
        if (r.checked) return r.value;
    }
    return 'sente';
}

function gameInitialPosition() {
    const initial = isOnlineMode() && !isLocalOnlineMatch()
        ? onlineState.match?.initial_position : currentInitialPosition;
    return kifuCoreAvailable() ? KifuCore.normalizeInitialPosition(initial)
        : { handicap: 'none', handicapSide: GOTE, firstPlayer: SENTE };
}

/**
 * 先手・後手の呼び名。駒落ちでは将棋の決まりどおり、駒を減らした後手を「上手」、先手を「下手」と呼ぶ。
 * 本人に向けて「下手」と呼ぶと気分を下げるので、自分が指している対局では personalSideName を優先する
 */
function sideName(player) {
    const handicapped = gameInitialPosition().handicap !== 'none';
    if (player === SENTE) return handicapped ? '下手' : '先手';
    return handicapped ? '上手' : '後手';
}

/**
 * 自分の受け持つ側が決まっている対局での呼び名（「あなた」「AI」「相手」）。
 * 1台を2人で使う将棋盤モード・他人の棋譜を眺めているとき・通信対戦の席が決まる前は null
 */
function personalSideName(player) {
    if (isViewingSharedKifu) return null;
    if (isOnlineMode()) {
        if (onlineState.side !== SENTE && onlineState.side !== GOTE) return null;
        return player === onlineState.side ? 'あなた' : '相手';
    }
    if (gameMode === 'ai') return player === aiPlayerSide ? 'あなた' : 'AI';
    return null;
}

/** 盤の両側の札と王手の知らせの呼び名。平手は先手・後手のまま、駒落ちは自分が指していれば上手・下手を使わない */
function boardSideName(player) {
    return (gameInitialPosition().handicap !== 'none' && personalSideName(player)) || sideName(player);
}

/** 本人が受け持つ側を伝える呼び名。平手は先手・後手、駒落ちは設定の「駒を減らす側」に合わせる */
function ownSideName(player) {
    const initial = gameInitialPosition();
    if (initial.handicap === 'none') return sideName(player);
    return player === initial.handicapSide ? '減らす側' : '減らさない側';
}

/** 勝った側の文字列（'先手'・'後手'）を画面に出すときの呼び名。引き分けなどはそのまま */
function winnerSideName(winner) {
    return winner === '先手' ? sideName(SENTE) : winner === '後手' ? sideName(GOTE) : winner;
}

function normalizedMatchPref(value) {
    return {
        handicap: KifuCore.HANDICAPS.some(h => h.id === value?.handicap) ? value.handicap : 'none',
        dropSide: value?.dropSide === 'self' ? 'self' : 'opponent',
        time: isValidFriendTcValue(value?.time) ? value.time : 'none',
        side: value?.side === GOTE ? GOTE : SENTE,
        // AIの戦法の好み。おまかせは 'auto'
        strategy: AI_STRATEGY_IDS.includes(value?.strategy) ? value.strategy : 'auto',
    };
}

// AIの戦法（ai-worker.js の STRATEGIES と同じ id。名前は技図鑑のもので、設定の選択肢は index.html に書いてある）
const AI_STRATEGY_IDS = ['bogin', 'migi_shiken_bisha', 'shiken_bisha', 'sanken_bisha', 'naka_bisha', 'mukai_bisha'];
// おまかせの袋。全部を1回ずつ出し切るまで同じ戦法を出さない。
// 記録の控え（src/records/backup.ts）には載せない（消えても袋を作り直すだけ）
const AI_STRATEGY_BAG_KEY = 'shogi_ai_strategy_bag';

/** おまかせの戦法を袋から1つ引く（だれかと対戦のCOMも使う） */
function drawAiStrategy() {
    let bag = [];
    try {
        bag = JSON.parse(localStorage.getItem(AI_STRATEGY_BAG_KEY) || '[]').filter(id => AI_STRATEGY_IDS.includes(id));
    } catch (_) { /* 作り直す */ }
    if (!bag.length) {
        bag = AI_STRATEGY_IDS.slice();
        for (let i = bag.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [bag[i], bag[j]] = [bag[j], bag[i]];
        }
    }
    const id = bag.pop();
    try { localStorage.setItem(AI_STRATEGY_BAG_KEY, JSON.stringify(bag)); } catch (_) { /* ignore */ }
    return id;
}

/** 新しく始めるAI対戦の作戦の状態。駒落ちと、達人級以上のおまかせは作戦なし（やねうら王は誘導しない） */
function newAiPlan() {
    if (currentInitialPosition.handicap !== 'none') return null;
    const chosen = AI_STRATEGY_IDS.includes(localMatchPrefs.ai.strategy) ? localMatchPrefs.ai.strategy : null;
    if (!chosen && isYaneuraouDifficulty(aiDifficulty)) return null;
    return { id: chosen || drawAiStrategy(), rests: {}, misses: 0, off: false };
}

function loadLocalMatchPrefs() {
    if (!kifuCoreAvailable()) return;
    try {
        const saved = JSON.parse(localStorage.getItem(MATCH_SETTINGS_KEY) || '{}');
        for (const mode of ['ai', 'pvp']) localMatchPrefs[mode] = normalizedMatchPref(saved?.[mode]);
    } catch (_) { /* defaults */ }
}

function saveLocalMatchPrefs() {
    try { localStorage.setItem(MATCH_SETTINGS_KEY, JSON.stringify(localMatchPrefs)); } catch (_) { /* ignore */ }
}

/** 駒落ちは駒を減らす側（上手）が後手。AI対戦でどちらが減らすかは、あなたの手番（aiPlayerSide）で決まる */
function localInitialPosition() {
    return KifuCore.normalizeInitialPosition({ handicap: localMatchPrefs[gameMode]?.handicap });
}

/** AI対戦であなたが受け持つ手番。平手は選んだ手番、駒落ちは減らす側から決まる（あなたが減らすなら後手） */
function aiSideForConditions(conditions) {
    if (conditions.handicap === 'none') return conditions.side;
    return conditions.dropSide === 'self' ? GOTE : SENTE;
}

function fillHandicapSelect(select) {
    if (!select || !kifuCoreAvailable()) return;
    select.replaceChildren(...KifuCore.HANDICAPS.map(h => {
        const option = document.createElement('option');
        option.value = h.id;
        option.textContent = h.id === 'none' ? 'なし（平手）' : h.label;
        return option;
    }));
}

function renderHandicapDetail(element, handicap, lead) {
    if (!element || !kifuCoreAvailable()) return;
    const def = KifuCore.HANDICAPS.find(h => h.id === handicap);
    element.hidden = !def || def.id === 'none';
    if (element.hidden) { element.replaceChildren(); return; }
    const removed = document.createElement('div');
    removed.className = 'handicap-removed';
    const label = document.createElement('span');
    label.className = 'handicap-removed-label';
    label.textContent = '外す駒';
    const pieces = document.createElement('div');
    pieces.className = 'handicap-pieces';
    for (const piece of def.removed) {
        const span = document.createElement('span');
        span.className = 'handicap-piece';
        span.textContent = pieceNames[piece.type];
        pieces.appendChild(span);
    }
    removed.append(label, pieces);
    const help = document.createElement('p');
    help.textContent = `${lead}\n外した駒は持ち駒には入りません。`;
    element.replaceChildren(removed, help);
}

function renderMatchSettings() {
    const draft = matchSettingsDraft;
    if (!draft) return;
    const ai = gameMode === 'ai';
    const dropped = draft.handicap !== 'none';
    matchHandicapSelect.value = draft.handicap;
    matchTimeSelect.value = draft.time;
    // 将棋盤は手番も減らす側も選ばない（平手は下側が先手、駒落ちは上側が上手）。どちらを受け持つかは座る位置で決める
    const handicapSideRow = document.getElementById('match-handicap-side-row');
    document.getElementById('match-plain-side-row').hidden = !ai || dropped;
    handicapSideRow.hidden = !ai || !dropped;
    // 駒落ちでは作戦を使わない（飛車や角が無いと成り立たない戦法がある）
    document.getElementById('match-strategy-row').hidden = !ai || dropped;
    matchStrategySelect.value = draft.strategy;
    document.getElementById('match-strategy-note').hidden = draft.strategy === 'auto';
    aiPlayerSideRadios.forEach(r => { r.checked = r.value === draft.side; });
    matchHandicapByRadios.forEach(r => { r.checked = r.value === draft.dropSide; });
    // 外す駒の説明は、AI対戦では減らす側の下、将棋盤では（減らす側の行が無いので）駒落ちの下に出す
    const detail = document.getElementById('match-handicap-detail');
    (ai ? handicapSideRow : matchHandicapSelect.parentElement).appendChild(detail);
    renderHandicapDetail(detail, draft.handicap,
        ai ? `${draft.dropSide === 'self' ? 'あなた' : 'AI'}が最初に指します。` : '上側（上手）の駒を外し、上手から指します。');
    document.getElementById('match-time-label').textContent = ai ? 'あなたの時間' : '時間制限';
    const note = document.getElementById('match-time-note');
    note.hidden = draft.time === 'none';
    note.textContent = ai ? '時間制限はあなたにだけ適用します。\n時計は、あなたが1手指してから動きます。\nAIの思考中は止まります。'
        : (draft.time.startsWith('total:') ? '各自の持ち時間を使い切ると時間切れ負けです。'
            : '1手ごとに時間が戻ります。\n時間を超えると時間切れ負けです。') + '\n時計は、それぞれ1手指してから動きます。';
    if (matchResetWarning) matchResetWarning.hidden = !hasLocalGameInProgress() || sameMatchConditions(draft, matchSettingsBase);
}

/** 1手以上指していて、まだ終わっていない対局か。終局後に ＜ で戻って見ている間も終わった扱い（reloadForNextGame と同じ） */
function hasLocalGameInProgress() {
    return kifuTotalPlies() > 0 && !gameOver && !moveHistory[moveHistory.length - 1]?.gameOver;
}

/**
 * いま盤にある対局の条件を、設定の「対局」の欄と同じ形で返す。好み（localMatchPrefs）ではなく盤から作るので、
 * 共有棋譜から指し継いだ駒落ちの対局なら、その駒落ちが出る。欄に出ていない値（平手での駒を減らす側、
 * 駒落ちでの手番）は好みを引き継ぐ。将棋盤では手番も減らす側も欄に無いので好みのまま
 */
function currentMatchConditions() {
    const pref = localMatchPrefs[gameMode];
    const initial = KifuCore.normalizeInitialPosition(currentInitialPosition);
    const dropped = initial.handicap !== 'none';
    const ai = gameMode === 'ai';
    return normalizedMatchPref({
        handicap: initial.handicap,
        dropSide: ai && dropped ? (initial.handicapSide === aiPlayerSide ? 'self' : 'opponent') : pref.dropSide,
        time: localClock?.value || 'none',
        side: ai && !dropped ? aiPlayerSide : pref.side,
        // 欄に出すのは好み（おまかせ／指定した戦法）。おまかせで引いた戦法は出さない（手の内を明かさない）
        strategy: pref.strategy,
    });
}

/** 欄で選べる項目だけを見比べる（AI対戦の平手では手番、駒落ちでは減らす側。将棋盤は駒落ちと時間だけ） */
function sameMatchConditions(a, b) {
    if (!a || !b) return true;
    if (a.handicap !== b.handicap || a.time !== b.time) return false;
    if (gameMode !== 'ai') return true;
    return a.handicap === 'none' ? a.side === b.side && a.strategy === b.strategy : a.dropSide === b.dropSide;
}

/** 設定を開いたときに「対局」の欄を用意する。棋譜を見ている間と、AI対戦・将棋盤以外のページでは出さない */
function prepareMatchSettings() {
    const editable = Boolean(matchSettingsSection && localMatchPrefs[gameMode] && !isViewingSharedKifu && kifuCoreAvailable());
    if (matchSettingsSection) matchSettingsSection.hidden = !editable;
    // 前に開いたときの注意を持ち越さない（欄を出さないときは注意も出さない）
    if (matchResetWarning) matchResetWarning.hidden = true;
    matchSettingsBase = editable ? currentMatchConditions() : null;
    matchSettingsDraft = editable ? { ...matchSettingsBase } : null;
    if (!editable) return;
    fillHandicapSelect(matchHandicapSelect);
    matchTimeSelect.replaceChildren(...Object.entries(FRIEND_TC_OPTIONS).map(([value, label]) => {
        const option = document.createElement('option'); option.value = value; option.textContent = label; return option;
    }));
    // 開いている間は時計を止める（秒読みを消しに来た人が、設定の中で時間切れにならないように）
    pauseLocalClock();
    renderMatchSettings();
}

/**
 * 設定を閉じるときに「対局」の欄を反映する。条件が変わっていれば、その条件で始め直す（対局中なら「元に戻す」を出す）。
 * 戻り値は始め直したか（始め直さなかったときは呼び出し側で時計を動かし直す）
 */
function commitMatchSettings() {
    const draft = matchSettingsDraft;
    const base = matchSettingsBase;
    matchSettingsDraft = null;
    matchSettingsBase = null;
    if (!draft || sameMatchConditions(draft, base)) return false;
    // 控えるのは条件を差し替える前。戻すときに前の対局と条件へ帰れるようにする
    const snapshot = captureResetUndo('settings');
    localMatchPrefs[gameMode] = normalizedMatchPref(draft);
    if (gameMode === 'ai') {
        const side = aiSideForConditions(draft);
        // 数えるのは平手で手番を選び直したときだけ（駒落ちの手番は減らす側から決まる）
        if (draft.handicap === 'none' && aiPlayerSide !== side) track('setting_change', { setting: 'side', result: side });
        aiPlayerSide = side;
        saveAiPlayerSidePreference();
    }
    saveLocalMatchPrefs();
    if (reloadForNextGame()) return true;
    hideGameOverDialog();
    restartWithUndo(snapshot, 'new_game');
    return true;
}

function getFriendHandicap() { return friendHandicapSelect?.value || 'none'; }
function getFriendHandicapBy() {
    return Array.from(friendHandicapByRadios).find(r => r.checked)?.value === 'guest' ? 'guest' : 'host';
}
function renderFriendHandicapUi() {
    if (!friendHandicapSelect) return;
    const dropped = getFriendHandicap() !== 'none';
    document.getElementById('friend-plain-side-row').hidden = dropped;
    document.getElementById('friend-handicap-side-row').hidden = !dropped;
    renderHandicapDetail(document.getElementById('friend-handicap-detail'), getFriendHandicap(),
        `${getFriendHandicapBy() === 'host' ? 'あなた' : '友達'}が最初に指します。`);
}

function setFriendSidePref(value) {
    let matched = false;
    friendSideRadios.forEach(r => {
        const hit = r.value === value;
        r.checked = hit;
        if (hit) matched = true;
    });
    if (!matched) {
        friendSideRadios.forEach(r => { r.checked = r.value === 'sente'; });
    }
}

// ---- 持ち時間セレクター（押すと選択モーダルが開く） ----
// 値は旧<select>と同じ 'none' | 'total:600' | 'per_move:30' ... 形式
// （localStorageの保存値と後方互換）。ラベルはトリガーの現在値表示に使う。
// 値の一覧はサーバーのTC_ALLOWED（match_room.ts）と同一。

const FRIEND_TC_OPTIONS = {
    'none': '時間制限なし',
    'total:180': '切れ負け 3分',
    'total:300': '切れ負け 5分',
    'total:600': '切れ負け 10分',
    'per_move:10': '1手10秒',
    'per_move:30': '1手30秒',
    'per_move:60': '1手1分',
};

let friendTcValue = 'none';

function isValidFriendTcValue(value) {
    return Object.prototype.hasOwnProperty.call(FRIEND_TC_OPTIONS, value);
}

// トリガーの現在値ラベルとモーダル内の選択ハイライトを反映
function renderFriendTcUi() {
    if (friendTimeTriggerValue) {
        friendTimeTriggerValue.textContent = FRIEND_TC_OPTIONS[friendTcValue] || FRIEND_TC_OPTIONS.none;
    }
    friendTimeOptionButtons.forEach(btn => {
        const selected = btn.dataset.tcValue === friendTcValue;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
}

function getFriendTcValue() {
    return friendTcValue;
}

function setFriendTcValue(value) {
    if (!isValidFriendTcValue(value)) return;
    friendTcValue = value;
    renderFriendTcUi();
}

// セレクターの値 'none' | 'total:600' | 'per_move:30' ... をAPI形式へ
function getFriendTcPref() {
    const v = getFriendTcValue();
    if (v === 'none') return { type: 'none', seconds: 0 };
    const [type, s] = v.split(':');
    const seconds = Number(s) || 0;
    if ((type !== 'total' && type !== 'per_move') || seconds <= 0) {
        return { type: 'none', seconds: 0 };
    }
    return { type, seconds };
}

function saveFriendPrefs() {
    try {
        localStorage.setItem(FRIEND_SIDE_KEY, getFriendSidePref());
        localStorage.setItem(FRIEND_TC_KEY, getFriendTcValue());
        localStorage.setItem(FRIEND_HANDICAP_KEY, getFriendHandicap());
        localStorage.setItem(FRIEND_HANDICAP_BY_KEY, getFriendHandicapBy());
    } catch (_) { /* ignore */ }
}

function loadFriendPrefs() {
    fillHandicapSelect(friendHandicapSelect);
    try {
        const side = localStorage.getItem(FRIEND_SIDE_KEY);
        if (side === 'sente' || side === 'gote' || side === 'random') {
            setFriendSidePref(side);
        }
        const tc = localStorage.getItem(FRIEND_TC_KEY);
        if (tc && isValidFriendTcValue(tc)) {
            friendTcValue = tc;
        }
        const handicap = localStorage.getItem(FRIEND_HANDICAP_KEY);
        if (friendHandicapSelect && KifuCore.HANDICAPS.some(h => h.id === handicap)) friendHandicapSelect.value = handicap;
        const by = localStorage.getItem(FRIEND_HANDICAP_BY_KEY);
        friendHandicapByRadios.forEach(r => { r.checked = r.value === (by === 'guest' ? 'guest' : 'host'); });
    } catch (_) { /* ignore */ }
    renderFriendTcUi();
    renderFriendHandicapUi();
}

function setFriendControlsDisabled(disabled) {
    friendSideRadios.forEach(r => { r.disabled = disabled; });
    friendHandicapByRadios.forEach(r => { r.disabled = disabled; });
    if (friendHandicapSelect) friendHandicapSelect.disabled = disabled;
    if (friendTimeTrigger) friendTimeTrigger.disabled = disabled;
    friendTimeOptionButtons.forEach(btn => { btn.disabled = disabled; });
}

/** 持ち時間を選択肢と同じ文字列（'none' / 'total:300' など）に直す */
function onlineTimeControlValue(match) {
    if (!match || !match.tc_type || match.tc_type === 'none') return 'none';
    return `${match.tc_type}:${match.tc_seconds}`;
}

// 部屋がある間はサーバー保存値が正（リロード復元・多タブ同期）
function syncFriendControlsFromMatch() {
    const match = onlineState.match;
    if (!match || isMatchStarted(match) || onlineState.settingsBusy) return;
    if (match.side_pref === 'sente' || match.side_pref === 'gote' || match.side_pref === 'random') {
        setFriendSidePref(match.side_pref);
    }
    const tcValue = onlineTimeControlValue(match);
    if (isValidFriendTcValue(tcValue)) {
        setFriendTcValue(tcValue);
    }
    if (friendHandicapSelect) friendHandicapSelect.value = match.handicap || 'none';
    if (match.handicap_by) friendHandicapByRadios.forEach(r => { r.checked = r.value === match.handicap_by; });
    renderFriendHandicapUi();
}

// ---- 友達対戦: 対局時計の表示（サーバー権威、ここは表示のみ） ----

function formatClockMs(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// 残り時間の警告しきい値（ミリ秒）。allowanceMs は 1手ごとの秒数、または総持ち時間。
// 黄: 半分か60秒の短い方。切れ負け10分で「残り5分からずっと黄色」になるのを防ぐ。
// 赤: 6秒か30%の短い方。1手10秒のような短い設定で赤が長引かないようにする。
function clockWarnThresholdMs(allowanceMs) {
    return Math.min(allowanceMs / 2, 60000);
}

function clockDangerThresholdMs(allowanceMs) {
    return Math.min(6000, allowanceMs * 0.3);
}

// 危険域の画面エフェクト。自分の手番で自分の持ち時間が尽きかけているときだけ点ける
function setTimeDangerEffect(on, remainMs) {
    if (!timeDangerOverlay) return;
    timeDangerOverlay.classList.toggle('is-on', Boolean(on));
    // 残り3秒からは明滅を速めて切迫感を上げる
    timeDangerOverlay.style.setProperty(
        '--time-danger-pulse',
        on && remainMs <= 3000 ? '0.6s' : '1s'
    );
}

function stopClockTicker() {
    if (onlineState.clockTicker) {
        clearInterval(onlineState.clockTicker);
        onlineState.clockTicker = null;
    }
}

function startClockTicker() {
    if (!onlineState.clockTicker) {
        onlineState.clockTicker = setInterval(updateClockUi, 250);
    }
}

function updateClockUi() {
    if (!friendClockSente || !friendClockGote) return;
    const online = isOnlineMode();
    const match = online ? onlineState.match : localClockMatch();
    const timed = match && match.tc_type && match.tc_type !== 'none'
        && (online ? isMatchStarted(match) : !isViewingSharedKifu);
    friendClockSente.hidden = !timed || (!online && gameMode === 'ai' && aiPlayerSide !== SENTE);
    friendClockGote.hidden = !timed || (!online && gameMode === 'ai' && aiPlayerSide !== GOTE);
    if (!timed) {
        setTimeDangerEffect(false, 0);
        stopByoyomiVoice();
        stopClockTicker();
        return;
    }

    const allowanceMs = (match.tc_seconds || 0) * 1000;
    const deadlineMs = match.turn_deadline ? Date.parse(match.turn_deadline) : NaN;
    const pending = online && Boolean(onlineState.optimisticSnapshot);
    const turn = online ? onlineClockTurn() : currentPlayer;

    // 手番側の残り時間はdeadline基準（server_nowでスキュー補正）。
    // 開始バッファ中に名目値を超えて見えないよう上限でクランプする。
    let activeRemainMs = 0;
    if (!match.game_over && Number.isFinite(deadlineMs)) {
        activeRemainMs = deadlineMs - (Date.now() + (online ? onlineState.serverSkewMs : 0));
        const cap = match.tc_type === 'total'
            ? ((turn === SENTE ? match.sente_time_ms : match.gote_time_ms) ?? allowanceMs)
            : allowanceMs;
        activeRemainMs = Math.min(activeRemainMs, cap);
    }
    if (!online && !match.game_over && Number.isFinite(deadlineMs) && activeRemainMs <= 0) {
        finishLocalTimeout(turn);
        return;
    }

    const warnMs = clockWarnThresholdMs(allowanceMs);
    const dangerMs = clockDangerThresholdMs(allowanceMs);
    let myDangerRemainMs = null;

    const renderSide = (el, side) => {
        const isTurn = !match.game_over && side === turn && (online || Number.isFinite(deadlineMs));
        let ms;
        if (match.tc_type === 'total') {
            const bank = (side === SENTE ? match.sente_time_ms : match.gote_time_ms) ?? 0;
            ms = isTurn ? activeRemainMs : bank;
        } else {
            const bank = online ? allowanceMs : ((side === SENTE ? match.sente_time_ms : match.gote_time_ms) ?? allowanceMs);
            ms = isTurn ? activeRemainMs : bank;
        }
        el.textContent = formatClockMs(ms);
        el.classList.toggle('active', isTurn);
        // 警告は手番側だけ。待っている側は減らないので出す意味がない
        const danger = isTurn && ms <= dangerMs;
        el.classList.toggle('danger', danger);
        el.classList.toggle('warn', isTurn && !danger && ms <= warnMs);
        if (danger && side === (online ? onlineState.side : gameMode === 'ai' ? aiPlayerSide : turn)) myDangerRemainMs = ms;
    };
    renderSide(friendClockSente, SENTE);
    renderSide(friendClockGote, GOTE);

    // 相手の残りが少なくても画面は光らせない（自分が急かされていると誤解させないため）。
    // 指し終えて確定を待っているあいだも同じ。もう打つ手が無いので、画面の明滅と秒読みは止めたままにする
    setTimeDangerEffect(!pending && myDangerRemainMs !== null, myDangerRemainMs ?? 0);
    updateByoyomiVoice(match, pending ? null : turn, activeRemainMs);

    // 0:00表示のままサーバーの終局通知（WS/ポーリング）を待つ。自滅はしない。
    if (!match.game_over) {
        startClockTicker();
    } else {
        stopClockTicker();
    }
}

function localClockMatch() {
    if (!localClock || (gameMode !== 'ai' && gameMode !== 'pvp')) return null;
    const [type, seconds] = localClock.value.split(':');
    return {
        tc_type: type, tc_seconds: Number(seconds), game_over: gameOver,
        sente_time_ms: localClock.remaining[SENTE], gote_time_ms: localClock.remaining[GOTE],
        turn_deadline: localClock.startedAt
            ? new Date(localClock.startedAt + localClock.remaining[localClock.turn]).toISOString() : null,
    };
}

function settleLocalClock(now = Date.now()) {
    if (!localClock?.startedAt) return;
    const side = localClock.turn;
    localClock.remaining[side] = Math.max(0, localClock.remaining[side] - Math.max(0, now - localClock.startedAt));
    localClock.startedAt = 0;
}

function pauseLocalClock() {
    settleLocalClock();
    if (localClock) saveToLocalStorage();
    updateClockUi();
}

function resumeLocalClock() {
    if (!localClock || gameOver || isViewingSharedKifu || currentHistoryIndex !== moveHistory.length - 1
        || settingsModal?.style.display === 'flex' || document.visibilityState === 'hidden') return;
    localClock.turn = currentPlayer;
    // その側が最初の1手を指すまでは動かさない。対局を始めた直後や開き直した直後に、
    // 何もしないうちから時間が減って負けになるのを防ぐ（最初の1手は時間を数えない）
    if (!localClock.moved?.[currentPlayer]) return;
    if (gameMode === 'pvp' || currentPlayer === aiPlayerSide) {
        if (!localClock.startedAt) {
            localClock.startedAt = Date.now();
            saveToLocalStorage();
        }
    }
}

function resetLocalClock() {
    const value = localMatchPrefs[gameMode]?.time || 'none';
    if (value === 'none' || isViewingSharedKifu) { localClock = null; return; }
    const ms = Number(value.split(':')[1]) * 1000;
    localClock = { value, remaining: { [SENTE]: ms, [GOTE]: ms }, turn: currentPlayer, startedAt: 0,
        moved: { [SENTE]: false, [GOTE]: false } };
}

function advanceLocalClock() {
    if (!localClock) return;
    delete localClock.expiredSide;
    const mover = localClock.turn;
    settleLocalClock();
    if (localClock.value.startsWith('per_move:')) localClock.remaining[mover] = Number(localClock.value.split(':')[1]) * 1000;
    // 指した側は、次の手番から時計が動く
    localClock.moved = { ...localClock.moved, [mover]: true };
    localClock.turn = currentPlayer;
    // 履歴に新しい手が入った後、updateInfo から次の側の時計を再開する。
}

function savedLocalClock() {
    if (!localClock) return undefined;
    return { ...localClock, remaining: { ...localClock.remaining },
        history: moveHistory.map(s => s.clockBanks || null) };
}

function restoreLocalClock(saved) {
    localClock = null;
    if (!saved || !isValidFriendTcValue(saved.value) || saved.value === 'none'
        || (gameMode !== 'ai' && gameMode !== 'pvp') || isViewingSharedKifu) return;
    const cap = Number(saved.value.split(':')[1]) * 1000;
    const validBanks = banks => Array.isArray(banks) && banks.length === 2
        && banks.every(ms => Number.isFinite(ms) && ms >= 0 && ms <= cap);
    const banks = [saved.remaining?.[SENTE], saved.remaining?.[GOTE]];
    if (!validBanks(banks)) return;
    // 閉じていた間の時間は引かない。開き直したら、それぞれ次の1手を指すまで止めておく
    // （開いただけで時間が減り、何もしないうちに負けにならないように）
    localClock = { value: saved.value, remaining: { [SENTE]: banks[0], [GOTE]: banks[1] }, turn: currentPlayer,
        startedAt: 0, moved: { [SENTE]: false, [GOTE]: false } };
    if (Array.isArray(saved.history)) moveHistory.forEach((s, i) => { if (validBanks(saved.history[i])) s.clockBanks = saved.history[i].slice(); });
    if (saved.expiredSide === SENTE || saved.expiredSide === GOTE) {
        localClock.expiredSide = saved.expiredSide;
        localClock.startedAt = 0;
        moveHistory[moveHistory.length - 1].gameOver = true;
        gameOver = currentHistoryIndex === moveHistory.length - 1;
    }
    resumeLocalClock();
}

/** 別のタブ・アプリに切り替えている間は、ローカル対局の時計を止める（戻ったら続きから） */
function syncLocalClockVisibility() {
    if (!localClock) return;
    if (document.visibilityState === 'hidden') {
        // 🔴 止めて保存するのは動いているときだけ。ページを離れるときにも hidden が来るので、
        // 終局後に「次のゲームへ」で消して読み直す途中で保存すると、終わった対局が保存し直されて抜け出せなくなる
        if (localClock.startedAt) pauseLocalClock();
        return;
    }
    resumeLocalClock();
    updateClockUi();
}
document.addEventListener('visibilitychange', syncLocalClockVisibility);

function checkLocalTimeout() {
    if (!localClock?.startedAt || gameOver) return false;
    if (Date.now() - localClock.startedAt < localClock.remaining[localClock.turn]) return false;
    finishLocalTimeout(localClock.turn);
    return true;
}

function finishLocalTimeout(side) {
    if (!localClock || gameOver) return;
    settleLocalClock();
    localClock.remaining[side] = 0;
    localClock.expiredSide = side;
    gameOver = true;
    aiRequestId++;
    clearAiMoveDelayTimer();
    clearAiWatchdog();
    hideAIThinkingIndicator();
    hidePromoteDialog();
    clearSelection();
    markLatestStateGameOver();
    showGameOverDialog(side === SENTE ? '後手' : '先手', '時間切れ');
    captureCompletedRecord();
    renderBoard();
    updateHistoryButtons();
    updateClockUi();
}

// 保存済みの表示名。自動生成の「〇〇の〇〇」と、自分で決めた半角英数字の名前の両方が入る。
// どちらとして通すかを決めるのはサーバー（src/worker/index.ts の normalizeDisplayName）なので、
// ここは制御文字と長さだけ整える。未入力は null
function getStoredPlayerName() {
    try {
        const raw = localStorage.getItem(PLAYER_NAME_KEY) || '';
        return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 10) || null;
    } catch (_) {
        return null;
    }
}

// 相手側の表示名。無ければ null（従来の「相手」表記のまま）。
// 出してよい名前かはサーバーが対局に入るときに決めていて、出さない名前はここへ null で届く
function getMatchDisplayName(match, side) {
    if (!match || !side) return null;
    const raw = side === SENTE ? match.sente_name : match.gote_name;
    if (typeof raw !== 'string') return null;
    return raw.trim().slice(0, 10) || null;
}

function getOpponentDisplayName(match, mySide) {
    if (!mySide) return null;
    // ブロックした相手は、その対局の残りも名前を出さない（結果画面は「相手の勝利！」になる。戦績には元の名前が残る）
    if (isOpponentBlockedNow()) return null;
    return getMatchDisplayName(match, mySide === SENTE ? GOTE : SENTE);
}

function isOpponentBlockedNow() {
    return matchmakingBridge.opponentBlockState?.() === 'blocked';
}

// 名前を入れていない相手の呼び方。COM には使わない
const ANON_OPPONENT_LABEL = '匿名プレイヤー';

// 敬称を付けない予約名。ローカル対局（COMフォールバック・チュートリアル）の相手名がこれにあたる
function isReservedOpponentName(name) {
    return name === 'COM';
}

/** 対局者バーの相手側の表記。「相手：yuki」「相手：COM」「相手：匿名プレイヤー」 */
function getOpponentBarLabel(match, mySide) {
    if (isOpponentBlockedNow()) return '相手：ブロック中';
    return `相手：${getOpponentDisplayName(match, mySide) || ANON_OPPONENT_LABEL}`;
}

/** 対局者バーの自分側の表記。名前を入れていれば名前、未入力なら「あなた」。
 *  localStorage ではなく match の記録を見るのは、**相手に見えているのと同じ名前**を出すため。
 *  部屋を作ったあとで名前を入れた場合、サーバーは古い値のままなので localStorage とズレる */
function getMyBarLabel(match, mySide) {
    return getMatchDisplayName(match, mySide) || 'あなた';
}

/** 文中で相手を指すときの呼び方。「yuki さん」「COM」、名前未入力なら「相手」。
 *  未入力のとき ANON_OPPONENT_LABEL を使わないのは、「匿名プレイヤーの勝利！」だと硬いため。
 *  名前として置く対局者バー（getOpponentBarLabel）とは使い分ける */
function getOpponentSubject(match, mySide) {
    const name = getOpponentDisplayName(match, mySide);
    return name ? withHonorific(name) : '相手';
}

/** 名前に「さん」を付ける。**敬称を付ける処理はここだけ**（online-match.js からも呼ぶ）。
 *  予約名（COM）には付けない。半角スペースを挟むのは英数字の名前だけ（"yuki さん"）で、
 *  自動生成の日本語名に挟むと「もっちもちのプリン さん」と打ち間違いのように見える */
function withHonorific(name) {
    if (isReservedOpponentName(name)) return name;
    return /^[A-Za-z0-9_\-.]+$/.test(name) ? `${name} さん` : `${name}さん`;
}

// --- 段級位バッジ（だれかと対戦） ---------------------------------------
// サーバー（src/worker/rating.ts の RANKS）と同じ並び。**添字が唯一の受け渡し**なので、
// 片方だけ増やしたり並べ替えたりしないこと。サーバーは段級位の添字だけを配り、
// ラベルと色はここで付ける（毎回の通信に文字列を載せないため）。
const ONLINE_RANK_LABELS = [
    '9級', '8級', '7級', '6級', '5級', '4級', '3級', '2級', '1級',
    '初段', '二段', '三段', '四段', '五段', '六段', '七段', '八段', '九段'
];
// 3ランクごとに1つ上がる階級（白木・青銅・銀・金・紫檀・朱漆）。文字を読まなくても強さが伝わるようにするための色分け。
// 色は index.html の .rank-tier-0〜5
function onlineRankTier(rank) {
    return Math.min(5, Math.floor(rank / 3));
}

function isValidOnlineRank(rank) {
    return Number.isInteger(rank) && rank >= 0 && rank < ONLINE_RANK_LABELS.length;
}

function onlineRankLabel(rank) {
    return isValidOnlineRank(rank) ? ONLINE_RANK_LABELS[rank] : null;
}

/** 段級位・実力値を出さない設定。非表示のあいだは自分にも相手にも出さない（点数の計算だけ続く） */
function isRankHidden() {
    try {
        return localStorage.getItem(RANK_HIDDEN_KEY) === '1';
    } catch (_) {
        return false;
    }
}

/**
 * 表示/非表示を切り替える。設定チェックボックスとロビーのカードまで面倒を見るので、
 * 設定からもロビーの×からもここだけを呼ぶ。
 */
function setRankHidden(hidden) {
    try {
        localStorage.setItem(RANK_HIDDEN_KEY, hidden ? '1' : '0');
    } catch (_) { /* 容量不足など。表示の切り替えだけは続ける */ }
    document.documentElement.classList.toggle('rank-hidden', hidden);
    if (showRankCheckbox) showRankCheckbox.checked = !hidden;
    matchmakingBridge.onRankHiddenChange?.(hidden);
    sendRankProfile();
    // 控えに古い設定が残っていると、保存データが消えて戻したときに表示へ戻ってしまう
    requestBackupSync();
}

/** ランキングに出す名前と表示設定をサーバーに伝える。届かなくても、次に相手を探したときにそろう */
function sendRankProfile() {
    const uid = storedOnlineUid();
    if (!uid) return;
    fetch(ONLINE_API_BASE + '/rank-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid, hidden: isRankHidden(), name: getStoredPlayerName() }),
        keepalive: true,
    }).catch(() => {});
}

/**
 * 段級位バッジを組み立てる。style は 'koma'（ロビー・結果画面。将棋の駒の五角形）。
 * マッチング成立の1行は、相手の段級位ではなく実力値を文で出す（online-match.js の showFoundUi）。
 * 🔴 対局中の対局者バーには出さない（指している最中に格付けを見せないため）。
 * 🔴 非表示設定のときはここで止める。サーバーも相手の段級位を送ってこないが、
 *    自分の段級位はクライアントが控えを持っているので、出口を1か所に絞っておく。
 */
function createRankBadge(rank, style) {
    if (isRankHidden()) return null;
    const label = onlineRankLabel(rank);
    if (label === null) return null;
    const el = document.createElement('span');
    el.className = `rank-badge rank-badge--${style} rank-tier-${onlineRankTier(rank)}`;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', label);
    if (style === 'koma') {
        // 駒は2文字を縦に置く（本物の駒と同じ書き方）。9級〜九段は必ず2文字
        const face = document.createElement('span');
        face.className = 'rank-badge-face';
        for (const ch of label) {
            const line = document.createElement('i');
            line.textContent = ch;
            face.appendChild(line);
        }
        el.appendChild(face);
    } else {
        el.textContent = label;
    }
    return el;
}

/** 要素の中身をバッジ1つに差し替える。段級位が無いときは空にする */
function renderRankBadgeInto(host, rank, style) {
    if (!host) return;
    const badge = createRankBadge(rank, style);
    host.textContent = '';
    if (badge) host.appendChild(badge);
    host.hidden = badge === null;
}

// --- 詰将棋局面のセットアップ（/tsume/ と /online/ の待機中詰めチャレンジで共用） ---
// もとは shogi-tsume.js にあったが、待機中の詰めチャレンジでも使うためここへ移した。
// 詰将棋ページ固有の後始末（tsumeSession の更新）は shogi-tsume.js 側のラッパーが行う。

/** SFEN から盤面と持ち駒を組み立てる。詰将棋の局面設定にだけ使う簡易版。 */
function parseTsumeSfen(sfen) {
    const TYPE_BY_LETTER = {
        P: PAWN, L: LANCE, N: KNIGHT, S: SILVER, G: GOLD, B: BISHOP, R: ROOK, K: KING
    };
    const [boardPart, turnPart, handPart] = String(sfen).trim().split(/\s+/);
    const nextBoard = Array(9).fill(null).map(() => Array(9).fill(null));

    boardPart.split('/').forEach((row, y) => {
        let x = 0;
        for (let i = 0; i < row.length; i++) {
            const ch = row[i];
            if (ch >= '1' && ch <= '9') {
                x += Number(ch);
                continue;
            }
            let promoted = false;
            let letter = ch;
            if (ch === '+') {
                promoted = true;
                letter = row[++i];
            }
            const owner = letter === letter.toUpperCase() ? SENTE : GOTE;
            const base = TYPE_BY_LETTER[letter.toUpperCase()];
            if (base && x < 9) {
                nextBoard[y][x] = { type: promoted ? `+${base}` : base, owner };
            }
            x++;
        }
    });

    const nextCaptured = { [SENTE]: initCaptured(), [GOTE]: initCaptured() };
    if (handPart && handPart !== '-') {
        let count = 0;
        for (const ch of handPart) {
            if (ch >= '0' && ch <= '9') {
                count = count * 10 + Number(ch);
                continue;
            }
            const owner = ch === ch.toUpperCase() ? SENTE : GOTE;
            const base = TYPE_BY_LETTER[ch.toUpperCase()];
            if (base) nextCaptured[owner][base] += count || 1;
            count = 0;
        }
    }

    return {
        board: nextBoard,
        capturedPieces: nextCaptured,
        turn: turnPart === 'w' ? GOTE : SENTE
    };
}

/**
 * 現在の局面をSFEN文字列にする。フィードバックの診断情報に添えて、
 * 報告時の盤面をそのまま再現できるようにするために使う（parseTsumeSfen の逆）。
 */
function boardToSfen(
    currentBoard = board,
    captured = capturedPieces,
    player = currentPlayer,
    moveNumber = moveCount + 1
) {
    const LETTER_BY_TYPE = {
        [PAWN]: 'P', [LANCE]: 'L', [KNIGHT]: 'N', [SILVER]: 'S',
        [GOLD]: 'G', [BISHOP]: 'B', [ROOK]: 'R', [KING]: 'K'
    };
    const letterOf = (type) => {
        const promoted = type.startsWith('+');
        const letter = LETTER_BY_TYPE[promoted ? type.slice(1) : type];
        if (!letter) return null;
        return promoted ? `+${letter}` : letter;
    };

    const rows = [];
    for (let y = 0; y < 9; y++) {
        let row = '';
        let empty = 0;
        for (let x = 0; x < 9; x++) {
            const piece = currentBoard[y]?.[x];
            const letter = piece ? letterOf(piece.type) : null;
            if (!letter) {
                empty++;
                continue;
            }
            if (empty > 0) {
                row += empty;
                empty = 0;
            }
            row += piece.owner === GOTE ? letter.toLowerCase() : letter;
        }
        if (empty > 0) row += empty;
        rows.push(row);
    }

    // 持ち駒は先手→後手、それぞれ飛角金銀桂香歩の順（SFENの慣例）
    const HAND_ORDER = [ROOK, BISHOP, GOLD, SILVER, KNIGHT, LANCE, PAWN];
    let hand = '';
    for (const owner of [SENTE, GOTE]) {
        for (const type of HAND_ORDER) {
            const count = captured?.[owner]?.[type] || 0;
            if (count <= 0) continue;
            if (count > 1) hand += count;
            hand += owner === GOTE ? LETTER_BY_TYPE[type].toLowerCase() : LETTER_BY_TYPE[type];
        }
    }

    return `${rows.join('/')} ${player === GOTE ? 'w' : 'b'} ${hand || '-'} ${moveNumber}`;
}

/** 詰将棋の局面を盤に載せる。initializeBoard から初期配置だけ差し替えた形。 */
function setupTsumePosition(problem) {
    aiRequestId++;
    clearAiMoveDelayTimer();
    hideAIThinkingIndicator();
    applyBoardOrientation();

    const parsed = parseTsumeSfen(problem.sfen);
    board = parsed.board;
    capturedPieces = parsed.capturedPieces;
    currentPlayer = parsed.turn;
    moveCount = 0;
    selectedPiece = null;
    validMoves = [];
    isCheck = false;
    checkmate = false;
    gameOver = false;
    lastMove = null;
    hidePromoteDialog();
    hideGameOverDialog();
    moveHistory = [];
    usiMoveHistory = [];
    currentHistoryIndex = -1;
    positionHistory = [];
    checkHistory = [];

    recomputeKingPosCache();
    saveCurrentState();

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();
}

/** USI 文字列を内部の指し手に戻す。作意手順の再生用。 */
function usiMoveToMove(usiMove) {
    const TYPE_BY_LETTER = {
        P: PAWN, L: LANCE, N: KNIGHT, S: SILVER, G: GOLD, B: BISHOP, R: ROOK
    };
    const drop = /^([PLNSGBR])\*([1-9])([a-i])$/.exec(usiMove);
    if (drop) {
        return {
            type: 'drop',
            pieceType: TYPE_BY_LETTER[drop[1]],
            toX: 9 - Number(drop[2]),
            toY: drop[3].charCodeAt(0) - 97
        };
    }
    const move = /^([1-9])([a-i])([1-9])([a-i])(\+?)$/.exec(usiMove);
    if (!move) return null;
    return {
        type: 'move',
        fromX: 9 - Number(move[1]),
        fromY: move[2].charCodeAt(0) - 97,
        toX: 9 - Number(move[3]),
        toY: move[4].charCodeAt(0) - 97,
        promote: move[5] === '+'
    };
}

// フィードバックの連投が同じ端末からのものかを見分けるためだけの匿名ID。
// online の uid は再接続の資格情報を兼ねているので、絶対に流用しない。
const STORAGE_KEY_FEEDBACK_ID = 'shogi_feedback_id';

function getFeedbackReporterId() {
    let id = null;
    try { id = localStorage.getItem(STORAGE_KEY_FEEDBACK_ID); } catch (_) { /* ignore */ }
    if (!id || !/^[0-9a-f]{8}$/.test(id)) {
        if (crypto && crypto.getRandomValues) {
            id = Array.from(crypto.getRandomValues(new Uint8Array(4)))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
        } else {
            id = (Math.random().toString(16).slice(2) + '00000000').slice(0, 8);
        }
        try { localStorage.setItem(STORAGE_KEY_FEEDBACK_ID, id); } catch (_) { /* ignore */ }
    }
    return id;
}

function getOnlineUid() {
    let uid = null;
    try { uid = localStorage.getItem('shogi_online_uid'); } catch (_) { /* ignore */ }
    if (!uid || !/^[0-9a-zA-Z-]{8,64}$/.test(uid)) {
        uid = (crypto && crypto.randomUUID)
            ? crypto.randomUUID()
            : 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        try { localStorage.setItem('shogi_online_uid', uid); } catch (_) { /* ignore */ }
    }
    onlineState.userId = uid;
    return uid;
}

// API error responses with a JSON body are returned as
// { ok: false, error: { code } }; only network-level failures throw.
async function onlineApi(path, { method = 'GET', body = null } = {}) {
    const headers = {};
    if (onlineState.token) headers['Authorization'] = 'Bearer ' + onlineState.token;
    const options = { method, headers };
    if (body !== null) {
        headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await fetch(ONLINE_API_BASE + path, options);
    } catch (_) {
        throw new Error('network'); // サーバーまで届かなかった（回線・フィルタ）。記録で他の失敗と分けるため
    }
    const json = await res.json().catch(() => null);
    if (json) return json;
    throw new Error(`online_api_${res.status}`);
}

// 失敗を記録用の決まった値に丸める。サーバーが返した理由のうち knownCodes にあるものはそのまま、
// 届かなかったものは network、それ以外は other（生の文字列はGA4で「その他」にまとめられてしまう）
function onlineFailureCode(error, knownCodes) {
    const code = error?.message;
    return code === 'network' || knownCodes.includes(code) ? code : 'other';
}

// 通信対戦でつまずいたことをGA4に上げ、最後の1件を端末に残す（フィードバックに添えるため）
function recordOnlineIssue(kind, code) {
    trackAppError(kind, code);
    try {
        localStorage.setItem(ONLINE_ISSUE_KEY, JSON.stringify({ kind, code, at: Date.now() }));
    } catch (_) { /* 残せないだけで実害はない */ }
}

function readOnlineIssue() {
    try {
        const issue = JSON.parse(localStorage.getItem(ONLINE_ISSUE_KEY) || 'null');
        const age = Date.now() - issue?.at;
        if (!(age >= 0 && age <= ONLINE_ISSUE_MAX_AGE_MS)) return null;
        return { kind: issue.kind, code: issue.code, minutesAgo: Math.round(age / 60000) };
    } catch (_) {
        return null;
    }
}

function _rejectPendingWsRequests(reason) {
    for (const pending of onlineState.pendingWsRequests.values()) {
        clearTimeout(pending.timer);
        pending.reject(reason instanceof Error ? reason : new Error(String(reason)));
    }
    onlineState.pendingWsRequests.clear();
}

function stopWsPing() {
    if (onlineState.wsPingTimer) {
        clearInterval(onlineState.wsPingTimer);
        onlineState.wsPingTimer = null;
    }
}

function startWsPing() {
    stopWsPing();
    onlineState.wsLastPongAt = Date.now();
    onlineState.wsPingTimer = setInterval(() => {
        const ws = onlineState.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - onlineState.wsLastPongAt > ONLINE_WS_PONG_TIMEOUT_MS) {
            // Connection is silently dead.
            abandonOnlineWs();
            return;
        }
        try { ws.send('ping'); } catch (_) { /* ignore */ }
    }, ONLINE_WS_PING_INTERVAL_MS);
}

// 黙って死んだ接続を見限って張り直す。close() の完了通知（onclose）は、相手から応答が無いと
// 遅れて届くので待たない。あとから届く onclose は onlineState.ws !== ws で無視される
// reason は記録用: 'silent'（開いた後に応答が無い）/ 'timeout'（開くのを待ちきれなかった）
function abandonOnlineWs(reason = 'silent') {
    const ws = onlineState.ws;
    if (!ws) return;
    onlineState.ws = null;
    onlineState.wsReady = false;
    stopWsPing();
    _rejectPendingWsRequests(new Error('ws_closed'));
    try { ws.close(); } catch (_) { /* ignore */ }
    _handleWsFailure(onlineState.roomEpoch, reason);
}

function stopOnlineWs() {
    if (onlineState.wsReconnectTimer) {
        clearTimeout(onlineState.wsReconnectTimer);
        onlineState.wsReconnectTimer = null;
    }
    stopWsPing();
    const ws = onlineState.ws;
    onlineState.ws = null;
    onlineState.wsReady = false;
    _rejectPendingWsRequests(new Error('ws_closed'));
    if (ws) {
        try { ws.close(); } catch (_) { /* ignore */ }
    }
}

function stopOnlinePolling() {
    if (onlineState.pollTimer) {
        clearInterval(onlineState.pollTimer);
        onlineState.pollTimer = null;
    }
}

async function onlinePollOnce(epoch) {
    const roomCode = onlineState.roomCode;
    if (!roomCode || onlineState.roomEpoch !== epoch) return;
    if (onlineState.match?.game_over) {
        stopOnlinePolling();
        return;
    }
    try {
        const res = await onlineApi(`/rooms/${roomCode}/state`);
        if (onlineState.roomEpoch !== epoch || onlineState.roomCode !== roomCode) return;
        if (res?.ok && res.match) {
            applyOnlineMatch(res.match, {
                source: 'poll',
                roomEpoch: epoch,
                expectedRoomCode: roomCode,
                disconnect: res.disconnect || null,
                yourSide: res.yourSide || null,
            });
        } else if (res?.ok === false && res?.error?.code === 'not_found') {
            await onlineLeaveRoom({ resignIfActive: false });
            alert('部屋の有効期限が切れました。');
        }
    } catch (e) {
        // Poll errors are non-fatal; user may be temporarily offline.
    }
}

// HTTP fallback for networks where WebSocket is blocked.
function startOnlinePolling() {
    if (onlineState.pollTimer) return;
    const epoch = onlineState.roomEpoch;
    onlineState.pollTimer = setInterval(() => { onlinePollOnce(epoch); }, ONLINE_POLL_INTERVAL_MS);
    onlinePollOnce(epoch);
}

function _handleWsFailure(epoch, reason) {
    if (onlineState.roomEpoch !== epoch || !onlineState.roomCode || !onlineState.token) return;
    if (onlineState.match?.game_over) return;
    if (onlineState.wsReconnectTimer) return;
    onlineState.wsFailures += 1;
    if (onlineState.wsFailures >= ONLINE_WS_FAILS_BEFORE_POLLING) {
        // ポーリングへ落ちた＝WebSocketが続かなかった対局。ここだけ記録する
        // （切れるたびに送ると、再接続を繰り返す1対局で何件も立ってしまう）
        if (onlineState.wsFailures === ONLINE_WS_FAILS_BEFORE_POLLING) {
            recordOnlineIssue('ws_error', reason);
        }
        startOnlinePolling();
    }
    const delay = onlineState.wsBackoffMs;
    onlineState.wsBackoffMs = Math.min(delay * 2, ONLINE_WS_MAX_BACKOFF_MS);
    onlineState.wsReconnectTimer = setTimeout(() => {
        onlineState.wsReconnectTimer = null;
        if (onlineState.roomEpoch !== epoch) return;
        onlineConnectWs();
    }, delay);
}

function _handleWsServerMessage(msg, epoch, roomCode) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state' && msg.match) {
        applyOnlineMatch(msg.match, {
            source: 'ws',
            roomEpoch: epoch,
            expectedRoomCode: roomCode,
            disconnect: msg.disconnect || null,
            yourSide: msg.yourSide || null,
        });
        return;
    }
    if (msg.type === 'ack' && typeof msg.reqId === 'number') {
        const pending = onlineState.pendingWsRequests.get(msg.reqId);
        if (pending) {
            onlineState.pendingWsRequests.delete(msg.reqId);
            clearTimeout(pending.timer);
            pending.resolve(msg);
        }
        return;
    }
    if (msg.type === 'expired') {
        onlineLeaveRoom({ resignIfActive: false }).then(() => {
            alert('部屋の有効期限が切れました。');
        });
    }
}

function onlineConnectWs() {
    const roomCode = onlineState.roomCode;
    const token = onlineState.token;
    if (!roomCode || !token) return;
    const epoch = onlineState.roomEpoch;
    stopOnlineWs();

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${proto}://${window.location.host}${ONLINE_API_BASE}/rooms/${roomCode}/ws?token=${encodeURIComponent(token)}`;
    let ws;
    try {
        ws = new WebSocket(wsUrl);
    } catch (e) {
        _handleWsFailure(epoch, 'error');
        return;
    }
    onlineState.ws = ws;
    // 開きも閉じもしないまま止まった接続は待たない。問い合わせを先に始めてから張り直す
    // （2回目の失敗まで待つと、そのあいだ相手の参加も手も届かない。つながれば onopen が問い合わせを止める）
    const connectTimer = setTimeout(() => {
        if (onlineState.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
        // 止まる回線が実在するかを数える。2回続いたときの ws_error だけだと、張り直しでつながった分が漏れる
        if (onlineState.wsFailures === 0) {
            recordOnlineIssue('ws_timeout', isMatchStarted(onlineState.match) ? 'in_game' : 'waiting');
        }
        startOnlinePolling();
        abandonOnlineWs('timeout');
    }, ONLINE_WS_CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
        clearTimeout(connectTimer);
        if (onlineState.roomEpoch !== epoch || onlineState.ws !== ws) return;
        onlineState.wsReady = true;
        onlineState.wsFailures = 0;
        onlineState.wsBackoffMs = 1000;
        stopOnlinePolling();
        startWsPing();
    };
    ws.onmessage = (event) => {
        if (onlineState.roomEpoch !== epoch || onlineState.ws !== ws) return;
        if (event.data === 'pong') {
            onlineState.wsLastPongAt = Date.now();
            return;
        }
        let msg = null;
        try { msg = JSON.parse(event.data); } catch (_) { return; }
        _handleWsServerMessage(msg, epoch, roomCode);
    };
    ws.onclose = () => {
        clearTimeout(connectTimer);
        // If this socket was already replaced (reconnect) or intentionally
        // closed (leave room), it must not schedule another reconnect.
        if (onlineState.ws !== ws) return;
        // 開く前に閉じた＝接続を断られた（回線のフィルタなど）。開いた後なら途中で切れた
        const reason = onlineState.wsReady ? 'closed' : 'refused';
        onlineState.ws = null;
        onlineState.wsReady = false;
        stopWsPing();
        _rejectPendingWsRequests(new Error('ws_closed'));
        _handleWsFailure(epoch, reason);
    };
    ws.onerror = () => { /* onclose fires next */ };
}

// Send a move/resign over the WebSocket and await the server's ack.
function onlineWsRequest(payload, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const ws = onlineState.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN || !onlineState.wsReady) {
            reject(new Error('ws_not_open'));
            return;
        }
        const reqId = ++onlineState.wsReqCounter;
        const timer = setTimeout(() => {
            onlineState.pendingWsRequests.delete(reqId);
            reject(new Error('ws_timeout'));
        }, timeoutMs);
        onlineState.pendingWsRequests.set(reqId, { resolve, reject, timer });
        try {
            ws.send(JSON.stringify({ ...payload, reqId }));
        } catch (e) {
            onlineState.pendingWsRequests.delete(reqId);
            clearTimeout(timer);
            reject(e);
        }
    });
}

// While the opponent is disconnected, re-render the countdown every second
// (the deadline itself is pushed by the server).
function refreshDisconnectTicker() {
    const active = isOnlineMode()
        && Boolean(onlineState.disconnectInfo?.deadline)
        && !onlineState.match?.game_over;
    if (active && !onlineState.dcTicker) {
        onlineState.dcTicker = setInterval(() => { updateOnlineUiState(); }, 1000);
    } else if (!active && onlineState.dcTicker) {
        clearInterval(onlineState.dcTicker);
        onlineState.dcTicker = null;
    }
}

// Mobile browsers drop the socket on tab switch / screen lock; reconnect
// immediately when the page becomes visible again.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!isOnlineMode() || !onlineState.roomCode || !onlineState.token) return;
    if (onlineState.match?.game_over) return;
    const ws = onlineState.ws;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    if (onlineState.wsReconnectTimer) {
        clearTimeout(onlineState.wsReconnectTimer);
        onlineState.wsReconnectTimer = null;
    }
    onlineState.wsBackoffMs = 1000;
    onlineConnectWs();
});

function setUrlRoom(roomCodeOrNull) {
    const url = new URL(window.location.href);
    if (roomCodeOrNull) {
        url.searchParams.set('room', roomCodeOrNull);
    } else {
        url.searchParams.delete('room');
    }
    window.history.replaceState({}, '', url.toString());
}

// The server tells each connection its own side (`yourSide`); uids are never
// sent to clients (the uid doubles as the reconnect credential).

// --- 効果音（駒音・対局開始音） ----------------------------------------------
// 駒音と対局開始音の入口は playPieceSound / playJoinSound の2つだけ（秒読みは下の別節）。
// 駒音と対局開始音を別々に切れるようにしてある（毎手鳴る駒音だけ消して、
// 対局が始まった合図は残したい人がいるため）。設定の見た目は設定モーダルの「音」。

const STORAGE_KEY_SOUND_MOVE = 'shogi_sound_move'; // '1' / '0'。未保存なら ON
const STORAGE_KEY_SOUND_JOIN = 'shogi_sound_join'; // '1' / '0'。未保存なら ON

/** 未保存なら ON。localStorage が読めない環境でも音は鳴らす */
function readSoundPreference(key) {
    try {
        return localStorage.getItem(key) !== '0';
    } catch (_) {
        return true;
    }
}

function writeSoundPreference(key, enabled) {
    try {
        localStorage.setItem(key, enabled ? '1' : '0');
    } catch (_) { /* 保存できなくても、今開いているページには効かせる */ }
}

let moveSoundEnabled = readSoundPreference(STORAGE_KEY_SOUND_MOVE);
let joinSoundEnabled = readSoundPreference(STORAGE_KEY_SOUND_JOIN);

/** 駒を置く音 */
function playPieceSound() {
    if (!moveSoundEnabled || typeof piecePlacementSound === 'undefined') return;
    piecePlacementSound.currentTime = 0;
    piecePlacementSound.play().catch(() => { });
}

/** 通信対戦で対局が始まったときの音 */
function playJoinSound() {
    if (!joinSoundEnabled || typeof playerJoinSound === 'undefined') return;
    playerJoinSound.currentTime = 0;
    playerJoinSound.play().catch(() => { });
}

function setMoveSoundEnabled(enabled, method) {
    moveSoundEnabled = enabled;
    writeSoundPreference(STORAGE_KEY_SOUND_MOVE, enabled);
    if (soundMoveCheckbox) soundMoveCheckbox.checked = enabled;
    track('sound_toggle', { sound: 'move', result: enabled ? 'on' : 'off', method });
}

function setJoinSoundEnabled(enabled, method) {
    joinSoundEnabled = enabled;
    writeSoundPreference(STORAGE_KEY_SOUND_JOIN, enabled);
    if (soundJoinCheckbox) soundJoinCheckbox.checked = enabled;
    track('sound_toggle', { sound: 'join', result: enabled ? 'on' : 'off', method });
}

if (soundMoveCheckbox) {
    soundMoveCheckbox.checked = moveSoundEnabled;
    soundMoveCheckbox.addEventListener('change', () => {
        setMoveSoundEnabled(soundMoveCheckbox.checked, 'settings');
    });
}

if (soundJoinCheckbox) {
    soundJoinCheckbox.checked = joinSoundEnabled;
    soundJoinCheckbox.addEventListener('change', () => {
        setJoinSoundEnabled(soundJoinCheckbox.checked, 'settings');
    });
}

// --- 秒読み ------------------------------------------------------------------
// 持ち時間のある対局で残り時間を知らせる。鳴らし方は3段階（設定の「秒読み」）。
//   しっかり(full) … 予告＋最後の5秒。1手○秒は「残り30秒」「残り20秒」「残り10秒」、
//                    切れ負けは「残り1分」「残り30秒」「残り10秒」を予告し、最後は5・4…1
//   控えめ(soft)   … 既定。「残り10秒」の合図と最後の5秒だけ短い電子音（人前でも目立たない量に）
//   なし(off)      … 鳴らさない
// 🔴 数え上げを10からにしないこと。1手30秒の対局では自分の手番のたび11回も喋ることになり、
// 「うるさい・静かな場所で使えない」というフィードバックが実際に来た。残り6秒からは画面の
// 外枠が明滅しているので（setTimeDangerEffect）、声は5秒からで足りる。
// 🔴 読む数字は必ず画面の残り時間と同じにすること。記録係の「1・2・3…」は経過秒を数え上げる
// 読み方で、あれは対局者に時計が見えていないから成り立つ。画面に残り時間が出ているここで
// やると、声と表示が違う数字を言うことになって戸惑わせる（1手10秒で実際に戸惑いが出た）。
// 読むのは自分の手番だけ。相手の秒読みまで聞こえると自分が急かされているように感じるため
// （盤の危険エフェクトを自分の手番だけに出しているのと同じ理由）。
// しっかりは端末の読み上げ機能を使い、日本語の音声が無い端末では電子音で代用する
// （＝しっかりでも音になり得るので、設定の呼び名を「読み上げ」にはしない）。

// 保存値は旧版と互換にしてある。'1'=しっかり / 'soft'=控えめ / '0'=なし。未保存は控えめ。
// 秒読みが出た当初（2026-09-05〜07）は読み上げが既定で、そのころONのままだった人は
// 未保存なので控えめへ移る。これは「うるさい」という声への対応そのもの（意図した挙動）。
// 🔴 「なし」を '0' 以外で書かないこと。1年 immutable で配っている都合上、キャッシュに
// 残った旧版のスクリプトを掴んだままのタブがあり、旧版は '0' 以外をすべてONとして読む。
const STORAGE_KEY_SOUND_BYOYOMI = 'shogi_sound_byoyomi';

// 🔴 読み上げに渡すのは普通の表記にすること。かなで書くと読み上げ機能が単語の切れ目を
// 判断できず、「のこりいっぷん」→「のこりいぷん」のように崩れる。数字も同じで、
// 「じゅう」は長音が詰まる。macOSのKyokoで実測したところ「4」「7」は数字のままでも
// 「よん」「なな」と読まれ、かなで書いたときと同じか、より正確だった。
const BYOYOMI_REST = { 10: '残り10秒', 20: '残り20秒', 30: '残り30秒', 60: '残り1分' };
// 合図を過ぎてからこの時間内なら読む。裏タブでタイマーが間引かれたぶんは読まずに飛ばす
const BYOYOMI_GRACE_MS = 1200;
// 残り時間がこれ以上「増えて」いたら別の手番（切れ負けなら別の対局）とみなして読み直す
const BYOYOMI_RESET_MS = 2000;

const speechApi = (typeof window !== 'undefined' && window.speechSynthesis) || null;

/** 保存してある鳴らし方。'full' / 'soft' / 'off'。未保存なら 'soft'（既定は控えめ） */
function readByoyomiMode() {
    let saved;
    try { saved = localStorage.getItem(STORAGE_KEY_SOUND_BYOYOMI); } catch (_) { return 'soft'; }
    if (saved === '0') return 'off';
    if (saved === '1') return 'full';
    return 'soft';
}

function writeByoyomiMode(mode) {
    try {
        localStorage.setItem(STORAGE_KEY_SOUND_BYOYOMI, mode === 'off' ? '0' : mode === 'soft' ? 'soft' : '1');
    } catch (_) { /* 保存できなくても、今開いているページには効かせる */ }
}

let byoyomiMode = readByoyomiMode();
let byoyomiLastAt = Infinity; // 最後に読んだ合図の「残りミリ秒」。これより上は読まない
let byoyomiCueCache = { key: '', cues: [] };
let byoyomiAudioCtx = null;
let byoyomiPrimed = false;

/** 日本語の音声。無ければ null（ビープで代用する） */
function byoyomiVoice() {
    if (!speechApi) return null;
    let list;
    try { list = speechApi.getVoices() || []; } catch (_) { return null; }
    const ja = list.filter(v => String(v.lang || '').toLowerCase().startsWith('ja'));
    // 端末内蔵の音声を優先。ネットワーク合成だと数字が遅れて1秒の間隔がずれる
    return ja.find(v => v.localService) || ja[0] || null;
}

/** iOS/Safari は一度ユーザー操作の中で発話しないと、以降も鳴らない */
function byoyomiPrime() {
    if (byoyomiPrimed) return;
    byoyomiPrimed = true;
    // 控えめは電子音しか使わない。読み上げを起こす必要がないので触らない
    if (byoyomiMode === 'soft') {
        byoyomiAudio();
        return;
    }
    if (speechApi) {
        try {
            const u = new SpeechSynthesisUtterance(' ');
            u.volume = 0;
            u.lang = 'ja-JP';
            speechApi.speak(u);
        } catch (_) { /* 読み上げが使えない端末はビープに任せる */ }
    }
    // AudioContext もユーザー操作の中で作らないと鳴らない端末がある
    if (!byoyomiVoice()) byoyomiAudio();
}

// ユーザー操作が必要な端末では、対局時計を使う前に秒読みを起動しておく。
function primeClockAudioOnInteraction() {
    if (byoyomiMode === 'off') return;
    if (gameMode !== ONLINE_MODE && !localClock && (!matchSettingsDraft || matchSettingsDraft.time === 'none')) return;
    byoyomiPrime();
    document.removeEventListener('pointerdown', primeClockAudioOnInteraction);
    document.removeEventListener('keydown', primeClockAudioOnInteraction);
}
if (gameMode === ONLINE_MODE || gameMode === 'ai' || gameMode === 'pvp') {
    document.addEventListener('pointerdown', primeClockAudioOnInteraction, { passive: true });
    document.addEventListener('keydown', primeClockAudioOnInteraction, { passive: true });
}

function byoyomiAudio() {
    if (byoyomiAudioCtx) return byoyomiAudioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try { byoyomiAudioCtx = new Ctx(); } catch (_) { return null; }
    return byoyomiAudioCtx;
}

// 電子音の大きさ
const BYOYOMI_BEEP_PEAK = 0.085;

/** 予告=ピピッ / 数え上げ=ピッ。控えめの音と、読み上げが使えない端末の代用を兼ねる */
function byoyomiBeep(kind) {
    const ctx = byoyomiAudio();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => { });
    const t0 = ctx.currentTime;
    const pip = (offset, freq, dur, peak) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0 + offset);
        gain.gain.exponentialRampToValueAtTime(peak, t0 + offset + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + dur);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t0 + offset);
        osc.stop(t0 + offset + dur + 0.02);
    };
    if (kind === 'mark') {
        pip(0, 880, 0.07, BYOYOMI_BEEP_PEAK);
        pip(0.13, 880, 0.07, BYOYOMI_BEEP_PEAK);
    } else {
        pip(0, 880, 0.07, BYOYOMI_BEEP_PEAK);
    }
}

function byoyomiSay(cue) {
    // 控えめは電子音だけ。しっかりでも日本語の音声が無ければ電子音に落ちる
    const voice = byoyomiMode === 'soft' ? null : byoyomiVoice();
    if (!speechApi || !voice) {
        byoyomiBeep(cue.kind);
        return;
    }
    try {
        // 前の数字が残っていると1秒ごとの間隔がずれるので、鳴っていたら止めてから読む
        if (speechApi.speaking || speechApi.pending) speechApi.cancel();
        speechApi.resume();
        const u = new SpeechSynthesisUtterance(cue.say);
        u.voice = voice;
        u.lang = voice.lang || 'ja-JP';
        u.rate = 1.1; // 記録係の読み上げに近い速さ
        u.volume = 0.8; // 少し絞る。周りに聞こえて気まずいという声があったため
        speechApi.speak(u);
    } catch (_) {
        byoyomiBeep(cue.kind);
    }
}

/** 合図の一覧。at は「残りミリ秒」で、必ず降順に並べる */
function byoyomiCues(tcType, seconds) {
    const key = `${byoyomiMode}:${tcType}:${seconds}`;
    if (byoyomiCueCache.key === key) return byoyomiCueCache.cues;
    const cues = [];
    // 予告。切れ負けは持ち時間が長いので1分から、1手○秒は30秒から。
    // 控えめは残り10秒の1回だけにする。最後の5秒からいきなり鳴るより、
    // 少し前に一度知らせたほうが慌てずに済むため（ここを増やすと控えめでなくなる）
    for (const rest of (byoyomiMode === 'soft' ? [10] : tcType === 'per_move' ? [30, 20, 10] : [60, 30, 10])) {
        if (rest < seconds) cues.push({ id: `r${rest}`, at: rest * 1000, say: BYOYOMI_REST[rest], kind: 'mark' });
    }
    // 数え上げは最後の5秒だけ（理由はこの節の先頭のコメント）
    for (let n = 5; n >= 1; n--) {
        cues.push({ id: `c${n}`, at: n * 1000, say: String(n), kind: 'count' });
    }
    byoyomiCueCache = { key, cues };
    return cues;
}

/** いま読むべき合図。過ぎたばかりのものだけ返す（取りこぼしは追いかけずに捨てる） */
function byoyomiCueAt(cues, remainMs) {
    let cue = null;
    for (const c of cues) {
        if (c.at < remainMs) break;
        cue = c;
    }
    if (!cue) return null;
    return remainMs >= cue.at - BYOYOMI_GRACE_MS ? cue : null;
}

/** 読みかけを打ち切る。進み具合は残り時間から判断するので、ここでは触らない */
function stopByoyomiVoice() {
    if (!speechApi) return;
    try {
        if (speechApi.speaking || speechApi.pending) speechApi.cancel();
    } catch (_) { /* ignore */ }
}

/** 残り時間を見て、必要なら読み上げる。updateClockUi から毎回呼ばれる */
function updateByoyomiVoice(match, turn, remainMs) {
    const seconds = match?.tc_seconds || 0;
    const tcType = match?.tc_type;
    // なしなら何も触らない。cancel() はタブをまたいで効くので、他タブの読み上げを止めてしまう
    if (byoyomiMode === 'off') return;
    if (!match || seconds <= 0 || (tcType !== 'per_move' && tcType !== 'total')) {
        stopByoyomiVoice();
        return;
    }
    // 終局後は読み足さないだけ。打ち切ると時間切れの瞬間の「1」が途中で切れる
    if (match.game_over) return;
    // 期限が無いと残りが0に見える。対局中に時計を止める仕組みを足したとき空読みしないように
    const audibleSide = isOnlineMode() ? onlineState.side : gameMode === 'ai' ? aiPlayerSide : currentPlayer;
    if (!match.turn_deadline || turn !== audibleSide) {
        stopByoyomiVoice();
        return;
    }
    // 残り時間が増えていたら次の手番（切れ負けなら次の対局）。読み上げの進み具合を戻す。
    // 手番ごとに無条件で戻すと、切れ負けで手番が回るたび「残り30秒」を読み直してしまう
    if (remainMs > byoyomiLastAt + BYOYOMI_RESET_MS) byoyomiLastAt = Infinity;
    const cue = byoyomiCueAt(byoyomiCues(tcType, seconds), remainMs);
    if (!cue || cue.at >= byoyomiLastAt) return;
    byoyomiLastAt = cue.at;
    byoyomiSay(cue);
}

function setByoyomiMode(mode, method) {
    byoyomiMode = mode;
    writeByoyomiMode(mode);
    if (byoyomiSelect) byoyomiSelect.value = mode;
    // 鳴らし方が変わると仕込むもの（読み上げ / AudioContext）も変わるので、やり直す。
    // 設定を変える操作そのものがユーザー操作なので、ここでなら仕込める
    byoyomiPrimed = false;
    if (mode === 'off') stopByoyomiVoice();
    else byoyomiPrime();
    track('sound_toggle', { sound: 'byoyomi', result: mode, method });
}

if (byoyomiSelect) {
    byoyomiSelect.value = byoyomiMode;
    byoyomiSelect.addEventListener('change', () => {
        setByoyomiMode(byoyomiSelect.value, 'settings');
    });
}

/** 音の設定を読み直す。読み込み時に一度読んだきりなので、消えていた設定を控えから戻したときに呼ぶ */
function reloadSoundPreferences() {
    moveSoundEnabled = readSoundPreference(STORAGE_KEY_SOUND_MOVE);
    joinSoundEnabled = readSoundPreference(STORAGE_KEY_SOUND_JOIN);
    byoyomiMode = readByoyomiMode();
    if (soundMoveCheckbox) soundMoveCheckbox.checked = moveSoundEnabled;
    if (soundJoinCheckbox) soundJoinCheckbox.checked = joinSoundEnabled;
    if (byoyomiSelect) byoyomiSelect.value = byoyomiMode;
}

function playMoveSoundIfNeeded(prevUsiLen, nextUsiLen) {
    if (nextUsiLen > prevUsiLen) playPieceSound();
}

function normalizeDisconnectInfo(source) {
    const sideRaw = source?.side;
    const deadlineRaw = source?.deadline;
    const side = (sideRaw === SENTE || sideRaw === GOTE) ? sideRaw : null;
    const deadline = typeof deadlineRaw === 'string' ? deadlineRaw : null;
    return { side, deadline };
}

function disconnectInfoFromMatch(match) {
    if (!match) return { side: null, deadline: null };
    return normalizeDisconnectInfo({
        side: match.disconnect_side,
        deadline: match.disconnect_deadline,
    });
}

/**
 * 対局が成立した瞬間（両者が入室した最初の1回）を数える。
 * 友達対戦・だれかと対戦・COM戦・チュートリアルはすべて applyOnlineMatch を通るので、
 * 入口をここ1つにまとめておけば数え漏れも二重計上も起きない。
 * 通信対戦の「始めた数」もここで数える（1手目を待つと、指さずに離れた対局が分母から落ちる）
 */
function trackOnlineMatchFound(match) {
    if (!isMatchStarted(match)) return;
    if (onlineState.matchFoundTracked) return;
    onlineState.matchFoundTracked = true;

    const kind = matchmakingBridge.matchKind?.() || 'invite';
    const opponent = kind === 'bot' ? 'com' : 'human';
    const timeControl = onlineTimeControlValue(match);

    gameStartTracked = true;
    gameStartedAt = Date.now();
    gameEndTracked = false;
    gameWinCounted = false;
    track('match_found', {
        match_type: kind,
        opponent,
        time_control: timeControl,
        // 待った秒数の段階。「だれかと対戦」だけが持つ（招待対局には待ち行列が無い）
        wait_bucket: matchmakingBridge.waitBucket?.() || undefined,
    });
    track('game_start', {
        mode: gameMode,
        start_from: gameStartedFrom,
        match_type: kind,
        opponent,
        time_control: timeControl,
        side: onlineState.side || undefined,
    });
}

// a が b より古い部屋の状態か。版（revision）が小さければ古い。
// 参加・設定・切断の知らせは版を上げないので、同じ版ならサーバー時刻で比べる
function isOlderMatch(a, b) {
    if (typeof a.revision !== 'number' || typeof b.revision !== 'number') return false;
    if (a.revision !== b.revision) return a.revision < b.revision;
    return Date.parse(a.server_now) < Date.parse(b.server_now);
}

function applyOnlineMatch(match, { source, roomEpoch, expectedRoomCode, disconnect, yourSide } = {}) {
    if (!match) return;
    if (!isOnlineMode()) return;

    // Ignore stale async results (e.g. poll/WS/API) that arrive after leaving a room.
    if (typeof roomEpoch === 'number' && roomEpoch !== onlineState.roomEpoch) {
        return;
    }

    // Never allow a different room's update to overwrite the current room state.
    const matchRoom = match.room_code || null;
    const expectedRoom = expectedRoomCode || onlineState.roomCode || null;
    if (expectedRoom && matchRoom && matchRoom !== expectedRoom) {
        return;
    }

    // 同じ部屋の古い状態は捨てる。問い合わせの返事は指した手の返事や接続からの知らせより遅れて
    // 届くことがあり、描くと指した手が消えて手番が戻って見える。通常の接続に戻った直後は
    // 問い合わせが止まるので、次の知らせ（相手の手やサーバーの定期的な送り直し）まで戻ったままになる
    const current = onlineState.match;
    if (current && current.room_code === matchRoom && isOlderMatch(match, current)) {
        return;
    }

    onlineState.match = match;
    if (!onlineState.roomCode && matchRoom) onlineState.roomCode = matchRoom;
    // 🔴 盤を描くより前に置くこと。返事待ちが残ったまま描くと、自分の番でも動かせる駒の印が出ない
    settlePendingMoveBy(match, source);
    // サーバー時刻とのズレを記録（時計表示のスキュー補正に使用）
    if (match.server_now) {
        const serverNowMs = Date.parse(match.server_now);
        if (Number.isFinite(serverNowMs)) {
            onlineState.serverSkewMs = serverNowMs - Date.now();
        }
    }
    if (yourSide === SENTE || yourSide === GOTE) {
        onlineState.side = yourSide;
        // The assigned online side controls orientation independently of the AI preference.
        // Apply it even when the authoritative board revision has not changed.
        applyBoardOrientation();
    }
    // 🔴 自分の手番が決まった後に呼ぶこと。先に置くと side が入らないまま記録される
    trackOnlineMatchFound(match);
    onlineState.disconnectInfo = disconnect
        ? normalizeDisconnectInfo(disconnect)
        : disconnectInfoFromMatch(match);
    if (match.game_over) {
        stopOnlinePolling();
        onlineState.disconnectInfo = { side: null, deadline: null };
    }

    const nextRevision = typeof match.revision === 'number' ? match.revision : 0;
    const state = match.state || null;

    // If a server push or polling update arrives while an optimistic move is pending,
    // clear the snapshot because the authoritative state will overwrite it.
    if (onlineState.optimisticSnapshot && source !== 'submit-move' && state && nextRevision !== onlineState.appliedRevision) {
        onlineState.optimisticSnapshot = null;
    }

    // Update board only when the authoritative revision changes.
    if (state && nextRevision !== onlineState.appliedRevision) {
        const prevUsiLen = onlineState.lastUsiLen || 0;
        const nextUsi = Array.isArray(state.usiMoveHistory) ? state.usiMoveHistory : [];
        const nextUsiLen = nextUsi.length;
        // 🔴 描画より前に入れること。棋譜バーはここを読むので、後ろに置くと1手ぶん遅れて出る
        onlineState.usiMoves = nextUsi;
        // 手番が替わったので、画面離れの数をここから数え直す（だれかと対戦の対局記録用）
        if (nextUsiLen !== prevUsiLen) matchmakingBridge.onPly?.();

        // If we have an optimistic snapshot and the server confirmed (source === 'submit-move'),
        // the board is already visually up-to-date. Just sync authoritative metadata.
        const wasOptimistic = Boolean(onlineState.optimisticSnapshot) && source === 'submit-move';
        onlineState.optimisticSnapshot = null;

        board = deepCopyBoard(state.board || board);
        capturedPieces = deepCopyCaptured(state.capturedPieces || capturedPieces);
        currentPlayer = state.currentPlayer || currentPlayer;
        moveCount = typeof state.moveCount === 'number' ? state.moveCount : moveCount;
        lastMove = state.lastMove || null;
        isCheck = Boolean(state.isCheck);
        gameOver = Boolean(match.game_over);

        recomputeKingPosCache();

        selectedPiece = null;
        validMoves = [];

        // 盤の印は局面から描くので、ここで出すのは指されたことの知らせだけ。
        // 自分の手の確認（先に盤へ映した手）は、映した時点で出しているので出し直さない
        if (!gameOver && isCheck && !wasOptimistic) showCheckNotice();

        if (!wasOptimistic) {
            // Only re-render if this is NOT a confirmation of our own optimistic move.
            renderBoard();
            renderCapturedPieces();
            updateInfo();
        }
        // 自分の手を先読み表示したときは updateInfo() を通らないので、棋譜バーはここで更新する
        renderKifuBar();
        updateHistoryButtons();

        if (!wasOptimistic) {
            playMoveSoundIfNeeded(prevUsiLen, nextUsiLen);
        }

        onlineState.appliedRevision = nextRevision;
        onlineState.lastUsiLen = nextUsiLen;
    } else {
        // Even if the revision did not change, reflect authoritative game-over state.
        gameOver = Boolean(match.game_over);
    }

    syncFriendControlsFromMatch();
    updateOnlineUiState();
    refreshDisconnectTicker();

    // 対戦開始オーバーレイ（両者揃った瞬間に1回だけ表示）
    if (isMatchStarted(match) && onlineState.side && !onlineState.matchStartShown && !match.game_over) {
        onlineState.matchStartShown = true;
        // 相手を待つあいだに別の画面へ移っていた分を、最初の手番に持ち込まない
        matchmakingBridge.onPly?.();
        // 🔴 相手の参加は版を上げないので、招待した側は上の描き直しを通らない。
        // 待っている間に描いた盤のままだと、自分の手番なのに動かせる駒の印が出ない
        renderBoard();
        closeFriendModals(); // QRモーダル等が開いたままなら閉じる
        showMatchStartOverlay(onlineState.side);
        playJoinSound(); // 対局開始の合図
    }

    if (match.game_over && onlineState.lastGameOverRevisionShown !== nextRevision) {
        onlineState.lastGameOverRevisionShown = nextRevision;
        showOnlineGameOver(match);
    }
    if (match.game_over) captureOnlineCompletedRecord(match);
}

function mapResultReason(reason) {
    switch (reason) {
        case 'checkmate': return '詰み';
        case 'sennichite': return '千日手';
        case 'perpetual_check': return '連続王手の千日手';
        case 'resign': return '投了';
        case 'disconnect': return '切断';
        case 'timeout': return '時間切れ';
        default: return '終局';
    }
}

function showOnlineGameOver(match) {
    const winner = match.winner === SENTE ? '先手' : match.winner === GOTE ? '後手' : '引き分け';
    const reason = mapResultReason(match.result_reason);

    // オンライン対戦の終局だけを数える。同じ対局は game_end でも数えるが、オンラインだけを見るためにあえて別に送る。
    // 項目名と値は game_end にそろえる（GA4 に登録済みの reason・result・moves でそのまま分けて見られる）
    track('online_match_end', {
        reason: GAME_END_REASON_CODES[reason] || 'other',
        result: selfResultFrom(winner, onlineState.side),
        moves: moveCount,
    });

    showGameOverDialog(winner, reason);

    // マッチング対戦なら「もう一度対戦する」への差し替えを行う。
    // showGameOverDialog がラベルを毎回リセットするので、必ずその後に呼ぶ
    matchmakingBridge.onGameOver?.(match);
}

function updateOnlineUiState() {
    // オンライン対戦のUI一式（#online-settings など）は /online/ のページにしか無い。
    // ここで丸ごと return すると、新規対局ボタンや手番ラジオの制御まで止まってしまうので、
    // オンライン対戦だけの要素は個別に null チェックする（下の friendActionsElement 等と同じ流儀）
    if (!resignButton) return;

    const matchStarted = isMatchStarted(onlineState.match);
    const matchActive = matchStarted && !onlineState.match?.game_over;
    // だれかと対戦の待機中はロビー扱いにしない（盤を見せ、設定パネルは隠す）
    const seeking = matchmakingBridge.isSeeking?.() === true;

    // Lobby – the board area (with move counter / controls) stays hidden via CSS
    // until both players have joined.
    document.body.classList.toggle('online-lobby', isOnlineMode() && !matchStarted && !seeking);

    // Board cursor – show not-allowed cursor before the match starts in online mode.
    // 待機中の詰めチャレンジが盤を使っている間は通常カーソルに戻す
    boardElement.classList.toggle(
        'online-waiting',
        isOnlineMode() && !matchStarted && !matchmakingBridge.claimsBoard?.(),
    );

    // Settings visibility – hide the entire panel once both players have joined.
    // It stays hidden even after game_over; it reappears when the user leaves the room.
    if (onlineSettingsElement) {
        onlineSettingsElement.style.display =
            (isOnlineMode() && !matchStarted && !seeking) ? 'block' : 'none';
    }
    matchmakingBridge.onLobbyVisibilityChange?.(
        isOnlineMode() && !matchStarted && !seeking && !onlineState.joining,
    );

    // 招待URLから参加中の側には設定・招待ボタンを出さない（ステータスのみ）
    const hideFriendControls = Boolean(onlineState.joining);
    if (friendActionsElement) {
        friendActionsElement.style.display = hideFriendControls ? 'none' : '';
    }
    if (friendSettingsElement) {
        friendSettingsElement.style.display = hideFriendControls ? 'none' : '';
    }

    // Resign button only when a game is active (both joined and not ended)
    resignButton.style.display = (isOnlineMode() && matchActive) ? 'inline-block' : 'none';

    // The AI preference remains editable in every mode and never changes the online side.
    aiPlayerSideRadios.forEach(r => { r.disabled = false; });

    // Reset button is not used in online mode.
    if (resetButton) {
        if (isOnlineMode()) {
            resetButton.style.display = 'none';
        } else {
            resetButton.style.display = '';
            resetButton.textContent = '新規対局';
        }
    }

    // Online status text
    // このステータス欄（#online-status）は上で隠している #online-settings の中にあるので、
    // 対局が始まるとパネルごと消える。つまり文言が要るのは対局前の3状態だけ。
    // 対局中の手番と切断は対局者バー（updatePlayerBars）が受け持つ
    if (isOnlineMode()) {
        const match = onlineState.match;
        if (onlineState.joining) {
            setOnlineStatus('接続中…');
        } else if (!onlineState.roomCode) {
            setOnlineStatus('招待URLをコピーするか、QRコードで友達を招待できます。');
        } else if (match && !isMatchStarted(match)) {
            setOnlineStatus('招待URLを相手に共有してください。相手が参加すると自動で対局が始まります。');
        }
    }

    updatePlayerBars();
    updateClockUi();
}

/** 切断中の残り秒数。切断していない・期限が壊れているときは null */
function disconnectRemainingSeconds(dcInfo) {
    if (!dcInfo || !dcInfo.side || !dcInfo.deadline) return null;
    const deadlineMs = Date.parse(dcInfo.deadline);
    if (!Number.isFinite(deadlineMs)) return null;
    return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
}

// 対局者バー。オンライン対戦（友達対戦・だれかと対戦）で対局が始まってからだけ出す。
// AI対戦と詰将棋では出さないので、盤の高さは今までどおり
function updatePlayerBars() {
    const match = onlineState.match;
    // だれかと対戦の待機中は、名前欄の場所に盤の見出しが出ている。対局の状態が先に届いても、
    // 見出しを畳むとき（online-match.js の setPhase）まで出さない（両方出ると盤が下へずれる）
    const show = isOnlineMode() && isMatchStarted(match) && Boolean(onlineState.side)
        && matchmakingBridge.isSeeking?.() !== true;
    const dcInfo = onlineState.disconnectInfo || { side: null, deadline: null };
    const dcRemainSec = match && match.game_over ? null : disconnectRemainingSeconds(dcInfo);

    [SENTE, GOTE].forEach((side) => {
        const bar = playerBarElements[side];
        if (!bar) return;
        bar.hidden = !show;
        if (!show) return;

        const isMine = side === onlineState.side;
        const nameElement = playerBarNameElements[side];
        if (nameElement) {
            // 指した手の返事が遅れているあいだは、自分の名前の代わりに「送信中…」（時計は隠さない）
            // 確定・取り消し・部屋の移動で先読みが消えたら、返事を待っている途中でも出さない
            const sending = isMine && onlineState.moveSending && Boolean(onlineState.optimisticSnapshot);
            nameElement.textContent = sending
                ? '送信中…'
                : isMine
                    ? getMyBarLabel(match, onlineState.side)
                    : getOpponentBarLabel(match, onlineState.side);
            nameElement.classList.toggle('is-sending', sending);
        }

        // 「︙」は人の相手で、ブロックか通報がまだできるときだけ。出ている間は名前の行と切断の帯の右を空ける
        const hasMenu = !isMine && matchmakingBridge.hasOpponentMenu?.() === true;
        bar.classList.toggle('has-menu', hasMenu);
        const menuElement = playerBarMenuElements[side];
        if (menuElement) menuElement.hidden = !hasMenu;

        const alertElement = playerBarAlertElements[side];
        if (alertElement) {
            const disconnected = dcRemainSec !== null && dcInfo.side === side;
            alertElement.hidden = !disconnected;
            // 隠すときに文言も消す。次の切断でまた読み上げてもらうため（同じ文言のままだと変化にならない）
            renderDisconnectAlert(alertElement, isMine, disconnected ? dcRemainSec : null);
        }
    });

    updatePlayerBarTurn();
}

// 切断中の帯。名前の行に重ねるので、誰の名前かはバーの位置で分かる＝文言に名前は入れない
// （名前を入れると狭い端末で折り返し、盤がずれてしまう）。
// 読み上げは文言だけにして、毎秒変わる秒数は aria-hidden 側に置く。
// そうしないと最大60秒間、1秒ごとに同じ文が読み上げられ続ける
function renderDisconnectAlert(alertElement, isMine, remainSec) {
    const textElement = alertElement.querySelector('.player-bar-alert-text');
    const countElement = alertElement.querySelector('.player-bar-alert-count');
    const sentence = remainSec === null ? '' : `${isMine ? 'あなた' : '相手'}の接続が切れています`;
    if (textElement && textElement.textContent !== sentence) {
        textElement.textContent = sentence;
    }
    if (countElement) {
        countElement.textContent = remainSec === null ? '' : ` ・ 残り${remainSec}秒`;
    }
}

// 時計と対局者バーの明暗が示す手番。指した手がサーバーに確定するまで（先読み表示のあいだ）は
// 指した側のまま。先に相手の時計を動かすと、届いていない手を「指せた」と誤解させる（設計書 §14）。
// 盤・持ち駒レーンの札・棋譜バーは先読みした局面どおり相手の手番を示す（札まで戻すと「もう一度指せる」と読まれる）
function onlineClockTurn() {
    return onlineState.optimisticSnapshot ? onlineState.optimisticSnapshot.currentPlayer : currentPlayer;
}

// 手番側のバーを淡く光らせる。明暗の主役は持ち駒レーンの先手/後手の札のままなので、
// こちらは背景を少し変えるだけに留める
function updatePlayerBarTurn() {
    const match = onlineState.match;
    const active = isOnlineMode() && isMatchStarted(match) && !match.game_over;
    const turn = onlineClockTurn();
    [SENTE, GOTE].forEach((side) => {
        playerBarElements[side]?.classList.toggle('is-active', active && turn === side);
    });
}

// 部屋の遅延作成: 招待URLコピー／QRボタンの初回押下時に、その時点の
// 設定（手番・持ち時間）で部屋を作る。作成済みなら何もしない。
async function ensureFriendRoom() {
    if (onlineState.roomCode && onlineState.token) return true;
    if (onlineState.submitting) return false;
    const epoch = onlineState.roomEpoch;
    onlineState.submitting = true;
    try {
        setOnlineStatus('接続中…');
        const uid = getOnlineUid();
        const res = await onlineApi('/rooms', {
            method: 'POST',
            body: { uid, displayName: getStoredPlayerName(), side: getFriendSidePref(), tc: getFriendTcPref(),
                handicap: getFriendHandicap(), handicap_by: getFriendHandicapBy() },
        });
        if (onlineState.roomEpoch !== epoch) return false;
        if (!res?.ok || !res.match || !res.token) throw new Error(res?.error?.code || 'create_room_failed');
        onlineState.token = res.token;
        onlineState.roomCode = res.match.room_code;
        setUrlRoom(res.match.room_code);
        applyOnlineMatch(res.match, {
            source: 'create',
            roomEpoch: epoch,
            expectedRoomCode: res.match.room_code,
            disconnect: res.disconnect || null,
            yourSide: res.yourSide || null,
        });
        onlineConnectWs();
        return true;
    } catch (e) {
        console.error('ensureFriendRoom failed:', e);
        if (onlineState.roomEpoch === epoch) {
            recordOnlineIssue('create_failed', onlineFailureCode(e, ['rate_limited']));
            alert('部屋の作成に失敗しました。通信状況を確認して再試行してください。');
        }
        return false;
    } finally {
        onlineState.submitting = false;
        updateOnlineUiState();
    }
}

// 設定変更をサーバーへ同期。部屋作成前はlocalStorage保存のみ。
// 手番が変わった場合はサーバーが席を移動して旧WSを4001で閉じるため、
// 返却された新トークンに差し替えて再接続する。
async function onFriendSettingsChanged() {
    saveFriendPrefs();
    if (!onlineState.roomCode || !onlineState.token) return;
    if (isMatchStarted(onlineState.match)) return; // 参加後は変更不可（UIも非表示）
    if (onlineState.settingsBusy) return;
    const epoch = onlineState.roomEpoch;
    const roomCode = onlineState.roomCode;
    const prevSide = onlineState.side;
    onlineState.settingsBusy = true;
    setFriendControlsDisabled(true);
    try {
        const res = await onlineApi(`/rooms/${encodeURIComponent(roomCode)}/settings`, {
            method: 'POST',
            body: { side: getFriendSidePref(), tc: getFriendTcPref(),
                handicap: getFriendHandicap(), handicap_by: getFriendHandicapBy() },
        });
        if (onlineState.roomEpoch !== epoch || onlineState.roomCode !== roomCode) return;
        if (res?.ok && res.match) {
            if (res.token) onlineState.token = res.token; // 再接続より先に差し替える
            applyOnlineMatch(res.match, {
                source: 'settings',
                roomEpoch: epoch,
                expectedRoomCode: roomCode,
                disconnect: res.disconnect || null,
                yourSide: res.yourSide || null,
            });
            if (res.yourSide && res.yourSide !== prevSide) {
                onlineConnectWs();
            }
        } else if (res?.error?.code === 'match_started') {
            // 変更中に相手が参加した: 最新状態を取り直して対局へ
            const latest = await onlineApi(`/rooms/${encodeURIComponent(roomCode)}/state`);
            if (onlineState.roomEpoch === epoch && latest?.ok && latest.match) {
                applyOnlineMatch(latest.match, {
                    source: 'refresh',
                    roomEpoch: epoch,
                    expectedRoomCode: roomCode,
                    disconnect: latest.disconnect || null,
                    yourSide: latest.yourSide || null,
                });
            }
        } else {
            alert('設定の変更に失敗しました。通信状況を確認してください。');
        }
    } catch (e) {
        console.error('onFriendSettingsChanged failed:', e);
        alert('設定の変更に失敗しました。通信状況を確認してください。');
    } finally {
        onlineState.settingsBusy = false;
        setFriendControlsDisabled(false);
        syncFriendControlsFromMatch(); // サーバー保存値へ表示を合わせ直す
        updateOnlineUiState();
    }
}

// 招待URLから入れなかったときの案内。理由ごとに、次にどうすればよいかまで書く
// （理由を問わず「URLが正しいか確認」だけだと、終局済み・満員のときに何をすればよいか分からない）
const JOIN_NEW_INVITE_HINT = 'どちらかが新しい招待URLを作成して、相手に送ってください。';
const JOIN_FAILURE_MESSAGES = {
    game_over: `この対局はすでに終了しています。もう一度対局するには、${JOIN_NEW_INVITE_HINT}`,
    room_full: `この部屋はすでに2人がそろっているため、参加できません。対局するには、${JOIN_NEW_INVITE_HINT}`,
    not_found: `部屋が見つかりませんでした。招待URLの有効期限（24時間）が切れているか、URLが正しくない可能性があります。${JOIN_NEW_INVITE_HINT}`,
    bad_room_code: '招待URLが正しくありません。URLが途中で切れていないか確認してください。',
    rate_limited: 'アクセスが集中しています。少し待ってから、もう一度お試しください。',
    network: '通信できませんでした。通信状況を確認して、もう一度お試しください。',
    other: '参加できませんでした。時間をおいて、もう一度お試しください。',
};

async function previewFriendInvite(roomCode, message = '') {
    if (!friendInviteModal || onlineState.submitting) return;
    const code = String(roomCode || '').trim().toUpperCase();
    const epoch = onlineState.roomEpoch;
    friendInvitePreview = null;
    const target = document.getElementById('friend-invite-conditions');
    const status = document.getElementById('friend-invite-status');
    const join = document.getElementById('friend-invite-join');
    target.replaceChildren();
    status.textContent = '対局条件を確認しています…';
    join.textContent = 'この条件で参加する';
    join.disabled = true;
    openFriendModal(friendInviteModal);
    try {
        const result = await onlineApi(`/rooms/${encodeURIComponent(code)}/info?uid=${encodeURIComponent(getOnlineUid())}`);
        if (onlineState.roomEpoch !== epoch || openFriendModalElement !== friendInviteModal) return;
        if (!result?.ok || !result.room) throw new Error(result?.error?.code || 'not_found');
        const room = result.room;
        if (room.rejoining) {
            closeFriendModals();
            await onlineJoinRoom(code);
            return;
        }
        friendInvitePreview = { code, revision: room.revision };
        const initial = KifuCore.normalizeInitialPosition(room.initial_position);
        const def = KifuCore.HANDICAPS.find(h => h.id === initial.handicap);
        const first = initial.firstPlayer === room.host_side ? '招待した人' : 'あなた';
        const conditions = [
            ['駒落ち', initial.handicap === 'none' ? 'なし（平手）'
                : `${room.handicap_by === 'guest' ? 'あなた' : '招待した人'}が${def.label}`],
            ['最初に指す人', first],
            ['時間制限', FRIEND_TC_OPTIONS[onlineTimeControlValue(room)] || FRIEND_TC_OPTIONS.none],
        ];
        for (const [label, value] of conditions) {
            const row = document.createElement('p');
            const term = document.createElement('span'); term.textContent = label;
            const text = document.createElement('strong'); text.textContent = value;
            row.append(term, text); target.appendChild(row);
        }
        status.textContent = room.joinable ? message : JOIN_FAILURE_MESSAGES[room.game_over ? 'game_over' : 'room_full'];
        join.disabled = !room.joinable;
    } catch (error) {
        if (onlineState.roomEpoch !== epoch || openFriendModalElement !== friendInviteModal) return;
        const failure = onlineFailureCode(error, Object.keys(JOIN_FAILURE_MESSAGES));
        status.textContent = JOIN_FAILURE_MESSAGES[failure];
        if (['network', 'rate_limited', 'other'].includes(failure)) {
            friendInvitePreview = { code };
            join.textContent = 'もう一度確認する';
            join.disabled = false;
        }
    }
}

async function onlineJoinRoom(roomCode, expectedRevision) {
    if (onlineState.submitting) return;
    const epoch = onlineState.roomEpoch;
    onlineState.submitting = true;
    onlineState.joining = true; // 参加中はカードをステータス表示のみにする
    const joinButton = document.getElementById('friend-invite-join');
    if (joinButton) joinButton.disabled = true;
    if (openFriendModalElement === friendInviteModal) {
        document.getElementById('friend-invite-status').textContent = '参加しています…';
    }
    updateOnlineUiState();
    try {
        setOnlineStatus('接続中…');
        const uid = getOnlineUid();
        const normalizedCode = String(roomCode || '').trim().toUpperCase();
        const res = await onlineApi(`/rooms/${encodeURIComponent(normalizedCode)}/join`, {
            method: 'POST',
            body: { uid, displayName: getStoredPlayerName(),
                ...(expectedRevision === undefined ? {} : { expectedRevision }) },
        });
        if (onlineState.roomEpoch !== epoch) return;
        if (!res?.ok || !res.match || !res.token) throw new Error(res?.error?.code || 'join_room_failed');
        onlineState.token = res.token;
        onlineState.roomCode = res.match.room_code;
        friendInvitePreview = null;
        closeFriendModals();
        setUrlRoom(res.match.room_code);
        applyOnlineMatch(res.match, {
            source: 'join',
            roomEpoch: epoch,
            expectedRoomCode: res.match.room_code,
            disconnect: res.disconnect || null,
            yourSide: res.yourSide || null,
        });
        // The WebSocket pushes the latest state immediately after connecting,
        // so no extra state request is needed.
        onlineConnectWs();
    } catch (e) {
        if (onlineState.roomEpoch !== epoch) return;
        console.error('onlineJoinRoom failed:', e);
        const code = onlineFailureCode(e, [...Object.keys(JOIN_FAILURE_MESSAGES), 'join_conflict']);
        if (code === 'join_conflict') {
            onlineState.submitting = false;
            await previewFriendInvite(roomCode, '対局条件が変更されました。確認して参加してください。');
            return;
        }
        recordOnlineIssue('join_failed', code);
        if (openFriendModalElement === friendInviteModal) {
            document.getElementById('friend-invite-status').textContent = JOIN_FAILURE_MESSAGES[code];
            joinButton.disabled = code === 'room_full' || code === 'game_over' || code === 'not_found';
        } else {
            alert(JOIN_FAILURE_MESSAGES[code]);
        }
    } finally {
        onlineState.submitting = false;
        onlineState.joining = false;
        updateOnlineUiState();
        // 🔴 submitting を立てたまま applyOnlineMatch() が盤を描いているので、ここで描き直す。
        // 忘れると、招待URLの部屋に入り直したとき自分の手番なのに盤の印も持ち駒の色も出ない
        renderBoard();
    }
}

/**
 * Apply a move optimistically on the client side for immediate visual feedback.
 * Saves a snapshot of the current board state so we can roll back if the server rejects.
 */
function applyOptimisticMove(move) {
    // Save snapshot for rollback
    onlineState.optimisticSnapshot = {
        board: deepCopyBoard(board),
        capturedPieces: deepCopyCaptured(capturedPieces),
        currentPlayer,
        moveCount,
        lastMove,
        isCheck,
        gameOver,
        lastUsiLen: onlineState.lastUsiLen,
    };

    if (move.type === 'move') {
        const { fromX, fromY, toX, toY, promote } = move;
        const movingPiece = { ...board[fromY][fromX] };
        const captured = board[toY][toX];

        // Apply promotion
        if (promote && pieceInfo[movingPiece.type]?.canPromote) {
            movingPiece.type = pieceInfo[movingPiece.type].promoted;
        }

        // Update board
        board[toY][toX] = movingPiece;
        board[fromY][fromX] = null;

        // Update king cache
        if (movingPiece.type === KING) {
            kingPosCache[movingPiece.owner] = { x: toX, y: toY };
        }

        lastMove = { x: toX, y: toY };

        // Handle capture
        if (captured) {
            let capturedType = captured.type;
            if (pieceInfo[capturedType]?.base) {
                capturedType = pieceInfo[capturedType].base;
            }
            capturedPieces[currentPlayer][capturedType]++;
        }
    } else if (move.type === 'drop') {
        const { pieceType, toX, toY } = move;
        capturedPieces[currentPlayer][pieceType]--;
        board[toY][toX] = { type: pieceType, owner: currentPlayer };
        lastMove = { x: toX, y: toY };
    }

    // Switch turn
    currentPlayer = (currentPlayer === SENTE) ? GOTE : SENTE;
    moveCount++;

    // Check/check message
    isCheck = isKingInCheck(currentPlayer);
    recomputeKingPosCache();

    if (isCheck) showCheckNotice();

    playPieceSound();

    selectedPiece = null;
    validMoves = [];
    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateOnlineUiState();
}

/**
 * Roll back an optimistic move by restoring the saved snapshot.
 */
function rollbackOptimisticMove() {
    const snap = onlineState.optimisticSnapshot;
    if (!snap) return;
    board = deepCopyBoard(snap.board);
    capturedPieces = deepCopyCaptured(snap.capturedPieces);
    currentPlayer = snap.currentPlayer;
    moveCount = snap.moveCount;
    lastMove = snap.lastMove;
    isCheck = snap.isCheck;
    gameOver = snap.gameOver;
    onlineState.lastUsiLen = snap.lastUsiLen;
    recomputeKingPosCache();
    onlineState.optimisticSnapshot = null;

    selectedPiece = null;
    validMoves = [];

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateOnlineUiState();
}

// 指した手の返事が遅れているあいだ true。自分の対局者バーの名前欄が「送信中…」になる
function setMoveSending(on) {
    if (onlineState.moveSending === on) return;
    onlineState.moveSending = on;
    updatePlayerBars();
}

// 指した手の返事待ちを終えて、また指せるようにする。もう終えていれば何もしない
function endPendingMove(pending) {
    if (!pending || onlineState.pendingMove !== pending) return;
    clearTimeout(pending.sendingTimer);
    onlineState.pendingMove = null;
    onlineState.submitting = false;
    setMoveSending(false);
    // 送信に失敗して盤を戻した場合、ここを通るまで「打てない」見た目のまま残る
    syncCapturedDropState();
}

// 指した手の返事を待っているあいだに、部屋の状態が別の経路（張り直した接続・問い合わせ）で届いたとき。
// 返事の来ない古い通り道を待ち続けると、相手の手が届いて自分の番に見えるのに、駒を動かせないまま
// 時間切れになる（2026-10-16 の報告。ローカルで再現）
function settlePendingMoveBy(match, source) {
    const pending = onlineState.pendingMove;
    if (!pending || source === 'submit-move' || match.room_code !== pending.roomCode) return;
    if (typeof match.revision !== 'number') return;
    if (match.revision > pending.expectedRevision) {
        // サーバーはこの手（かその先の局面）を持っている。返事を待たずに終え、遅れて届く返事は捨てる
        endPendingMove(pending);
        return;
    }
    // まだサーバーに届いていない。予備の送信の返事が無いまま張り直せたら、その接続で送り直す。
    // 前提の版が同じなので、予備の送信が先に届いていれば競合として断られ、二重には指されない
    // 送り直しは接続ごとに1回（その接続もまた切れたら、次に張り直した接続で送る）
    if (source !== 'ws' || !pending.awaitingHttp || pending.resentWs === onlineState.ws || match.game_over) return;
    pending.resentWs = onlineState.ws;
    onlineWsRequest({ type: 'move', ...pending.body }, ONLINE_MOVE_ACK_TIMEOUT_MS)
        .then((res) => {
            if (onlineState.pendingMove !== pending || !res?.match) return;
            applyOnlineMatch(res.match, { source: 'resend', roomEpoch: pending.epoch, expectedRoomCode: pending.roomCode });
        })
        .catch((e) => {
            // 返事の来ない接続は見限って張り直す（最初の送信と同じ）。それ以外は予備の送信の返事を待つ
            if (e?.message === 'ws_timeout') abandonOnlineWs();
        });
}

async function onlineSubmitMove(move) {
    // 指した瞬間に秒読みを止める。250msの巡回を待つと、指した後に1つ余計に読むことがある
    stopByoyomiVoice();
    // ローカル対局（COM戦・チュートリアル）や詰めチャレンジ中は online-match.js が引き取る
    if (matchmakingBridge.interceptMove?.(move)) return;
    if (!onlineState.roomCode || !onlineState.match) return;
    if (onlineState.submitting) return;
    const roomCode = onlineState.roomCode;
    const epoch = onlineState.roomEpoch;
    onlineState.submitting = true;
    const pending = {
        roomCode,
        epoch,
        expectedRevision: onlineState.match.revision || 0,
        body: null,
        awaitingHttp: false, // 予備の送信（HTTP）の返事を待っている
        resentWs: null, // 送り直しに使った接続
        sendingTimer: null,
    };
    onlineState.pendingMove = pending;
    // 返事より先に、別の経路で届いた状態で決着した（または部屋を抜けた）
    const settledElsewhere = () => onlineState.pendingMove !== pending;
    const postMove = async () => {
        pending.awaitingHttp = true;
        try {
            return await onlineApi(`/rooms/${roomCode}/move`, { method: 'POST', body: pending.body });
        } finally {
            pending.awaitingHttp = false;
        }
    };

    // --- Optimistic UI: apply move locally before server round-trip ---
    applyOptimisticMove(move);
    // 返事が遅れたときだけ「送信中…」を出す。普段は0.05秒前後で返るので出ない
    pending.sendingTimer = setTimeout(() => setMoveSending(true), ONLINE_MOVE_SENDING_HINT_MS);

    try {
        // だれかと対戦では、手番中に別の画面へ切り替えた回数と時間を添える（対局記録用）
        const away = onlineState.match.match_type === 'matchmaking' ? matchmakingBridge.awayStats?.() : null;
        pending.body = { expectedRevision: pending.expectedRevision, move, ...away };
        let res;
        if (onlineState.wsReady && onlineState.ws?.readyState === WebSocket.OPEN) {
            try {
                res = await onlineWsRequest({ type: 'move', ...pending.body }, ONLINE_MOVE_ACK_TIMEOUT_MS);
            } catch (wsErr) {
                // 返事の来ない接続は黙って死んでいる疑いが強いので、見限って張り直す
                if (wsErr?.message === 'ws_timeout') abandonOnlineWs();
                if (settledElsewhere()) return;
                // WS dropped mid-request: retry once over HTTP. If the move was
                // already applied, the server answers revision_conflict and the
                // authoritative state (which contains our move) is re-applied.
                res = await postMove();
            }
        } else {
            res = await postMove();
        }
        // 返事を待つあいだに別の経路で決着した（盤はもう最新）。遅れて届いた返事は捨てる
        if (settledElsewhere()) return;
        // Ignore stale results if we left/switched rooms while awaiting the request.
        if (onlineState.roomEpoch !== epoch || onlineState.roomCode !== roomCode) {
            onlineState.optimisticSnapshot = null;
            return;
        }
        if (res?.ok === false && res?.error?.code === 'not_found') {
            rollbackOptimisticMove();
            await onlineLeaveRoom({ resignIfActive: false });
            alert('部屋の有効期限が切れました。');
            return;
        }
        if (res?.ok && res.match) {
            // Server confirmed – applyOnlineMatch will detect the optimistic snapshot
            // and skip redundant re-rendering.
            applyOnlineMatch(res.match, { source: 'submit-move', roomEpoch: epoch, expectedRoomCode: roomCode });
        } else {
            // Conflict or rejection: rollback and refresh state.
            // 返事待ちは先に終える（戻した盤に動かせる駒の印を出し、取り直しの通信が固まっても指せるように）
            endPendingMove(pending);
            rollbackOptimisticMove();
            let latestMatch = res?.match || null;
            let latestDisconnect = res?.disconnect || null;
            if (!latestMatch) {
                const latestRes = await onlineApi(`/rooms/${roomCode}/state`);
                latestMatch = latestRes?.match || null;
                latestDisconnect = latestRes?.disconnect || null;
            }
            if (latestMatch) {
                applyOnlineMatch(latestMatch, {
                    source: 'refresh',
                    roomEpoch: epoch,
                    expectedRoomCode: roomCode,
                    disconnect: latestDisconnect,
                });
            }
        }
    } catch (e) {
        if (settledElsewhere()) return;
        console.error('onlineSubmitMove failed:', e);
        // Rollback optimistic move on network error.
        endPendingMove(pending);
        rollbackOptimisticMove();
        alert('手の送信に失敗しました。通信状況を確認してください。');
        try {
            const latest = await onlineApi(`/rooms/${roomCode}/state`);
            if (latest?.ok && latest.match) {
                applyOnlineMatch(latest.match, {
                    source: 'refresh',
                    roomEpoch: epoch,
                    expectedRoomCode: roomCode,
                    disconnect: latest.disconnect || null,
                });
            }
        } catch (e2) {
            // ignore
        }
    } finally {
        endPendingMove(pending);
    }
}

async function onlineResign() {
    // ローカル対局（COM戦・チュートリアル）の投了は online-match.js が引き取る
    if (matchmakingBridge.interceptResign?.()) return;
    if (!onlineState.roomCode || !onlineState.match) return;
    if (onlineState.submitting) return;
    const roomCode = onlineState.roomCode;
    const epoch = onlineState.roomEpoch;
    onlineState.submitting = true;
    try {
        const expectedRevision = onlineState.match.revision || 0;
        let res;
        if (onlineState.wsReady && onlineState.ws?.readyState === WebSocket.OPEN) {
            try {
                res = await onlineWsRequest({ type: 'resign', expectedRevision });
            } catch (wsErr) {
                res = await onlineApi(`/rooms/${roomCode}/resign`, {
                    method: 'POST',
                    body: { expectedRevision },
                });
            }
        } else {
            res = await onlineApi(`/rooms/${roomCode}/resign`, {
                method: 'POST',
                body: { expectedRevision },
            });
        }
        // Ignore stale results if we left/switched rooms while awaiting the request.
        if (onlineState.roomEpoch !== epoch || onlineState.roomCode !== roomCode) return;
        if (res?.ok === false && res?.error?.code === 'not_found') {
            await onlineLeaveRoom({ resignIfActive: false });
            alert('部屋の有効期限が切れました。');
            return;
        }
        if (res?.ok && res.match) {
            applyOnlineMatch(res.match, { source: 'resign', roomEpoch: epoch, expectedRoomCode: roomCode });
        }
    } catch (e) {
        console.error('onlineResign failed:', e);
        alert('投了に失敗しました。通信状況を確認してください。');
    } finally {
        onlineState.submitting = false;
        syncCapturedDropState(); // 投了が失敗して対局が続く場合、ここを通らないと打てない見た目のまま残る
    }
}

async function onlineLeaveRoom({ resignIfActive = false } = {}) {
    // Invalidate any in-flight online async work for the current room.
    onlineState.roomEpoch += 1;
    try {
        if (resignIfActive && isMatchStarted(onlineState.match) && !onlineState.match?.game_over) {
            await onlineResign();
        }
    } finally {
        stopOnlineWs();
        stopOnlinePolling();
        stopClockTicker();
        // 抜けた部屋の手の返事が後から届いても、次の部屋の送信中の手に触らせない
        endPendingMove(onlineState.pendingMove);
        onlineState.submitting = false;
        onlineState.roomCode = null;
        onlineState.match = null;
        onlineState.side = null;
        onlineState.token = null;
        onlineState.wsFailures = 0;
        onlineState.wsBackoffMs = 1000;
        onlineState.appliedRevision = -1;
        onlineState.lastUsiLen = 0;
        onlineState.usiMoves = [];
        onlineState.matchFoundTracked = false; // 次の対局成立をまた数えられるようにする
        matchmakingBridge.onLeaveRoom?.();
        onlineState.lastGameOverRevisionShown = null;
        onlineState.matchStartShown = false;
        onlineState.disconnectInfo = { side: null, deadline: null };
        onlineState.optimisticSnapshot = null;
        onlineState.serverSkewMs = 0;
        onlineState.settingsBusy = false;
        onlineState.joining = false;
        setFriendControlsDisabled(false);
        refreshDisconnectTicker();
        setUrlRoom(null);
        updateOnlineUiState();
        // 危険域のまま退室したときに赤いエフェクトが残らないよう、時計表示も片付ける
        updateClockUi();
        hideGameOverDialog();
        clearSelection();
        initializeBoard();
    }
}

// 画像のキャッシュ（画像モードの場合のみロード）
const pieceImageCache = {};

// 駒の種類 (内部表現)
const KING = 'OU';
const ROOK = 'HI';
const BISHOP = 'KA';
const GOLD = 'KI';
const SILVER = 'GI';
const KNIGHT = 'KE';
const LANCE = 'KY';
const PAWN = 'FU';
// 成り駒
const PROMOTED_ROOK = '+HI'; // 龍
const PROMOTED_BISHOP = '+KA'; // 馬
const PROMOTED_SILVER = '+GI'; // 成銀
const PROMOTED_KNIGHT = '+KE'; // 成桂
const PROMOTED_LANCE = '+KY'; // 成香
const PROMOTED_PAWN = '+FU'; // と金

// 駒の表示名
const pieceNames = {
    [KING]: '玉', [ROOK]: '飛', [BISHOP]: '角', [GOLD]: '金', [SILVER]: '銀', [KNIGHT]: '桂', [LANCE]: '香', [PAWN]: '歩',
    [PROMOTED_ROOK]: '竜', [PROMOTED_BISHOP]: '馬', [PROMOTED_SILVER]: '全', [PROMOTED_KNIGHT]: '圭', [PROMOTED_LANCE]: '杏', [PROMOTED_PAWN]: 'と'
};

// 駒の画像ファイル名マッピング
const pieceImageFiles = {
    [KING]: 'ou.jpg', [ROOK]: 'hi.jpg', [BISHOP]: 'kaku.jpg', [GOLD]: 'kin.jpg',
    [SILVER]: 'gin.jpg', [KNIGHT]: 'kei.jpg', [LANCE]: 'kyo.jpg', [PAWN]: 'fu.jpg',
    [PROMOTED_ROOK]: 'ryu.jpg', [PROMOTED_BISHOP]: 'uma.jpg',
    [PROMOTED_SILVER]: 'narigin.jpg', [PROMOTED_KNIGHT]: 'narikei.jpg',
    [PROMOTED_LANCE]: 'narikyo.jpg', [PROMOTED_PAWN]: 'to.jpg'
};

// 駒の基本情報
const pieceInfo = {
    [KING]: { name: '玉', canPromote: false },
    [ROOK]: { name: '飛', canPromote: true, promoted: PROMOTED_ROOK },
    [BISHOP]: { name: '角', canPromote: true, promoted: PROMOTED_BISHOP },
    [GOLD]: { name: '金', canPromote: false },
    [SILVER]: { name: '銀', canPromote: true, promoted: PROMOTED_SILVER },
    [KNIGHT]: { name: '桂', canPromote: true, promoted: PROMOTED_KNIGHT },
    [LANCE]: { name: '香', canPromote: true, promoted: PROMOTED_LANCE },
    [PAWN]: { name: '歩', canPromote: true, promoted: PROMOTED_PAWN },
    [PROMOTED_ROOK]: { name: '竜', canPromote: false, base: ROOK },
    [PROMOTED_BISHOP]: { name: '馬', canPromote: false, base: BISHOP },
    [PROMOTED_SILVER]: { name: '全', canPromote: false, base: SILVER },
    [PROMOTED_KNIGHT]: { name: '圭', canPromote: false, base: KNIGHT },
    [PROMOTED_LANCE]: { name: '杏', canPromote: false, base: LANCE },
    [PROMOTED_PAWN]: { name: 'と', canPromote: false, base: PAWN }
};

function getPieceDisplayLabel(pieceType, owner) {
    if (pieceType === KING) {
        return owner === SENTE ? '玉' : '王';
    }
    return pieceNames[pieceType] || '?';
}

// ゲーム状態
let board = []; // 9x9の盤面, board[y][x] = { type: 'FU', owner: 'sente' } or null
let capturedPieces = {
    [SENTE]: {}, // { 'FU': 1, 'KY': 0, ... }
    [GOTE]: {}
};
let currentPlayer = SENTE;
let moveCount = 0;
let selectedPiece = null; // { x, y, piece } (盤上) or { owner, type } (持ち駒)
let validMoves = []; // 移動可能なマスのリスト [{x, y}]
// 直近に選んだ駒と、そのとき盤に出した移動先。フィードバックの調査にだけ使う
// （「行けるのに出てこない」系の報告で、実際に何を表示していたかを残すため）。
let lastSelection = null;

// --- 動かせない理由の案内（設定でOFFにできる。初期値ON） ---
// 「その手を指すと自玉が取られる」ときだけ出す。二歩・行き所のない駒・打ち歩詰め・
// 自駒で塞がっている、といった理由では何も出さない（盤を静かに保つため）。
let moveHintEnabled = true;
// { text, attackers: [{x, y, type}], kingPos: {x, y}|null, refuse: {x, y}|null }
let moveHintState = null;
let moveHintHideTimer = null;
// 文章を出しているか。盤に重ねているので、印（赤い枠・利き筋）より先に文章だけ引っ込める
let moveHintTextVisible = false;
// 盤に重ねる以上、文章を出しっぱなしにすると駒が隠れる。数秒で必ず引っ込める
// （詰将棋の「不正解」トーストと同じ長さ。shogi-tsume.js の TSUME_TOAST_MS.bad）
const MOVE_HINT_AUTO_HIDE_MS = 4000;
// 文章を画面の端からこれだけは離す。盤を上へスクロールしたとき、ここで止まって追従する
const MOVE_HINT_SCREEN_MARGIN = 12;
// 盤の内側の余白
const MOVE_HINT_BOARD_MARGIN = 8;
let moveHintFollowActive = false;
let moveHintFollowFrame = 0;
let isCheck = false; // 現在王手がかかっているか
let checkmate = false; // 現在詰んでいるか
let gameOver = false;
let promoteMoveInfo = null; // 成り選択中の移動情報 { fromX, fromY, toX, toY, piece }
let lastMove = null; // 最後に打った手の位置 { x, y }

// 棋譜関連
let moveHistory = []; // 手の履歴を保存 { board, capturedPieces, currentPlayer, lastMove, moveCount, gameOver, isCheck }
let currentHistoryIndex = -1; // 現在の履歴インデックス
let usiMoveHistory = []; // USI形式の棋譜（moves）を保存
// 棋譜を眺めているだけの状態。true の間は遊びかけの対局を上書きしない（設計書 §12）
let isViewingSharedKifu = false;
// 共有リンク（/?k=…）で開いた画面かどうか。見出し・タブ・盤の向きがこれで変わる
let isSharedKifuLink = false;

// 千日手判定用
let positionHistory = []; // 局面のハッシュを保存
let checkHistory = []; // 各局面で王手だったかを保存

// 計測用。「始めた数」は1手目が指された時点で1回だけ数える（盤を見ただけと区別するため）。
// gameStartFrom は次に始まる対局のきっかけで、initializeBoard が消費して 'new' に戻る
let gameStartFrom = 'new';
let gameStartedFrom = 'new';
let gameStartTracked = false;
let gameStartedAt = 0;
// 終局の計測（game_end）とAI対戦の勝利数を、1局につき1回だけ数えるための印。
// ＜で戻って指し直し、もう一度終局しても数え直さない
let gameEndTracked = false;
let gameWinCounted = false;

// 戦績の保存は終局時だけ。対局中は小さな識別情報を既存の保存局面に添える。
const recordsBootAt = Date.now();
let recordsStorePromise = null;
let recordedGame = null;
const pendingRecordSaves = new Map();
const savedRecordKeys = new Set();

function loadRecordsStore() {
    if (!recordsStorePromise) {
        recordsStorePromise = import('/records-store.js').then(async store => {
            const pendingEnd = recordedGame?.source === 'played' ? recordedGame.completedRecord?.endedAt : null;
            await store.initialize(Number.isSafeInteger(pendingEnd) ? Math.min(recordsBootAt, pendingEnd) : recordsBootAt);
            return store;
        }).catch(error => {
            recordsStorePromise = null;
            throw error;
        });
    }
    return recordsStorePromise;
}

function startRecordedGame(metadata = {}) {
    const id = window.crypto?.randomUUID?.()
        || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    recordedGame = { id, startedAt: Date.now(), source: 'played', ...metadata };
    return recordedGame.id;
}

function restoreRecordedGame(saved) {
    // 旧保存は共有棋譜からの指し継ぎか区別できないため、遡って戦績には入れない。
    recordedGame = saved && typeof saved.id === 'string'
        && Number.isFinite(saved.startedAt)
        && ['played', 'shared', 'imported', 'legacy'].includes(saved.source)
        ? { ...saved } : { source: 'legacy' };
}

function renderRecordsSaveStatus() {
    const failed = [...pendingRecordSaves.values()].filter(job => job.failed);
    let status = document.getElementById('records-save-status');
    if (failed.length === 0) {
        if (status) status.hidden = true;
        return;
    }
    if (!status) {
        status = document.createElement('aside');
        status.id = 'records-save-status';
        status.className = 'records-save-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        const message = document.createElement('span');
        message.className = 'records-save-message';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'records-save-retry';
        retry.textContent = '再試行';
        retry.addEventListener('click', () => {
            for (const job of pendingRecordSaves.values()) {
                if (job.failed && !job.saving) saveRecordJob(job);
            }
        });
        status.append(message, retry);
    }
    const saving = failed.some(job => job.saving);
    status.querySelector('.records-save-message').textContent = saving
        ? '戦績を保存しています…'
        : '戦績を保存できませんでした。この画面を開いたまま再試行してください。';
    status.querySelector('.records-save-retry').disabled = saving;
    status.hidden = false;
    // 🔴 スクロールする枠の**先頭**に入れる。「次のゲームへ」側に入れると、その高さのぶん
    //    ボタンが押し下げられて画面の外へ出てしまう。先頭なら開いた時点で必ず目に入る
    const host = gameOverDialog?.style.display === 'flex' ? gameResultScroll : null;
    if (host) {
        // 🔴 すでに枠の中にあるときは動かさない。入れ直すと、読み上げが鳴り直したり
        //    「保存しています…」の最中にスクロールが跳ねたりする
        if (status.parentElement !== host) {
            host.prepend(status);
            host.scrollTop = 0; // 下まで送ったあとに届いても、案内が枠の外に隠れないようにする
        }
        syncResultSplitLayout(); // 下端のぼかしの出し入れだけ合わせる
    }
    else if (gameMode === TSUME_MODE) document.getElementById('tsume-panel')?.after(status);
    else document.getElementById('kifu-bar')?.before(status);
}

// 結果の左上の戦績への入口。1局だけだと今の対局しか載っていないので、2局目から出す。
// 保存の前後で2回読むことがあるが、局数は減らないので出す向きにしか変えない。
function renderResultRecordsEntry() {
    if (!gameResultRecordsElement || gameOverDialog?.style.display !== 'flex') return;
    loadRecordsStore().then(store => store.getSummary()).then(summary => {
        if (summary.games >= 2 && gameOverDialog.style.display === 'flex') gameResultRecordsElement.hidden = false;
    }).catch(() => {});
}

function saveRecordJob(job) {
    if (job.saving) return job.saving;
    job.saving = loadRecordsStore().then(store => store[job.method](job.value)).then(saved => {
        pendingRecordSaves.delete(job.key);
        savedRecordKeys.add(job.key);
        if (job.method === 'saveGame') renderResultRecordsEntry();
        requestBackupSync();
        return saved;
    }).catch(() => {
        job.failed = true;
        return false;
    }).finally(() => {
        job.saving = null;
        renderRecordsSaveStatus();
    });
    if (job.failed) renderRecordsSaveStatus();
    return job.saving;
}

function queueRecordSave(method, key, value) {
    if (savedRecordKeys.has(key)) return Promise.resolve(false);
    const pending = pendingRecordSaves.get(key);
    // 同じ終局の再通知で、失敗した保存を何度も自動再試行しない。
    if (pending) return pending.saving || Promise.resolve(false);
    const job = { method, key, value, saving: null, failed: false };
    pendingRecordSaves.set(key, job);
    return saveRecordJob(job);
}

function captureCompletedRecord(metadataOverride = {}) {
    if (isTsumeBoard()) return Promise.resolve(false);
    const metadata = { ...recordedGame, ...metadataOverride };
    if (metadata.source !== 'played' || !metadata.id || !Number.isFinite(metadata.startedAt)) {
        return Promise.resolve(false);
    }
    const key = `game:${metadata.id}`;
    if (savedRecordKeys.has(key) || pendingRecordSaves.has(key)) {
        return pendingRecordSaves.get(key)?.saving || Promise.resolve(false);
    }
    // 終局後の検討で指し手を変えても、最初に完了した対局だけを復旧する。
    if (!isOnlineMode() && recordedGame?.id === metadata.id && recordedGame.completedRecord) {
        return queueRecordSave('saveGame', key, recordedGame.completedRecord);
    }
    if (!gameOver) return Promise.resolve(false);
    const moves = metadata.moves ? metadata.moves.slice()
        : kifuAllMoves().slice(0, kifuCurrentPly());
    const scan = wazaScanCached();
    const scanMatches = scan && moves.every((move, index) => scan.usiMoves[index] === move);
    const waza = metadata.waza || (scanMatches ? scan.hits : []);
    const result = currentResultDialogState;
    const winner = metadata.winner !== undefined ? metadata.winner
        : result.winner === '先手' ? SENTE : result.winner === '後手' ? GOTE : null;
    const reason = metadata.reason || GAME_END_REASON_CODES[result.reason] || 'other';
    const endedAt = metadata.endedAt || Date.now();
    const mode = metadata.mode || (gameMode === 'pvp' ? 'board' : gameMode);
    const player = mode === 'board' ? null
        : metadata.player || (gameMode === 'ai' ? aiPlayerSide : onlineState.side);
    const value = {
        id: metadata.id, startedAt: metadata.startedAt, endedAt, mode, player, winner, reason,
        opponentName: metadata.opponentName || (mode === 'ai' ? 'AI' : ''),
        aiLevel: mode === 'ai' ? metadata.aiLevel || getDifficultyLabel(aiDifficulty) : undefined,
        opponentRank: metadata.opponentRank,
        opponentRating: metadata.opponentRating,
        moves,
        initialPosition: gameInitialPosition(),
        waza: waza.filter(hit => hit.ply > 0 && hit.ply <= moves.length)
            .map(({ id, player, ply }) => ({ id, player, ply })),
        source: metadata.source,
        completed: true,
    };
    // 保存失敗後の再読み込みでも、棋譜・技・勝敗を同じ内容で再試行できるよう一局だけ控える。
    if (!isOnlineMode() && recordedGame?.id === metadata.id && !recordedGame.endedAt) {
        recordedGame = { ...recordedGame, endedAt, winner, reason, completedRecord: value };
        saveToLocalStorage();
    }
    return queueRecordSave('saveGame', key, value);
}

function captureOnlineCompletedRecord(match) {
    if (!match.game_over || isLocalOnlineMatch() || !onlineState.side) return;
    const startedAt = Date.parse(match.started_at);
    const endedAt = Date.parse(match.ended_at);
    // 古い部屋の開始時刻や、相手の公開設定は推測しない。
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || !match.created_at) return;
    const mode = match.match_type === 'invite' ? 'friend' : 'online';
    const opponent = onlineState.side === SENTE ? 'gote' : 'sente';
    const visible = mode === 'online' && match[`${opponent}_rank_visible`] === true;
    captureCompletedRecord({
        id: `online:${match.room_code}:${match.created_at}`,
        startedAt, endedAt, mode, source: 'played', player: onlineState.side,
        winner: match.winner === SENTE || match.winner === GOTE ? match.winner : null,
        reason: match.result_reason || 'other',
        opponentName: match[`${opponent}_name`] || '匿名プレイヤー',
        opponentRank: visible ? onlineRankLabel(match[`${opponent}_rank`]) : null,
        opponentRating: visible ? match[`${opponent}_rating`] : null,
    });
}

function captureTsumeRecord(value) {
    return queueRecordSave('saveTsume', `tsume:${value.date}:${value.problemId}`, { ...value });
}

// COMの進行役も、通常対局と同じ保存入口を使う。
window.ShogiRecordsStart = startRecordedGame;
window.ShogiRecordsCapture = captureCompletedRecord;

function prepareRecordsStorage() {
    const prepare = () => {
        loadRecordsStore().then(store => {
            const uid = storedOnlineUid();
            // 消えていた戦績を戻す（設定と進み具合はページを開いた直後に戻してある）
            if (uid) store.restoreRecords(uid, restoredProfile).then(restored => { if (restored) renderResultRecordsEntry(); }, () => {});
            // 控えの鍵（Cookie）をまだ持っていない人に、最初の控えを送る
            store.seedBackup(getOnlineUid, uid).catch(() => {});
        }).catch(() => {});
        // 保存に失敗したまま再読み込みした、終了済みの通常対局だけ再試行する。
        if (recordedGame?.completedRecord && !isOnlineMode() && !isTsumeBoard()) {
            captureCompletedRecord();
        }
    };
    const schedule = () => {
        if ('requestIdleCallback' in window) window.requestIdleCallback(prepare, { timeout: 3000 });
        else window.setTimeout(prepare, 1500);
    };
    if (document.readyState === 'complete') schedule();
    else window.addEventListener('load', schedule, { once: true });
}

// ---- 保存データが消えていたときの復元と、サーバーへの控え ----
// Safari系（iPhone・iPadの全ブラウザとMacのSafari）は、しばらく触られていないサイトの保存データを
// 自動で消す。サーバーが発行した Cookie は消さないので、番号（uid）を Cookie にも入れてあり、
// ブラウザ内から番号が消えていたらサーバーの控えから戻す。消えたかどうかは端末の中だけで分かるので、
// 消えていない人は何も待たず、通信も増えない。仕組みの本体は src/records/backup.ts と store.ts。
const RESTORE_LOCAL_KEY = 'shogi_restore_local';
const RESTORE_RECORDS_KEY = 'shogi_restore_records';
// 控えを待って駒を並べるのを、これ以上は遅らせない。間に合わなければ次に開いたときにもう一度戻す。
// 🔴 間に合わなかったときにページを自動で読み直さないこと。広告も読み直されてAdSenseのポリシーに触れる
const RESTORE_WAIT_MS = 3000;
// 終局と詰将棋の記録のたびに呼ばれる。続けて呼ばれたら1回にまとめる
const BACKUP_SYNC_DELAY_MS = 2000;
let backupSyncQueued = false;
// ページを開いた直後に取り寄せた控え。戦績は駒を並べ終わった後に、これを使って戻す
let restoredProfile;

function storedOnlineUid() {
    try { return localStorage.getItem('shogi_online_uid'); } catch (_) { return null; }
}

function backupCookieUid() {
    try {
        return document.cookie.match(/(?:^|;\s*)__Host-shogi_uid=([0-9a-zA-Z-]{8,64})(?=;|$)/)?.[1] || null;
    } catch (_) {
        return null;
    }
}

// 🔴 src/records/backup.ts の detectLostStorage と同じ判定。片方だけ変えないこと
// （こちらは駒を並べる前に番号を戻すので、保存用のファイルの読み込みを待たずにここで判定する）
function detectLostStorage() {
    try {
        let uid = localStorage.getItem('shogi_online_uid');
        if (!uid) {
            uid = backupCookieUid();
            if (!uid) return null;
            localStorage.setItem('shogi_online_uid', uid);
            localStorage.setItem(RESTORE_LOCAL_KEY, '1');
            localStorage.setItem(RESTORE_RECORDS_KEY, '1');
        }
        const local = localStorage.getItem(RESTORE_LOCAL_KEY) === '1';
        const records = localStorage.getItem(RESTORE_RECORDS_KEY) === '1';
        return local || records ? { uid, local, records } : null;
    } catch (_) {
        return null;
    }
}

function trackStorageRestore(result, startedAt) {
    const ms = performance.now() - startedAt;
    track('data_restore', { result, wait_bucket: ms < 500 ? '0-0.5s' : ms < 1000 ? '0.5-1s' : ms < 3000 ? '1-3s' : '3s+' });
}

// 駒を並べる前に読んでしまっている設定を、控えから戻した値で読み直す
// （段級位を隠す設定は index.html の先頭、音・段級位・COM対局の設定欄は shogi.js の読み込み時に読んでいる）
function reloadPreferencesReadAtLoad() {
    const rankHidden = isRankHidden();
    document.documentElement.classList.toggle('rank-hidden', rankHidden);
    if (showRankCheckbox) showRankCheckbox.checked = !rankHidden;
    if (botFallbackCheckbox) botFallbackCheckbox.checked = localStorage.getItem(STORAGE_KEY_BOT_FALLBACK) !== '0';
    reloadSoundPreferences();
}

/**
 * 設定と進み具合を控えから戻す。駒を並べる処理（bootGame）はこれを待つ。
 * 戻す必要が無ければ null を返し、何も待たせない。失敗しても reject しない
 */
function restoreLostSettings() {
    const lost = detectLostStorage();
    if (!lost?.local) return null;
    const startedAt = performance.now();
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    const work = Promise.all([
        fetch('/api/backup/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uid: lost.uid, part: 'profile' }),
            signal: controller.signal,
        }).then(res => res.ok ? res.json() : Promise.reject(new Error(`restore_${res.status}`))),
        import('/records-store.js'),
    ]).then(([json, store]) => {
        if (timedOut) return;
        store.applyBackupProfile(json.profile);
        restoredProfile = json.profile;
        reloadPreferencesReadAtLoad();
        trackStorageRestore(json.profile ? 'restored' : 'none', startedAt);
    }).catch(() => {
        if (!timedOut) trackStorageRestore('failed', startedAt);
    });
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, RESTORE_WAIT_MS, 'timeout'); });
    return Promise.race([work, deadline]).then(result => {
        clearTimeout(timer);
        if (result !== 'timeout') return;
        timedOut = true;
        controller.abort();
        trackStorageRestore('timeout', startedAt);
    });
}

const storageRestore = restoreLostSettings();

/** 控えを送る。送る中身は送る時点の最新なので、続けて呼ばれたぶんは最初の1回にまとめてよい */
function requestBackupSync() {
    if (backupSyncQueued) return;
    backupSyncQueued = true;
    setTimeout(() => {
        backupSyncQueued = false;
        loadRecordsStore().then(store => store.syncBackup(storedOnlineUid(), getOnlineUid)).catch(() => {});
    }, BACKUP_SYNC_DELAY_MS);
}

// --- 初期化 ---
function initializeBoard(demoTrigger = 'idle') {
    // AI思考中の場合はキャンセル（リクエストIDを更新して古い結果を無視）
    aiRequestId++;
    clearAiMoveDelayTimer();
    clearAiWatchdog();
    hideAIThinkingIndicator();

    resetWazaState();

    gameStartedFrom = gameStartFrom;
    gameStartFrom = 'new';
    gameStartTracked = false;
    gameStartedAt = 0;
    gameEndTracked = false;
    gameWinCounted = false;
    // AI対戦の駒落ちは、選んだ減らす側から手番を決め直す（棋譜から指し継いだときの手番を次の対局へ持ち越さない）
    const aiPref = localMatchPrefs.ai;
    if (gameMode === 'ai' && !isViewingSharedKifu && aiPref.handicap !== 'none') {
        aiPlayerSide = aiSideForConditions(aiPref);
        updateAiPlayerSideRadios(aiPlayerSide);
    }
    if (gameMode === 'ai' || gameMode === 'pvp') {
        startRecordedGame({ source: isViewingSharedKifu ? 'shared' : 'played' });
    } else {
        recordedGame = null;
    }

    applyBoardOrientation();

    board = Array(9).fill(null).map(() => Array(9).fill(null));
    capturedPieces = { [SENTE]: initCaptured(), [GOTE]: initCaptured() };
    currentPlayer = SENTE;
    moveCount = 0;
    selectedPiece = null;
    validMoves = [];
    lastSelection = null; // 前の対局の選択をフィードバックに持ち越さない
    clearMoveHint();
    isCheck = false;
    checkmate = false;
    gameOver = false;
    lastMove = null;
    hidePromoteDialog(); // 成り選択ダイアログが開いたままなら保留手ごと破棄
    moveHistory = [];
    usiMoveHistory = [];
    currentHistoryIndex = -1;
    positionHistory = [];
    checkHistory = [];
    hideBoardNotice();

    currentInitialPosition = localInitialPosition();
    aiPlan = gameMode === 'ai' && !isViewingSharedKifu ? newAiPlan() : null;
    const initial = KifuCore.createInitialGameState(currentInitialPosition);
    board = initial.board;
    capturedPieces = initial.capturedPieces;
    currentPlayer = initial.currentPlayer;
    resetLocalClock();

    recomputeKingPosCache();

    // 初期状態を履歴に保存
    saveCurrentState();

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();
    scheduleAIMoveIfNeeded();

    // 初回ロード・新規対局・難易度変更はどれもここを通る。
    // まだ1手も指したことがない端末にだけ、しばらく待って動かし方を見せる
    // （自分で盤を組み直したときは呼び出し側が 'new_game' を渡して短く出す）
    armFirstDemo(demoTrigger);
}

function initCaptured() {
    const pieces = { [ROOK]: 0, [BISHOP]: 0, [GOLD]: 0, [SILVER]: 0, [KNIGHT]: 0, [LANCE]: 0, [PAWN]: 0 };
    return pieces;
}

// --- 棋譜（履歴）管理 ---
function deepCopyBoard(board) {
    return board.map(row => row.map(cell => cell ? { ...cell } : null));
}

function deepCopyCaptured(captured) {
    return {
        [SENTE]: { ...captured[SENTE] },
        [GOTE]: { ...captured[GOTE] }
    };
}

function toUsiSquare(x, y) {
    const file = 9 - x;
    const rank = String.fromCharCode('a'.charCodeAt(0) + y);
    return `${file}${rank}`;
}

function toUsiMoveString(move) {
    if (!move) return null;

    if (move.type === 'drop') {
        const pieceCharMap = {
            FU: 'P',
            KY: 'L',
            KE: 'N',
            GI: 'S',
            KI: 'G',
            KA: 'B',
            HI: 'R'
        };
        const baseType = move.pieceType?.replace('+', '');
        const pieceChar = pieceCharMap[baseType];
        if (!pieceChar) return null;
        return `${pieceChar}*${toUsiSquare(move.toX, move.toY)}`;
    }

    const from = toUsiSquare(move.fromX, move.fromY);
    const to = toUsiSquare(move.toX, move.toY);
    const promoteSymbol = move.promote ? '+' : '';
    return `${from}${to}${promoteSymbol}`;
}

function getActiveUsiMoves() {
    const usableLength = Math.min(usiMoveHistory.length, Math.max(currentHistoryIndex, 0));
    return usiMoveHistory.slice(0, usableLength);
}

// 局面のハッシュ値を生成（千日手判定用）
function getBoardHash(currentBoard, captured, player) {
    let hash = '';

    // 盤面の状態
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = currentBoard[y][x];
            if (piece) {
                hash += `${x}${y}${piece.type}${piece.owner}|`;
            }
        }
    }

    // 持ち駒の状態
    hash += `S:`;
    for (const type in captured[SENTE]) {
        if (captured[SENTE][type] > 0) {
            hash += `${type}${captured[SENTE][type]}|`;
        }
    }
    hash += `G:`;
    for (const type in captured[GOTE]) {
        if (captured[GOTE][type] > 0) {
            hash += `${type}${captured[GOTE][type]}|`;
        }
    }

    // 手番
    hash += `P:${player}`;

    return hash;
}

// 千日手判定
function checkSennichite() {
    const currentHash = getBoardHash(board, capturedPieces, currentPlayer);

    // 同一局面の出現回数をカウント
    let count = 0;
    let firstOccurrenceIndex = -1;

    for (let i = 0; i < positionHistory.length; i++) {
        if (positionHistory[i] === currentHash) {
            count++;
            if (firstOccurrenceIndex === -1) {
                firstOccurrenceIndex = i;
            }
        }
    }

    // 同一局面が4回出現したら千日手
    if (count >= 4) {
        const checkingPlayer = findPerpetualChecker(firstOccurrenceIndex, positionHistory.length - 1);
        return {
            isSennichite: true,
            isConsecutiveCheck: checkingPlayer !== null,
            checkingPlayer: checkingPlayer
        };
    }

    return { isSennichite: false };
}

// 連続王手の千日手で負けになる側。同一局面の1回目から4回目までの間、
// 一方の指し手がすべて王手なら、その側を返す（通常の千日手なら null）。
// 🔴 繰り返した局面だけでなく、間の局面をすべて見ること。繰り返した局面が
// 「王手をかける側の手番」（王手ではない局面）だと、以前は通常の千日手（引き分け）になっていた。
// 局面は1手ずつ並んでいるので、各局面の手番は現在の局面からの距離で決まる。
// サーバー（src/worker/shogi_engine.ts の findPerpetualChecker）と同じ判定にしておくこと
function findPerpetualChecker(first, last) {
    const lastMover = currentPlayer === SENTE ? GOTE : SENTE;
    // 両者とも毎手王手だった場合は、千日手を成立させた側（最後に指した側）を負けにする
    for (const side of [lastMover, currentPlayer]) {
        let checks = 0;
        let allChecks = true;
        for (let i = first + 1; i <= last; i++) {
            const toMove = (last - i) % 2 === 0 ? currentPlayer : lastMover;
            if (toMove === side) continue; // 相手の指し手で出来た局面
            if (!checkHistory[i]) {
                allChecks = false;
                break;
            }
            checks++;
        }
        if (allChecks && checks > 0) return side;
    }
    return null;
}

function saveCurrentState(usiMove = null) {
    // 現在のインデックスより後ろの履歴を削除（分岐を防ぐ）
    moveHistory = moveHistory.slice(0, currentHistoryIndex + 1);
    positionHistory = positionHistory.slice(0, currentHistoryIndex + 1);
    checkHistory = checkHistory.slice(0, currentHistoryIndex + 1);
    const trimmedMovesLength = Math.max(currentHistoryIndex, 0);
    usiMoveHistory = usiMoveHistory.slice(0, trimmedMovesLength);

    // 現在の状態を保存
    const state = {
        board: deepCopyBoard(board),
        capturedPieces: deepCopyCaptured(capturedPieces),
        currentPlayer: currentPlayer,
        lastMove: lastMove ? { ...lastMove } : null,
        moveCount: moveCount,
        gameOver: gameOver,
        isCheck: isCheck,
        clockBanks: localClock ? [localClock.remaining[SENTE], localClock.remaining[GOTE]] : undefined,
    };

    moveHistory.push(state);

    // 局面ハッシュと王手状態を保存
    const hash = getBoardHash(board, capturedPieces, currentPlayer);
    positionHistory.push(hash);
    checkHistory.push(isCheck);

    if (usiMove) {
        usiMoveHistory.push(usiMove);
    }

    currentHistoryIndex = moveHistory.length - 1;
    updateHistoryButtons();

    // localStorageに保存
    saveToLocalStorage();
}

// 🔴 履歴に保存したあとで決まった終局（千日手・AIに指す手が無い）は、最後の局面にも印を付ける。
// 付けないと ＜ → ＞ で戻ったとき restoreState() が gameOver を false に戻し、終わった対局をAIが指し継ぐ
function markLatestStateGameOver() {
    const latest = moveHistory[moveHistory.length - 1];
    if (!latest) return;
    settleLocalClock();
    if (localClock) latest.clockBanks = [localClock.remaining[SENTE], localClock.remaining[GOTE]];
    latest.gameOver = true;
    saveToLocalStorage();
}

function restoreState(index) {
    if (index < 0 || index >= moveHistory.length) return;
    settleLocalClock();
    if (localClock && currentHistoryIndex === moveHistory.length - 1) {
        moveHistory[currentHistoryIndex].clockBanks = [localClock.remaining[SENTE], localClock.remaining[GOTE]];
    }

    // AI思考中の場合はキャンセル（リクエストIDを更新して古い結果を無視）
    aiRequestId++;
    clearAiMoveDelayTimer();
    hideAIThinkingIndicator();

    // 成り選択が残っていれば破棄（古い保留手が復元後の盤面に適用されるのを防ぐ）
    hidePromoteDialog();

    const state = moveHistory[index];
    board = deepCopyBoard(state.board);
    capturedPieces = deepCopyCaptured(state.capturedPieces);

    recomputeKingPosCache();
    currentPlayer = state.currentPlayer;
    lastMove = state.lastMove ? { ...state.lastMove } : null;
    moveCount = state.moveCount;
    gameOver = state.gameOver ?? false;
    isCheck = state.isCheck ?? checkHistory[index] ?? false;
    checkmate = false;
    currentHistoryIndex = index;
    if (localClock) {
        if (state.clockBanks) {
            localClock.remaining[SENTE] = state.clockBanks[0];
            localClock.remaining[GOTE] = state.clockBanks[1];
        }
        localClock.turn = currentPlayer;
    }
    clearMoveHint();

    // 対局再開時はゲーム終了ダイアログを閉じる。
    // 王手の知らせは指したときだけで、戻る・進むでは出さない（連打の邪魔になる）。
    // 王手の印は局面から描かれるので、ここでは何もしなくてよい
    if (!gameOver) hideGameOverDialog();

    clearSelection();
    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();

    // 相手の手番の局面に着いたら、その場で理由を出す（上の clearMoveHint() より後ろに置くこと）
    noticeOpponentTurnIfStuck();

    // localStorageに保存
    saveToLocalStorage();

    // 🔴 最新の局面に戻ってきてAIの手番なら、ここで頼み直す。先頭の aiRequestId++ で思考中の依頼を
    // 取り消しているので、これが無いとAIの思考中に ＜ → ＞（棋譜一覧で今の手を押すのも同じ）とした
    // だけでAIの手番のまま止まる。過去の局面・共有棋譜・AI対戦以外では、呼んだ先で何もしない
    scheduleAIMoveIfNeeded();
}

// ＜＞ も棋譜一覧も、どの局面にも止まれる（設計書 §10）。
// 相手の手番の局面に着地したときは、その場で理由を出す（noticeOpponentTurnIfStuck）。
// 飛ばして着地させると、棋譜一覧の行と ＜＞ で行き先が食い違ってしまう。
function historyTargetIndex(direction) {
    if (gameMode === TSUME_MODE) return tsumeBridge.historyTargetIndex(currentHistoryIndex, direction);
    return currentHistoryIndex + direction;
}

function undoMove() {
    // 成り選択中の「待った」は保留中の手のキャンセルとして扱う
    if (promoteMoveInfo) {
        cancelPromoteSelection();
        return;
    }
    if (gameMode === TSUME_MODE && tsumeBridge.isBusy()) return;
    const targetIndex = historyTargetIndex(-1);
    if (targetIndex >= 0) {
        restoreState(targetIndex);
        if (gameMode === TSUME_MODE) tsumeBridge.syncFromHistory();
    }
}

function redoMove() {
    if (promoteMoveInfo) return;
    if (gameMode === TSUME_MODE && tsumeBridge.isBusy()) return;
    const targetIndex = historyTargetIndex(1);
    if (targetIndex >= 0 && targetIndex < moveHistory.length) {
        restoreState(targetIndex);
        if (gameMode === TSUME_MODE) tsumeBridge.syncFromHistory();
    }
}

function updateHistoryButtons() {
    const undoButton = document.getElementById('undo-button');
    const redoButton = document.getElementById('redo-button');

    if (isOnlineMode()) {
        if (undoButton) undoButton.disabled = true;
        if (redoButton) redoButton.disabled = true;
        return;
    }

    if (undoButton) undoButton.disabled = currentHistoryIndex <= 0;
    if (redoButton) redoButton.disabled = currentHistoryIndex >= moveHistory.length - 1;
}

window.addEventListener('load', function () {
    // 🔴 この読み込みは load 後のまま（ファーストビューを邪魔しないための措置）。
    // 受け皿と config はファイル先頭で済ませてあるので、それまでに溜まったぶんは
    // このスクリプトが読み込まれた時点でまとめて送られる。onload での初期化は不要
    var script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_MEASUREMENT_ID;
    document.head.appendChild(script);

    var adsScript = document.createElement('script');
    adsScript.async = true;
    adsScript.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1918692579240633';
    adsScript.crossOrigin = 'anonymous';
    document.head.appendChild(adsScript);

    var bottomAdDiv = document.getElementById('bottom-ad');
    if (bottomAdDiv) {
        bottomAdDiv.innerHTML = '<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-1918692579240633" data-ad-slot="1676714211" data-ad-format="auto" data-full-width-responsive="false"></ins>';
        bottomAdDiv.classList.remove("adloading");
        (adsbygoogle = window.adsbygoogle || []).push({});
    }
});
// --- 画像の遅延読み込み ---
function preloadPieceImages() {
    if (pieceDisplayMode !== 'image') return;

    for (const [pieceType, fileName] of Object.entries(pieceImageFiles)) {
        if (!pieceImageCache[pieceType]) {
            const img = new Image();
            img.src = `/images/koma/${fileName}`;
            pieceImageCache[pieceType] = img;
        }
    }
}

// --- 描画 ---
// 持ち駒レーンに「いま自分が打てる」印を付ける。盤の movable-piece と同じ isLocalPlayersTurn()
// で決めるので、盤のハイライトと持ち駒の見た目が食い違わない（手番を表す .is-active とは別物。
// AIの思考中・相手の手番・終局後は手番側＝相手なので、手番に紐づけると押せない側が浮いて見える）。
//
// 🔴 renderBoard() だけに置かないこと。isLocalPlayersTurn() は gameOver・詰将棋の応手中・
// 通信対戦の送信中も見ており、これらは盤を描き直さずに切り替わる経路がある（詰将棋の不詰、
// 待機中の詰めチャレンジの応手、指し手の送信失敗）。フラグを変えたら必ずここを通すこと。
function syncCapturedDropState() {
    const canDrop = isLocalPlayersTurn();
    capturedWhiteLaneElement.classList.toggle('can-drop', canDrop && currentPlayer === SENTE);
    capturedBlackLaneElement.classList.toggle('can-drop', canDrop && currentPlayer === GOTE);
}

function renderBoard() {
    boardElement.innerHTML = ''; // 盤面をクリア
    const movablePieceSquareKeys = getMovablePieceSquareKeys();
    syncCapturedDropState();
    // 盤に出す赤い印。指せない理由の案内が出ているあいだは、そちらの原因を優先する
    // （案内は「その手を指したら取られる」という別の盤の話をしていることがあるため）。
    // 🔴 印を持たない文章だけの案内（showKifuToast など）では王手の印を消さないこと
    const checkMarks = currentCheckMarks();
    syncCheckLine(checkMarks);
    const marks = moveHintState?.kingPos ? moveHintState : checkMarks;
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const square = document.createElement('div');
            square.classList.add('square');
            square.dataset.x = x;
            square.dataset.y = y;

            const piece = board[y][x];
            if (piece) {
                const pieceElement = document.createElement('span');
                pieceElement.classList.add('piece', piece.owner);
                const pieceType = piece.type;

                if (pieceDisplayMode === 'image') {
                    // 画像モード
                    pieceElement.classList.add('image-mode');
                    const img = document.createElement('img');
                    const fileName = pieceImageFiles[pieceType];
                    img.src = `/images/koma/${fileName}`;
                    img.alt = pieceNames[pieceType] || '駒';
                    img.draggable = false;
                    pieceElement.appendChild(img);
                } else {
                    // テキストモード（従来通り）
                    pieceElement.textContent = getPieceDisplayLabel(pieceType, piece.owner);
                    if (pieceType.startsWith('+')) {
                        pieceElement.classList.add('promoted');
                    }
                }

                if (movablePieceSquareKeys.has(`${x},${y}`)) {
                    square.classList.add('movable-piece');
                }
                square.appendChild(pieceElement);
            }

            // 選択状態と移動可能範囲のハイライト
            if (selectedPiece && selectedPiece.x === x && selectedPiece.y === y) {
                square.classList.add('selected');
            }
            if (validMoves.some(move => move.x === x && move.y === y)) {
                square.classList.add('valid-move');
            }

            // 王手の印と、動かせない理由の案内（原因の駒・玉・タップしたマス）
            if (marks) {
                if (marks.attackers.some(a => a.x === x && a.y === y)) {
                    square.classList.add('threat-source');
                }
                const kingPos = marks.kingPos;
                if (kingPos && kingPos.x === x && kingPos.y === y) {
                    square.classList.add('threat-target');
                }
            }
            const refuse = moveHintState?.refuse;
            if (refuse && refuse.x === x && refuse.y === y) {
                square.classList.add('no-move');
            }

            // 最後に打った手のマーク
            if (lastMove && lastMove.x === x && lastMove.y === y) {
                const marker = document.createElement('div');
                marker.classList.add('last-move-marker');
                // 後手の駒の場合は左下に表示
                if (piece && piece.owner === GOTE) {
                    marker.classList.add('gote-marker');
                }
                square.appendChild(marker);
            }

            square.addEventListener('click', handleSquareClick);
            boardElement.appendChild(square);
        }
    }
    renderThreatLines(marks);
}

function renderCapturedPieces() {
    renderCapturedSide(capturedWhiteElement, capturedPieces[SENTE], SENTE);
    renderCapturedSide(capturedBlackElement, capturedPieces[GOTE], GOTE);
}

// 持ち駒レーンの札は詰将棋だけ専用の呼び方で、それ以外は先手/後手で統一する。
// 駒落ちは自分が指していれば「あなた」「AI」「相手」、それ以外は下手/上手。
// オンライン対戦で誰と指しているかは対局者バーが受け持つ
function getCapturedSideLabel(owner) {
    if (gameMode === TSUME_MODE) {
        // 詰将棋の呼び方に合わせる（攻方＝詰ます側、玉方＝詰まされる側）
        return owner === SENTE ? '攻方' : '玉方';
    }
    if (isOnlineMode() && matchmakingBridge.claimsBoard?.()) {
        // 待機中の詰めチャレンジ。ここも詰将棋なので同じ呼び方にする
        return owner === SENTE ? '攻方' : '玉方';
    }
    return boardSideName(owner);
}

function renderCapturedSide(container, pieces, owner) {
    const sideLabel = getCapturedSideLabel(owner);
    const lane = container.closest('.captured-pieces');
    container.innerHTML = '';
    container.setAttribute('aria-label', `${sideLabel}の持ち駒一覧`);
    if (lane) {
        lane.dataset.empty = 'true';
        lane.setAttribute('aria-label', `${sideLabel}の持ち駒`);
        const labelElement = lane.querySelector('.captured-side-label');
        if (labelElement) {
            labelElement.textContent = sideLabel;
        }
    }

    for (const type in pieces) {
        if (pieces[type] > 0) {
            const pieceElement = document.createElement('div');
            pieceElement.classList.add('captured-piece');
            pieceElement.dataset.type = type;
            pieceElement.dataset.owner = owner;
            pieceElement.textContent = pieceNames[type];
            pieceElement.setAttribute('role', 'listitem');

            if (pieces[type] > 1) {
                const countSpan = document.createElement('span');
                countSpan.classList.add('count');
                countSpan.textContent = pieces[type];
                pieceElement.appendChild(countSpan);
            }

            // 持ち駒選択時のハイライト
            if (selectedPiece && selectedPiece.owner === owner && selectedPiece.type === type && !selectedPiece.x && !selectedPiece.y) {
                pieceElement.classList.add('selected');
            }

            pieceElement.addEventListener('click', handleCapturedPieceClick);
            container.appendChild(pieceElement);
            if (lane) {
                lane.dataset.empty = 'false';
            }
        }
    }

    scheduleCapturedOverflowFade(container);
}

// あふれた持ち駒がスクロールで見えることを端のフェードで示す
// （盤面反転時はmaskがレーンごと回転するため、ローカル座標のままで正しい側に出る）
//
// 🔴 scrollWidth をその場で読まないこと。持ち駒を描き替えた直後に読むと、ブラウザに
// レイアウトのやり直しをその場で強制する。左右のレーンで各1回やっていたため、
// 1手ごとの処理でいちばん重くなっていた（実測: タップ2回ぶんで84ms＝盤の描き直しの5倍）。
// 採寸は次のフレームへまとめ、「全部読んでから全部書く」順にする（読み書きが交互だと
// そのたびに採寸が走り直す）。見た目に出るのは1フレームの遅れだけ。
let capturedFadeFrame = 0;
const capturedFadePending = new Set();

function scheduleCapturedOverflowFade(container) {
    if (!container) return;
    capturedFadePending.add(container);
    if (capturedFadeFrame) return;
    capturedFadeFrame = requestAnimationFrame(flushCapturedOverflowFade);
}

function flushCapturedOverflowFade() {
    capturedFadeFrame = 0;
    if (!capturedFadePending.size) return;
    const targets = [...capturedFadePending];
    capturedFadePending.clear();

    // 読み取りを先に全部済ませてから、まとめて書き込む
    const measured = targets.map(container => ({
        container,
        maxScroll: container.scrollWidth - container.clientWidth,
        scrollLeft: container.scrollLeft,
    }));
    for (const { container, maxScroll, scrollLeft } of measured) {
        const hasOverflow = maxScroll > 1;
        // あふれている間はチップの touch-action を pan-x に緩め、横スワイプでのスクロールを優先させる（CSSで参照）
        container.classList.toggle('is-overflowing', hasOverflow);
        container.classList.toggle('fade-left', hasOverflow && scrollLeft > 1);
        container.classList.toggle('fade-right', hasOverflow && scrollLeft < maxScroll - 1);
    }
}

for (const capturedContainer of [capturedWhiteElement, capturedBlackElement]) {
    capturedContainer.addEventListener('scroll', () => scheduleCapturedOverflowFade(capturedContainer), { passive: true });
}
if (typeof ResizeObserver !== 'undefined') {
    const capturedFadeObserver = new ResizeObserver(entries => {
        for (const entry of entries) {
            scheduleCapturedOverflowFade(entry.target);
        }
    });
    capturedFadeObserver.observe(capturedWhiteElement);
    capturedFadeObserver.observe(capturedBlackElement);
}

function updateInfo() {
    currentTurnElement.textContent = sideName(currentPlayer);
    moveCountElement.textContent = moveCount;
    renderKifuBar();
    capturedWhiteLaneElement.classList.toggle('is-active', currentPlayer === SENTE);
    capturedBlackLaneElement.classList.toggle('is-active', currentPlayer === GOTE);
    updatePlayerBarTurn();
    if (!isOnlineMode()) {
        if (gameOver) settleLocalClock();
        else resumeLocalClock();
        updateClockUi();
    }
}

function isLocalPlayersTurn() {
    if (gameOver) return false;

    if (isOnlineMode()) {
        // 待機中の詰めチャレンジが盤を使っている間は online-match.js が入力可否を決める
        if (matchmakingBridge.claimsBoard?.()) {
            return matchmakingBridge.boardInputAllowed?.() === true;
        }
        const started = isMatchStarted(onlineState.match);
        return started
            && !onlineState.match?.game_over
            && !onlineState.submitting
            && Boolean(onlineState.side)
            && onlineState.side === currentPlayer;
    }

    if (gameMode === 'ai') {
        // 棋譜を見ている間はどちらの側も動かせる。動かした側が「あなた」になって対局が始まる
        if (isViewingSharedKifu) return true;
        return currentPlayer === aiPlayerSide;
    }

    if (gameMode === TSUME_MODE) {
        // 玉方は自動で応じるので、攻方（先手）の手番だけ操作を受け付ける
        return currentPlayer === SENTE && !tsumeBridge.isBusy();
    }

    return true;
}

function getMovablePieceSquareKeys() {
    if (selectedPiece || !isLocalPlayersTurn()) {
        return new Set();
    }

    const movableSquares = new Set();
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = board[y][x];
            if (!piece || piece.owner !== currentPlayer) {
                continue;
            }
            if (calculateValidMoves(x, y, piece).length > 0) {
                movableSquares.add(`${x},${y}`);
            }
        }
    }
    return movableSquares;
}

// --- イベントハンドラ ---
/** 将棋盤モードで手番でない側の駒を押したら、どちらの番かを知らせる（駒落ちは上手から指すので押し間違えやすい） */
function noticeOtherSideTurn() {
    if (gameMode !== 'pvp') return;
    showKifuToast(`${sideName(currentPlayer)}の番です`);
    renderBoard(); // 直前の案内の赤い印を残さない
}

function handleSquareClick(event) {
    // 成り選択中のタップは保留中の手の取り消しとして扱う（このタップでは駒を選ばない）。
    // isLocalPlayersTurn() の判定より前に置くこと（対局が終わるとダイアログを閉じられなくなるため）
    if (promoteMoveInfo) {
        cancelPromoteSelection();
        return;
    }
    if (!isLocalPlayersTurn()) {
        noticeOpponentTurnIfStuck();
        return;
    }

    const square = event.currentTarget;
    const x = parseInt(square.dataset.x);
    const y = parseInt(square.dataset.y);
    const piece = board[y][x];

    if (selectedPiece) {
        // 2回目のクリック: 移動先選択 or 持ち駒の打ち場所選択
        const isValidTarget = validMoves.some(move => move.x === x && move.y === y);

        if (isValidTarget) {
            // --- 移動または駒打ちを実行 ---
            if (selectedPiece.x !== undefined) { // 盤上の駒の移動
                handleMove(selectedPiece.x, selectedPiece.y, x, y, selectedPiece.piece);
            } else { // 持ち駒を打つ
                handleDrop(selectedPiece.type, x, y);
            }
        } else {
            // 無効な移動先、または自分の別の駒を選択した場合。
            // 案内は選択を読むので、解除する前に組み立てておく
            const hint = moveHintEnabled ? explainRejectedTarget(x, y) : null;
            setMoveHint(hint, hint ? { x, y } : null);
            clearSelection(); // 従来どおり選択は解除する（renderBoard もここで走る）
            if (piece && piece.owner === currentPlayer) {
                selectPiece(x, y, piece); // 自駒なら選び直し。案内は selectPiece が上書きする
            }
        }
    } else {
        // 1回目のクリック: 駒を選択
        if (piece && piece.owner === currentPlayer) {
            selectPiece(x, y, piece);
        } else if (piece) {
            noticeOtherSideTurn();
        }
        // 押したのに盤が何も変わらなかった人に、動かし方を見せる。
        // 空きマスと相手の駒は無反応、初期局面の桂と角は選べても行き先が無い
        if (validMoves.length === 0) armFirstDemo('dead_tap');
    }
}

function handleCapturedPieceClick(event) {
    if (promoteMoveInfo) {
        cancelPromoteSelection();
        return;
    }
    if (!isLocalPlayersTurn()) {
        noticeOpponentTurnIfStuck();
        return;
    }

    const pieceElement = event.currentTarget;
    const type = pieceElement.dataset.type;
    const owner = pieceElement.dataset.owner;

    if (owner === currentPlayer) {
        clearSelection(); // 他の選択を解除
        selectedPiece = { owner: owner, type: type };
        validMoves = calculateDropLocations(type, owner);
        rememberSelection('*', type, validMoves);
        setMoveHint(moveHintEnabled && validMoves.length === 0 ? explainNoDropLocations(owner) : null);
        renderBoard(); // 移動可能箇所ハイライト
        renderCapturedPieces(); // 持ち駒ハイライト
    } else {
        noticeOtherSideTurn();
    }
}

function selectPiece(x, y, piece) {
    clearSelection();
    selectedPiece = { x, y, piece: piece };
    validMoves = calculateValidMoves(x, y, piece);
    rememberSelection(toUsiSquare(x, y), piece.type, validMoves);
    // 指せる手が0でも、自駒で塞がっているだけなら何も言わない
    setMoveHint(
        moveHintEnabled && validMoves.length === 0 && calculatePseudoMoves(x, y, piece).length > 0
            ? explainNoLegalMoves(x, y, piece)
            : null
    );
    renderBoard(); // 再描画して選択状態と移動範囲を表示
    renderCapturedPieces();
}

// from は USI のマス（例 '7g'）。持ち駒を選んだときは '*'
function rememberSelection(from, pieceType, moves) {
    lastSelection = {
        at: Date.now(),
        from,
        piece: pieceType,
        moves: moves.map(move => toUsiSquare(move.x, move.y)),
    };
}

function clearSelection() {
    selectedPiece = null;
    validMoves = [];
    // ハイライト解除のために再描画が必要な場合がある
    renderBoard();
    renderCapturedPieces();
}

// --- 駒のドラッグ移動 ---
// タップ操作（clickイベント）には一切手を入れず、Pointer Events による追加レイヤーとして実装。
// ドラッグ開始時は renderBoard() を呼ばず既存DOMへ直接ハイライトを適用する
// （再描画で pointerdown 対象要素がDOMから外れるとタッチの暗黙キャプチャが切れるため）。
// 移動の確定は既存の handleMove / handleDrop に委譲する。

const DRAG_START_THRESHOLD_MOUSE = 5; // ドラッグ開始とみなす移動量(px)
const DRAG_START_THRESHOLD_TOUCH = 8; // タッチは指ブレが大きいため広めに取る

let dragState = null; // ドラッグ候補〜ドラッグ中の情報。null なら非ドラッグ
let suppressClickAfterDrag = false; // ドラッグ確定直後の合成clickを1回だけ無視するフラグ

function handleBoardPointerDown(event) {
    if (dragState || !event.isPrimary || event.button !== 0) return;
    if (promoteMoveInfo || !isLocalPlayersTurn()) return;

    const square = event.target.closest('.square');
    if (!square || !boardElement.contains(square)) return;

    const x = parseInt(square.dataset.x);
    const y = parseInt(square.dataset.y);
    const piece = board[y][x];
    if (!piece || piece.owner !== currentPlayer) return;

    const pieceElement = square.querySelector('.piece');
    if (!pieceElement) return;

    armPieceDrag(event, {
        kind: 'board',
        fromX: x,
        fromY: y,
        owner: piece.owner,
        pieceType: piece.type,
        sourceElement: pieceElement,
    });
}

function handleCapturedPointerDown(event) {
    if (dragState || !event.isPrimary || event.button !== 0) return;
    if (promoteMoveInfo || !isLocalPlayersTurn()) return;

    const chip = event.target.closest('.captured-piece');
    if (!chip || chip.dataset.owner !== currentPlayer) return;

    // 押している間だけチップを沈ませる。iOSのSafariは :active が効かないのでクラスで出す
    // （外すのは disarmPieceDrag。タップ・ドラッグ・中断のどの終わり方でも必ず通る）
    chip.classList.add('is-pressing');

    armPieceDrag(event, {
        kind: 'captured',
        fromX: null,
        fromY: null,
        owner: chip.dataset.owner,
        pieceType: chip.dataset.type,
        sourceElement: chip,
    });
}

// pointerdown 時点では記録だけ行う（タップなら何もせず native click に委ねるため、
// preventDefault や状態・DOMの変更はしない）
function armPieceDrag(event, source) {
    dragState = {
        ...source,
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        startClientX: event.clientX,
        startClientY: event.clientY,
        lastClientX: event.clientX,
        lastClientY: event.clientY,
        piece: null,
        active: false,
        ghostElement: null,
        ghostHalfWidth: 0,
        ghostHalfHeight: 0,
        hoverSquare: null,
        rafId: null,
    };
    window.addEventListener('pointermove', handleDragPointerMove);
    window.addEventListener('pointerup', handleDragPointerUp);
    window.addEventListener('pointercancel', handleDragPointerCancel);
    window.addEventListener('blur', handleDragWindowBlur);
}

function disarmPieceDrag() {
    dragState?.sourceElement?.classList.remove('is-pressing');
    window.removeEventListener('pointermove', handleDragPointerMove);
    window.removeEventListener('pointerup', handleDragPointerUp);
    window.removeEventListener('pointercancel', handleDragPointerCancel);
    window.removeEventListener('blur', handleDragWindowBlur);
    dragState = null;
}

function handleDragPointerMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    dragState.lastClientX = event.clientX;
    dragState.lastClientY = event.clientY;

    if (!dragState.active) {
        const threshold = dragState.pointerType === 'mouse'
            ? DRAG_START_THRESHOLD_MOUSE
            : DRAG_START_THRESHOLD_TOUCH;
        const dx = event.clientX - dragState.startClientX;
        const dy = event.clientY - dragState.startClientY;
        if (dx * dx + dy * dy < threshold * threshold) return;
        startPieceDrag();
        if (!dragState || !dragState.active) return; // 開始ガードで中断された場合
    }

    if (dragState.rafId === null) {
        dragState.rafId = requestAnimationFrame(updateDragFrame);
    }
}

// 移動閾値を超えた時点で呼ばれ、実際のドラッグを開始する
function startPieceDrag() {
    stopFirstDemo(); // ドラッグは click を出さないので、ここでも案内を止める
    const state = dragState;

    // pointerdown 以降に状況が変わっていないか再確認（オンラインの非同期更新・undoなど）
    if (promoteMoveInfo || !isLocalPlayersTurn() || !state.sourceElement.isConnected) {
        disarmPieceDrag();
        return;
    }
    if (state.kind === 'board') {
        const piece = board[state.fromY][state.fromX];
        if (!piece || piece.owner !== state.owner || piece.type !== state.pieceType) {
            disarmPieceDrag();
            return;
        }
        state.piece = piece;
        selectedPiece = { x: state.fromX, y: state.fromY, piece: piece };
        validMoves = calculateValidMoves(state.fromX, state.fromY, piece);
        rememberSelection(toUsiSquare(state.fromX, state.fromY), piece.type, validMoves);
        setMoveHint(
            moveHintEnabled && validMoves.length === 0
                && calculatePseudoMoves(state.fromX, state.fromY, piece).length > 0
                ? explainNoLegalMoves(state.fromX, state.fromY, piece)
                : null
        );
    } else {
        if (!capturedPieces[state.owner] || capturedPieces[state.owner][state.pieceType] <= 0) {
            disarmPieceDrag();
            return;
        }
        selectedPiece = { owner: state.owner, type: state.pieceType };
        validMoves = calculateDropLocations(state.pieceType, state.owner);
        rememberSelection('*', state.pieceType, validMoves);
        setMoveHint(moveHintEnabled && validMoves.length === 0 ? explainNoDropLocations(state.owner) : null);
    }

    applyDragSelectionHighlights();
    createDragGhost();

    // 元の駒はドラッグ中だけ隠す（elementFromPoint がマスを拾えるよう visibility を使う）
    if (state.kind === 'board') {
        state.sourceElement.style.visibility = 'hidden';
    } else {
        state.sourceElement.classList.add('drag-source');
    }

    try {
        state.sourceElement.setPointerCapture(state.pointerId);
    } catch (err) {
        // キャプチャに失敗しても window リスナーで追従できるため無視
    }

    document.body.classList.add('piece-dragging');
    state.active = true;
}

// タップ選択（selectPiece / handleCapturedPieceClick）と同じ見た目を再描画なしで適用する
function applyDragSelectionHighlights() {
    const state = dragState;
    for (const square of boardElement.querySelectorAll('.square')) {
        const x = parseInt(square.dataset.x);
        const y = parseInt(square.dataset.y);
        square.classList.remove('movable-piece', 'drag-over');
        square.classList.toggle('selected', state.kind === 'board' && state.fromX === x && state.fromY === y);
        square.classList.toggle('valid-move', validMoves.some(move => move.x === x && move.y === y));
    }
    for (const chip of document.querySelectorAll('.captured-piece.selected')) {
        chip.classList.remove('selected');
    }
    if (state.kind === 'captured') {
        state.sourceElement.classList.add('selected');
    }
}

function createDragGhost() {
    const state = dragState;
    document.getElementById('drag-ghost')?.remove(); // 念のため残留ゴーストを除去

    const sourceRect = state.sourceElement.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.id = 'drag-ghost';
    ghost.style.width = `${sourceRect.width}px`;
    ghost.style.height = `${sourceRect.height}px`;

    const clone = state.sourceElement.cloneNode(true);
    clone.classList.remove('selected', 'drag-source', 'is-pressing');
    clone.removeAttribute('style');
    const countBadge = clone.querySelector('.count');
    if (countBadge) {
        countBadge.remove(); // 掴んでいるのは1枚なので枚数バッジは出さない
    }
    ghost.appendChild(clone);
    document.body.appendChild(ghost);

    state.ghostElement = ghost;
    state.ghostHalfWidth = sourceRect.width / 2;
    state.ghostHalfHeight = sourceRect.height / 2;
    positionDragGhost();
}

function positionDragGhost() {
    const state = dragState;
    const x = state.lastClientX - state.ghostHalfWidth;
    const y = state.lastClientY - state.ghostHalfHeight;
    state.ghostElement.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}

function updateDragFrame() {
    if (!dragState || !dragState.active) return;
    dragState.rafId = null;
    positionDragGhost();
    updateDragHover(getSquareAtPoint(dragState.lastClientX, dragState.lastClientY));
}

// 画面座標から盤上のマスを特定する。盤の180度回転（後手視点）は
// elementFromPoint が実際の描画位置で判定するため自動的に正しく扱われる
function getSquareAtPoint(clientX, clientY) {
    const element = document.elementFromPoint(clientX, clientY);
    if (!element) return null;
    const square = element.closest('.square');
    if (!square || !boardElement.contains(square)) return null;
    return square;
}

function updateDragHover(square) {
    const state = dragState;
    if (state.hoverSquare === square) return;
    if (state.hoverSquare) {
        state.hoverSquare.classList.remove('drag-over');
    }
    state.hoverSquare = null;
    if (square) {
        const x = parseInt(square.dataset.x);
        const y = parseInt(square.dataset.y);
        if (validMoves.some(move => move.x === x && move.y === y)) {
            square.classList.add('drag-over');
            state.hoverSquare = square;
        }
    }
}

function handleDragPointerUp(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    if (!dragState.active) {
        // 閾値未満＝タップ。何もせず native click（既存のタップ操作）に委ねる
        disarmPieceDrag();
        return;
    }

    finishPieceDrag(event);
}

function finishPieceDrag(event) {
    const state = dragState;

    // このジェスチャ由来の合成 click が既存ハンドラに二重処理されるのを防ぐ
    suppressClickAfterDrag = true;

    cleanupDragVisuals();

    const square = getSquareAtPoint(event.clientX, event.clientY);
    const dropX = square ? parseInt(square.dataset.x) : null;
    const dropY = square ? parseInt(square.dataset.y) : null;

    // ドラッグ中に投了・終局・オンライン更新が起きた場合に備えて再チェック。
    // validMoves はグローバル参照のため、外部でリセット済みなら自動的に無効になる
    const isValidTarget = square !== null
        && isLocalPlayersTurn()
        && validMoves.some(move => move.x === dropX && move.y === dropY);

    if (isValidTarget) {
        if (state.kind === 'board') {
            handleMove(state.fromX, state.fromY, dropX, dropY, state.piece);
        } else {
            handleDrop(state.pieceType, dropX, dropY);
        }
    } else if (state.kind === 'board' && square && dropX === state.fromX && dropY === state.fromY) {
        // 元のマスへ戻した: タップ選択と同じ「選択中」状態を維持する
        // （selectedPiece / validMoves / ハイライトは適用済みのため何もしない）
    } else if (state.kind === 'captured'
        && document.elementFromPoint(event.clientX, event.clientY)?.closest('.captured-piece') === state.sourceElement) {
        // 元の持ち駒チップの上で離した: 選択状態を維持する
    } else {
        const hint = (moveHintEnabled && square) ? explainRejectedTarget(dropX, dropY) : null;
        setMoveHint(hint, hint ? { x: dropX, y: dropY } : null);
        clearSelection();
    }

    disarmPieceDrag();
}

function handleDragPointerCancel(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    cancelPieceDrag();
}

function handleDragWindowBlur() {
    if (dragState) {
        cancelPieceDrag();
    }
}

// スクロール奪取・OSジェスチャ・着信などでドラッグが中断された場合の完全復元
function cancelPieceDrag() {
    const wasActive = dragState.active;
    cleanupDragVisuals();
    disarmPieceDrag();
    if (wasActive) {
        clearSelection(); // 再描画で選択・ハイライトを完全に元へ戻す
    }
}

function cleanupDragVisuals() {
    const state = dragState;
    if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
    }
    if (state.ghostElement) {
        state.ghostElement.remove();
        state.ghostElement = null;
    }
    if (state.hoverSquare) {
        state.hoverSquare.classList.remove('drag-over');
        state.hoverSquare = null;
    }
    // 元要素の復元は、ドラッグ中の再描画で要素がDOMから外れていても安全（no-op）
    if (state.kind === 'board') {
        state.sourceElement.style.visibility = '';
    } else {
        state.sourceElement.classList.remove('drag-source');
    }
    document.body.classList.remove('piece-dragging');
}

if (window.PointerEvent) {
    boardElement.addEventListener('pointerdown', handleBoardPointerDown);
    capturedWhiteElement.addEventListener('pointerdown', handleCapturedPointerDown);
    capturedBlackElement.addEventListener('pointerdown', handleCapturedPointerDown);

    // ドラッグ確定直後の合成 click を capture 段階で1回だけ握り潰す。
    // タッチ等で click が発生しなかった場合に備え、次の pointerdown で必ずフラグを戻す
    document.addEventListener('click', (event) => {
        if (!suppressClickAfterDrag) return;
        suppressClickAfterDrag = false;
        event.stopPropagation();
        event.preventDefault();
    }, true);
    document.addEventListener('pointerdown', () => {
        suppressClickAfterDrag = false;
    }, true);

    // ドラッグ（候補含む）中の長押しコンテキストメニューを抑制（Androidの画像長押し対策）
    document.addEventListener('contextmenu', (event) => {
        if (dragState) {
            event.preventDefault();
        }
    });
}

// --- ゲームロジック ---

function handleMove(fromX, fromY, toX, toY, piece) {
    const captured = board[toY][toX]; // 取られる駒
    const movingPiece = piece;
    const isOnline = isOnlineMode();

    // --- 成りの確認 ---
    const canPromote = pieceInfo[movingPiece.type]?.canPromote;
    const isEnteringPromotionZone = (movingPiece.owner === SENTE && toY <= 2) || (movingPiece.owner === GOTE && toY >= 6);
    const isLeavingPromotionZone = (movingPiece.owner === SENTE && fromY <= 2 && toY > 2) || (movingPiece.owner === GOTE && fromY >= 6 && toY < 6); // 基本的には関係ないが考慮
    const wasInPromotionZone = (movingPiece.owner === SENTE && fromY <= 2) || (movingPiece.owner === GOTE && fromY >= 6);

    // 成れる条件:
    const mustPromote =
        (movingPiece.type === PAWN || movingPiece.type === LANCE) && (movingPiece.owner === SENTE ? toY === 0 : toY === 8) ||
        (movingPiece.type === KNIGHT) && (movingPiece.owner === SENTE ? toY <= 1 : toY >= 7);

    if (canPromote && (isEnteringPromotionZone || wasInPromotionZone) && !mustPromote) {
        // 成るかどうかの選択肢を表示
        promoteMoveInfo = { fromX, fromY, toX, toY, piece: movingPiece, captured, online: isOnline };
        showPromoteDialog();
        return; // ユーザーの選択を待つ
    }

    // --- 成り選択がない、または強制成りの場合の処理 ---
    const promote = mustPromote || (canPromote && isEnteringPromotionZone); // 成り選択ダイアログなしの場合の自動成り（敵陣に入るとき）

    if (isOnline) {
        clearSelection();
        onlineSubmitMove({ type: 'move', fromX, fromY, toX, toY, promote });
        return;
    }

    executeMove(fromX, fromY, toX, toY, movingPiece, captured, promote);
}

function executeMove(fromX, fromY, toX, toY, piece, captured, promote) {
    if (checkLocalTimeout()) return;
    const movingPiece = { ...piece }; // コピーを作成
    const usiMove = toUsiMoveString({ type: 'move', fromX, fromY, toX, toY, promote });

    // 成る場合
    if (promote && pieceInfo[movingPiece.type]?.canPromote) {
        movingPiece.type = pieceInfo[movingPiece.type].promoted;
    }

    // 盤面更新
    board[toY][toX] = movingPiece;
    board[fromY][fromX] = null;

    // 玉が動いた場合はキャッシュを更新
    if (movingPiece.type === KING) {
        kingPosCache[movingPiece.owner] = { x: toX, y: toY };
    }

    // 最後の手を記録
    lastMove = { x: toX, y: toY };

    // 駒を取った場合の処理
    if (captured) {
        let capturedType = captured.type;
        // 成り駒を取ったら元の駒に戻す
        if (pieceInfo[capturedType]?.base) {
            capturedType = pieceInfo[capturedType].base;
        }
        capturedPieces[currentPlayer][capturedType]++;
    }

    playPieceSound();

    // ゲーム状態の更新
    finalizeMove(usiMove);
}


function handleDrop(pieceType, toX, toY) {
    if (checkLocalTimeout()) return;
    if (isOnlineMode()) {
        // Client-side pre-check (server validates again).
        if (pieceType === PAWN) {
            let hasPawnInColumn = false;
            for (let y = 0; y < 9; y++) {
                const p = board[y][toX];
                if (p && p.type === PAWN && p.owner === currentPlayer) {
                    hasPawnInColumn = true;
                    break;
                }
            }
            if (hasPawnInColumn) {
                showBoardNotice('二歩です。');
                clearSelection();
                return;
            }

            if (isUchifuzume(toX, toY, currentPlayer)) {
                showBoardNotice('打ち歩詰めは反則です。');
                clearSelection();
                return;
            }
        }

        clearSelection();
        onlineSubmitMove({ type: 'drop', pieceType, toX, toY });
        return;
    }

    // 二歩チェックは calculateDropLocations で行っているため、
    // ここに来た時点で合法手のはず
    // ただし、念のため再度チェック
    if (pieceType === PAWN) {
        let hasPawnInColumn = false;
        for (let y = 0; y < 9; y++) {
            const p = board[y][toX];
            if (p && p.type === PAWN && p.owner === currentPlayer) {
                hasPawnInColumn = true;
                break;
            }
        }
        if (hasPawnInColumn) {
            showBoardNotice('二歩です。');
            clearSelection();
            return;
        }

        // 打ち歩詰めチェック
        if (isUchifuzume(toX, toY, currentPlayer)) {
            showBoardNotice('打ち歩詰めは反則です。');
            clearSelection();
            return;
        }
    }

    const usiMove = toUsiMoveString({ type: 'drop', pieceType, toX, toY });

    // 持ち駒を減らす
    capturedPieces[currentPlayer][pieceType]--;

    // 盤面に置く
    board[toY][toX] = { type: pieceType, owner: currentPlayer };

    // 最後の手を記録
    lastMove = { x: toX, y: toY };

    playPieceSound();

    // ゲーム状態の更新
    finalizeMove(usiMove);
}

// 成り選択ダイアログ表示
function showPromoteDialog() {
    promoteDialog.style.display = 'block';
}
function hidePromoteDialog() {
    promoteDialog.style.display = 'none';
    promoteMoveInfo = null;
}

// 保留中の成り選択を取り消す。盤面も履歴もまだ動かしていないので、閉じて選択を解除するだけでよい
function cancelPromoteSelection() {
    hidePromoteDialog();
    clearSelection();
}

// 成り選択「はい」「いいえ」
function resolvePromoteChoice(promote) {
    if (!promoteMoveInfo) return;
    // 選んでいる間に指せなくなっていたら（通信対戦の投了・時間切れなど）保留手ごと捨てる
    if (!isLocalPlayersTurn()) {
        cancelPromoteSelection();
        return;
    }
    const { fromX, fromY, toX, toY, piece, captured, online } = promoteMoveInfo;
    if (online) {
        clearSelection();
        onlineSubmitMove({ type: 'move', fromX, fromY, toX, toY, promote });
    } else {
        executeMove(fromX, fromY, toX, toY, piece, captured, promote);
    }
    hidePromoteDialog();
}

promoteYesButton.addEventListener('click', () => resolvePromoteChoice(true));
promoteNoButton.addEventListener('click', () => resolvePromoteChoice(false));

// 他のダイアログと同じく Escape でも閉じられるようにする
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && promoteMoveInfo) cancelPromoteSelection();
});


function finalizeMove(usiMove = null) {
    // 棋譜を見ている途中で駒を動かしたら、その1手で対局に切り替える。
    // currentPlayer はまだ「いま指した側」なので、この行より後ろに置いてはいけない
    // （beginPlayFromKifu が指した側を「あなた」にするため）。
    // 案内の文だけは受け取って、下の clearMoveHint() より後ろで出す
    const kifuStartNotice = isViewingSharedKifu ? beginPlayFromKifu(currentPlayer) : null;

    moveCount++;

    // 自分で1手指せた人に操作の案内はもういらない。
    // currentPlayer はまだ「いま指した側」なので、AI や対戦相手の手はここで false になる
    if (isLocalPlayersTurn()) {
        markFirstDemoDone();
        // 新しい対局を自分で指し始めた＝前の対局へ引き返す気は無い。
        // AIの手では消さない（後手を選んだ直後はAIが先に指すため）
        hideResetUndo();
    }

    // 「実際に遊び始めた数」。盤を見ただけの人と区別する分母になるので、1手目で1回だけ数える。
    // 通信対戦は対局成立の時点で数えるので（trackOnlineMatchFound）ここでは扱わない。
    // 詰将棋と待機中の詰めチャレンジは対局ではないので除く
    if (!gameStartTracked && !isOnlineMode() && !isTsumeBoard()) {
        gameStartTracked = true;
        gameStartedAt = Date.now();
        track('game_start', {
            mode: gameMode,
            start_from: gameStartedFrom,
            difficulty: gameMode === 'ai' ? aiDifficulty : undefined,
            side: gameMode === 'ai' ? aiPlayerSide : undefined,
            opponent: gameMode === 'ai' ? 'ai' : 'self',
            // 設定の好み（おまかせは auto）。作戦を使う対局と、達人級以上のおまかせで初手から始めた平手だけ。
            // 指し継ぎ・共有棋譜・駒落ちは作戦を使わないので付けない（盤の状態で決める。始め方の印は経路によって付かない）
            ai_strategy: gameMode === 'ai' && gameInitialPosition().handicap === 'none' && (aiPlan
                || (moveCount === 1 && isYaneuraouDifficulty(aiDifficulty) && localMatchPrefs.ai.strategy === 'auto'))
                ? localMatchPrefs.ai.strategy : undefined,
        });
    }

    switchPlayer();
    advanceLocalClock();
    clearSelection(); // 選択状態と移動可能範囲をクリア
    clearMoveHint(); // 局面が変わったので、前の手についての案内は消す
    // 🔴 clearMoveHint() より後で出すこと。先に出すとこの行で消えてしまい、
    // 盤が180度回った理由が何も出ないまま対局が始まる
    if (kifuStartNotice) showKifuToast(kifuStartNotice);

    // 王手チェック
    isCheck = isKingInCheck(currentPlayer);
    if (isCheck) {
        // 詰みチェック
        checkmate = isCheckmate(currentPlayer);
        // 詰将棋（と待機中の詰めチャレンジ）は毎手が王手。知らせも盤の印も出さず、
        // 詰み上がりの演出も対局用ダイアログではなく詰将棋側に任せる
        if (checkmate && !isTsumeBoard()) {
            const winner = currentPlayer === SENTE ? '後手' : '先手';
            gameOver = true;
            showGameOverDialog(winner, '詰み');
        } else {
            showCheckNotice(); // 詰将棋のときは中で止まる
        }
    } else {
        // 王手でなければ詰みではない
        checkmate = false;
    }

    // 現在の状態を履歴に保存
    saveCurrentState(usiMove);

    // 千日手判定（詰将棋・待機中の詰めチャレンジには無関係。決着は手数で決まるので対局用の終局を出さない）
    if (!gameOver && !isTsumeBoard()) {
        const sennichiteResult = checkSennichite();
        if (sennichiteResult.isSennichite) {
            gameOver = true;
            markLatestStateGameOver();
            if (sennichiteResult.isConsecutiveCheck) {
                // 連続王手の千日手は反則負け
                const loser = sennichiteResult.checkingPlayer;
                const winner = loser === SENTE ? '後手' : '先手';
                showGameOverDialog(winner, '連続王手の千日手');
            } else {
                // 通常の千日手は引き分け
                showGameOverDialog('引き分け', '千日手');
            }
        }
    }

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();

    // 詰みのダイアログは最後の手の保存より先に出る。棋譜が揃ったここで戦績を確定する。
    // COMは通信対戦側が終局理由と相手情報を揃えてから同じ保存入口を呼ぶ。
    if (gameOver && !isOnlineMode() && !isTsumeBoard()) captureCompletedRecord();

    scheduleAIMoveIfNeeded();

    if (gameMode === TSUME_MODE) {
        tsumeBridge.afterMove(usiMove);
    }
}

function switchPlayer() {
    currentPlayer = (currentPlayer === SENTE) ? GOTE : SENTE;
}

function getOpponent(player) {
    return player === SENTE ? GOTE : SENTE;
}

function getAIPlayer() {
    return gameMode === 'ai' ? getOpponent(aiPlayerSide) : null;
}

function scheduleAIMoveIfNeeded() {
    // 🔴 過去の局面を見ているだけのときはAIを動かさない（設計書 §10）。
    // ＜＞・棋譜一覧（restoreState() の末尾）も、過去の局面で開いた再読み込み（復元処理の最後）も
    // ここを通る。止めているのはこのガードなので、呼び出し側を個別に直すより入口で1回止めるほうが安全。
    if (currentHistoryIndex !== moveHistory.length - 1) return;
    // 共有された棋譜を眺めているだけのときも指さない
    if (isViewingSharedKifu) return;

    const aiPlayer = getAIPlayer();
    if (!aiPlayer || gameMode !== 'ai' || gameOver) {
        return;
    }
    if (currentPlayer !== aiPlayer) {
        return;
    }

    // 待ちは応手が返ってきた後に入れる（finishAiTurnAfterMinThinkTime）。
    // ここでは探索をすぐ始めて、経過時間の起点だけ記録しておく。
    // makeAIMove は Worker への postMessage だけなので同期呼び出しでよい。
    aiThinkStartedAt = Date.now();
    makeAIMove();
}

function getBoardPerspectiveSide() {
    // 共有された棋譜は他人の対局なので、自分の手番の好みで上下が入れ替わらないようにする
    if (isSharedKifuLink) return SENTE;
    if (gameMode === 'ai') {
        return aiPlayerSide;
    }
    if (isOnlineMode() && onlineState.side === GOTE) {
        return GOTE;
    }
    return SENTE;
}

function applyBoardOrientation() {
    if (typeof document === 'undefined') return;
    // だれかと対戦の待機中（相手が決まってから対局を始めるまでも含む）は回さない。対局が始まって
    // 待機表示を畳むとき（online-match.js の setPhase）に回す。人との対局は対局の状態が先に届くので、
    // ここで回すと盤の見出しごと盤が回って下へ行き、畳むときに盤がずれる（画面のずれに数えられる）
    if (isOnlineMode() && matchmakingBridge.isSeeking?.() === true) {
        document.body.classList.remove('board-flipped');
        return;
    }
    if (getBoardPerspectiveSide() === GOTE) {
        document.body.classList.add('board-flipped');
    } else {
        document.body.classList.remove('board-flipped');
    }
}

function updateAiPlayerSideRadios(side) {
    aiPlayerSideRadios.forEach(radio => {
        radio.checked = radio.value === side;
    });
}


// --- 移動可能範囲の計算 ---

// 盤面上で自駒・敵駒を考慮した「生の」候補手（自玉の安全性は未考慮）
function calculatePseudoMoves(x, y, piece, boardState = board) {
    const moves = [];
    const owner = piece.owner;
    const opponent = owner === SENTE ? GOTE : SENTE;

    const directions = getPieceMovements(piece.type, owner);

    for (const dir of directions) {
        let currentX = x;
        let currentY = y;

        // dir.range は最大移動距離 (1 または 8)
        for (let i = 0; i < dir.range; i++) {
            currentX += dir.dx;
            currentY += dir.dy;

            // 盤外チェック
            if (currentX < 0 || currentX >= 9 || currentY < 0 || currentY >= 9) {
                break; // この方向は終わり
            }

            const targetPiece = boardState[currentY][currentX];

            if (targetPiece === null) {
                // 空マスなら移動可能
                moves.push({ x: currentX, y: currentY });
            } else if (targetPiece.owner === opponent) {
                // 相手の駒なら取って移動可能
                moves.push({ x: currentX, y: currentY });
                break; // 相手の駒を取ったらその先には進めない
            } else {
                // 自分の駒なら移動不可
                break; // この方向は終わり
            }

            // 桂馬や金など、1マスしか進めない駒の場合
            if (dir.range === 1) {
                break;
            }
        }
    }

    return moves;
}

function calculateValidMoves(x, y, piece) {
    const owner = piece.owner;
    const pseudoMoves = calculatePseudoMoves(x, y, piece);

    // 移動の結果、自玉が王手になる手は除外する 
    const legalMoves = pseudoMoves.filter(move => {
        // 仮想的に動かしてみる
        const tempBoard = cloneBoard(board);

        tempBoard[move.y][move.x] = tempBoard[y][x];
        tempBoard[y][x] = null;

        // 仮想的な移動後に王手になっていないか？
        const kingStillInCheck = isKingInCheck(owner, tempBoard);

        return !kingStillInCheck; // 王手になっていなければ合法手
    });


    return legalMoves;
}

function calculateDropLocations(pieceType, owner) {
    const locations = [];
    const opponent = owner === SENTE ? GOTE : SENTE;

    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            if (board[y][x] === null) { // 空きマスであること
                // 行き所のない駒チェック
                if (
                    (pieceType === PAWN || pieceType === LANCE) && (owner === SENTE ? y === 0 : y === 8) ||
                    (pieceType === KNIGHT) && (owner === SENTE ? y <= 1 : y >= 7)
                ) {
                    continue; // 打てない
                }

                // 二歩チェック（歩の場合のみ）
                if (pieceType === PAWN) {
                    let hasPawnInColumn = false;
                    for (let checkY = 0; checkY < 9; checkY++) {
                        const p = board[checkY][x];
                        if (p && p.type === PAWN && p.owner === owner) {
                            hasPawnInColumn = true;
                            break;
                        }
                    }
                    if (hasPawnInColumn) {
                        continue; // この列には既に歩があるので打てない
                    }

                    // 打ち歩詰めチェック
                    if (isUchifuzume(x, y, owner)) {
                        continue; // 打ち歩詰めとなるので打てない
                    }
                }

                // 仮に打ってみて、王手にならないか（自玉が素通しになるような打つ手はないはずだが念のため）
                const tempBoard = cloneBoard(board);
                tempBoard[y][x] = { type: pieceType, owner: owner };
                if (!isKingInCheck(owner, tempBoard)) {
                    locations.push({ x, y });
                }

            }
        }
    }
    return locations;
}
// 駒の動きを事前定義（先手・後手別）
const PIECE_MOVEMENTS = {
    [SENTE]: {
        [PAWN]: [{ dx: 0, dy: -1, range: 1 }],
        [LANCE]: [{ dx: 0, dy: -1, range: 8 }],
        [KNIGHT]: [{ dx: -1, dy: -2, range: 1 }, { dx: 1, dy: -2, range: 1 }],
        [SILVER]: [
            { dx: 0, dy: -1, range: 1 }, { dx: -1, dy: -1, range: 1 }, { dx: 1, dy: -1, range: 1 },
            { dx: -1, dy: 1, range: 1 }, { dx: 1, dy: 1, range: 1 }
        ],
        [GOLD]: [
            { dx: 0, dy: -1, range: 1 }, { dx: -1, dy: -1, range: 1 }, { dx: 1, dy: -1, range: 1 },
            { dx: -1, dy: 0, range: 1 }, { dx: 1, dy: 0, range: 1 }, { dx: 0, dy: 1, range: 1 }
        ],
        [BISHOP]: [
            { dx: 1, dy: 1, range: 8 }, { dx: 1, dy: -1, range: 8 },
            { dx: -1, dy: 1, range: 8 }, { dx: -1, dy: -1, range: 8 }
        ],
        [ROOK]: [
            { dx: 1, dy: 0, range: 8 }, { dx: -1, dy: 0, range: 8 },
            { dx: 0, dy: 1, range: 8 }, { dx: 0, dy: -1, range: 8 }
        ],
        [KING]: [
            { dx: 0, dy: -1, range: 1 }, { dx: -1, dy: -1, range: 1 }, { dx: 1, dy: -1, range: 1 },
            { dx: -1, dy: 0, range: 1 }, { dx: 1, dy: 0, range: 1 }, { dx: 0, dy: 1, range: 1 },
            { dx: -1, dy: 1, range: 1 }, { dx: 1, dy: 1, range: 1 }
        ]
    },
    [GOTE]: {
        [PAWN]: [{ dx: 0, dy: 1, range: 1 }],
        [LANCE]: [{ dx: 0, dy: 1, range: 8 }],
        [KNIGHT]: [{ dx: -1, dy: 2, range: 1 }, { dx: 1, dy: 2, range: 1 }],
        [SILVER]: [
            { dx: 0, dy: 1, range: 1 }, { dx: -1, dy: 1, range: 1 }, { dx: 1, dy: 1, range: 1 },
            { dx: -1, dy: -1, range: 1 }, { dx: 1, dy: -1, range: 1 }
        ],
        [GOLD]: [
            { dx: 0, dy: 1, range: 1 }, { dx: -1, dy: 1, range: 1 }, { dx: 1, dy: 1, range: 1 },
            { dx: -1, dy: 0, range: 1 }, { dx: 1, dy: 0, range: 1 }, { dx: 0, dy: -1, range: 1 }
        ],
        [BISHOP]: [
            { dx: 1, dy: 1, range: 8 }, { dx: 1, dy: -1, range: 8 },
            { dx: -1, dy: 1, range: 8 }, { dx: -1, dy: -1, range: 8 }
        ],
        [ROOK]: [
            { dx: 1, dy: 0, range: 8 }, { dx: -1, dy: 0, range: 8 },
            { dx: 0, dy: 1, range: 8 }, { dx: 0, dy: -1, range: 8 }
        ],
        [KING]: [
            { dx: 0, dy: 1, range: 1 }, { dx: -1, dy: 1, range: 1 }, { dx: 1, dy: 1, range: 1 },
            { dx: -1, dy: 0, range: 1 }, { dx: 1, dy: 0, range: 1 }, { dx: 0, dy: -1, range: 1 },
            { dx: -1, dy: -1, range: 1 }, { dx: 1, dy: -1, range: 1 }
        ]
    }
};

// 成り駒の動きを追加（金の動きと同じ）
[SENTE, GOTE].forEach(owner => {
    const goldMoves = PIECE_MOVEMENTS[owner][GOLD];
    PIECE_MOVEMENTS[owner][PROMOTED_PAWN] = goldMoves;
    PIECE_MOVEMENTS[owner][PROMOTED_LANCE] = goldMoves;
    PIECE_MOVEMENTS[owner][PROMOTED_KNIGHT] = goldMoves;
    PIECE_MOVEMENTS[owner][PROMOTED_SILVER] = goldMoves;

    // 馬 = 角 + 王(斜め以外の4方向)
    PIECE_MOVEMENTS[owner][PROMOTED_BISHOP] = [
        ...PIECE_MOVEMENTS[owner][BISHOP],
        { dx: 1, dy: 0, range: 1 }, { dx: -1, dy: 0, range: 1 },
        { dx: 0, dy: 1, range: 1 }, { dx: 0, dy: -1, range: 1 }
    ];

    // 龍 = 飛車 + 王(斜め4方向)
    PIECE_MOVEMENTS[owner][PROMOTED_ROOK] = [
        ...PIECE_MOVEMENTS[owner][ROOK],
        { dx: 1, dy: 1, range: 1 }, { dx: 1, dy: -1, range: 1 },
        { dx: -1, dy: 1, range: 1 }, { dx: -1, dy: -1, range: 1 }
    ];
});

function getPieceMovements(type, owner) {
    return PIECE_MOVEMENTS[owner]?.[type] || [];
}

// --- 王手・詰み判定 ---

// 指定されたプレイヤーの玉が王手されているかチェック
function isKingInCheck(player, currentBoard = board) {

    const kingPos = getKingPosCached(player, currentBoard);
    if (!kingPos) return false; // 玉が見つからない (ありえないはず)

    const attacker = player === SENTE ? GOTE : SENTE;
    return isSquareAttackedBy(attacker, kingPos.x, kingPos.y, currentBoard);
}

function isSquareAttackedBy(attacker, targetX, targetY, currentBoard = board) {
    // 1) 桂馬（非隣接）
    const knightOriginY = attacker === SENTE ? targetY + 2 : targetY - 2;
    if (knightOriginY >= 0 && knightOriginY < 9) {
        const leftX = targetX - 1;
        const rightX = targetX + 1;
        if (leftX >= 0) {
            const p = currentBoard[knightOriginY][leftX];
            if (p && p.owner === attacker && p.type === KNIGHT) return true;
        }
        if (rightX < 9) {
            const p = currentBoard[knightOriginY][rightX];
            if (p && p.owner === attacker && p.type === KNIGHT) return true;
        }
    }

    // 2) 隣接8マス（玉/金/銀/歩/と等の1手利き + 竜/馬の追加1手利きも含む）
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const x = targetX + dx;
            const y = targetY + dy;
            if (x < 0 || x >= 9 || y < 0 || y >= 9) continue;

            const piece = currentBoard[y][x];
            if (!piece || piece.owner !== attacker) continue;

            const moves = getPieceMovements(piece.type, piece.owner);
            const wantDx = targetX - x;
            const wantDy = targetY - y;
            for (const m of moves) {
                if (m.range === 1 && m.dx === wantDx && m.dy === wantDy) {
                    return true;
                }
            }
        }
    }

    // 3) 飛車/竜（縦横の射線）+ 香（前方向の射線）
    // 右
    for (let x = targetX + 1; x < 9; x++) {
        const p = currentBoard[targetY][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === ROOK || p.type === PROMOTED_ROOK)) return true;
        break;
    }
    // 左
    for (let x = targetX - 1; x >= 0; x--) {
        const p = currentBoard[targetY][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === ROOK || p.type === PROMOTED_ROOK)) return true;
        break;
    }
    // 下（y+）
    for (let y = targetY + 1; y < 9; y++) {
        const p = currentBoard[y][targetX];
        if (!p) continue;
        if (p.owner === attacker) {
            if (p.type === ROOK || p.type === PROMOTED_ROOK) return true;
            if (attacker === SENTE && p.type === LANCE) return true; // 先手の香は上へ利く → 玉から見て下方向に居れば利く
        }
        break;
    }
    // 上（y-）
    for (let y = targetY - 1; y >= 0; y--) {
        const p = currentBoard[y][targetX];
        if (!p) continue;
        if (p.owner === attacker) {
            if (p.type === ROOK || p.type === PROMOTED_ROOK) return true;
            if (attacker === GOTE && p.type === LANCE) return true; // 後手の香は下へ利く → 玉から見て上方向に居れば利く
        }
        break;
    }

    // 4) 角/馬（斜めの射線）
    // 右下
    for (let x = targetX + 1, y = targetY + 1; x < 9 && y < 9; x++, y++) {
        const p = currentBoard[y][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === BISHOP || p.type === PROMOTED_BISHOP)) return true;
        break;
    }
    // 左下
    for (let x = targetX - 1, y = targetY + 1; x >= 0 && y < 9; x--, y++) {
        const p = currentBoard[y][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === BISHOP || p.type === PROMOTED_BISHOP)) return true;
        break;
    }
    // 右上
    for (let x = targetX + 1, y = targetY - 1; x < 9 && y >= 0; x++, y--) {
        const p = currentBoard[y][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === BISHOP || p.type === PROMOTED_BISHOP)) return true;
        break;
    }
    // 左上
    for (let x = targetX - 1, y = targetY - 1; x >= 0 && y >= 0; x--, y--) {
        const p = currentBoard[y][x];
        if (!p) continue;
        if (p.owner === attacker && (p.type === BISHOP || p.type === PROMOTED_BISHOP)) return true;
        break;
    }

    return false;
}

// 自分の玉の位置を探す
function findKing(player, currentBoard = board) {
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = currentBoard[y][x];
            if (piece && piece.type === KING && piece.owner === player) {
                return { x, y };
            }
        }
    }
    return null;
}

// 駒の基本的な利きを計算する（自玉の安全は考慮しない）
function calculateRawPieceMoves(x, y, piece, currentBoard) {
    const moves = [];
    const owner = piece.owner;
    const type = piece.type;

    const directions = getPieceMovements(type, owner);

    for (const dir of directions) {
        let currentX = x;
        let currentY = y;

        for (let i = 0; i < dir.range; i++) {
            currentX += dir.dx;
            currentY += dir.dy;

            if (currentX < 0 || currentX >= 9 || currentY < 0 || currentY >= 9) break;

            const targetPiece = currentBoard[currentY][currentX];
            if (targetPiece === null) {
                moves.push({ x: currentX, y: currentY });
            } else {
                // 相手・自分の駒に関わらず、利きはそのマスまで
                moves.push({ x: currentX, y: currentY });
                break;
            }
            if (dir.range === 1) break;
        }
    }
    return moves;
}

// --- 動かせない理由の案内 ---
// 探索の速い経路（isSquareAttackedBy）には手を入れず、ユーザー操作のときだけ呼ぶ素朴な実装。
// 「玉を攻めている駒はどれか」を知りたいので、真偽値ではなくマスを返す。

/** player の玉を攻めている相手の駒を全部返す */
function findKingAttackers(player, boardState = board) {
    const kingPos = findKing(player, boardState);
    if (!kingPos) return { kingPos: null, attackers: [] };

    const opponent = player === SENTE ? GOTE : SENTE;
    const attackers = [];
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = boardState[y][x];
            if (!piece || piece.owner !== opponent) continue;
            const moves = calculateRawPieceMoves(x, y, piece, boardState);
            if (moves.some(move => move.x === kingPos.x && move.y === kingPos.y)) {
                attackers.push({ x, y, type: piece.type });
            }
        }
    }
    return { kingPos, attackers };
}

// 盤の駒は1文字だが、文章の中では読みやすい呼び方にする
const PIECE_SENTENCE_NAMES = {
    [KING]: '玉', [ROOK]: '飛車', [BISHOP]: '角', [GOLD]: '金', [SILVER]: '銀',
    [KNIGHT]: '桂馬', [LANCE]: '香車', [PAWN]: '歩',
    [PROMOTED_ROOK]: '竜', [PROMOTED_BISHOP]: '馬', [PROMOTED_SILVER]: '成銀',
    [PROMOTED_KNIGHT]: '成桂', [PROMOTED_LANCE]: '成香', [PROMOTED_PAWN]: 'と金'
};

function pieceLabelOf(type) {
    return PIECE_SENTENCE_NAMES[type] || pieceNames[type] || '駒';
}

/** 今まさに王手されているときの案内。されていなければ null */
function buildCheckHint(player) {
    const { kingPos, attackers } = findKingAttackers(player);
    if (attackers.length === 0) return null;
    return {
        text: '王手されています。玉を逃がすか、王手を防ぐ手だけ指せます',
        attackers,
        kingPos,
    };
}

/** 案2: 選んだ駒に指せる手が1つも無いときの理由。理由が「自玉が取られる」でなければ null */
function explainNoLegalMoves(x, y, piece) {
    const owner = piece.owner;
    const checkHint = buildCheckHint(owner);
    if (checkHint) return checkHint;

    // 王手ではないので、動かすと開いてしまう筋（ピン）を探す。
    // その駒を盤から外した状態で玉を攻めている駒＝ピンしている駒
    const tempBoard = cloneBoard(board);
    tempBoard[y][x] = null;
    const { kingPos, attackers } = findKingAttackers(owner, tempBoard);
    if (attackers.length === 0) return null;

    return {
        text: `この${pieceLabelOf(piece.type)}を動かすと${pieceLabelOf(attackers[0].type)}に玉を取られます`,
        attackers,
        kingPos,
    };
}

/** 案2（持ち駒）: 打てる場所が1つも無いとき。王手を防げない場合だけ出す */
function explainNoDropLocations(owner) {
    return buildCheckHint(owner);
}

/** 案3: 選択中の駒を (toX, toY) へ動かす／打つと自玉が取られるか。取られないなら null */
function explainRejectedTarget(toX, toY) {
    if (!selectedPiece) return null;

    const isDrop = selectedPiece.x === undefined;
    const owner = isDrop ? selectedPiece.owner : selectedPiece.piece.owner;
    const tempBoard = cloneBoard(board);

    if (isDrop) {
        if (board[toY][toX] !== null) return null; // 駒がある所には打てない
        tempBoard[toY][toX] = { type: selectedPiece.type, owner };
    } else {
        // その駒が本来届かないマスなら、動き方の話なので何も言わない
        const reachable = calculatePseudoMoves(selectedPiece.x, selectedPiece.y, selectedPiece.piece)
            .some(move => move.x === toX && move.y === toY);
        if (!reachable) return null;
        tempBoard[toY][toX] = tempBoard[selectedPiece.y][selectedPiece.x];
        tempBoard[selectedPiece.y][selectedPiece.x] = null;
    }

    const { kingPos, attackers } = findKingAttackers(owner, tempBoard);
    if (attackers.length === 0) return null;

    const attackerLabel = pieceLabelOf(attackers[0].type);
    return {
        text: isDrop
            ? `そこに打っても、${attackerLabel}の王手は防げません`
            : `そこへ動かすと${attackerLabel}に玉を取られます`,
        attackers,
        kingPos,
    };
}

/**
 * 案内を差し替える。描画は呼び出し側の renderBoard() に任せる。
 * @param {object|null} hint explain* の戻り値
 * @param {{x: number, y: number}|null} refuse 赤く光らせるマス（断ったタップ先）
 * @param {{force?: boolean}} options force を立てると、設定で
 *   「動かせない理由の案内」をOFFにしている人にも出す。親切な案内ではなく
 *   「なぜ動かないのか」の説明にだけ使う（設計書 §10）
 */
function setMoveHint(hint, refuse = null, options = {}) {
    if (moveHintHideTimer) {
        clearTimeout(moveHintHideTimer);
        moveHintHideTimer = null;
    }
    moveHintState = ((moveHintEnabled || options.force === true) && hint) ? { ...hint, refuse } : null;
    moveHintTextVisible = moveHintState !== null;
    renderMoveHintText();

    // 文章は盤に重なるので、どの出し方でも数秒で引っ込める。
    // マスのタップで出した案内（refuse あり）は選択が残らないので、赤い印も一緒に片付ける。
    // 駒を選んで出した案内は、選び直すまで印だけ残す（何が原因かは見えたままにする）
    if (moveHintState) {
        moveHintHideTimer = setTimeout(() => {
            moveHintHideTimer = null;
            moveHintTextVisible = false;
            const clearMarks = !!(moveHintState && moveHintState.refuse);
            if (clearMarks) moveHintState = null;
            renderMoveHintText();
            if (clearMarks) renderBoard();
        }, MOVE_HINT_AUTO_HIDE_MS);
    }
}

function clearMoveHint() {
    if (!moveHintState && !moveHintHideTimer) return;
    setMoveHint(null);
}

function renderMoveHintText() {
    if (!moveHintElement) return;
    const textElement = moveHintElement.querySelector('.move-hint-text');
    if (!moveHintState || !moveHintTextVisible) {
        if (textElement) textElement.textContent = '';
        moveHintElement.hidden = true;
        moveHintElement.classList.remove('is-visible');
        stopMoveHintFollow();
        return;
    }
    if (textElement) textElement.textContent = moveHintState.text;
    moveHintElement.hidden = false;
    positionMoveHint();
    moveHintElement.classList.add('is-visible');
    startMoveHintFollow();
}

/**
 * 盤に重ねた案内の置き場所を決める。
 * 1. 赤く光っているマス（原因の駒・玉・タップしたマス）から遠い側の辺に置く
 * 2. その位置が画面から外れそうなら、画面のやや内側へ寄せる（スクロールすると追従して止まる）
 * どちらも盤の内側からは出ない。
 */
function positionMoveHint() {
    if (!moveHintElement || moveHintElement.hidden || !boardStageElement) return;

    const rect = boardStageElement.getBoundingClientRect();
    const height = moveHintElement.offsetHeight;
    if (!rect.height || !height) return;

    // 盤の画面上端からの距離で考える（盤を180度回していても画面基準でそろう）
    const min = MOVE_HINT_BOARD_MARGIN;
    const max = Math.max(min, rect.height - height - MOVE_HINT_BOARD_MARGIN);
    let screenTop = rect.top + (moveHintAnchorsInUpperHalf() ? max : min);

    // 画面の上に隠れそうなら下げ、下に隠れそうなら上げる
    screenTop = Math.max(screenTop, MOVE_HINT_SCREEN_MARGIN);
    screenTop = Math.min(screenTop, window.innerHeight - height - MOVE_HINT_SCREEN_MARGIN);

    const offset = Math.round(Math.min(Math.max(screenTop - rect.top, min), max));

    // 盤を180度回しているときは、画面の上端＝盤の座標では下端になる
    // 上下どちらか一方だけを指定する。両方が効くと高さが引き伸ばされてしまう
    const flipped = document.body.classList.contains('board-flipped');
    moveHintElement.style.top = flipped ? 'auto' : `${offset}px`;
    moveHintElement.style.bottom = flipped ? `${offset}px` : 'auto';
}

/** 赤く光っているマスが画面の上半分に集まっているか（集まっていれば案内は下辺へ逃がす） */
function moveHintAnchorsInUpperHalf() {
    if (!moveHintState) return false;
    const rows = moveHintState.attackers.map(attacker => attacker.y);
    if (moveHintState.kingPos) rows.push(moveHintState.kingPos.y);
    if (moveHintState.refuse) rows.push(moveHintState.refuse.y);
    if (rows.length === 0) return false;

    const average = rows.reduce((sum, y) => sum + y, 0) / rows.length;
    const flipped = document.body.classList.contains('board-flipped');
    return (flipped ? 8 - average : average) < 4;
}

// 文章を出している間だけスクロールを追いかける（出していないときは何も張らない）
function handleMoveHintFollow() {
    if (moveHintFollowFrame) return;
    moveHintFollowFrame = requestAnimationFrame(() => {
        moveHintFollowFrame = 0;
        positionMoveHint();
    });
}

// 演出の位置は px で置いてあるので、幅が変わったら合わなくなる。すぐ消えるものなので消してしまう。
// 🔴 幅を見ずに消すと、モバイルでURLバーが出入りしただけ（＝スクロール）で演出が飛ぶ
let wazaLastWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
window.addEventListener('resize', () => {
    if (window.innerWidth === wazaLastWidth) return;
    wazaLastWidth = window.innerWidth;
    clearWazaBoardFx(); // 盤の飾りは px で置いてあるので、幅が変わると合わなくなる
    const fuda = wazaFudaSlotElement?.firstElementChild;
    if (fuda) placeWazaFuda(fuda); // 札は置き直せば済む（消さない）
    fitKifuBar(); // 幅が変わったら棋譜バーも詰め直す（次の1手まで崩れたままにしない）
});

// 邪魔なときは画面のどこを押しても消える（盤の上の飾りも名前の札もまとめて）。
// 🔴 受けるのは document。盤だけで受けると、札は盤の外（棋譜バーの上）に出るので
//    札そのものを押しても消えず、「押しても消えない」ことになる
// 🔴 消すのは pointerdown ではなく「指が動かずに離れたとき」。押した瞬間に消すと、
//    スクロールしようと指を置いただけで飛ぶ。ずれの許容は WAZA_TAP_SLOP px
// 🔴 判定は飾りと札の両方を見る（飾りを消したあとに札だけ残る場面がある）
// 🔴 capture で見るだけにして指し手やボタンのタップは飲み込まない
//    （飲み込むと駒を2回触ることになる）。pointerup は click より先に来るので、
//    その手で出たばかりの札を、出すきっかけになったタップ自身が消すこともない
const WAZA_TAP_SLOP = 10;
let wazaTapStart = null;
document.addEventListener('pointerdown', (event) => {
    wazaTapStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
}, { capture: true, passive: true });
document.addEventListener('pointerup', (event) => {
    const start = wazaTapStart;
    wazaTapStart = null;
    if (!start || start.id !== event.pointerId) return;
    if (Math.abs(event.clientX - start.x) > WAZA_TAP_SLOP) return;
    if (Math.abs(event.clientY - start.y) > WAZA_TAP_SLOP) return;
    if (wazaFxElement?.firstChild || wazaFudaSlotElement?.firstChild) clearWazaEffect();
}, { capture: true, passive: true });
// スクロールに化けたときは pointerup が来ないので、ここで捨てる
document.addEventListener('pointercancel', () => { wazaTapStart = null; }, { capture: true, passive: true });

function startMoveHintFollow() {
    if (moveHintFollowActive) return;
    moveHintFollowActive = true;
    window.addEventListener('scroll', handleMoveHintFollow, { passive: true });
    window.addEventListener('resize', handleMoveHintFollow);
}

function stopMoveHintFollow() {
    if (!moveHintFollowActive) return;
    moveHintFollowActive = false;
    window.removeEventListener('scroll', handleMoveHintFollow);
    window.removeEventListener('resize', handleMoveHintFollow);
    if (moveHintFollowFrame) {
        cancelAnimationFrame(moveHintFollowFrame);
        moveHintFollowFrame = 0;
    }
}

// ===== 初回だけ出す「駒の動かし方」デモ ====================================
// 「駒をタップ → 行き先が光る → もう一度タップで動く」を見た目だけで見せる。
// 盤には一切触らないので、棋譜・手数・待った・通信対戦のどれにも影響しない。
// 出す／出さないの判断は armFirstDemo() にすべてまとめてある。
//
// 出るきっかけは3つ。待ち時間と文言は DEMO_TRIGGERS だけを直せばよい。

const DEMO_SEEN_KEY = 'shogiMoveDemoSeen';
const DEMO_MAX = 2;            // この端末で見せる上限。1手でも指したら以後は出さない
const DEMO_RETRY_MS = 4000;    // 盤が画面に無い／タブが裏のときの様子見
const DEMO_RETRY_MAX = 40;
const DEMO_FROM = [2, 6];      // 7七の歩
const DEMO_TO = [2, 5];        // 7六
const DEMO_TRIGGERS = {
    // 開いたまま何もしない。短くすると読み込み中や難易度を選んでいる最中にかぶる
    idle: { delay: 6000, text: '駒をタップして動かせます' },
    // 「新規対局」ボタンを押した直後（結果画面の「次のゲームへ」も同じ扱い）。
    // 視線が盤にあるうちに出す。これ以上短くすると盤がリセットされる動きと重なって読めない。
    // レベル変更・先後の切り替えは設定を見比べている最中なので idle のまま
    new_game: { delay: 1000, text: '駒をタップして動かせます' },
    // 盤を押したのに何も起きなかった（空きマス・相手の駒・初期局面の桂と角）
    dead_tap: { delay: 500, text: '光っている駒をタップして動かせます' },
};

let demoIdleTimer = null;
let demoStepTimers = [];
let demoNodes = [];
let demoPainted = false; // 盤のマスに金色と緑を足している最中か
let demoRetries = 0;
let demoSeen = -1;       // -1 は localStorage をまだ読んでいない印

function demoSeenCount() {
    if (demoSeen < 0) {
        try {
            demoSeen = Number(localStorage.getItem(DEMO_SEEN_KEY)) || 0;
        } catch (error) {
            demoSeen = DEMO_MAX; // 読めない環境では出さない
        }
    }
    return demoSeen;
}

/** 自分で1手でも指せた端末には二度と出さない。AIや対戦相手の手では消費しない */
function markFirstDemoDone() {
    if (demoSeen >= DEMO_MAX) return;
    stopFirstDemo();
    demoSeen = DEMO_MAX;
    try {
        localStorage.setItem(DEMO_SEEN_KEY, String(DEMO_MAX));
    } catch (error) {
        /* 保存できなくても実害はない */
    }
}

function demoSquare(pos) {
    return boardElement.querySelector(`[data-x="${pos[0]}"][data-y="${pos[1]}"]`);
}

/** タブが前面にあって、盤の6割以上が画面に入っているか */
function demoBoardOnScreen() {
    if (document.hidden) return false;
    const rect = boardElement.getBoundingClientRect();
    if (!rect.height) return false;
    const shown = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
    return shown >= rect.height * 0.6;
}

/**
 * trigger（DEMO_TRIGGERS のキー）ごとの待ち時間を置き、条件がそろっていれば1回だけ流す。
 * 盤を180度回しているとき（後手番）は画面座標と盤の向きが食い違うので出さない。
 * 「いま画面に無いだけ」のときは回数を使わず、しばらく置いてから出し直す
 * （記事を読むためにスクロールした人・裏タブで開いた人に空振りさせないため）。
 */
function armFirstDemo(trigger, isRetry) {
    clearTimeout(demoIdleTimer);
    if (demoSeenCount() >= DEMO_MAX) return;
    if (!isRetry) demoRetries = 0;
    demoIdleTimer = setTimeout(() => {
        demoIdleTimer = null;
        if (gameMode !== 'ai'
            || moveCount !== 0
            || gameOver
            || !isLocalPlayersTurn()
            || document.body.classList.contains('board-flipped')
            || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return;
        }
        if (!demoBoardOnScreen()) {
            if (demoRetries++ < DEMO_RETRY_MAX) armFirstDemo(trigger, true);
            return;
        }
        playFirstDemo(trigger);
    }, isRetry ? DEMO_RETRY_MS : DEMO_TRIGGERS[trigger].delay);
}

/** 途中でも全部片付ける。何か操作されたら必ずここを通る */
function stopFirstDemo() {
    if (!demoIdleTimer && !demoStepTimers.length && !demoNodes.length && !demoPainted) return;
    clearTimeout(demoIdleTimer);
    demoIdleTimer = null;
    demoStepTimers.forEach(clearTimeout);
    demoStepTimers = [];
    demoNodes.forEach(node => node.remove());
    demoNodes = [];
    if (demoPainted) {
        // デモが足した分だけ外す。本物の選択まで消さないための目印
        demoPainted = false;
        demoSquare(DEMO_FROM)?.classList.remove('selected');
        demoSquare(DEMO_TO)?.classList.remove('valid-move');
    }
}

function demoAt(ms, action) {
    demoStepTimers.push(setTimeout(action, ms));
}

function demoAdd(node) {
    boardStageElement.appendChild(node);
    demoNodes.push(node);
    return node;
}

/** マスの中心（盤ステージの左上から見た位置）と一辺の長さ */
function demoMetrics(pos) {
    const square = demoSquare(pos).getBoundingClientRect();
    const stage = boardStageElement.getBoundingClientRect();
    return {
        x: square.left - stage.left + square.width / 2,
        y: square.top - stage.top + square.height / 2,
        size: square.width,
    };
}

function demoRipple(pos) {
    const tap = document.createElement('span');
    tap.className = 'demo-tap';
    tap.innerHTML = '<i class="demo-ring"></i><i class="demo-dot"></i>';
    demoSquare(pos)?.appendChild(tap);
    demoNodes.push(tap);
}

function demoPointAt(cursor, point, scale) {
    cursor.style.transform =
        `translate(${point.x}px,${point.y}px) translate(-50%,-50%) scale(${scale})`;
}

function playFirstDemo(trigger = 'idle') {
    stopFirstDemo();
    // 動かせない駒（初期局面の桂・角）を選んだ直後だと金色が2枚になるので解除しておく
    if (selectedPiece) clearSelection();

    demoSeen = demoSeenCount() + 1;
    try {
        localStorage.setItem(DEMO_SEEN_KEY, String(demoSeen));
    } catch (error) {
        /* 保存できなくても1回は見せる */
    }
    // 出した回数と、そのあと初手に至ったか（game_start）を突き合わせるための記録
    track('move_demo_shown', { trigger });

    const from = demoMetrics(DEMO_FROM);
    const to = demoMetrics(DEMO_TO);

    const caption = demoAdd(document.createElement('span'));
    caption.className = 'demo-say';
    caption.setAttribute('role', 'status'); // 読み上げにも届くように（#move-hint と同じ扱い）
    caption.textContent = (DEMO_TRIGGERS[trigger] || DEMO_TRIGGERS.idle).text;

    // カーソルは盤の外（右下）から入ってくる
    const cursor = demoAdd(document.createElement('span'));
    cursor.className = 'demo-cursor';
    cursor.style.width = cursor.style.height = `${from.size * 0.5}px`;
    demoPointAt(cursor, { x: from.size * 6.8, y: from.size * 9.6 }, 1);
    // 置いた直後の位置を確定させてから見せる。requestAnimationFrame にすると
    // タブが裏に回ったときにコールバックが走らず、出たまま止まることがある
    void cursor.offsetWidth;
    cursor.style.opacity = '1';

    demoAt(140, () => demoPointAt(cursor, from, 1));
    demoAt(700, () => {
        demoPointAt(cursor, from, 0.8);
        demoRipple(DEMO_FROM);
        caption.classList.add('is-on');
    });
    demoAt(850, () => demoPointAt(cursor, from, 1));
    demoAt(880, () => {
        demoPainted = true;
        demoSquare(DEMO_FROM)?.classList.add('selected');
    });
    demoAt(1100, () => demoSquare(DEMO_TO)?.classList.add('valid-move'));
    demoAt(1700, () => demoPointAt(cursor, to, 1));
    demoAt(2130, () => {
        demoPointAt(cursor, to, 0.8);
        demoRipple(DEMO_TO);
    });
    demoAt(2280, () => {
        demoPointAt(cursor, to, 1);
        // 本物の駒は動かさない。見た目だけの複製を滑らせて、着いたら消す
        const source = demoSquare(DEMO_FROM)?.querySelector('.piece');
        if (!source) return;
        const ghost = demoAdd(source.cloneNode(true));
        ghost.classList.add('demo-ghost');
        ghost.style.width = ghost.style.height = `${from.size * 0.9}px`;
        ghost.style.left = `${from.x - from.size * 0.45}px`;
        ghost.style.top = `${from.y - from.size * 0.45}px`;
        void ghost.offsetWidth; // 出発点を確定させてから滑らせる（cursor と同じ理由）
        ghost.style.opacity = '0.55';
        ghost.style.transform = `translate(${to.x - from.x}px,${to.y - from.y}px)`;
        demoAt(800, () => { ghost.style.opacity = '0'; }); // 着いてから少し置いてから消す
    });
    // 指は駒より先に離す。重なったままだと、着いた駒がカーソルに隠れて見えない
    demoAt(2400, () => { cursor.style.opacity = '0'; });
    demoAt(3500, () => caption.classList.remove('is-on'));
    demoAt(3900, stopFirstDemo);
}

// 実際に操作したときだけ止める。pointerdown で拾うとスクロールでも消えてしまうので click を見る。
// マスの click ハンドラより先に走らないと「押しても何も起きなかった」側の予約を消してしまうため、
// capture 段階で拾う。
document.addEventListener('click', stopFirstDemo, true);
document.addEventListener('keydown', stopFirstDemo, true);

/**
 * 原因の駒から玉までの利き筋を1本の線で引く。
 * 引くのは「同じ筋・段・斜めに並んでいて2マス以上離れている」ときだけ。
 * 飛・角・香・竜・馬は必ずここに当てはまり、桂や隣接の駒は線にしても意味がないので枠だけになる。
 *
 * @param {{kingPos: {x: number, y: number}|null, attackers: Array}|null} marks
 *   王手の印（currentCheckMarks）か、動かせない理由の案内（moveHintState）
 */
function renderThreatLines(marks) {
    if (!marks || !marks.kingPos) return;

    const king = marks.kingPos;
    const targets = marks.attackers.filter((attacker) => {
        const dx = king.x - attacker.x;
        const dy = king.y - attacker.y;
        const aligned = dx === 0 || dy === 0 || Math.abs(dx) === Math.abs(dy);
        return aligned && Math.max(Math.abs(dx), Math.abs(dy)) >= 2;
    });
    if (targets.length === 0) return;

    // viewBox は 1マス=40 の抽象単位。盤の実寸が変わっても比率で追従する
    const CELL = 40;
    const HALF = CELL / 2;
    const EDGE = 19; // 赤い枠のすぐ外から引き、駒の中心を貫かない
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', 'threat-overlay');
    svg.setAttribute('viewBox', `0 0 ${CELL * 9} ${CELL * 9}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const kingCx = king.x * CELL + HALF;
    const kingCy = king.y * CELL + HALF;
    for (const attacker of targets) {
        const cx = attacker.x * CELL + HALF;
        const cy = attacker.y * CELL + HALF;
        const dx = kingCx - cx;
        const dy = kingCy - cy;
        const dist = Math.hypot(dx, dy) || 1;
        const line = document.createElementNS(svgNs, 'line');
        line.setAttribute('x1', cx + (dx / dist) * EDGE);
        line.setAttribute('y1', cy + (dy / dist) * EDGE);
        line.setAttribute('x2', kingCx - (dx / dist) * EDGE);
        line.setAttribute('y2', kingCy - (dy / dist) * EDGE);
        svg.appendChild(line);
    }
    // 王手の線は少しのあいだ出して、そのあと消す（赤枠は王手のあいだ残す）。
    // 案内の線は案内側の時間で片付くので、ここでは触らない
    if (!moveHintState?.kingPos && !checkLineVisible) svg.classList.add('is-faded');
    boardElement.appendChild(svg);
}


// 詰み判定
function isCheckmate(player) {
    if (!isKingInCheck(player)) {
        return false; // 王手されていなければ詰みではない
    }

    // player の全ての可能な手を試す
    // 1. 盤上の駒の移動
    if (canEscapeByMove(player)) return false;

    // 2. 持ち駒を打つ
    const playerCaptured = capturedPieces[player];
    for (const pieceType in playerCaptured) {
        if (playerCaptured[pieceType] > 0) {
            const dropLocations = calculateDropLocations(pieceType, player);
            // 安全な打ち場所が見つかれば詰みではない
            if (dropLocations.length > 0) {
                return false;
            }
        }
    }

    // 全ての合法手（移動・駒打ち）を試しても王手が回避できなければ詰み
    return true;
}

// 盤上の駒を動かして王手を外せるか（持ち駒は見ない）。
// calculateValidMoves が自玉の安全を考慮しているので、1手でもあれば王手を回避できる
function canEscapeByMove(player) {
    for (let y = 0; y < 9; y++) {
        for (let x = 0; x < 9; x++) {
            const piece = board[y][x];
            if (piece && piece.owner === player && calculateValidMoves(x, y, piece).length > 0) {
                return true;
            }
        }
    }
    return false;
}

// --- ユーティリティ ---

/**
 * 打ち歩詰め判定
 * 歩を打つ手が打ち歩詰め(違法)かどうかをチェック
 * @param {number} toX - 歩を打つX座標
 * @param {number} toY - 歩を打つY座標
 * @param {string} player - 打つプレイヤー
 * @returns {boolean} - 打ち歩詰めの場合true
 */
function isUchifuzume(toX, toY, player) {
    // 一時的に歩を打つ
    const tempBoard = cloneBoard(board);
    tempBoard[toY][toX] = { type: PAWN, owner: player };

    const opponent = getOpponent(player);
    // この手で相手玉が王手になっているかチェック
    if (!isKingInCheck(opponent, tempBoard)) {
        return false; // 王手でなければ打ち歩詰めではない
    }
    // 一時的にボードを入れ替えて詰み判定。
    // 🔴 isCheckmate を呼ばないこと。歩の王手は玉の目の前からなので持ち駒を打って防ぐ手は無く、
    // 盤上の駒で逃げられるかだけ見れば足りる。isCheckmate だと持ち駒の打ち場所ごとにまた打ち歩詰めを
    // 調べ、双方が歩を持つ終盤の形で計算が爆発する（1手に数十秒。盤もAIも止まる）
    const originalBoard = board;
    board = tempBoard;
    recomputeKingPosCache();
    const isOpponentCheckmated = !canEscapeByMove(opponent);
    board = originalBoard;
    recomputeKingPosCache();

    // 王手で、詰みの場合は打ち歩詰め
    return isOpponentCheckmated;
}

function cloneBoard(boardToClone) {
    return boardToClone.map(row => row.map(piece => piece ? { ...piece } : null));
}

function cloneCapturedPieces(captured) {
    return {
        [SENTE]: { ...captured[SENTE] },
        [GOTE]: { ...captured[GOTE] }
    };
}

// AIが手を指す
function makeAIMove() {
    if (gameOver) return;

    const aiPlayer = getAIPlayer();
    if (!aiPlayer || gameMode !== 'ai') return;
    if (currentPlayer !== aiPlayer) return;

    // 思考中インジケータを表示。どの難易度でも最低 MIN_AI_THINK_MS は表示されるので、
    // 一瞬だけ出て消えるチラつきにはならない。非表示は実際に指す瞬間に行う。
    showAIThinkingIndicator();

    // 現在のリクエストIDを保存（レスポンスで照合するため）
    const currentRequestId = aiRequestId;

    // 高レベルAI（達人級以上）はYaneuraOuを使用
    if (isYaneuraouDifficulty(aiDifficulty) && yaneuraouWorker) {
        yaneuraouAwaitingId = currentRequestId;
        // 戦法を指定した対局では、先に ai-worker から次の作戦の手を聞き、確かめをやねうら王に頼む
        askPlanMoveThen(currentRequestId, (planInfo) => {
            // 聞いている間に「待った」・新規対局、またはやねうら王が止まって通常AIに引き継いだら頼まない
            if (currentRequestId !== aiRequestId || yaneuraouAwaitingId !== currentRequestId || !yaneuraouWorker) return;
            pendingPlanChoice = planInfo ? { ...planInfo, requestId: currentRequestId } : null;
            const initial = gameInitialPosition();
            yaneuraouWorker.postMessage({
                type: 'getBestMove',
                data: {
                    board,
                    capturedPieces,
                    currentPlayer,
                    aiDifficulty,
                    usiMoves: getActiveUsiMoves(),
                    // 手順は開始局面から並べるので、駒落ちではその初形を渡す（平手は startpos）
                    initialSfen: initial.handicap === 'none' ? null : KifuCore.initialPositionSfen(initial),
                    planMove: planInfo?.planMove || null,
                    planSwing: !!planInfo?.planSwing,
                    requestId: currentRequestId
                }
            });
        });
    } else {
        // 通常のAIワーカーに計算を依頼
        requestStandardAiMove(currentRequestId, aiDifficulty);
    }

    startAiWatchdog(currentRequestId);
}

// 達人級以上で戦法を指定した対局の「次の作戦の手」（ai-worker の nextPlanMove）。
// 答えが来ない・ワーカーの例外のときは作戦を使わない手番として（状態は変えず）やねうら王に今どおり頼む
const PLAN_MOVE_TIMEOUT_MS = 2000;
let pendingPlanMove = null; // { requestId, done, timer }
let pendingPlanChoice = null; // やねうら王の答えを待つ間の { requestId, planMove, planSwing, ifUsed, ifSkipped, ifNone }

function askPlanMoveThen(requestId, done) {
    if (!aiWorker || !aiPlan || aiPlan.off) {
        done(null);
        return;
    }
    if (pendingPlanMove) clearTimeout(pendingPlanMove.timer);
    pendingPlanMove = { requestId, done, timer: setTimeout(() => settlePlanMove(requestId, null), PLAN_MOVE_TIMEOUT_MS) };
    aiWorker.postMessage({
        type: 'nextPlanMove',
        data: { board, capturedPieces, currentPlayer, moveCount, aiPlayer: getAIPlayer(), plan: aiPlan, requestId }
    });
}

function settlePlanMove(requestId, answer) {
    const pending = pendingPlanMove;
    if (!pending || pending.requestId !== requestId) return;
    pendingPlanMove = null;
    clearTimeout(pending.timer);
    pending.done(answer);
}

function clearAiMoveDelayTimer() {
    if (aiMoveDelayTimerId === null) return;
    clearTimeout(aiMoveDelayTimerId);
    aiMoveDelayTimerId = null;
}

// AIの応手が返らないまま手番が止まる不具合（報告あり・原因未特定）の実在と条件を測る。
// 記録するだけで盤には一切手を触れない。伝説級の正当な長考と区別できるよう
// 難易度も一緒に送る（60秒は最上位でも通常は超えない想定）
const AI_WATCHDOG_MS = 60000;
let aiWatchdogTimerId = null;

function clearAiWatchdog() {
    if (aiWatchdogTimerId === null) return;
    clearTimeout(aiWatchdogTimerId);
    aiWatchdogTimerId = null;
}

function startAiWatchdog(requestId) {
    clearAiWatchdog();
    aiWatchdogTimerId = setTimeout(() => {
        aiWatchdogTimerId = null;
        // 「待った」や新規対局で用済みになっていたら数えない
        if (requestId !== aiRequestId) return;
        if (gameOver || currentPlayer !== getAIPlayer()) return;
        trackAppError('ai_timeout');
    }, AI_WATCHDOG_MS);
}

// 探索が速く終わっても、自分が指してから MIN_AI_THINK_MS 経つまでは盤に載せない。
// 詰将棋の TSUME_REPLY_DELAY_MS、軍人将棋の MIN_AI_THINK_MS と同じ考え方。
function finishAiTurnAfterMinThinkTime(requestId, apply) {
    clearAiMoveDelayTimer();
    clearAiWatchdog(); // 応手は返ってきた（この先の遅れは最低思考時間の待ちだけ）

    const wait = Math.max(0, MIN_AI_THINK_MS - (Date.now() - aiThinkStartedAt));
    const run = () => {
        aiMoveDelayTimerId = null;
        hideAIThinkingIndicator();

        // 待っている間に「待った」や新規対局が入っていたら、この応手は捨てる
        if (requestId !== undefined && requestId !== aiRequestId) {
            console.log('Ignoring AI move resolved after reset (requestId mismatch)');
            return;
        }
        // 待っている間に対局が終わっていた場合も捨てる（詰み表示の二重出しを防ぐ）
        if (gameOver) return;
        // 手番がAIに無い（同じ番号の答えが2つ届いた）ときも捨てる。AIが2手続けて指さないため
        if (currentPlayer !== getAIPlayer()) return;

        apply();
    };

    if (wait === 0) {
        run();
        return;
    }

    aiMoveDelayTimerId = setTimeout(run, wait);
}

// 🔴 やねうら王を止めたら（起動の失敗・ワーカー自体のエラー）、答えを待っていた有効な依頼を通常AIに引き継ぐ。
// 止めたあとに届くはずの知らせはワーカーごと捨てられるので、ここで拾わないとAIの手番のまま止まる
function handOffYaneuraouRequest() {
    if (yaneuraouAwaitingId === null || yaneuraouAwaitingId !== aiRequestId) return;
    yaneuraouAwaitingId = null;
    showAIThinkingIndicator();
    requestStandardAiMove(aiRequestId, aiDifficulty);
}

// やねうら王が返した手が、いまの盤で本当に指せるか（盤に置く前の確認）
function isAiMovePlayable(move) {
    if (move.type === 'drop') {
        if (!(capturedPieces[currentPlayer] && capturedPieces[currentPlayer][move.pieceType] > 0)) return false;
        return calculateDropLocations(move.pieceType, currentPlayer).some((p) => p.x === move.toX && p.y === move.toY);
    }
    const piece = board[move.fromY] && board[move.fromY][move.fromX];
    if (!piece || piece.owner !== currentPlayer) return false;
    return calculateValidMoves(move.fromX, move.fromY, piece).some((p) => p.x === move.toX && p.y === move.toY);
}

// AIの手を実行
function executeAIMove(move) {
    // ゲームオーバーの場合は何もしない
    if (gameOver) {
        console.log('Game is over, ignoring AI move');
        return;
    }

    if (move.type === 'move') {
        // 盤上の駒を動かす
        const { fromX, fromY, toX, toY, promote } = move;
        const piece = board[fromY][fromX];

        // 安全性チェック：駒が存在しない場合は何もしない（盤面がリセットされた可能性）
        if (!piece) {
            console.log('No piece at source position, ignoring AI move (board may have been reset)');
            return;
        }

        const captured = board[toY][toX];
        executeMove(fromX, fromY, toX, toY, piece, captured, promote);
    } else if (move.type === 'drop') {
        // 持ち駒を打つ
        const { pieceType, toX, toY } = move;

        // 安全性チェック：持ち駒が存在しない場合は何もしない（盤面がリセットされた可能性）
        if (!capturedPieces[currentPlayer] || capturedPieces[currentPlayer][pieceType] <= 0) {
            console.log('No captured piece available, ignoring AI drop (board may have been reset)');
            return;
        }

        const usiMove = toUsiMoveString({ type: 'drop', pieceType, toX, toY });

        // 持ち駒を減らす
        capturedPieces[currentPlayer][pieceType]--;

        // 盤面に置く
        board[toY][toX] = { type: pieceType, owner: currentPlayer };

        // 最後の手を記録
        lastMove = { x: toX, y: toY };

        playPieceSound();

        // ゲーム状態の更新
        finalizeMove(usiMove);
    }
}

// --- localStorage関連 ---
// 盤面はモードごとに別ページなので、保存先もモードごとに分ける。
// こうしないと /board/ を開いただけでAI対戦の途中局面が消えてしまう。
// AI対戦だけは旧キーのままにして、既存ユーザーの対局を引き継ぐ。
const STORAGE_KEY_GAME_STATE_BY_MODE = {
    ai: 'shogi_game_state',
    pvp: 'shogi_game_state_pvp'
};

function gameStateStorageKey(mode = gameMode) {
    return STORAGE_KEY_GAME_STATE_BY_MODE[mode] || null;
}

const STORAGE_KEY_AI_DIFFICULTY = 'shogi_ai_difficulty';
const STORAGE_KEY_PIECE_DISPLAY_MODE = 'shogi_piece_display_mode';
const STORAGE_KEY_MOVE_HINT = 'shogi_move_hint'; // '1' / '0'。未保存なら ON
const STORAGE_KEY_BOT_FALLBACK = 'shogi_bot_fallback'; // '1' / '0'。未保存なら ON
const STORAGE_KEY_AI_PLAYER_SIDE = 'aiPlayerSide';
const LEGACY_STORAGE_KEY_PLAYER_SIDE = 'shogi_player_side';
const STORAGE_KEY_UNLOCKED_LEVELS = 'shogi_unlocked_levels';

// レベル解放システム（進行順・ロック対象は DIFFICULTY_LEVELS の unlockedBy から導出）
const LEVEL_PROGRESSION = Object.fromEntries(
    DIFFICULTY_LEVELS.filter(l => l.unlockedBy).map(l => [l.unlockedBy, l.value])
);

const LOCKABLE_LEVELS = DIFFICULTY_LEVELS.filter(l => l.unlockedBy).map(l => l.value);

// 次のレベル解放状態の管理
let pendingUnlockedLevel = null;

function isValidPlayerSide(side) {
    return side === SENTE || side === GOTE;
}

function loadAiPlayerSidePreference() {
    const savedAiPlayerSide = localStorage.getItem(STORAGE_KEY_AI_PLAYER_SIDE);
    if (isValidPlayerSide(savedAiPlayerSide)) {
        return savedAiPlayerSide;
    }

    const legacyPlayerSide = localStorage.getItem(LEGACY_STORAGE_KEY_PLAYER_SIDE);
    if (!isValidPlayerSide(legacyPlayerSide)) {
        return SENTE;
    }

    try {
        localStorage.setItem(STORAGE_KEY_AI_PLAYER_SIDE, legacyPlayerSide);
        localStorage.removeItem(LEGACY_STORAGE_KEY_PLAYER_SIDE);
    } catch (error) {
        console.error('AI手番設定の移行エラー:', error);
    }
    return legacyPlayerSide;
}

function saveAiPlayerSidePreference() {
    try {
        localStorage.setItem(STORAGE_KEY_AI_PLAYER_SIDE, aiPlayerSide);
    } catch (error) {
        console.error('AI手番設定の保存エラー:', error);
    }
}

// 解放済みレベルを取得
function getUnlockedLevels() {
    try {
        const saved = localStorage.getItem(STORAGE_KEY_UNLOCKED_LEVELS);
        const parsed = saved ? JSON.parse(saved) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

// レベルを解放
function unlockLevel(level) {
    const unlocked = getUnlockedLevels();
    if (!unlocked.includes(level)) {
        unlocked.push(level);
        try {
            localStorage.setItem(STORAGE_KEY_UNLOCKED_LEVELS, JSON.stringify(unlocked));
        } catch (error) {
            console.error('レベル解放の保存エラー:', error);
        }
    }
}

// レベルが解放されているかチェック（unlockedLevels を渡すと localStorage を読み直さない）
function isLevelUnlocked(level, unlockedLevels = null) {
    if (!LOCKABLE_LEVELS.includes(level)) return true;
    return (unlockedLevels || getUnlockedLevels()).includes(level);
}

// 難易度UI（トリガーの現在値ラベルとモーダル内オプション）を反映
function renderDifficultyUi() {
    if (difficultyTriggerValue) {
        difficultyTriggerValue.textContent = getDifficultyLabel(aiDifficulty);
    }
    renderDifficultyOptions();
    // 難易度が変わる経路（モーダル選択・レベル解放・棋譜からの再開）は全てここを通る。
    // 達人級以上になった瞬間にエンジンの起動を始める
    ensureYaneuraouEngine();
}

// モーダル内のオプション一覧を解放状態に合わせて生成
function renderDifficultyOptions() {
    if (!difficultyOptionsContainer) return;
    difficultyOptionsContainer.textContent = '';
    const unlockedLevels = getUnlockedLevels();
    DIFFICULTY_LEVELS.forEach(def => {
        const unlocked = isLevelUnlocked(def.value, unlockedLevels);
        // 解放条件となる前のレベルも未解放なら選択肢に出さない
        if (!unlocked && def.unlockedBy && !isLevelUnlocked(def.unlockedBy, unlockedLevels)) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'difficulty-option';
        btn.dataset.difficultyValue = def.value;

        const name = document.createElement('span');
        name.className = 'difficulty-option-name';
        name.textContent = def.label;
        btn.appendChild(name);

        if (unlocked) {
            const selected = def.value === aiDifficulty;
            btn.classList.toggle('is-selected', selected);
            btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
        } else {
            btn.disabled = true;
            btn.classList.add('is-locked');
            const note = document.createElement('span');
            note.className = 'difficulty-option-note';
            note.textContent = `${getDifficultyLabel(def.unlockedBy)}に勝利して解放`;
            btn.appendChild(note);
        }
        difficultyOptionsContainer.appendChild(btn);
    });
}

// ゲーム状態をlocalStorageに保存
function saveToLocalStorage() {
    try {
        // オンライン対戦の局面はサーバーが持っているのでローカルには保存しない。
        // 共有された棋譜を眺めているだけのときも触らない（遊びかけの対局を消さないため。設計書 §12）。
        // 難易度などの好みはこの下で保存するので、関数ごと抜けてはいけない
        // 次の対局のための読み直し中は、消した終わった対局を書き戻さない。読み直しが中止された後に
        // さかのぼって指し直した対局は終わっていないので、ふだんどおり保存する
        const leavingFinishedGame = leavingForNextGame && (gameOver || moveHistory[moveHistory.length - 1]?.gameOver);
        const stateKey = isViewingSharedKifu || leavingFinishedGame ? null : gameStateStorageKey();
        if (stateKey) {
            localStorage.setItem(stateKey, JSON.stringify(buildSavedGameState()));
        }
        localStorage.setItem(STORAGE_KEY_AI_DIFFICULTY, aiDifficulty);
        localStorage.setItem(STORAGE_KEY_PIECE_DISPLAY_MODE, pieceDisplayMode);
        localStorage.setItem(STORAGE_KEY_MOVE_HINT, moveHintEnabled ? '1' : '0');
        localStorage.setItem(STORAGE_KEY_WAZA_FX, wazaFxLevel);
        localStorage.setItem(STORAGE_KEY_AI_PLAYER_SIDE, aiPlayerSide);
    } catch (error) {
        console.error('localStorage保存エラー:', error);
    }
}

// localStorageからゲーム状態を読み込み
function loadFromLocalStorage() {
    try {
        const stateKey = gameStateStorageKey();
        const savedState = stateKey ? localStorage.getItem(stateKey) : null;
        const savedDifficulty = localStorage.getItem(STORAGE_KEY_AI_DIFFICULTY);
        const savedDisplayMode = localStorage.getItem(STORAGE_KEY_PIECE_DISPLAY_MODE);
        aiPlayerSide = loadAiPlayerSidePreference();
        updateAiPlayerSideRadios(aiPlayerSide);
        applyBoardOrientation();

        // タブのactive状態と設定パネルの表示はページ生成時に確定しているため、
        // ここでは触らない（body の mode-* クラスが唯一の定義元）。

        // AI難易度の復元
        if (savedDifficulty) {
            aiDifficulty = savedDifficulty;
        }
        // 不正値やロック中レベルが保存されていた場合はデフォルトに戻す
        if (!isValidDifficulty(aiDifficulty) || !isLevelUnlocked(aiDifficulty)) {
            aiDifficulty = 'medium';
        }
        renderDifficultyUi();

        // 駒の表示モードの復元
        if (savedDisplayMode) {
            pieceDisplayMode = savedDisplayMode;
        }
        if (pieceImageCheckbox) pieceImageCheckbox.checked = pieceDisplayMode === 'image';
        applyMoveHintPreference(localStorage.getItem(STORAGE_KEY_MOVE_HINT));
        applyWazaFxPreference(localStorage.getItem(STORAGE_KEY_WAZA_FX));
        // 画像モードの場合は画像をプリロード
        if (pieceDisplayMode === 'image') {
            preloadPieceImages();
        }

        if (savedState) {
            const gameState = JSON.parse(savedState);

            // キーはモード別だが、念のため中身のモードも確認する
            if ((gameState.mode || 'ai') !== gameMode) {
                clearLocalStorage();
                return false;
            }

            // 新形式（v2）は指し手の並びだけ。開くときに並べ直して盤を組み立てる（設計書 §12）
            if (gameState.v === 2) {
                if (!restoreSavedMoves(gameState)) return false;
                renderBoard();
                renderCapturedPieces();
                updateInfo();
                updateHistoryButtons();
                scheduleAIMoveIfNeeded();
                console.log('ゲーム状態を復元しました（指し手の並びから再生）');
                return true;
            }

            // 旧形式。これまでどおり履歴まるごと読む。次の保存で v2 に切り替わる
            // 履歴の復元
            restoreRecordedGame(gameState.record);
            aiPlan = gameMode === 'ai' ? gameState.plan ?? null : null;
            moveHistory = gameState.moveHistory || [];
            currentHistoryIndex = gameState.currentHistoryIndex ?? -1;
            positionHistory = gameState.positionHistory || [];
            checkHistory = gameState.checkHistory || [];
            const savedUsiMoves = gameState.usiMoveHistory || [];
            usiMoveHistory = savedUsiMoves.slice(0, Math.max((moveHistory.length || 1) - 1, 0));

            if (moveHistory.length > 0 && currentHistoryIndex >= 0 && currentHistoryIndex < moveHistory.length) {
                // 現在の状態を復元
                const state = moveHistory[currentHistoryIndex];
                board = deepCopyBoard(state.board);
                capturedPieces = deepCopyCaptured(state.capturedPieces);

                recomputeKingPosCache();
                currentPlayer = state.currentPlayer;
                lastMove = state.lastMove ? { ...state.lastMove } : null;
                moveCount = state.moveCount;
                gameOver = state.gameOver ?? (gameState.gameOver || false);
                isCheck = state.isCheck ?? (gameState.isCheck || false);
                currentInitialPosition = KifuCore.normalizeInitialPosition(gameState.initialPosition);
                restoreLocalClock(gameState.clock);

                renderBoard();
                renderCapturedPieces();
                updateInfo();
                updateHistoryButtons();
                scheduleAIMoveIfNeeded();

                console.log('ゲーム状態を復元しました');
                return true;
            }
        }
    } catch (error) {
        console.error('localStorage読み込みエラー:', error);
    }
    return false;
}

// URLで online に入る場合など、盤面状態の復元は不要だがユーザー設定は維持したいケース向け
function loadPreferencesOnlyFromLocalStorage() {
    try {
        const savedDifficulty = localStorage.getItem(STORAGE_KEY_AI_DIFFICULTY);
        const savedDisplayMode = localStorage.getItem(STORAGE_KEY_PIECE_DISPLAY_MODE);
        aiPlayerSide = loadAiPlayerSidePreference();
        updateAiPlayerSideRadios(aiPlayerSide);
        applyBoardOrientation();

        if (savedDifficulty) {
            aiDifficulty = savedDifficulty;
        }
        if (!isValidDifficulty(aiDifficulty) || !isLevelUnlocked(aiDifficulty)) {
            aiDifficulty = 'medium';
        }
        renderDifficultyUi();

        if (savedDisplayMode) {
            pieceDisplayMode = savedDisplayMode;
        }
        if (pieceImageCheckbox) pieceImageCheckbox.checked = pieceDisplayMode === 'image';
        if (pieceDisplayMode === 'image') {
            preloadPieceImages();
        }
        applyMoveHintPreference(localStorage.getItem(STORAGE_KEY_MOVE_HINT));
        applyWazaFxPreference(localStorage.getItem(STORAGE_KEY_WAZA_FX));
    } catch (e) {
        // ignore
    }
}

/** 保存値（未保存なら ON）を状態とチェックボックスに反映する */
function applyMoveHintPreference(saved) {
    moveHintEnabled = saved !== '0';
    if (moveHintCheckbox) moveHintCheckbox.checked = moveHintEnabled;
}

// localStorageをクリア
function clearLocalStorage() {
    try {
        const stateKey = gameStateStorageKey();
        if (stateKey) localStorage.removeItem(stateKey);
    } catch (error) {
        console.error('localStorageクリアエラー:', error);
    }
}

// --- 画面の端に固定して出すものの、広告よけ ---
// 使うのは詰将棋の結果バー（画面の下）、下の「元に戻す」（画面の上）、対局結果ダイアログと各モーダル（上下とも）。
// アンカー広告はスマホが画面の上、PCが画面の下に出るので、どちらの端も測れるようにしてある。

/**
 * アンカー広告が外側へ出す「^」のつまみ（たたむボタン。上の広告なら下、下の広告なら上に25px）のうち、足す分。
 * つまみは閉じた shadow root の中に描かれて測れないので定数。
 * モーダルとバーはどれも広告との間に12px以上空けているので、その差だけ足してつまみのすぐ下（上）から出す。
 * インストールの案内の帯だけは広告に接して出るので、残りの11pxは帯の内側の余白に掛かる。
 */
const AD_HANDLE_EXTRA = 14;

/**
 * 画面の端（上または下）を覆っているものの高さ。無ければ 0。
 *
 * 広告のアンカーは <html> 直下に置かれ、スマホでは画面の上、PCでは幅440pxほどの帯として
 * 画面の真ん中下に出る（2026-09-09に本番で実測）。置き場所も形もGoogle側の都合で
 * 変わるので、DOMをたどって探すのはやめて「画面のこの点に何が描かれているか」を
 * ブラウザに直接聞く。そこに居た要素から親をたどり、画面に貼り付いている
 * （fixed か sticky）ものが見つかれば、それが覆っているもの。
 *
 * 見るのは画面の端の真ん中。バーが出るのもそこなので、
 * 「バーの場所が塞がっているか」をそのまま尋ねていることになる。
 *
 * @param {Element} bar 自分自身は数えない
 * @param {'top'|'bottom'} edge 見る側
 * @param {boolean} [keepCollapsed] たたまれたアンカー広告も広げたときの大きさで数える
 */
function screenBandHeight(bar, edge, keepCollapsed = false) {
    const viewHeight = window.innerHeight;
    if (!viewHeight || !document.elementsFromPoint) return 0;

    const x = Math.round(window.innerWidth / 2);
    const atTop = edge === 'top';
    let band = 0;
    // 端末によっては innerHeight が実際の端とわずかにずれるので、少し内側も見る
    for (const y of atTop ? [2, 40] : [viewHeight - 2, viewHeight - 40]) {
        for (const element of document.elementsFromPoint(x, y)) {
            for (let node = element; node && node !== document.body; node = node.parentElement) {
                if (node === bar) break;
                const position = getComputedStyle(node).position;
                if (position !== 'fixed' && position !== 'sticky') continue;
                // 反対側にも掛かっているものは端の帯ではなく全画面の覆い。数えない
                const rect = node.getBoundingClientRect();
                // アンカー広告は出入りの途中も広げたときの大きさで数える。たたまれている間は、残っている部分と
                // つまみの分だけ空ける（モーダルは keepCollapsed で広げたときの大きさのまま。開いている間に戻されても重ならない）
                const anchor = node.getAttribute('data-anchor-status');
                const size = anchor && (keepCollapsed || anchor !== 'dismissed') ? rect.height + AD_HANDLE_EXTRA
                    : (atTop ? rect.bottom : viewHeight - rect.top) + (anchor ? AD_HANDLE_EXTRA : 0);
                const onlyThisEdge = atTop ? rect.bottom < viewHeight / 2 : rect.top > viewHeight / 2;
                if (onlyThisEdge && size > band) band = size;
                break;
            }
        }
    }
    // 思わぬものを掴んでも、バーが画面の外へ出ないようにする
    return Math.min(band, viewHeight * 0.4);
}

/**
 * 出している間、置き場所を合わせ続ける。広告は load のあとに出てくるので、出したあとも何回か測り直す。
 *
 * @param {() => void} sync 測り直して置き場所を入れ直す処理
 * @returns {() => void} 見張りを止める後片付け。バーを閉じるときに必ず呼ぶ
 */
function watchBandSync(sync) {
    sync();
    window.addEventListener('resize', sync);
    const timers = [900, 2600, 6000].map((wait) => setTimeout(sync, wait));

    return () => {
        window.removeEventListener('resize', sync);
        for (const timer of timers) clearTimeout(timer);
    };
}

/** 詰将棋の結果バー用。下の帯のぶんだけ持ち上げる（--bottom-band） */
function watchBottomBand(bar) {
    return watchBandSync(() => {
        bar.style.setProperty('--bottom-band', `${Math.round(screenBandHeight(bar, 'bottom'))}px`);
    });
}

/** 上下の帯の高さを --top-band / --bottom-band に入れる（スマホは上・PCは下に広告が出る） */
function setScreenBandVars(element) {
    element.style.setProperty('--top-band', `${Math.round(screenBandHeight(element, 'top', true))}px`);
    element.style.setProperty('--bottom-band', `${Math.round(screenBandHeight(element, 'bottom', true))}px`);
}

/**
 * 対局結果ダイアログ用。画面いっぱいに出るので上下どちらの帯も測り、内側の余白にする。
 * 余白は style.css の #game-over-dialog が使う。
 */
function watchDialogBands(dialog) {
    return watchBandSync(() => {
        setScreenBandVars(dialog);
        syncResultSplitLayout();
    });
}

/**
 * 設定・フィードバックなどのモーダルを開く・閉じる。表示の切り替えと広告の帯の見張りを必ず一緒に行う。
 * 帯のぶんだけ外側の余白を広げ、カードもその内側に収める（style.css の .settings-modal-card）。
 * 測らないと、スマホでは見出しと✕が上の広告の下に潜って閉じられない。
 *
 * @param {HTMLElement} modal
 * @param {boolean} open
 * @param {string} [display] style.display で出し入れするモーダルは開くときの値（'flex' など）。
 *   省くと hidden 属性で出し入れする
 */
const modalBandStops = new Map();

function setModalOpen(modal, open, display) {
    if (display) modal.style.display = open ? display : 'none';
    else modal.hidden = !open;
    modalBandStops.get(modal)?.();
    modalBandStops.delete(modal);
    if (open) modalBandStops.set(modal, watchBandSync(() => setScreenBandVars(modal)));
}

/** 見出しと「次のゲームへ」を貼り付ける形にするとき、あいだに最低限残したい高さ */
const RESULT_SPLIT_MIN_SCROLL = 72;

/**
 * 見出し（上）と「次のゲームへ」（下）を貼り付ける形にしてよいか決める。
 *
 * 貼り付けると、あいだ（技・終局盤面）だけが縮む。上下の広告が重なって出た低い端末では
 * あいだが潰れて中身に手が届かなくなるので、そのときは貼り付けをやめて
 * 今までどおりダイアログ全体をスクロールさせる。
 *
 * 🔴 決めるのはダイアログを開いた最初の1回だけ。あとから段位カードや保存失敗の案内が
 *    増えるたびに測り直すと、見ている最中に「次のゲームへ」が画面外へ飛ぶ。
 *    あとから増えたぶんは、あいだが 72px まで縮んで吸収し、それでも足りなければ
 *    カードごとスクロールする（style.css 側）。
 *
 * 画面が高いときは style.css 側の @media が効かないので、クラスが付いても何も起きない。
 */
function syncResultSplitLayout() {
    if (!gameOverContent || !gameResultScroll) return;
    if (gameOverDialog.style.display !== 'flex') return;
    if (!resultSplitDecided) {
        resultSplitDecided = true;
        // いったん貼り付けた形にして、あいだに残る高さをそのまま測る
        gameOverContent.classList.add('is-split');
        if (gameResultScroll.clientHeight < RESULT_SPLIT_MIN_SCROLL) {
            gameOverContent.classList.remove('is-split');
        }
    }
    // 下が切れているときは、続きがあることが分かるように下端をぼかす
    gameResultScroll.classList.toggle(
        'is-scrollable',
        gameResultScroll.scrollHeight > gameResultScroll.clientHeight + 2,
    );
    // 技の札の列も、幅が変わればはみ出し方が変わる
    syncResultWazaFade();
}

// --- 王手・反則の知らせ ---
// 盤の上の流れに置くと、出入りのたびに盤も棋譜バーも「＜ ＞」ボタンもまとめてずれて、
// 連打が途切れる。画面に固定して出せば何も動かない（「元に戻す」バーと同じ作り・同じ広告よけ）。
// 知らせが消えたあとも、王手がかかっていること自体は盤の印（赤枠）が示す。

/** 知らせを出しておく時間 */
const BOARD_NOTICE_MS = 2400;
let boardNoticeHideTimer = null;
let boardNoticeBandStop = null;

/** 置き場所を決める。スマホは画面の上にアンカー広告が出るので、その下へずらす（placeResetUndo と同じ） */
function placeBoardNotice() {
    if (!boardNoticeElement || boardNoticeElement.hidden) return;
    boardNoticeElement.style.setProperty('--top-band', `${Math.round(screenBandHeight(boardNoticeElement, 'top'))}px`);
}

/**
 * 知らせを出す。出ている最中に次が来たら、文言を差し替えて時間を数え直す。
 *
 * @param {string} message 出す文章
 * @param {'warn'|'attack'} tone 自分が攻めている知らせは 'attack'（金）、それ以外は 'warn'（赤）
 */
function showBoardNotice(message, tone = 'warn') {
    if (!boardNoticeElement || !boardNoticeTextElement) return;
    // アイコンと色の出し分けは style.css 側（#board-notice.is-attack）に任せる
    boardNoticeElement.classList.toggle('is-attack', tone === 'attack');
    clearTimeout(boardNoticeHideTimer);
    // 🔴 文字を入れるのは hidden を外したあと。hidden のあいだは読み上げの対象から
    // 外れているので、先に入れると王手を読み上げないことがある
    boardNoticeElement.hidden = false;
    // 居場所を決めてから見せる（決めた位置で最初から描かれ、途中の位置は出ない）
    boardNoticeBandStop?.();
    boardNoticeBandStop = watchBandSync(placeBoardNotice);
    // hidden を外した直後に is-open を足しても transition が始まらないので、
    // レイアウトを一度確定させてから付ける
    void boardNoticeElement.offsetWidth;
    boardNoticeTextElement.textContent = message;
    boardNoticeElement.classList.add('is-open');
    boardNoticeHideTimer = setTimeout(hideBoardNotice, BOARD_NOTICE_MS);
}

/** 引っ込める。時間切れと新しい対局のどちらでもここを通る */
function hideBoardNotice() {
    clearTimeout(boardNoticeHideTimer);
    boardNoticeHideTimer = null;
    boardNoticeBandStop?.();
    boardNoticeBandStop = null;
    if (!boardNoticeElement || boardNoticeElement.hidden) return;
    boardNoticeElement.classList.remove('is-open');
    // 消えるアニメーションのぶん待ってから hidden にする。
    // その間に次の知らせが出ていたら触らない
    setTimeout(() => {
        if (!boardNoticeElement.classList.contains('is-open')) boardNoticeElement.hidden = true;
    }, 300);
}

/**
 * 王手の知らせ。指したときだけ出し、＜ ＞ で局面を移したときは出さない
 * （連打の途中で出入りするとうるさく、そこは盤の印が受け持つため）。
 * 詰将棋（と待機中の詰めチャレンジ）は毎手が王手なので出さない。
 * 設定の「王手の詳細を盤面に表示」がOFFでも出す（あの設定が切るのは盤の印のほう）。
 */
function showCheckNotice() {
    if (isTsumeBoard()) return;
    showBoardNotice(`${boardSideName(currentPlayer)}に王手！`, isCheckByMe() ? 'attack' : 'warn');
}

/**
 * 王手をかけたのが自分か（currentPlayer は王手をかけられている側）。
 * 将棋盤は1台を二人で囲むモードで「自分」が決まらないので、いつも受ける側の出し方にする。
 * 通信対戦は自分の手番が届く前（onlineState.side が空）も同じ扱い。
 */
function isCheckByMe() {
    if (isOnlineMode()) return Boolean(onlineState.side) && currentPlayer !== onlineState.side;
    if (gameMode === 'ai') return currentPlayer !== aiPlayerSide;
    return false;
}

// --- 王手の印（玉と王手している駒の赤枠、玉への線） ---
// 描き方は「玉が取られる手」の案内と同じものを使う（renderThreatLines / .threat-*）。
// 線だけは出しっぱなしにすると盤が重く見えるので、少し経つと消して赤枠だけ残す。

/** 線を出しておく時間 */
const CHECK_LINE_MS = 2400;
let checkLineVisible = false;
let checkLineTimer = null;
/** 結果ダイアログが開いているあいだ true。開いている間は時間を数えない */
let checkLineHeld = false;
/** どの局面について数えているか。局面が変われば数え直す */
let checkLineKey = '';

/** いま盤に出す王手の印。設定がOFF・王手でない・詰将棋の盤なら null */
function currentCheckMarks() {
    if (!isCheck || !moveHintEnabled || isTsumeBoard()) return null;
    const { kingPos, attackers } = findKingAttackers(currentPlayer);
    if (!kingPos || attackers.length === 0) return null;
    return { kingPos, attackers };
}

/** 局面が変わって王手が見えたら、線の時間を数え直す。renderBoard から呼ぶ */
function syncCheckLine(marks) {
    const key = marks ? String(moveCount) : '';
    if (key === checkLineKey) return;
    checkLineKey = key;
    clearTimeout(checkLineTimer);
    checkLineTimer = null;
    checkLineVisible = Boolean(marks);
    if (marks) startCheckLineTimer();
}

/**
 * 線を消すまでの待ち。消すときは盤を組み直さず、線だけを薄くする。
 * 🔴 結果ダイアログが開いているあいだは張らないこと。詰みの局面では
 * showGameOverDialog() のあとに renderBoard() が走るので、ここで弾かないと
 * 数えるのを止めたそばから張り直され、盤が隠れているあいだに消えてしまう
 */
function startCheckLineTimer() {
    clearTimeout(checkLineTimer);
    checkLineTimer = null;
    if (checkLineHeld) return;
    checkLineTimer = setTimeout(() => {
        checkLineTimer = null;
        checkLineVisible = false;
        boardElement.querySelector('.threat-overlay')?.classList.add('is-faded');
    }, CHECK_LINE_MS);
}

/**
 * 結果ダイアログの開閉に合わせた線の扱い。開いているあいだは数えず、
 * 閉じて盤が見えるようになってから数え直す（詰みの一手がどこから来たのかを見せるため）
 */
function holdCheckLine(hold) {
    checkLineHeld = hold;
    if (hold) {
        clearTimeout(checkLineTimer);
        checkLineTimer = null;
    } else if (checkLineVisible) {
        startCheckLineTimer();
    }
}

// --- 対局を消したときの「元に戻す」 ---
// 「新規対局」・強さの変更・手番の変更はどれも進行中の対局を消す。押すたびに確認を
// はさむと毎回の操作が重くなるので、消したあとに取り消せる形にしてある。
// 🔴 戻すのは棋譜だけではない。強さを変えて消えたとき、戻したのに強さだけ新しいままでは
// 元に戻ったことにならないので、強さ・手番・対局の記録もまとめて控える。

/** これ未満の手数なら出さない。数手で消えても惜しくないうえ、毎回出ると邪魔になる */
const RESET_UNDO_MIN_PLIES = 3;
/** 出しておく時間。先に1手指したときはそこで消える */
const RESET_UNDO_MS = 10000;

let resetUndoSnapshot = null;
let resetUndoHideTimer = null;
let resetUndoBandStop = null;

/**
 * 消える直前の対局を控える。戻せないもの（終局済み・棋譜に起こせない・短すぎる）は null。
 * 🔴 対局を消す処理より前に呼ぶこと。
 *
 * @param {'button'|'difficulty'|'settings'} from 何をして消えたか（記録用。settings は設定の「対局」の欄を変えて閉じたとき）
 */
function captureResetUndo(from) {
    // canSaveMovesOnly は「いまの盤が棋譜から寸分違わず組み直せるか」を見ている。
    // 保存に使っているのと同じ判定なので、ここが true なら戻せる
    if (gameOver || isViewingSharedKifu || !canSaveMovesOnly()) return null;
    const moves = kifuAllMoves();
    if (moves.length < RESET_UNDO_MIN_PLIES) return null;
    const clock = savedLocalClock();
    if (clock?.startedAt) {
        clock.remaining[clock.turn] = Math.max(0, clock.remaining[clock.turn] - Math.max(0, Date.now() - clock.startedAt));
        clock.startedAt = 0;
    }
    return {
        from,
        moves,
        at: currentHistoryIndex,
        difficulty: aiDifficulty,
        side: aiPlayerSide,
        initialPosition: gameInitialPosition(),
        matchPrefs: { ...localMatchPrefs[gameMode] },
        clock,
        // 対局の記録。戻したあとに「対局開始」をもう一度数えないための持ち越し
        startTracked: gameStartTracked,
        startedFrom: gameStartedFrom,
        startedAt: gameStartedAt,
        endTracked: gameEndTracked,
        winCounted: gameWinCounted,
        record: recordedGame ? { ...recordedGame } : null,
        plan: aiPlan
    };
}

/**
 * バーの置き場所を決める。画面のいちばん上に固定して出す。
 * 🔴 スマホは画面の上にアンカー広告が出る。重ねると広告も文も読めなくなるので、
 * 高さを実測してその下へずらす（PCの広告は画面の下なので、実測すれば 0 になる）。
 */
function placeResetUndo() {
    const bar = resetUndoElement;
    if (!bar || bar.hidden) return;
    bar.style.setProperty('--top-band', `${Math.round(screenBandHeight(bar, 'top'))}px`);
}

/** 時間で引っ込めるまでの待ち。フォーカスが入っている間は数え直さない */
function startResetUndoHideTimer() {
    clearTimeout(resetUndoHideTimer);
    resetUndoHideTimer = setTimeout(hideResetUndo, RESET_UNDO_MS);
}

/** 控えた対局を「元に戻す」として出す。控えるものが無かったときは何もしない */
function showResetUndo(snapshot) {
    if (!snapshot || !resetUndoElement) return;
    resetUndoSnapshot = snapshot;
    clearTimeout(resetUndoHideTimer);
    resetUndoElement.hidden = false;
    // 居場所を決めてから見せる（決めた位置で最初から描かれ、途中の位置は出ない）
    resetUndoBandStop?.();
    resetUndoBandStop = watchBandSync(placeResetUndo);
    // hidden を外した直後に is-open を足しても transition が始まらないので、
    // レイアウトを一度確定させてから付ける
    void resetUndoElement.offsetWidth;
    resetUndoElement.classList.add('is-open');
    startResetUndoHideTimer();
    // 何手の対局がどの操作で消えたか。reset_undo との比が「取り消された割合」になる
    track('game_reset', { mode: gameMode, from: snapshot.from, moves: snapshot.moves.length });
}

/** 引っ込める。1手指した・✕・バー以外を押した・時間切れ・戻したあとのどれでもここを通る */
function hideResetUndo() {
    if (!resetUndoSnapshot) return;
    resetUndoSnapshot = null;
    clearTimeout(resetUndoHideTimer);
    resetUndoHideTimer = null;
    resetUndoBandStop?.();
    resetUndoBandStop = null;
    if (!resetUndoElement) return;
    resetUndoElement.classList.remove('is-open');
    // 消えるアニメーションのぶん待ってから hidden にする。
    // その間に次のリセットが来ていたら（控えが入り直していたら）触らない
    setTimeout(() => {
        if (!resetUndoSnapshot) resetUndoElement.hidden = true;
    }, 300);
}

/** 控えた対局に戻す */
function applyResetUndo() {
    const snapshot = resetUndoSnapshot;
    if (!snapshot) return;
    hideResetUndo();

    // 🔴 盤を組み直せるか先に確かめる。強さや手番を差し替えてから失敗すると、
    // 対局は新しいまま設定だけ古い、という半端な状態になる
    if (!restoreSavedMoves({ ...snapshot, clock: undefined })) {
        showKifuToast('対局を元に戻せませんでした。');
        return;
    }

    // 🔴 捨てる側の対局のためにAIが計算している手を無効にする（initializeBoard と同じ後片付け）。
    // これが無いと、後手を選んでいる人が戻したとき、捨てたはずの対局向けの手が
    // 戻したあとの盤に載って対局が壊れる。aiRequestId++ は下の scheduleAIMoveIfNeeded より前に置くこと
    aiRequestId++;
    clearAiMoveDelayTimer();
    clearAiWatchdog();
    hideAIThinkingIndicator();
    hidePromoteDialog(); // 成り選択が残っていれば保留手ごと破棄
    clearSelection();

    aiDifficulty = snapshot.difficulty;
    aiPlayerSide = snapshot.side;
    if (snapshot.matchPrefs) localMatchPrefs[gameMode] = normalizedMatchPref(snapshot.matchPrefs);
    saveLocalMatchPrefs();
    restoreLocalClock(snapshot.clock);
    updateAiPlayerSideRadios(aiPlayerSide);
    renderDifficultyUi();
    applyBoardOrientation();
    gameStartTracked = snapshot.startTracked;
    gameStartedFrom = snapshot.startedFrom;
    gameStartedAt = snapshot.startedAt;
    gameEndTracked = !!snapshot.endTracked;
    gameWinCounted = !!snapshot.winCounted;

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();
    saveToLocalStorage();
    scheduleAIMoveIfNeeded();
    track('reset_undo', { mode: gameMode, from: snapshot.from, moves: snapshot.moves.length });
}

/** 進行中の対局を捨てて新しく始める。捨てた対局は「元に戻す」で戻せるようにする */
function restartWithUndo(snapshot, demoTrigger = 'idle') {
    clearLocalStorage();
    initializeBoard(demoTrigger);
    showResetUndo(snapshot);
}

resetUndoApplyButton?.addEventListener('click', applyResetUndo);
resetUndoCloseButton?.addEventListener('click', hideResetUndo);
// バー以外を押したら引っ込む（詰将棋の結果バーと同じ閉じ方）。
// 🔴 capture 段階の click で受けること。pointerdown にするとスクロールでも消える
// （初回デモの止め方と同じ理由）。バーを出すのはボタンの click ハンドラの中で、
// document の capture はその前に通り過ぎているので、出した操作のクリックで即座には消えない
document.addEventListener('click', (e) => {
    if (!resetUndoSnapshot) return;
    if (e.target.closest?.('#reset-undo')) return;
    hideResetUndo();
}, true);
// キーボードでたどり着いた人の操作中に消えないよう、フォーカスが入っている間は待ちを止める
resetUndoElement?.addEventListener('focusin', () => clearTimeout(resetUndoHideTimer));
resetUndoElement?.addEventListener('focusout', () => {
    if (resetUndoSnapshot) startResetUndoHideTimer();
});

// --- 終局後の次の対局は、ページを読み直して始める ---
// 広告を出し直すため。押したときだけ読み直すので、AdSense が禁じる「自動での再読み込み」には当たらない。
// 対局の途中から始め直すときは「元に戻す」を使えるよう、今までどおりその場で並べ直す。
const RELOADED_GAME_FROM_KEY = 'shogiReloadedGameFrom';

/**
 * 読み直しを始めたら true。読み直さないときは false で、呼び出し側がその場で並べ直す。
 * 🔴 強さなどの好みは呼ぶ前に保存しておくこと（読み直した先は localStorage から組み立てる）
 */
function reloadForNextGame() {
    if ((gameMode !== 'ai' && gameMode !== 'pvp') || isViewingSharedKifu) return false;
    // 終局後に ＜ でさかのぼって見ている間は gameOver が false に戻るので、最後の局面でも見る
    // （さかのぼって指し直したときは履歴がそこで切れるので、こちらには掛からない）
    if (!gameOver && !moveHistory[moveHistory.length - 1]?.gameOver) return false;
    // 戦績の保存が済んでいない（失敗して再試行待ちを含む）うちは読み直さない。控えが消える
    if (pendingRecordSaves.size > 0) return false;
    // Service Worker の無い端末（アプリ内ブラウザなど）では、オフラインで読み直すとエラー画面になる
    if (navigator.onLine === false) return false;
    try {
        // 計測の「開始のきっかけ」（rematch など）を読み直した先へ渡す
        sessionStorage.setItem(RELOADED_GAME_FROM_KEY, gameStartFrom);
    } catch (_) { /* きっかけが 'new' として数えられるだけ */ }
    leavingForNextGame = true; // ここから先、ページを離れる途中の保存で終わった対局を書き戻さない
    clearLocalStorage(); // 終わった対局を開き直さない
    // 待つ間も画面は変えない。薄くして押せなくすると、中止や「戻る→進む」で読み直しが止まったとき
    // 薄いまま操作できなくなる（読み込み中の表示はブラウザが出す）
    location.reload();
    return true;
}

/** 読み直す前に控えた「開始のきっかけ」。1回読んだら消す */
function takeReloadedGameFrom() {
    try {
        const from = sessionStorage.getItem(RELOADED_GAME_FROM_KEY);
        sessionStorage.removeItem(RELOADED_GAME_FROM_KEY);
        return from;
    } catch (_) {
        return null;
    }
}

function startNewGame() {
    if (reloadForNextGame()) return;
    const snapshot = captureResetUndo('button');
    hideGameOverDialog();
    restartWithUndo(snapshot, 'new_game');
}

// 次のレベルで新規ゲームを開始
function startNextLevelGame() {
    gameStartFrom = 'next_level';

    // 解放されたレベルがあれば、そのレベルに切り替え
    if (pendingUnlockedLevel && isLevelUnlocked(pendingUnlockedLevel)) {
        aiDifficulty = pendingUnlockedLevel;
        saveToLocalStorage();
    }
    pendingUnlockedLevel = null;
    if (reloadForNextGame()) return;

    hideGameOverDialog();
    clearLocalStorage();
    renderDifficultyUi();
    initializeBoard('new_game');
}

// --- 初期化実行 ---
async function handleResetButtonClick() {
    if (isOnlineMode()) return;
    startNewGame();
}

async function handleNewGameButtonClick() {
    // 結果ダイアログから続けて始めた対局は「連戦」として数える。
    // 押した回数そのものではなく、終局のうち何割が次の対局に進んだかを見たいため
    gameStartFrom = 'rematch';

    // マッチング対戦の「もう一度」= 自動再キュー（online-match.js が処理）
    if (matchmakingBridge.handleNewGame?.()) return;
    if (isOnlineMode()) {
        hideGameOverDialog();
        // Online: 次のゲームへ = 部屋を離れて友達対戦カードに戻る
        // （招待URLコピー/QRの押下時に新しい部屋が作られる）
        await onlineLeaveRoom({ resignIfActive: false });
        return;
    }

    if (pendingUnlockedLevel) {
        startNextLevelGame();
    } else {
        startNewGame();
    }
}

resetButton.addEventListener('click', () => {
    handleResetButtonClick();
});

newGameButton.addEventListener('click', () => {
    handleNewGameButtonClick();
});

// 履歴ボタンのイベントリスナー
const undoButton = document.getElementById('undo-button');
const redoButton = document.getElementById('redo-button');

undoButton.addEventListener('click', () => {
    undoMove();
});

redoButton.addEventListener('click', () => {
    redoMove();
});

// オンライン対戦から離れるときの確認と投了。タブは通常のリンクなので、遷移を止めて
// この処理を終えてから移動する。
// ブラウザバックやタブを閉じた場合はここを通らないが、その場合はサーバー側の
// 切断猶予（60秒）で処理される。
async function confirmLeaveOnlineForNavigation() {
    if (gameMode !== ONLINE_MODE) return true;

    const active = isMatchStarted(onlineState.match) && !onlineState.match?.game_over;
    if (active) {
        if (!window.confirm('対局中です。移動すると投了になります。移動しますか？')) {
            return false;
        }
        await onlineLeaveRoom({ resignIfActive: true });
        return true;
    }

    if (onlineState.roomCode) {
        await onlineLeaveRoom({ resignIfActive: false });
    }
    return true;
}

function isPlainLeftClick(event) {
    // 新しいタブで開く操作などはブラウザ標準の挙動に任せる
    return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) && event.button === 0;
}

// 離脱処理が失敗してもリンクを死なせない。確認でキャンセルされたときだけ遷移を止める。
async function navigateAfterLeavingOnline(href, onCancel) {
    matchmakingBridge.onNavigationChange?.(true);
    let allowed = true;
    try {
        allowed = await confirmLeaveOnlineForNavigation();
    } catch (error) {
        // 退室APIが失敗しても、サーバー側は切断猶予で処理するので遷移は妨げない
        console.error('オンライン対戦の離脱処理に失敗しました:', error);
    }
    if (!allowed) {
        matchmakingBridge.onNavigationChange?.(false);
        onCancel?.();
        return;
    }
    window.location.href = href;
}

// モード切り替えタブ。<a href> なのでJSが動かなくても遷移でき、クローラーも辿れる。
modeTabs.forEach(tab => {
    tab.addEventListener('click', (event) => {
        // 現在のモードのタブはブラウザ標準の再読み込みに任せる（無反応にしない）
        if (!isPlainLeftClick(event) || tab.dataset.mode === gameMode) return;

        event.preventDefault();

        // 押した直後にタブを光らせて、遷移待ちが無反応に見えないようにする
        modeTabs.forEach(t => t.classList.toggle('active', t === tab));

        // 盤面はモードごとに別キーで保存しているので、ここでは消さない
        // （移動先のモードで前回の続きから再開できる）
        navigateAfterLeavingOnline(tab.href, () => {
            modeTabs.forEach(t => t.classList.toggle('active', t.dataset.mode === gameMode));
            updateOnlineUiState();
        });
    });
});

// 記事本文などタブ以外のサイト内リンクからも、対局中の離脱には同じ確認を通す。
document.addEventListener('click', (event) => {
    if (gameMode !== ONLINE_MODE || !isPlainLeftClick(event) || event.defaultPrevented) return;

    // `//host/...` はプロトコル相対＝外部リンクなので対象外
    const link = event.target.closest?.('a[href^="/"]:not([href^="//"])');
    if (!link || link.classList.contains('mode-tab') || link.target === '_blank') return;

    event.preventDefault();
    navigateAfterLeavingOnline(link.href);
});

// ---- 友達対戦: QRライブラリの遅延ロードとモーダル ----

let qrLibPromise = null;
function loadQrLib() {
    if (window.QRCode) return Promise.resolve();
    if (!qrLibPromise) {
        qrLibPromise = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = QR_LIB_SRC;
            s.onload = () => resolve();
            s.onerror = () => {
                qrLibPromise = null; // 次回押下で再試行できるように
                reject(new Error('qr_load_failed'));
            };
            document.head.appendChild(s);
        });
    }
    return qrLibPromise;
}

let friendModalReturnFocus = null;
let openFriendModalElement = null;

function handleFriendModalKeydown(e) {
    if (e.key === 'Escape') {
        closeFriendModals();
        return;
    }
    // Tabフォーカスをモーダル内で循環させる（handleSettingsModalKeydown と同形）
    if (e.key !== 'Tab' || !openFriendModalElement) return;
    const focusables = Array.from(openFriendModalElement.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea'))
        .filter(el => !el.closest('[hidden]'));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

function openFriendModal(modal) {
    if (!modal) return;
    if (openFriendModalElement !== modal) friendModalReturnFocus = document.activeElement;
    openFriendModalElement = modal;
    setModalOpen(modal, true, 'flex');
    document.body.classList.add('modal-open');
    document.addEventListener('keydown', handleFriendModalKeydown);
    const closeBtn = modal.querySelector('.settings-modal-close-btn');
    if (closeBtn) closeBtn.focus();
}

function closeFriendModals() {
    let closedAny = false;
    // AI難易度モーダルも同じ開閉インフラを共用している
    [friendQrModal, friendGuideModal, friendTimeModal, difficultyModal, kifuImportModal, kifuBranchModal, friendInviteModal].forEach((m) => {
        if (m && m.style.display !== 'none' && m.style.display !== '') {
            setModalOpen(m, false, 'flex');
            closedAny = true;
        }
    });
    if (!closedAny) return;
    openFriendModalElement = null;
    document.body.classList.remove('modal-open');
    document.removeEventListener('keydown', handleFriendModalKeydown);
    if (friendModalReturnFocus instanceof HTMLElement) {
        try { friendModalReturnFocus.focus(); } catch (_) { /* ignore */ }
    }
    friendModalReturnFocus = null;
}

async function openFriendQrModal() {
    if (!friendQrModal || !onlineState.roomCode) return;
    try {
        await loadQrLib();
    } catch (_) {
        alert('QRコードの読み込みに失敗しました。通信状況を確認してください。');
        return;
    }
    const url = getInviteUrl(onlineState.roomCode);
    const target = document.getElementById('friend-qr-target');
    if (target) {
        target.innerHTML = '';
        new QRCode(target, {
            text: url,
            width: 200,
            height: 200,
            correctLevel: QRCode.CorrectLevel.M,
        });
    }
    const urlEl = document.getElementById('friend-qr-url');
    if (urlEl) urlEl.textContent = url;
    openFriendModal(friendQrModal);
}

// ---- 友達対戦: 招待ボタン ----

function showCopyInviteSuccess() {
    if (!friendCopyInviteButton) return;
    friendCopyInviteButton.classList.add('copied');
    setTimeout(() => friendCopyInviteButton.classList.remove('copied'), 1500);
}

if (friendCopyInviteButton) {
    friendCopyInviteButton.addEventListener('click', async () => {
        if (friendCopyInviteButton.disabled) return;
        friendCopyInviteButton.disabled = true;
        // 招待を出した数。成立数と並べて「作ったが相手が来なかった」を切り分ける
        track('invite_create', { method: 'copy', time_control: getFriendTcValue() });
        try {
            // 部屋作成（初回のみ）を待ってから招待URLを返すPromise
            const urlPromise = ensureFriendRoom().then((ok) => {
                if (!ok) throw new Error('room_not_ready');
                return getInviteUrl(onlineState.roomCode);
            });

            // Safari対策: ClipboardItemへPromiseを渡すと、部屋作成POSTを
            // またいでもユーザー操作の文脈が保たれる（WebKit公式パターン）
            if (navigator.clipboard && window.ClipboardItem) {
                try {
                    const item = new ClipboardItem({
                        'text/plain': urlPromise.then(
                            (url) => new Blob([url], { type: 'text/plain' }),
                        ),
                    });
                    await navigator.clipboard.write([item]);
                    showCopyInviteSuccess();
                    return;
                } catch (_) {
                    // 部屋作成失敗 or クリップボード拒否 → 下のフォールバックへ
                }
            }

            let url;
            try {
                url = await urlPromise;
            } catch (_) {
                return; // 部屋作成失敗（ensureFriendRoom側でalert済み）
            }
            try {
                await navigator.clipboard.writeText(url);
                showCopyInviteSuccess();
            } catch (_) {
                // 最終フォールバック: QRモーダル（URLテキストは選択コピー可能）
                await openFriendQrModal();
            }
        } finally {
            friendCopyInviteButton.disabled = false;
        }
    });
}

if (friendQrButton) {
    friendQrButton.addEventListener('click', async () => {
        if (friendQrButton.disabled) return;
        friendQrButton.disabled = true;
        track('invite_create', { method: 'qr', time_control: getFriendTcValue() });
        try {
            if (!(await ensureFriendRoom())) return;
            await openFriendQrModal();
        } finally {
            friendQrButton.disabled = false;
        }
    });
}

if (friendInfoButton) {
    friendInfoButton.addEventListener('click', () => {
        openFriendModal(friendGuideModal);
    });
}

document.getElementById('friend-qr-close')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-qr-backdrop')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-guide-close')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-guide-close-btn')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-guide-backdrop')?.addEventListener('click', closeFriendModals);

// 手番・持ち時間の変更を保存し、部屋作成済みならサーバーへ同期
friendSideRadios.forEach((r) => {
    r.addEventListener('change', () => { onFriendSettingsChanged(); });
});

// 持ち時間セレクター: トリガーで選択モーダルを開き、選択で即決定して閉じる
if (friendTimeTrigger) {
    friendTimeTrigger.addEventListener('click', () => {
        renderFriendTcUi();
        openFriendModal(friendTimeModal);
    });
}
friendTimeOptionButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
        const value = btn.dataset.tcValue;
        if (!isValidFriendTcValue(value)) return;
        const changed = value !== getFriendTcValue();
        setFriendTcValue(value);
        closeFriendModals();
        if (changed) onFriendSettingsChanged();
    });
});
document.getElementById('friend-time-close')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-time-backdrop')?.addEventListener('click', closeFriendModals);

if (resignButton) {
    resignButton.addEventListener('click', async () => {
        if (!isOnlineMode()) return;
        if (!onlineState.roomCode) return;
        if (onlineState.match?.game_over) return;
        const ok = window.confirm('投了しますか？');
        if (!ok) return;
        await onlineResign();
    });
}

// 難易度セレクター: トリガーで選択モーダルを開き、選択で即決定して閉じる
if (difficultyTrigger) {
    difficultyTrigger.addEventListener('click', () => {
        renderDifficultyUi();
        openFriendModal(difficultyModal);
        // 選択中のレベルが見える位置に出し、フォーカスも現在値から始める
        const selectedOption = difficultyOptionsContainer?.querySelector('.difficulty-option.is-selected');
        if (selectedOption) {
            selectedOption.scrollIntoView({ block: 'nearest' });
            selectedOption.focus();
        }
    });
}
// オプション行は解放状態に応じて再生成されるため、コンテナへのイベント委譲で束ねる
if (difficultyOptionsContainer) {
    difficultyOptionsContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.difficulty-option');
        if (!btn || btn.disabled) return;
        const value = btn.dataset.difficultyValue;
        if (!isValidDifficulty(value) || !isLevelUnlocked(value)) return;
        const changed = value !== aiDifficulty;
        closeFriendModals();
        // 同じ難易度の再選択では対局をリセットしない
        if (!changed) return;
        // 控えるのは強さを差し替える前。戻すときに元の強さへ帰れるようにする
        const snapshot = captureResetUndo('difficulty');
        aiDifficulty = value;
        renderDifficultyUi();
        saveToLocalStorage();
        if (reloadForNextGame()) return;
        // 設定を見比べている最中なので、急かさず idle の待ち時間で出す
        restartWithUndo(snapshot);
    });
}
document.getElementById('difficulty-close')?.addEventListener('click', closeFriendModals);
document.getElementById('difficulty-backdrop')?.addEventListener('click', closeFriendModals);

aiPlayerSideRadios.forEach(radio => {
    radio.addEventListener('change', () => {
        if (!radio.checked || !matchSettingsDraft) return;
        matchSettingsDraft.side = radio.value;
        renderMatchSettings();
    });
});
matchHandicapSelect?.addEventListener('change', () => {
    if (!matchSettingsDraft) return;
    matchSettingsDraft.handicap = matchHandicapSelect.value;
    renderMatchSettings();
});
matchTimeSelect?.addEventListener('change', () => {
    if (!matchSettingsDraft) return;
    matchSettingsDraft.time = matchTimeSelect.value;
    renderMatchSettings();
});
matchStrategySelect?.addEventListener('change', () => {
    if (!matchSettingsDraft) return;
    matchSettingsDraft.strategy = matchStrategySelect.value;
    renderMatchSettings();
});
matchHandicapByRadios.forEach(r => r.addEventListener('change', () => {
    if (!r.checked || !matchSettingsDraft) return;
    matchSettingsDraft.dropSide = r.value;
    renderMatchSettings();
}));
document.getElementById('friend-invite-close')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-invite-backdrop')?.addEventListener('click', closeFriendModals);
document.getElementById('friend-invite-join')?.addEventListener('click', () => {
    if (!friendInvitePreview) return;
    if (Number.isInteger(friendInvitePreview.revision)) onlineJoinRoom(friendInvitePreview.code, friendInvitePreview.revision);
    else previewFriendInvite(friendInvitePreview.code);
});
friendHandicapSelect?.addEventListener('change', () => {
    renderFriendHandicapUi();
    onFriendSettingsChanged();
});
friendHandicapByRadios.forEach(r => r.addEventListener('change', () => {
    if (r.checked) { renderFriendHandicapUi(); onFriendSettingsChanged(); }
}));

// 「だれかと対戦」で相手が見つからないときのCOM対局。実際に使うのは /online/ の
// online-match.js だが、設定はどのページの設定モーダルからでも変えられるようにここで面倒を見る
// （online-match.js は対局を探し始めるたびに同じキーを読み直す）。
if (botFallbackCheckbox) {
    try {
        botFallbackCheckbox.checked = localStorage.getItem(STORAGE_KEY_BOT_FALLBACK) !== '0';
    } catch (_) { /* ignore */ }
    botFallbackCheckbox.addEventListener('change', () => {
        try {
            localStorage.setItem(STORAGE_KEY_BOT_FALLBACK, botFallbackCheckbox.checked ? '1' : '0');
        } catch (_) { /* ignore */ }
        track('setting_change', { setting: 'bot_fallback', result: botFallbackCheckbox.checked ? 'on' : 'off' });
    });
}

// --- ブロックした相手（だれかと対戦） ---
// ブロックするのは対局画面（online-match.js）、一覧と解除は設定（どのページからでも開ける）なので、保存はここが持つ。
// 1件 = { k: 相手の符号（サーバーが uid から作る16桁。uid そのものは画面に来ない）, n: ブロックした時の表示名, t: その時刻 }。
// 古い順に並べ、50人を超えたら古い順に外す（サーバーも50件までしか見ない）。
// 並ぶたびに符号の一覧を送り、どちらか一方がブロックしていればサーバーが組まない
const BLOCKED_PLAYERS_KEY = 'shogi_blocked_players';
const BLOCKED_PLAYERS_MAX = 50;
const BLOCK_KEY_PATTERN = /^[0-9a-f]{16}$/;

function readBlockedPlayers() {
    try {
        const list = JSON.parse(localStorage.getItem(BLOCKED_PLAYERS_KEY) || '[]');
        return Array.isArray(list) ? list.filter(e => e && BLOCK_KEY_PATTERN.test(e.k)) : [];
    } catch (_) {
        return [];
    }
}

function writeBlockedPlayers(list) {
    list.sort((a, b) => (a.t || 0) - (b.t || 0));
    try { localStorage.setItem(BLOCKED_PLAYERS_KEY, JSON.stringify(list.slice(-BLOCKED_PLAYERS_MAX))); } catch (_) { /* ignore */ }
    // 次に対局を記録するのを待たずに控えへ載せる（その前に Safari が保存データを消しても戻すため）
    requestBackupSync();
}

function isPlayerBlocked(key) {
    return readBlockedPlayers().some(e => e.k === key);
}

function blockPlayer(key, name, at = Date.now()) {
    if (!BLOCK_KEY_PATTERN.test(key)) return;
    writeBlockedPlayers([...readBlockedPlayers().filter(e => e.k !== key), { k: key, n: name || '', t: at }]);
}

function unblockPlayer(key) {
    writeBlockedPlayers(readBlockedPlayers().filter(e => e.k !== key));
}

// 設定の「ブロックした相手」。行を押すと、一覧を設定の上に重ねて出す（部品は初めて開くときに作る）。
// 解除しても行は消さず、その場で「元に戻す」を出す。相手が目の前にいないので、押し間違えると二度とブロックできないため
const blockedPlayersButton = document.getElementById('blocked-players-open');
let blockedListReturnFocus = null;

function renderBlockedPlayersCount() {
    const count = document.getElementById('blocked-players-count');
    const n = readBlockedPlayers().length;
    if (count) count.textContent = n ? `${n}人` : 'なし';
}

function buildBlockedList() {
    const modal = document.createElement('div');
    modal.id = 'blocked-modal';
    modal.hidden = true;
    modal.innerHTML =
        '<div class="settings-modal-backdrop" data-blocked-close></div>' +
        '<div class="settings-modal-card blocked-card" role="dialog" aria-modal="true" aria-labelledby="blocked-title">' +
        '<div class="settings-modal-header"><h3 class="settings-title" id="blocked-title">ブロックした相手</h3>' +
        '<button type="button" class="settings-modal-close-btn" data-blocked-close aria-label="閉じる">✕</button></div>' +
        '<ul class="blocked-list" id="blocked-list"></ul>' +
        '</div>';
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => {
        if (!(e.target instanceof Element)) return;
        if (e.target.closest('[data-blocked-close]')) {
            closeBlockedList();
            return;
        }
        const row = e.target.closest('.blocked-toggle')?.closest('li');
        if (row) toggleBlockedRow(row);
    });
    return modal;
}

function formatBlockedDate(at) {
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) return '';
    const day = `${date.getMonth() + 1}月${date.getDate()}日`;
    return date.getFullYear() === new Date().getFullYear() ? day : `${date.getFullYear()}年${day}`;
}

function renderBlockedList() {
    const list = document.getElementById('blocked-list');
    list.textContent = '';
    const players = readBlockedPlayers().reverse(); // 新しい順
    if (!players.length) {
        const empty = document.createElement('li');
        empty.className = 'blocked-empty';
        empty.textContent = 'ブロックした相手はいません。';
        list.appendChild(empty);
        return;
    }
    for (const player of players) {
        const row = document.createElement('li');
        row.dataset.key = player.k;
        row.dataset.name = player.n || '';
        row.dataset.at = String(player.t || 0);
        // 日付は名前の下。狭い画面でも名前（最長10文字）を切らずに見せるため
        const text = document.createElement('span');
        text.className = 'blocked-text';
        const name = document.createElement('span');
        name.className = 'blocked-name';
        name.textContent = player.n || ANON_OPPONENT_LABEL;
        const date = document.createElement('span');
        date.className = 'blocked-date';
        date.textContent = formatBlockedDate(player.t);
        text.append(name, date);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'blocked-toggle';
        row.append(text, button);
        renderBlockedRow(row, false);
        list.appendChild(row);
    }
}

function renderBlockedRow(row, released) {
    const button = row.querySelector('.blocked-toggle');
    const name = row.querySelector('.blocked-name').textContent;
    row.classList.toggle('is-released', released);
    button.textContent = released ? '元に戻す' : '解除';
    button.setAttribute('aria-label', released ? `${name}のブロックを元に戻す` : `${name}のブロックを解除`);
}

function toggleBlockedRow(row) {
    const released = !row.classList.contains('is-released');
    if (released) {
        unblockPlayer(row.dataset.key);
    } else {
        blockPlayer(row.dataset.key, row.dataset.name, Number(row.dataset.at) || Date.now());
    }
    renderBlockedRow(row, released);
    renderBlockedPlayersCount();
    // 対局中の相手を解除・ブロックし直したら、名前欄（「ブロック中」と「︙」）を描き直す
    if (isOnlineMode()) updatePlayerBars();
}

function isBlockedListOpen() {
    const modal = document.getElementById('blocked-modal');
    return Boolean(modal && !modal.hidden);
}

function openBlockedList() {
    const modal = document.getElementById('blocked-modal') || buildBlockedList();
    renderBlockedList();
    blockedListReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setModalOpen(modal, true);
    document.addEventListener('keydown', handleBlockedListKeydown);
    modal.querySelector('.settings-modal-close-btn').focus();
}

function closeBlockedList() {
    const modal = document.getElementById('blocked-modal');
    if (!modal || modal.hidden) return;
    // 解除の数は閉じた時点で数える（押し間違えてすぐ「元に戻す」を押した分は数えない）
    modal.querySelectorAll('li.is-released').forEach(() => track('player_unblock', {}));
    setModalOpen(modal, false);
    document.removeEventListener('keydown', handleBlockedListKeydown);
    blockedListReturnFocus?.focus();
    blockedListReturnFocus = null;
}

// 設定の上に重ねているので、Escape と Tab はこちらだけが受ける（handleSettingsModalKeydown は開いている間は何もしない）
function handleBlockedListKeydown(e) {
    if (e.key === 'Escape') {
        closeBlockedList();
        return;
    }
    if (e.key !== 'Tab') return;
    const focusables = document.getElementById('blocked-modal').querySelectorAll('button');
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

blockedPlayersButton?.addEventListener('click', openBlockedList);

// 段級位・実力値を表示する設定（チェックを外すと非表示）。ロビーのカードの×からも同じ setRankHidden を呼ぶ。
// 🔴 <html class="rank-hidden"> が付くのは /online/ だけなので、チェックの初期値は
//    クラスではなく localStorage（isRankHidden）から取る。設定はどのページからでも開ける
if (showRankCheckbox) {
    showRankCheckbox.checked = !isRankHidden();
    showRankCheckbox.addEventListener('change', () => {
        const hidden = !showRankCheckbox.checked;
        setRankHidden(hidden);
        track('rank_visibility', { hidden: hidden ? 1 : 0, from: 'settings' });
    });
}

// 手筋・囲いの演出の強さ。対局の進行には関わらないのでサーバーには送らない
wazaFxSelect?.addEventListener('change', (e) => {
    applyWazaFxPreference(e.target.value);
    saveToLocalStorage();
    if (wazaFxLevel === 'none') clearWazaEffect();
});

// 「動かせない理由を表示する」の切り替え
moveHintCheckbox?.addEventListener('change', (e) => {
    moveHintEnabled = e.target.checked;
    saveToLocalStorage();
    clearMoveHint(); // OFFにした瞬間に盤の赤い枠と線を消す
    renderBoard();
    track('setting_change', { setting: 'move_hint', result: moveHintEnabled ? 'on' : 'off' });
});

// 駒の表示モード変更のイベントリスナー（「駒の動かし方を表示」にチェックで画像モード）
pieceImageCheckbox?.addEventListener('change', () => {
    pieceDisplayMode = pieceImageCheckbox.checked ? 'image' : 'text';

    // 画像モードに切り替える場合のみ画像をプリロード
    if (pieceDisplayMode === 'image') {
        preloadPieceImages();
    }

    // 表示モードをlocalStorageに保存
    saveToLocalStorage();

    // 盤面を再描画
    renderBoard();
    renderCapturedPieces();
    track('setting_change', { setting: 'piece_display', result: pieceDisplayMode });
});

// 設定モーダルの開閉
let settingsModalReturnFocusElement = null;

function handleSettingsModalKeydown(e) {
    if (isBlockedListOpen()) return; // 上に重ねた「ブロックした相手」の一覧が受ける
    if (e.key === 'Escape') {
        closeSettingsModal();
        return;
    }
    if (e.key !== 'Tab') return;
    const focusables = settingsModal.querySelectorAll('button, input, select');
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

function openSettingsModal() {
    // 開くたびに、いま盤にある対局の条件から選び直せるようにする
    prepareMatchSettings();
    settingsModalReturnFocusElement = settingsModal.contains(document.activeElement)
        ? settingsIconButton
        : document.activeElement;
    renderBlockedPlayersCount();
    setModalOpen(settingsModal, true, 'flex');
    document.body.classList.add('modal-open');
    document.addEventListener('keydown', handleSettingsModalKeydown);
    settingsModalCloseButton.focus();
}

function closeSettingsModal() {
    closeBlockedList();
    const hadMatchSettings = matchSettingsDraft !== null;
    setModalOpen(settingsModal, false, 'flex');
    document.body.classList.remove('modal-open');
    document.removeEventListener('keydown', handleSettingsModalKeydown);
    const returnFocus = settingsModalReturnFocusElement instanceof HTMLElement
        ? settingsModalReturnFocusElement
        : settingsIconButton;
    settingsModalReturnFocusElement = null;
    returnFocus.focus();
    // 対局の条件を変えていれば、閉じたこの時点でその条件で始め直す
    if (commitMatchSettings() || !hadMatchSettings) return;
    resumeLocalClock();
    updateClockUi();
}

settingsIconButton.addEventListener('click', openSettingsModal);
settingsModalCloseButton.addEventListener('click', closeSettingsModal);
settingsModalBackdrop.addEventListener('click', closeSettingsModal);

// ハンバーガーメニューの開閉
function openMenuPanel() {
    menuPanel.hidden = false;
    menuIconButton.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', handleMenuKeydown);
    document.addEventListener('pointerdown', handleMenuOutsidePointer);
    // role="menu" の作法に合わせて先頭項目へフォーカスを移す
    const firstItem = menuPanel.querySelector('.menu-panel-item');
    if (firstItem) firstItem.focus();
}

function closeMenuPanel({ restoreFocus = true } = {}) {
    menuPanel.hidden = true;
    menuIconButton.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', handleMenuKeydown);
    document.removeEventListener('pointerdown', handleMenuOutsidePointer);
    if (restoreFocus) menuIconButton.focus();
}

function handleMenuKeydown(e) {
    if (e.key === 'Escape') {
        closeMenuPanel();
        return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = Array.from(menuPanel.querySelectorAll('.menu-panel-item'));
        if (items.length === 0) return;
        e.preventDefault();
        const index = items.indexOf(document.activeElement);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        items[(index + delta + items.length) % items.length].focus();
    }
}

function handleMenuOutsidePointer(e) {
    if (!menuPanel.contains(e.target) && !menuIconButton.contains(e.target)) {
        closeMenuPanel({ restoreFocus: false });
    }
}

menuIconButton.addEventListener('click', () => {
    if (menuPanel.hidden) {
        openMenuPanel();
    } else {
        closeMenuPanel();
    }
});

menuFeedbackItem.addEventListener('click', () => {
    closeMenuPanel({ restoreFocus: false });
    openFeedbackModal();
});

// 公式Xの「New」。押したら消え、2026年末で全員から消える（過ぎたら印ごと消してよい）。
// 戦績・技図鑑のページのメニューも同じ保存値を見る
const menuXNew = document.getElementById('menu-x-new');
let menuXSeen = false;
try { menuXSeen = localStorage.getItem('shogi_x_follow_seen') === '1'; } catch (_) { /* ignore */ }
if (menuXSeen || Date.now() >= Date.parse('2027-01-01T00:00:00+09:00')) menuXNew.hidden = true;
document.getElementById('menu-x').addEventListener('click', () => {
    menuXNew.hidden = true;
    try { localStorage.setItem('shogi_x_follow_seen', '1'); } catch (_) { /* ignore */ }
});

// 公式Discordの「New」。X と同じく押したら消え、2026年末で全員から消える。戦績・技図鑑のページのメニューも同じ保存値を見る
const menuDiscordNew = document.getElementById('menu-discord-new');
let menuDiscordSeen = false;
try { menuDiscordSeen = localStorage.getItem('shogi_discord_seen') === '1'; } catch (_) { /* ignore */ }
if (menuDiscordSeen || Date.now() >= Date.parse('2027-01-01T00:00:00+09:00')) menuDiscordNew.hidden = true;
document.getElementById('menu-discord').addEventListener('click', () => {
    menuDiscordNew.hidden = true;
    try { localStorage.setItem('shogi_discord_seen', '1'); } catch (_) { /* ignore */ }
});

// 「他のゲーム」は別タブで開くので、元のタブに開きっぱなしのメニューが残らないよう閉じる
menuPanel.addEventListener('click', (e) => {
    if (e.target.closest('a.menu-panel-item')) closeMenuPanel({ restoreFocus: false });
});

// フィードバックモーダルの開閉
function feedbackModalFocusables() {
    // ハニーポット（type=text）や非表示ビュー内の要素はフォーカス対象から除く。
    // チェックボックスはモード選択チップ（friend-chip流用）のもの。
    return Array.from(
        feedbackModal.querySelectorAll('button, textarea, input[type="checkbox"]')
    ).filter((el) => el.offsetParent !== null && !el.disabled);
}

function handleFeedbackModalKeydown(e) {
    if (e.key === 'Escape') {
        closeFeedbackModal();
        return;
    }
    if (e.key !== 'Tab') return;
    const focusables = feedbackModalFocusables();
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

function openFeedbackModal() {
    // 前回の送信結果が残らないようフォーム表示に戻す
    feedbackForm.hidden = false;
    feedbackThanks.hidden = true;
    hideFeedbackError();
    setModalOpen(feedbackModal, true, 'flex');
    document.body.classList.add('modal-open');
    document.addEventListener('keydown', handleFeedbackModalKeydown);
    feedbackTextarea.focus();
}

function closeFeedbackModal() {
    setModalOpen(feedbackModal, false, 'flex');
    document.body.classList.remove('modal-open');
    document.removeEventListener('keydown', handleFeedbackModalKeydown);
    menuIconButton.focus();
}

function showFeedbackError(message) {
    feedbackErrorElement.textContent = message;
    feedbackErrorElement.hidden = false;
}

function hideFeedbackError() {
    feedbackErrorElement.textContent = '';
    feedbackErrorElement.hidden = true;
}

feedbackTextarea.addEventListener('input', () => {
    feedbackCharCount.textContent = `${feedbackTextarea.value.length} / 2000`;
});

// 原因調査用の診断情報。ユーザー入力なしで分かるものだけを集める（個人情報は含めない）。
// 失敗してもフィードバック送信自体は止めない。
// 診断情報の上限。meta はサーバ側で 4000 文字に切り詰められるので、その手前に収める。
// 収まらないときに削るのは棋譜だけ（いちばん長くなる項目で、末尾さえあれば大半は追える）。
const FEEDBACK_MAX_SELECT_MOVES = 40;
const FEEDBACK_META_BUDGET = 3800;

/**
 * 棋譜（USI）を診断情報に載せる。全体が FEEDBACK_META_BUDGET に収まる範囲で、
 * 直近の手をできるだけ多く残す（原因に近いのは直近の手なので、削るのは古いほう）。
 * 🔴 1手でも削ったときは movesTotal に本当の手数を入れること。
 *    これが無いと「短い対局」なのか「切られた棋譜」なのか後から見分けられない。
 */
function attachFeedbackMoves(context, usiMoves) {
    const total = usiMoves.length;
    if (total === 0) return;

    // 棋譜以外がどれだけ使っているかを1回だけ測る。「切った印」を付けた状態で測っておき、
    // 全部載ったときだけ後から外す（外すと短くなるだけなので予算を割らない）
    context.moves = '';
    context.movesTotal = total;
    const room = FEEDBACK_META_BUDGET - JSON.stringify(context).length;

    const full = usiMoves.join(' ');
    if (full.length <= room) {
        context.moves = full;
        delete context.movesTotal; // 1手も削っていないので印は付けない
        return;
    }

    let kept = 0;
    let length = 0;
    for (let i = total - 1; i >= 0; i--) {
        const next = length + usiMoves[i].length + (kept > 0 ? 1 : 0); // 区切りの空白ぶん
        if (next > room) break;
        length = next;
        kept++;
    }
    // kept が 0 でも movesTotal は残す（「載せられなかった」ことが分かるように）
    context.moves = usiMoves.slice(total - kept).join(' ');
}

function collectFeedbackContext() {
    try {
        const scriptEl = document.querySelector('script[src*="shogi"]');
        const context = {
            mode: gameMode,
            build: scriptEl ? (scriptEl.getAttribute('src') || '').split('/').pop() : null,
            viewport: `${window.innerWidth}x${window.innerHeight}`,
            dpr: window.devicePixelRatio || 1,
            standalone: window.matchMedia('(display-mode: standalone)').matches
                || window.navigator.standalone === true,
            netOnline: navigator.onLine,
            lang: navigator.language,
            sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
            reporter: getFeedbackReporterId(),
            game: {
                moveCount,
                currentPlayer,
                gameOver,
            },
            // 報告時の局面。これがあれば「本当に行ける手だったのか」を後から再現できる
            position: boardToSfen(),
            errors: recentErrors.map((err) => ({
                source: err.source,
                message: err.message,
                secondsAgo: Math.round((Date.now() - err.at) / 1000),
            })),
        };
        // 直前に選んでいた駒と、そのとき盤に出していた移動先
        if (lastSelection) {
            context.select = {
                from: lastSelection.from,
                piece: lastSelection.piece,
                moves: lastSelection.moves.slice(0, FEEDBACK_MAX_SELECT_MOVES),
                moveCount: lastSelection.moves.length,
                secondsAgo: Math.round((Date.now() - lastSelection.at) / 1000),
            };
        }
        if (gameMode === 'ai') {
            context.ai = {
                difficulty: aiDifficulty,
                playerSide: aiPlayerSide,
                yaneuraouReady,
                yaneuraouAlive: !!yaneuraouWorker,
                thinking: !!(aiThinkingIndicator
                    && aiThinkingIndicator.classList.contains('visible')),
            };
        }
        if (isOnlineMode()) {
            context.onlineMatch = {
                inRoom: !!onlineState.roomCode,
                side: onlineState.side,
                wsReady: onlineState.wsReady,
                wsState: onlineState.ws ? onlineState.ws.readyState : null,
                polling: !!onlineState.pollTimer,
                wsFailures: onlineState.wsFailures,
            };
        }
        // 通信対戦で最後につまずいたこと（1日以内）。別のページに移ってから送られても分かるよう端末から読む
        const onlineIssue = readOnlineIssue();
        if (onlineIssue) context.onlineIssue = onlineIssue;
        // 棋譜は最後に載せる。残りがどれだけ場所を使ったかを測ってから量を決めるため
        attachFeedbackMoves(context, getActiveUsiMoves());
        return context;
    } catch (_) {
        return { mode: gameMode, collectFailed: true };
    }
}

function selectedFeedbackModes() {
    return Array.from(
        feedbackForm.querySelectorAll('input[name="feedback-mode"]:checked')
    ).map((el) => el.value);
}

feedbackForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = feedbackTextarea.value.trim();
    if (!message) {
        showFeedbackError('内容を入力してください。');
        feedbackTextarea.focus();
        return;
    }
    hideFeedbackError();
    feedbackSubmitButton.disabled = true;
    feedbackSubmitButton.textContent = '送信中…';
    try {
        const json = await onlineApi('/feedback', {
            method: 'POST',
            body: {
                message,
                website: feedbackHoneypot.value,
                modes: selectedFeedbackModes(),
                context: collectFeedbackContext(),
            },
        });
        if (json && json.ok) {
            feedbackForm.hidden = true;
            feedbackThanks.hidden = false;
            feedbackThanksCloseButton.focus();
            feedbackForm.reset();
            feedbackCharCount.textContent = '0 / 2000';
        } else if (json && json.error && json.error.code === 'rate_limited') {
            showFeedbackError('送信回数が多すぎます。しばらくしてからお試しください。');
        } else {
            showFeedbackError('送信に失敗しました。時間をおいて再度お試しください。');
        }
    } catch (_) {
        showFeedbackError('通信エラーが発生しました。接続をご確認ください。');
    } finally {
        feedbackSubmitButton.disabled = false;
        feedbackSubmitButton.textContent = '送信する';
    }
});

feedbackModalCloseButton.addEventListener('click', closeFeedbackModal);
feedbackModalBackdrop.addEventListener('click', closeFeedbackModal);
feedbackThanksCloseButton.addEventListener('click', closeFeedbackModal);

const RESULT_TONE_CLASSES = ['tone-victory', 'tone-defeat', 'tone-draw'];

function createEmptyResultDialogState() {
    return {
        winner: null,
        title: '',
        reason: '',
        tone: 'tone-draw',
        moveCount: 0,
    };
}

function setGameOverTone(tone) {
    if (!gameOverContent) return;
    gameOverContent.classList.remove(...RESULT_TONE_CLASSES);
    gameOverContent.classList.add(RESULT_TONE_CLASSES.includes(tone) ? tone : 'tone-draw');
}

function resetCopyLinkFeedback() {
    if (resultCopyFeedbackTimerId !== null) {
        clearTimeout(resultCopyFeedbackTimerId);
        resultCopyFeedbackTimerId = null;
    }
    copyLinkButton.classList.remove('copied');
}

function resetResultBoardPreview() {
    if (gameResultBoardPanel) {
        gameResultBoardPanel.hidden = true;
    }
    if (gameResultBoardMount) {
        gameResultBoardMount.replaceChildren();
    }
}

function getResultPerspectiveWinnerLabel() {
    if (isOnlineMode()) {
        if (onlineState.side === SENTE) return '先手';
        if (onlineState.side === GOTE) return '後手';
        return null;
    }
    if (gameMode === 'ai') {
        return aiPlayerSide === SENTE ? '先手' : '後手';
    }
    return null;
}

function getGameResultTone(winner) {
    if (winner === '引き分け') {
        return 'tone-draw';
    }
    if (gameMode === 'pvp') {
        return 'tone-victory';
    }

    const playerWinnerLabel = getResultPerspectiveWinnerLabel();
    if (!playerWinnerLabel) {
        return 'tone-victory';
    }

    return winner === playerWinnerLabel ? 'tone-victory' : 'tone-defeat';
}

function handleResultBoardPreviewKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') {
        return;
    }

    event.preventDefault();
    hideGameOverDialog();
}

function renderResultBoardPreview() {
    if (!gameResultBoardPanel || !gameResultBoardMount || !boardElement) {
        resetResultBoardPreview();
        return;
    }

    const previewBoard = boardElement.cloneNode(true);
    previewBoard.removeAttribute('id');
    previewBoard.classList.remove('online-waiting');
    previewBoard.classList.add('result-board-preview');
    previewBoard.classList.toggle('is-flipped', getBoardPerspectiveSide() === GOTE);
    previewBoard.setAttribute('role', 'button');
    previewBoard.tabIndex = 0;
    previewBoard.setAttribute('aria-label', '終局盤面。クリックで閉じる');

    previewBoard.querySelectorAll('.square').forEach(square => {
        square.classList.remove('movable-piece', 'highlight', 'selected', 'valid-move');
        square.removeAttribute('data-x');
        square.removeAttribute('data-y');
    });

    previewBoard.addEventListener('click', hideGameOverDialog);
    previewBoard.addEventListener('keydown', handleResultBoardPreviewKeydown);

    gameResultBoardMount.replaceChildren(previewBoard);
    gameResultBoardPanel.hidden = false;
}

// 勝者の呼び方。自分がいる対局（オンライン・AI対戦）は先後ではなく
// 「あなた」「yuki さん」「AI」で伝える。将棋盤モード・詰将棋は先手/後手（駒落ちは下手/上手）のまま
// （1台を2人で使うので「あなた」が決まらない）
function getResultWinnerLabel(winner) {
    if (winner === '引き分け') return winner;
    if (gameMode === 'ai') {
        // aiPlayerSide は「プレイヤーが担当する手番」
        return winner === (aiPlayerSide === SENTE ? '先手' : '後手') ? 'あなた' : 'AI';
    }
    if (!isOnlineMode()) return winnerSideName(winner);
    const match = onlineState.match;
    if (!isMatchStarted(match) || !onlineState.side) return winnerSideName(winner);
    const winnerSide = winner === '先手' ? SENTE : GOTE;
    return winnerSide === onlineState.side
        ? 'あなた'
        : getOpponentSubject(match, onlineState.side);
}

/** 終局の見出し。名前と「さんの勝利！」を別の塊にして、その境目だけで折り返させる */
function renderResultTitle(state) {
    gameResultTitle.textContent = '';
    if (!state.titleTail) {
        gameResultTitle.textContent = state.titleLead; // 引き分け（名前が入らないので分けない）
        return;
    }
    const lead = document.createElement('span');
    lead.textContent = state.titleLead;
    const tail = document.createElement('span');
    tail.textContent = state.titleTail;
    gameResultTitle.append(lead, tail);
}

function createResultDialogState(winner, reason) {
    const winnerLabel = getResultWinnerLabel(winner);
    // 見出しは名前を含むので、スマホでは必ず2行になる。どこで折り返すかを決めておかないと
    // 「もっちもちのプリンさ／んの勝利！」のように敬称の途中で切れる。
    // 「さん」から後ろは1かたまりにして、名前との境目だけで折り返させる（renderResultTitle）
    const honorific = /^(.*?)(\s?さん)$/.exec(winnerLabel);
    return {
        winner,
        winnerLabel,
        titleLead: winner === '引き分け' ? '引き分け' : (honorific ? honorific[1] : winnerLabel),
        titleTail: winner === '引き分け' ? '' : `${honorific ? honorific[2] : ''}の勝利！`,
        reason,
        tone: getGameResultTone(winner),
        moveCount: Number.isFinite(moveCount) ? moveCount : 0,
    };
}

/** 対局後の共有URL（/?k=…&m=…）。作れないときは null（呼び側がこのページのURLに落とす） */
function buildResultShareUrl() {
    if (!kifuCoreAvailable()) return null;
    const moves = kifuAllMoves();
    if (!moves.length) return null; // 0手で終わった対局はURLに載せる中身がない
    let encoded = null;
    try {
        encoded = KifuCore.encodeKifuParam(moves, gameInitialPosition());
    } catch (error) {
        console.error('棋譜URLを作れませんでした:', error);
        return null;
    }
    if (encoded === null) return null;
    return buildKifuUrl(encoded, moves.length);
}

/**
 * 共有する文面。1行目に「◯手・◯◯で◯の勝ち」までまとめる（Xで読まれやすい長さにする）。
 * @param kifuUrl  棋譜URL。あるときだけ「▼ 棋譜はこちら」を付ける
 * @param embedUrl 本文にURLまで入れる（X）。false なら見出しだけ出し、URLは共有先が付ける（LINE）
 * @param hashtag  #将棋Web を付けるか（LINEは1対1のトークなので付けない）
 */
function buildResultShareText({ kifuUrl = null, embedUrl = false, hashtag = true } = {}) {
    const state = currentResultDialogState;
    // 共有文は第三者が読むので、勝敗は名前ではなく先後（駒落ちは下手/上手）のままにする
    const outcome = !state.winner ? '終局'
        : state.winner === '引き分け' ? '引き分け'
            : `${winnerSideName(state.winner)}の勝ち`;
    // reason が '終局'（理由不明のとき既定値）なら「終局で〜」と書かずに省く
    const reason = state.reason && state.reason !== '終局' ? `${state.reason}で` : '';
    const lines = [`将棋Webで対局しました！（${state.moveCount}手・${reason}${outcome}）`];
    if (kifuUrl) {
        lines.push('', '▼ 棋譜はこちら');
        if (embedUrl) lines.push(kifuUrl);
    }
    if (hashtag) lines.push('', '#将棋Web');
    return lines.join('\n');
}

// 🔴 window.open は noopener を付けると「新しいタブが開けても null」を返す仕様なので、
// 戻り値で開けたかどうかは判定できない（判定に使うと新タブ＋同じタブの二重遷移になる）。
// a要素のクリックなら判定が要らず、タブを増やせない環境では同じタブで開いてくれる。
function openShareWindow(url) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
}

// 終局理由の表示文 → 記録用のコード。表示文は showGameOverDialog の呼び出し側と
// mapResultReason が作るので、増やしたらここにも足すこと（漏れは 'other' に落ちる）
const GAME_END_REASON_CODES = {
    '詰み': 'checkmate',
    '投了': 'resign',
    '時間切れ': 'timeout',
    '切断': 'disconnect',
    '千日手': 'sennichite',
    '連続王手の千日手': 'perpetual_check',
    '終局': 'other',
};

/** 自分から見た勝敗。自分がいない対局（将棋盤モード）では null を返す */
function selfResultFrom(winner, mySide) {
    if (!mySide) return null;
    if (winner === '引き分け') return 'draw';
    return winner === (mySide === SENTE ? '先手' : '後手') ? 'win' : 'lose';
}

function trackGameEnd(winner, reason) {
    const params = {
        mode: gameMode,
        reason: GAME_END_REASON_CODES[reason] || 'other',
        moves: moveCount,
        start_from: gameStartedFrom,
    };
    if (gameStartedAt) {
        params.duration_sec = Math.round((Date.now() - gameStartedAt) / 1000);
    }
    if (gameMode === 'ai') {
        params.difficulty = aiDifficulty;
        params.opponent = 'ai';
        params.side = aiPlayerSide;
        params.result = selfResultFrom(winner, aiPlayerSide);
    } else if (isOnlineMode()) {
        const kind = matchmakingBridge.matchKind?.() || 'invite';
        params.match_type = kind;
        params.opponent = kind === 'bot' ? 'com' : 'human';
        params.time_control = onlineTimeControlValue(onlineState.match);
        params.side = onlineState.side || undefined;
        params.result = selfResultFrom(winner, onlineState.side);
    } else {
        // 将棋盤モードは1台を2人で使うので「自分」がいない。result は付けない
        params.opponent = 'self';
    }
    track('game_end', params);
}

// --- 結果ダイアログの中身（見出しの下） -----------------------------------
// モードごとに出すものが違う。**この4通りしかない**ので、増やすときはここだけ触る。
//   だれかと対戦（実力値あり） … 「投了 ・ 42手」＋ 段位カード
//   AI対戦・友達対戦           … 「42手で決着」＋ 成績ストリップ
//   将棋盤・実力値が付かない対局 … 「投了 ・ 42手」だけ

/** 見出しの下の1行。parts を中黒でつないで出す */
function renderResultSub(parts) {
    if (!gameResultSub) return;
    gameResultSub.textContent = '';
    parts.filter(Boolean).forEach((text, index) => {
        if (index > 0) {
            const sep = document.createElement('span');
            sep.className = 'sep';
            sep.setAttribute('aria-hidden', 'true');
            gameResultSub.appendChild(sep);
        }
        const span = document.createElement('span');
        span.textContent = text;
        gameResultSub.appendChild(span);
    });
}

/**
 * 成績ストリップ。cells = [{ label, value, unit, kind }] で、kind は
 * 'reason'（決まり方。長いと折り返す）か 'text'（レベル名・相手の名前。長いと省略）。
 * 省略すると数字あつかい。cells が空なら枠ごと隠す。
 */
function renderResultStrip(cells) {
    if (!gameResultStrip) return;
    gameResultStrip.textContent = '';
    gameResultStrip.hidden = cells.length === 0;
    if (!cells.length) return;
    gameResultStrip.style.setProperty('--result-strip-cols', String(cells.length));
    cells.forEach((cell) => {
        const wrap = document.createElement('div');
        wrap.className = 'result-strip-cell';

        const label = document.createElement('span');
        label.className = 'result-strip-label';
        label.textContent = cell.label;

        const value = document.createElement('span');
        value.className = 'result-strip-value';
        const main = document.createElement('span');
        if (cell.kind) main.className = cell.kind;
        main.textContent = cell.value;
        value.appendChild(main);
        if (cell.unit) {
            const unit = document.createElement('span');
            unit.className = 'unit';
            unit.textContent = cell.unit;
            value.appendChild(unit);
        }

        wrap.append(label, value);
        gameResultStrip.appendChild(wrap);
    });
}

/** AI対戦の勝った回数。ロビーの解放条件と同じ値を読む（保存は showGameOverDialog 側） */
function readAiWinCount() {
    try {
        return parseInt(localStorage.getItem('shogi_ai_win_count') || '0', 10) || 0;
    } catch (_) {
        return 0;
    }
}

/** ストリップに出す「相手」。友達対戦は名前、名前未入力なら匿名プレイヤー */
function resultOpponentName() {
    return getOpponentDisplayName(onlineState.match, onlineState.side) || ANON_OPPONENT_LABEL;
}

/**
 * 見出しの下をまとめて描き直す。ratingInfo は段位カードに出す値
 * （だれかと対戦で実力値が動いたときだけ。無ければ null）。
 * COM戦はサーバーの返事を待つので、あとから renderResultRating が呼び直す。
 */
function renderResultBody(ratingInfo) {
    const state = currentResultDialogState;
    const moves = `${state.moveCount}手`;

    // この対局で出した技。どの分岐でも同じ位置に出すので、枝分かれの前に組む
    renderResultWaza();

    // 実力値が動いた「だれかと対戦」だけが段位カード。それ以外はカードを出さない
    if (ratingInfo) {
        renderResultSub([state.reason, moves]);
        renderResultStrip([]);
        renderResultRankCard(ratingInfo);
        return;
    }
    renderResultRankCard(null);

    if (gameMode === 'ai') {
        // 通算勝利は0のとき出さない（初対局で負けた人に「0」を見せない）
        const wins = readAiWinCount();
        renderResultSub([`${moves}で決着`]);
        renderResultStrip([
            { label: '決まり方', value: state.reason, kind: 'reason' },
            { label: 'レベル', value: getDifficultyLabel(aiDifficulty), kind: 'text' },
            ...(wins > 0 ? [{ label: '通算勝利', value: String(wins), unit: '勝' }] : []),
        ]);
        return;
    }

    // 友達対戦。だれかと対戦でも実力値が付かない対局（チュートリアル・上限など）は
    // ここではなく下の「理由と手数だけ」に落ちる
    if (isOnlineMode() && isFriendMatch()) {
        renderResultSub([`${moves}で決着`]);
        renderResultStrip([
            { label: '決まり方', value: state.reason, kind: 'reason' },
            { label: '相手', value: resultOpponentName(), kind: 'name' },
        ]);
        return;
    }

    // 将棋盤モードと、実力値が付かなかった「だれかと対戦」
    renderResultSub([state.reason, moves]);
    renderResultStrip([]);
}

/** 友達対戦（招待）か。だれかと対戦・COM戦は match_type が 'matchmaking' */
function isFriendMatch() {
    const match = onlineState.match;
    return Boolean(match) && match.match_type !== 'matchmaking';
}

/**
 * 段位カード。だれかと対戦で実力値が動いたときだけ出す。
 * info = { rating, delta, rank, promotedTo } / 出さないときは null。
 * 次の段級位までのゲージは対局データに入っていないので、ここでは埋めない
 * （/status の返事が届いたら applyResultRankProgress が入れる）。
 * 昇格した対局だけは下の startPromotionSequence が動き、
 * 「昇格前のカード → ゲージが伸びきる → 駒が裏返る」を見せてからこの形に着地する。
 */
function renderResultRankCard(info) {
    if (!gameResultRank) return;
    gameResultRank.classList.remove('is-pending');
    // 非表示設定。カードだけでなく昇級・昇段のカットインもここで止まる
    if (isRankHidden()) info = null;
    // 前局の演出が残っていると数字が書き換わり続けるので、必ず止めてから描く
    stopPromotionSequence();
    resetPromotionDecorations();

    if (!info || typeof info.delta !== 'number' || typeof info.rating !== 'number') {
        closeRatingHelp();
        gameResultRank.hidden = true;
        return;
    }
    gameResultRank.hidden = false;

    syncResultSplitLayout(); // カードのぶん中身が伸びるので、下端のぼかしを合わせ直す
    const promoted = typeof info.promotedTo === 'string' && info.promotedTo ? info.promotedTo : null;
    // 昇級・昇段の演出に場所を譲る。COM戦はここがサーバーの返事のあとに来るので、出ている桜を薄くして消す
    if (promoted) stopSakura(true);
    gameResultRankDelta.textContent = info.delta === 0
        ? '±0'
        : (info.delta > 0 ? '+' : '') + info.delta;
    gameResultRankDelta.className =
        'result-rank-delta ' + (info.delta === 0 ? '' : info.delta > 0 ? 'is-up' : 'is-down');

    // 前局のゲージが残らないよう毎回たたむ
    resetResultRankProgress();

    // 1局で2つ上がることはない（1勝で増えるのは100点未満・刻みは100〜200点。段級位を足したときも、
    // サーバーは対局前に見えていた段級位を基準に昇格を決める）ので、昇格前の段級位は「ひとつ下」で確定する
    const fromRank = promoted && isValidOnlineRank(info.rank - 1) ? info.rank - 1 : null;
    if (fromRank === null || prefersReducedMotion()) {
        applyRankCardResult(info, promoted ? fromRank : null);
        return;
    }
    startPromotionSequence(info, fromRank);
}

/**
 * COM戦の段位カードの場所を先に取る。値はサーバーの返事のあと renderResultRating で入るので、
 * それまでは控えの値で中身を組み（高さを本物とそろえるため）、カードごと隠しておく。
 * 返事のあとで差し込むと、下の技・終局盤面・シェアが押し下げられて画面のずれに数えられる
 */
function reserveResultRankCard(rank, rating) {
    if (!gameResultRank || isRankHidden() || gameOverDialog.style.display !== 'flex') return;
    applyRankCardResult({ rank, rating }, null);
    gameResultRankDelta.textContent = '±0';
    gameResultRankDelta.className = 'result-rank-delta';
    resetResultRankProgress();
    gameResultRank.classList.add('is-pending');
    gameResultRank.hidden = false;
    syncResultSplitLayout(); // カードのぶん中身が伸びるので、下端のぼかしを合わせ直す
}

/** 段位カードの「最終形」。演出をしないときはこれだけを置く */
function applyRankCardResult(info, fromRank) {
    gameResultRank.classList.toggle('is-promo', fromRank !== null);
    renderRankBadgeInto(gameResultRankBadge, info.rank, 'koma');
    gameResultRankName.textContent = onlineRankLabel(info.rank) || '';
    gameResultRankNote.textContent = fromRank !== null
        ? `${onlineRankLabel(fromRank)}から${promotionWord(info.rank)}しました`
        : 'あなたの段級位';
    gameResultRankRating.textContent = String(info.rating);
}

function resetResultRankProgress() {
    if (!gameResultRankProgress) return;
    gameResultRankProgress.classList.remove('is-ready');
    if (gameResultRankTrack) gameResultRankTrack.classList.remove('is-full');
    setRankFill(0, true);
    gameResultRankNext.textContent = '';
}

/** ゲージの幅。instant のときは伸びる動きを挟まずその場で置き換える */
function setRankFill(pct, instant) {
    if (!gameResultRankFill) return;
    if (instant) {
        gameResultRankFill.style.transition = 'none';
        gameResultRankFill.style.width = `${pct}%`;
        void gameResultRankFill.offsetWidth; // ここで確定させないと transition を戻した瞬間に動いてしまう
        gameResultRankFill.style.transition = '';
        return;
    }
    gameResultRankFill.style.width = `${pct}%`;
}

/** RatingView をゲージに当てる */
function paintRankProgress(view) {
    setRankFill(Math.round(view.progress * 100), false);
    gameResultRankNext.textContent = view.nextLabel
        ? `${view.nextLabel}まで あと${view.pointsToNext}`
        : '最高位';
    gameResultRankProgress.classList.add('is-ready');
}

/**
 * 段位カードのゲージ。/status と COM戦の結果で返る RatingView をそのまま受ける。
 * 対局データには入っていない値なので、届いたときだけ埋める（届かなくても数字は正しい）。
 * 🔴 昇格の演出中に届いたぶんはその場で書かず、台本の最後まで溜めておく
 *    （途中で新しい値が入ると「ゲージが伸びきる」が飛んでしまう）。
 */
function applyResultRankProgress(view) {
    if (!view || typeof view.progress !== 'number') return;
    // 次の対局の「昇格前のゲージ」はこれを使う。対局結果より先にここへ届くことはない
    lastRatingView = view;
    if (promoAnim.active) {
        promoAnim.pendingView = view;
        return;
    }
    // ダイアログを閉じたあとのポーリングで書き込まないよう、出ているときだけ触る
    if (!gameResultRankProgress || gameResultRank.hidden) return;
    if (gameOverDialog.style.display === 'none') return;
    paintRankProgress(view);
    syncResultSplitLayout(); // ゲージの行が埋まって中身が伸びるので、下端のぼかしを合わせ直す
}

// --- 勝ったときの桜吹雪 ---------------------------------------------------
// 見た目は style.css の「勝ったときの桜吹雪」。結果画面のカードの後ろと手前に層を1枚ずつ置き、
// 花びらを斜め（水平から20°下）に流す。勝ちの色の結果画面で出し、昇級・昇段した対局ではその演出に譲る。
// 🔴 動きは element.animate で付け、どの花びらも6秒ちょうどの1回きりの動きにする（出発の遅れと
//    所要時間はキーフレームの位置で表す）。花びら1枚は部品1つにし、流れ・揺れ・回転を1つの動きにまとめる。
//    動いている部品は、画面の計算が起きるたびに全部計算し直されるので、数が多いほどタップの反応が遅れる
const SAKURA_MS = 6000;
const SAKURA_BATCH = 12; // 一度に作る枚数
const sakura = { layers: null, anims: [], timer: null, token: 0 };

/** 結果画面が描かれた直後に花びらを作る（詰ませた手の処理に重さを足さない） */
function scheduleSakura() {
    stopSakura();
    if (prefersReducedMotion()) return;
    const token = sakura.token;
    requestAnimationFrame(() => setTimeout(() => {
        if (token === sakura.token) startSakura();
    }, 0));
}

/** fade: 昇級・昇段の演出に場所を譲るときだけ、ふわっと消す（閉じるときはすぐ消す） */
function stopSakura(fade = false) {
    sakura.token++; // まだ作っていない予約も取り消す
    clearTimeout(sakura.timer);
    const { layers, anims } = sakura;
    sakura.layers = null;
    sakura.anims = [];
    if (!layers) return;
    // 🔴 要素を消すだけだと、動きは終わるまで見えないまま残り、そのあいだ計算が続く。動きも取り消す
    const remove = () => {
        anims.forEach((anim) => anim.cancel());
        layers.forEach((layer) => layer.remove());
    };
    if (!fade) {
        remove();
        return;
    }
    layers.forEach((layer) => layer.classList.add('is-out'));
    setTimeout(remove, 400);
}

function startSakura() {
    const W = window.innerWidth;
    // 結果画面ごとスクロールする低い画面（スマホの横向きなど）では、スクロールした先まで流す
    const H = Math.max(window.innerHeight, gameOverDialog.scrollHeight);
    const wide = W >= 600; // スマホは結果カードが画面の大半を覆うので、手前の層を厚くする
    const n = Math.round(Math.min(112, Math.max(56, (W * H) / 5360)));
    const rand = (min, max) => min + Math.random() * (max - min);
    const cross = Math.pow(W / 375, 0.3); // 広い画面ほど横切るのに時間をかける
    const a0 = (20 * Math.PI) / 180;
    const cu = Math.cos(a0);
    const su = Math.sin(a0);
    // 出す位置は「風に直角な帯」から均等に選ぶ（左端だけから出すと、斜めの風では右上が空く）
    const hu = (W * cu + H * su) / 2 + 30;
    const hv = (W * su + H * cu) / 2 + 20;
    const back = document.createElement('div');
    const front = document.createElement('div');
    back.className = front.className = 'sakura';
    back.setAttribute('aria-hidden', 'true');
    front.setAttribute('aria-hidden', 'true');
    if (H > window.innerHeight) back.style.height = front.style.height = `${H}px`;
    const glow = document.createElement('div');
    glow.className = 'sakura-glow';
    back.appendChild(glow);
    const anims = [glow.animate([{ opacity: 0 }, { opacity: 1, offset: 0.18 }, { opacity: 0 }], { duration: 3000, easing: 'ease-out', fill: 'both' })];
    gameOverDialog.prepend(back);
    gameOverDialog.append(front);
    sakura.layers = [back, front];
    sakura.anims = anims;

    const addPetal = () => {
        const r = Math.random();
        const depth = r < (wide ? 0.34 : 0.14) ? 0 : r < 0.9 ? 1 : 2; // 奥・中・手前
        const t = Math.pow(Math.random(), 1.4); // 吹き始めほど多く、あとほど少なく遅い
        const a = a0 + (rand(-6, 6) * Math.PI) / 180;
        const s = rand(-hv, hv);
        const x0 = W / 2 - hu * cu - s * su;
        const y0 = H / 2 - hu * su + s * cu;
        const dx = 2 * hu * Math.cos(a);
        const dy = 2 * hu * Math.sin(a);
        const speed = (0.65 * 1.375 * W) / ((0.9 + 0.75 * t) * rand(0.9, 1.15) * cross); // px/秒
        const dur = Math.min(SAKURA_MS * 0.9, ((2 * hu) / speed) * [1150, 1000, 800][depth]);
        const start = Math.min(2200 * t, SAKURA_MS - dur);
        const opacity = [rand(0.5, 0.66), rand(0.82, 0.94), rand(0.88, 0.95)][depth].toFixed(2); // 奥ほど薄い
        const size = [rand(6, 9), rand(10, 15), rand(16, 22)][depth] * (wide ? 1.2 : 1);
        const sway = rand(5, 18); // 上下の揺れ
        const half = rand(1100, 2200); // 揺れの片道の時間
        const phase = rand(0, 2 * Math.PI);
        const r0 = rand(0, 360).toFixed(0);
        const axis = `${rand(-1, 1).toFixed(2)},${rand(-1, 1).toFixed(2)},.3`;
        const turnMs = rand(1300, 3200) * (Math.random() < 0.5 ? 1 : -1); // 1回転の時間（負は逆回り）
        const turn0 = rand(0, 360);
        // 0.3秒以下の間隔で点を取り、直線でつなぐ。偶数にして、弧の折れ目（真ん中）を必ず点に入れる
        const steps = 2 * Math.ceil(dur / 600);
        const keys = [];
        for (let i = 0; i <= steps; i++) {
            const f = i / steps;
            const ms = start + dur * f;
            const x = x0 + dx * f;
            // 後半ほど少し下がり方が強くなる、ゆるい弧
            const y = y0 + dy * (f <= 0.5 ? 0.84 * f : 0.42 + (f - 0.5) * 1.16) + sway * Math.sin(phase + (Math.PI * ms) / half);
            const turn = turn0 + (360 * ms) / turnMs;
            keys.push({
                offset: Math.min(1, ms / SAKURA_MS), // 1を超えると例外になるので念のため止める
                transform: `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) rotate(${r0}deg) rotate3d(${axis},${turn.toFixed(0)}deg)`,
            });
        }
        // 出る前と抜けた後は、画面の外の位置で止めておく
        keys.unshift({ ...keys[0], offset: 0 });
        keys.push({ ...keys[keys.length - 1], offset: 1 });
        const petal = document.createElement('i');
        petal.className = 'p' + [1, 1, 2, 3][Math.floor(Math.random() * 4)] + (depth === 2 ? ' near' : '');
        petal.style.cssText = `width:${size.toFixed(1)}px;height:${(size * 1.2).toFixed(1)}px;opacity:${opacity}`;
        (depth === 0 || (depth === 1 && Math.random() < (wide ? 0.5 : 0.15)) ? back : front).appendChild(petal);
        anims.push(petal.animate(keys, { duration: SAKURA_MS, fill: 'both' }));
    };
    // 🔴 一度に全部作ると、低価格帯のスマホでは50ms前後ふさがり、その間のタップが待たされる。12枚ずつに分けて作る
    const token = sakura.token;
    let made = 0;
    (function batch() {
        if (token !== sakura.token) return;
        for (const end = Math.min(n, made + SAKURA_BATCH); made < end; made++) addPetal();
        if (made < n) setTimeout(batch, 0);
        else sakura.timer = setTimeout(() => stopSakura(), SAKURA_MS);
    })();
}

// --- 昇級・昇段の演出 ---------------------------------------------------
// 見た目は style.css の「昇級・昇段の演出」。
// 中心は「駒が成る」。段級位バッジをそのまま将棋の駒として裏返す。
// 階級（バッジの色）が変わる昇格だけ、前に全画面のカットインを挟む（5級から始めて生涯4回：3級・初段・四段・七段）。

/** 直近に届いた RatingView。昇格演出の「昇格前のゲージ」に使う */
let lastRatingView = null;

const promoAnim = {
    active: false,      // 演出中。ゲージの書き込みを溜める合図でもある
    timers: [],
    raf: null,
    pendingView: null,  // 演出中に届いたゲージ
    cutIn: null,        // 出しているカットインの要素
    finish: null,       // カットインを飛ばされたときに残りを当てる関数
};

function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** 級は「昇級」、段は「昇段」。9級〜1級だけが級 */
function promotionWord(rank) {
    return (onlineRankLabel(rank) || '').slice(-1) === '段' ? '昇段' : '昇級';
}

function promoAt(ms, fn) {
    promoAnim.timers.push(setTimeout(fn, ms));
}

function stopPromotionSequence() {
    promoAnim.timers.forEach(clearTimeout);
    promoAnim.timers = [];
    if (promoAnim.raf !== null) {
        cancelAnimationFrame(promoAnim.raf);
        promoAnim.raf = null;
    }
    promoAnim.active = false;
    promoAnim.pendingView = null;
    promoAnim.finish = null;
    removePromoCutIn();
}

/** 見出し・シェア・判子など、昇格したときだけ足したものを元に戻す */
function resetPromotionDecorations() {
    const eyebrow = gameOverContent && gameOverContent.querySelector('.game-result-eyebrow');
    if (eyebrow) eyebrow.textContent = '対局結果';
    if (gameOverContent) gameOverContent.classList.remove('promo-hold');

    const shareButtons = document.querySelector('.share-section .share-buttons');
    if (shareButtons) shareButtons.classList.remove('is-promo');
    const shareNote = document.querySelector('.share-section .share-promo-note');
    if (shareNote) shareNote.remove();

    if (!gameResultRank) return;
    const sweep = gameResultRank.querySelector('.result-rank-sweep');
    if (sweep) sweep.remove();
    const seal = gameResultRank.querySelector('.result-rank-seal');
    if (seal) seal.remove();
}

/** 差し替えた文字が見落とされないよう、下から差し込む動きを付け直す */
function restartSwapIn(element) {
    if (!element) return;
    element.classList.remove('result-swap-in');
    void element.offsetWidth;
    element.classList.add('result-swap-in');
}

/** バッジを2面（表＝昇格前・裏＝昇格後）にして入れる。返り値は裏返す対象 */
function renderRankFlipInto(host, fromRank, toRank) {
    if (!host) return null;
    const front = createRankBadge(fromRank, 'koma');
    const back = createRankBadge(toRank, 'koma');
    if (!front || !back) return null;

    const flip = document.createElement('span');
    flip.className = 'rank-flip';
    const frontFace = document.createElement('span');
    frontFace.className = 'rank-flip-face';
    frontFace.appendChild(front);
    const backFace = document.createElement('span');
    backFace.className = 'rank-flip-face is-back';
    backFace.appendChild(back);
    flip.append(frontFace, backFace);

    host.textContent = '';
    host.hidden = false;
    host.appendChild(flip);
    return flip;
}

function stopRatingCount() {
    if (promoAnim.raf === null) return;
    cancelAnimationFrame(promoAnim.raf);
    promoAnim.raf = null;
}

/** 実力値の数字を回しながら上げる */
function countRatingTo(from, to, ms) {
    let started = null;
    const step = (now) => {
        if (started === null) started = now;
        const k = Math.min(1, (now - started) / ms);
        const eased = 1 - Math.pow(1 - k, 3);
        gameResultRankRating.textContent = String(Math.round(from + (to - from) * eased));
        promoAnim.raf = k < 1 ? requestAnimationFrame(step) : null;
    };
    promoAnim.raf = requestAnimationFrame(step);
}

/** カードを金にして、光を一閃させ、判子を押す */
function markRankCardPromoted() {
    gameResultRank.classList.add('is-promo');
    const sweep = document.createElement('span');
    sweep.className = 'result-rank-sweep';
    sweep.setAttribute('aria-hidden', 'true');
    gameResultRank.appendChild(sweep);
    setTimeout(() => sweep.remove(), 900);
}

function stampRankSeal(rank) {
    const word = promotionWord(rank);
    const seal = document.createElement('span');
    seal.className = 'result-rank-seal';
    seal.setAttribute('aria-hidden', 'true');
    for (const ch of word) {
        const line = document.createElement('i');
        line.style.fontStyle = 'normal';
        line.textContent = ch;
        seal.appendChild(line);
    }
    gameResultRank.appendChild(seal);
}

/** 見出しの主役を勝敗から昇格へ入れ替える。勝ったことは下の行に残す */
function applyPromotionHeadline(info) {
    const state = currentResultDialogState;
    const word = promotionWord(info.rank);
    const eyebrow = gameOverContent && gameOverContent.querySelector('.game-result-eyebrow');
    if (eyebrow) {
        eyebrow.textContent = word;
        restartSwapIn(eyebrow);
    }
    gameResultTitle.textContent = `${onlineRankLabel(info.rank) || ''}に${word}！`;
    restartSwapIn(gameResultTitle);
    renderResultSub([
        state.winner === '引き分け' ? '引き分け' : `${state.winnerLabel}の勝利`,
        state.reason,
        `${state.moveCount}手`,
    ]);
    restartSwapIn(gameResultSub);
}

/** 昇格した対局だけシェアを目立たせる。昇段報告はいちばん投稿されやすい */
function highlightPromotionShare(rank) {
    const shareButtons = document.querySelector('.share-section .share-buttons');
    if (!shareButtons) return;
    shareButtons.classList.add('is-promo');
    const section = shareButtons.closest('.share-section');
    if (!section || section.querySelector('.share-promo-note')) return;
    const note = document.createElement('p');
    note.className = 'share-promo-note';
    note.textContent = `${onlineRankLabel(rank) || ''}になったことをシェアする`;
    section.appendChild(note);
}

/** 溜めておいたゲージを当てて演出を終える */
function settlePromotionProgress() {
    promoAnim.active = false;
    const view = promoAnim.pendingView;
    promoAnim.pendingView = null;
    if (!view) {
        // まだ届いていないだけ。届いた時点で applyResultRankProgress が普通に埋める
        resetResultRankProgress();
        return;
    }
    setRankFill(0, true); // 満タンのまま次の値に縮むと逆流して見えるので、一度0に戻す
    paintRankProgress(view);
}


/**
 * 昇格した対局の台本。
 * カードを「昇格前」の姿で出し、ゲージ → 駒 → カードの色 の順に変えていく。
 */
function startPromotionSequence(info, fromRank) {
    const fromRating = info.rating - info.delta;
    const fromProgress = lastRatingView && typeof lastRatingView.progress === 'number'
        ? lastRatingView.progress
        : null; // 控えが無い人（初回・別端末）はゲージが伸びる一手間だけ省く

    // まず昇格前の姿を置く。ここが変わっていくところを見せるのが演出の中身
    gameResultRank.classList.remove('is-promo');
    gameResultRankName.textContent = onlineRankLabel(fromRank) || '';
    gameResultRankNote.textContent = 'あなたの段級位';
    gameResultRankRating.textContent = String(fromRating);
    const flip = renderRankFlipInto(gameResultRankBadge, fromRank, info.rank);
    if (!flip) {
        applyRankCardResult(info, fromRank);
        return;
    }
    promoAnim.active = true;

    const landOnResult = () => {
        stopRatingCount();
        flip.classList.add('is-flipped');
        markRankCardPromoted();
        gameResultRankName.textContent = onlineRankLabel(info.rank) || '';
        gameResultRankNote.textContent =
            `${onlineRankLabel(fromRank)}から${promotionWord(info.rank)}しました`;
        gameResultRankRating.textContent = String(info.rating);
        applyPromotionHeadline(info);
    };

    // 階級（バッジの色）が変わる昇格だけカットインを挟む。生涯4回（3級・初段・四段・七段）しか起きない
    if (onlineRankTier(info.rank) !== onlineRankTier(fromRank)) {
        promoAnim.finish = () => {
            landOnResult();
            stampRankSeal(info.rank);
            settlePromotionProgress();
            highlightPromotionShare(info.rank);
        };
        runPromotionCutIn(info, fromRank, landOnResult);
        return;
    }

    if (fromProgress !== null) {
        promoAt(380, () => {
            gameResultRankProgress.classList.add('is-ready');
            setRankFill(Math.round(fromProgress * 100), true);
            gameResultRankNext.textContent = lastRatingView.nextLabel
                ? `${lastRatingView.nextLabel}まで あと${lastRatingView.pointsToNext}`
                : '';
        });
        promoAt(560, () => setRankFill(100, false));
        promoAt(1180, () => {
            if (gameResultRankTrack) gameResultRankTrack.classList.add('is-full');
        });
    }
    promoAt(380, () => countRatingTo(fromRating, info.rating, 620));
    promoAt(1320, () => {
        flip.classList.add('is-flipped');
        markRankCardPromoted();
        applyPromotionHeadline(info);
    });
    promoAt(1600, () => {
        // 数字を回すのを先に止める。裏で走ったままだと、そのあと途中の値で上書きされる
        stopRatingCount();
        gameResultRankName.textContent = onlineRankLabel(info.rank) || '';
        gameResultRankNote.textContent =
            `${onlineRankLabel(fromRank)}から${promotionWord(info.rank)}しました`;
        gameResultRankRating.textContent = String(info.rating);
        stampRankSeal(info.rank);
    });
    promoAt(1900, settlePromotionProgress);
    promoAt(2300, () => highlightPromotionShare(info.rank));
}

/**
 * 全画面のカットイン。要素は必要になったときだけ作り、終わったら消す。
 * 裏の結果ダイアログは promo-hold で登場アニメを止めておき、暗転が明けてから出す。
 */
function runPromotionCutIn(info, fromRank, landOnResult) {
    const layer = document.createElement('div');
    layer.className = 'promo-cutin';
    layer.innerHTML =
        '<div class="promo-cutin-rays"></div>' +
        '<div class="promo-cutin-confetti"></div>' +
        '<div class="promo-cutin-koma"></div>' +
        '<div class="promo-cutin-band"></div>' +
        '<div class="promo-cutin-flash"></div>' +
        '<p class="promo-cutin-skip">タップでスキップ</p>';

    const komaHost = layer.querySelector('.promo-cutin-koma');
    const komaFlip = renderRankFlipInto(komaHost, fromRank, info.rank);
    const band = layer.querySelector('.promo-cutin-band');
    band.textContent = promotionWord(info.rank);
    buildPromoConfetti(layer.querySelector('.promo-cutin-confetti'));
    layer.addEventListener('click', skipPromotionCutIn);

    document.body.appendChild(layer);
    promoAnim.cutIn = layer;
    if (gameOverContent) gameOverContent.classList.add('promo-hold');
    // 🔴 ここを requestAnimationFrame にしないこと。裏に回ったタブでは呼ばれるのが遅れ、
    //    暗転しきらないまま結果が透けて見えてしまう。反映を確定させてからクラスを足す
    void layer.offsetWidth;
    layer.classList.add('is-on');

    promoAt(150, () => komaHost.classList.add('is-on'));
    promoAt(950, () => {
        if (komaFlip) komaFlip.classList.add('is-flipped');
        layer.querySelector('.promo-cutin-flash').classList.add('is-on');
        layer.querySelector('.promo-cutin-rays').classList.add('is-on');
        layer.querySelector('.promo-cutin-confetti').classList.add('is-on');
    });
    promoAt(1400, () => band.classList.add('is-on'));
    // 暗転が完全に効いている最中にカードを差し替える（裏で答えが見えると台無しになる）
    promoAt(1500, landOnResult);
    promoAt(2300, () => layer.classList.remove('is-on'));
    promoAt(2600, () => {
        removePromoCutIn();
        stampRankSeal(info.rank);
    });
    promoAt(2900, settlePromotionProgress);
    promoAt(3500, () => highlightPromotionShare(info.rank));
}

/**
 * 紙吹雪を撒く。1枚を3層（落ちる・横に揺れる・回る）に分け、**全部の値を1枚ずつ乱数で振る**。
 * 🔴 「i番目から計算する」書き方にしないこと。どんな式を使っても周期が揃い、
 *    斜めの筋になって降るのが見えてしまう。
 */
function buildPromoConfetti(host) {
    if (!host) return;
    // 金と和紙の色。朱は差し色なので1色ぶんだけ
    const colors = ['#f0cf82', '#fdf3e0', '#d9a441', '#e8d9b5', '#f0cf82', '#b0392a'];
    const rand = (min, max) => min + Math.random() * (max - min);
    const pick = (list) => list[Math.floor(Math.random() * list.length)];

    for (let i = 0; i < 32; i++) {
        // 落ちる層。上端をばらして、ひと固まりで入ってこないようにする
        const fall = document.createElement('i');
        fall.style.left = `${rand(1, 97).toFixed(1)}%`;
        fall.style.top = `${-rand(20, 130).toFixed(0)}px`;
        fall.style.width = `${rand(4, 9).toFixed(1)}px`;
        fall.style.height = `${rand(8, 15).toFixed(1)}px`;
        // カットインで見えているのは1.35秒ぶんだけ。ゆっくり落とすと上端に溜まって終わる
        fall.style.animationDelay = `${rand(0, 0.3).toFixed(2)}s`;
        fall.style.animationDuration = `${rand(1.1, 2.2).toFixed(2)}s`;

        // 横に揺れる層。負の遅延で開始位置（揺れの位相）をずらす
        const sway = document.createElement('s');
        sway.style.setProperty('--sway', `${rand(6, 30).toFixed(1)}px`);
        sway.style.animationDelay = `${rand(-1.5, 0).toFixed(2)}s`;
        sway.style.animationDuration = `${rand(0.6, 1.5).toFixed(2)}s`;

        // 回る層。軸を斜めにすると、真横を向いた瞬間に紙が消えてちらつく
        const spin = document.createElement('b');
        spin.style.background = pick(colors);
        spin.style.setProperty('--ax', rand(-1, 1).toFixed(2));
        spin.style.setProperty('--ay', rand(-1, 1).toFixed(2));
        spin.style.setProperty('--spin', `${Math.round(rand(360, 1080)) * (Math.random() < 0.5 ? -1 : 1)}deg`);
        spin.style.animationDelay = `${rand(-2, 0).toFixed(2)}s`;
        spin.style.animationDuration = `${rand(0.7, 2).toFixed(2)}s`;

        sway.appendChild(spin);
        fall.appendChild(sway);
        host.appendChild(fall);
    }
}

function removePromoCutIn() {
    if (promoAnim.cutIn) {
        promoAnim.cutIn.remove();
        promoAnim.cutIn = null;
    }
    if (gameOverContent) gameOverContent.classList.remove('promo-hold');
}

/** カットインをタップで飛ばす。残りの台本は一気に当てる */
function skipPromotionCutIn() {
    if (!promoAnim.cutIn || !promoAnim.finish) return;
    promoAnim.timers.forEach(clearTimeout);
    promoAnim.timers = [];
    removePromoCutIn();
    const finish = promoAnim.finish;
    promoAnim.finish = null;
    finish();
}

/**
 * だれかと対戦の実力値欄を出し直す。COM戦は結果をサーバーへ送ってから返事が来るので、
 * online-match.js があとから呼ぶ。view を渡すとゲージまで一度に埋まる。
 */
function renderResultRating(info, view) {
    renderResultBody(info);
    if (view) applyResultRankProgress(view);
}

/** 終局した対局の payload から、自分の側の実力値変動を取り出す */
function onlineRatingResultFor(match, mySide) {
    if (!match || !mySide) return null;
    const delta = mySide === SENTE ? match.sente_rating_delta : match.gote_rating_delta;
    const rating = mySide === SENTE ? match.sente_rating : match.gote_rating;
    if (typeof delta !== 'number' || typeof rating !== 'number') return null;
    return {
        rating,
        delta,
        // 終局時に更新ずみの段級位。昇級していなくてもカードの駒バッジに使う
        rank: mySide === SENTE ? match.sente_rank : match.gote_rank,
        promotedTo: mySide === SENTE ? match.sente_promoted : match.gote_promoted,
    };
}

// ゲーム終了ダイアログの表示
function showGameOverDialog(winner, reason) {
    closeRatingHelp();
    if (!gameEndTracked) {
        gameEndTracked = true;
        trackGameEnd(winner, reason);
    }
    holdCheckLine(true); // 盤が隠れているあいだは王手の線の時間を数えない

    // 開いたままのモーダル（難易度選択など）が結果ダイアログに重ならないよう閉じる
    closeFriendModals();

    // 新規ゲームボタンのテキストをリセット
    const newGameMainSpan = newGameButton.querySelector('.new-game-main');
    if (newGameMainSpan) {
        newGameMainSpan.textContent = '次のゲームへ';
    }
    pendingUnlockedLevel = null;

    currentResultDialogState = createResultDialogState(winner, reason);
    renderResultTitle(currentResultDialogState);
    setGameOverTone(currentResultDialogState.tone);
    // 勝ちの色の結果画面だけ桜吹雪。昇級・昇段した対局は、下の renderResultBody の中で予約ごと取り消す
    if (currentResultDialogState.tone === 'tone-victory') scheduleSakura();
    else stopSakura();

    // 🔴 勝利数の加算は中身を描くより先に。ストリップの「通算勝利」はこの値を読む
    // AIモードで勝利した場合のみレベル解放を確認
    const isPlayerWin = gameMode === 'ai' && winner === (aiPlayerSide === SENTE ? '先手' : '後手');
    if (winner !== '引き分け' && isPlayerWin) {
        // AI対戦の勝利数（難易度不問）。「だれかと対戦」の解放条件のひとつ
        if (!gameWinCounted) {
            gameWinCounted = true;
            try {
                localStorage.setItem('shogi_ai_win_count', String(readAiWinCount() + 1));
            } catch (_) { /* ignore */ }
        }
        const nextLevel = LEVEL_PROGRESSION[aiDifficulty];
        if (nextLevel && !isLevelUnlocked(nextLevel)) {
            unlockLevel(nextLevel);
            renderDifficultyUi();
            pendingUnlockedLevel = nextLevel;

            showLevelUnlockPopup(nextLevel);

            if (newGameMainSpan) {
                newGameMainSpan.textContent = '次のレベルへ';
            }
        }
    }

    // 前局の値が残らないよう毎回出し直す。COM戦はサーバーの返事を待って
    // online-match.js が renderResultRating を呼び直す
    if (gameResultRecordsElement) gameResultRecordsElement.hidden = true;
    renderResultBody(
        isOnlineMode() ? onlineRatingResultFor(onlineState.match, onlineState.side) : null,
    );
    resetCopyLinkFeedback();
    renderResultBoardPreview();

    // インストールの案内は、結果ダイアログのあいだ「次のゲームへ」のすぐ上に置く。
    // 画面の下に固定したままだと「次のゲームへ」に重なる（閉じたら元の場所に戻す）
    movePwaBannerIntoResult();

    // ダイアログを表示
    gameOverDialog.style.display = 'flex';
    // 🔴 中のスクロールは前の対局の位置を覚えている（戻さないと2局目以降、シェアや技が
    //    最初から画面の外に送られたまま出る）。display を戻したあとでないと効かない
    if (gameResultScroll) gameResultScroll.scrollTop = 0;
    // 技の札の横の位置も同じ（閉じて開き直しても、前に送った位置が残っている）
    if (gameResultWazaChipsElement) gameResultWazaChipsElement.scrollLeft = 0;
    // 広告の帯をよける。広告は表示より後に出てくるので、開いたあとも測り直し続ける
    if (gameOverBandStop) gameOverBandStop(); // 閉じずに開き直したときに見張りを二重にしない
    resultSplitDecided = false;
    gameOverBandStop = watchDialogBands(gameOverDialog);
    renderRecordsSaveStatus();
    renderResultRecordsEntry();

    // 最初の試合終了後にPWAインストールバナーを表示（少し遅延させる）
    setTimeout(() => {
        showPWAInstallBanner();
        syncResultSplitLayout(); // 案内のぶん中が縮むので、下端のぼかしを合わせ直す
    }, 1500);
}

// 対戦開始オーバーレイ表示
function showMatchStartOverlay(side) {
    // 既存のオーバーレイがあれば削除
    const existing = document.getElementById('match-start-overlay');
    if (existing) existing.remove();

    const isSente = side === SENTE;
    const sideClass = isSente ? 'sente' : 'gote';
    const icon = isSente ? '☗' : '☖';
    // 駒落ちは「あなたは下手です」と言わず、どちらが減らして先に指すか（上手から指す）で伝える。
    // 狭い画面では「〜で」の後で折り返す
    const initial = gameInitialPosition();
    const handicap = initial.handicap !== 'none' && KifuCore.HANDICAPS.find(h => h.id === initial.handicap);
    const sideText = handicap
        ? `<span>${side === initial.handicapSide ? 'あなた' : '相手'}が${handicap.label}で</span><span>先に指します</span>`
        : `あなたは${sideName(side)}です`;

    const overlay = document.createElement('div');
    overlay.id = 'match-start-overlay';
    overlay.innerHTML = `
        <div class="match-start-card">
            <div class="match-start-icon">${icon}</div>
            <div class="match-start-label">対戦開始</div>
            <div class="match-start-side ${sideClass}">${sideText}</div>
            <div class="match-start-bar ${sideClass}"></div>
        </div>
    `;

    document.body.appendChild(overlay);

    // 3秒後にフェードアウトして削除
    setTimeout(() => {
        overlay.classList.add('fade-out');
        setTimeout(() => {
            overlay.remove();
        }, 700);
    }, 3000);
}

/** レベル解放のアイコン。掛け金の外れた金の錠と、きらめき */
const LEVEL_UNLOCK_ICON = '<svg viewBox="0 0 64 64" width="1.25em" height="1.25em" aria-hidden="true"><defs><radialGradient id="unlock-glow" cx="50%" cy="55%" r="50%"><stop offset="0" stop-color="#ffd36b" stop-opacity=".5"/><stop offset="1" stop-color="#ffd36b" stop-opacity="0"/></radialGradient><linearGradient id="unlock-body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe7a0"/><stop offset=".55" stop-color="#ffc24a"/><stop offset="1" stop-color="#e8891c"/></linearGradient></defs><circle cx="32" cy="37" r="29" fill="url(#unlock-glow)"/><path d="M22.5 32V21a10 10 0 0 1 20 0v2.5" fill="none" stroke="#ffd56e" stroke-width="5" stroke-linecap="round" transform="rotate(-24 22.5 32)"/><rect x="15" y="30" width="34" height="25" rx="6" fill="url(#unlock-body)"/><rect x="18" y="32.5" width="28" height="4" rx="2" fill="#fff7d6" opacity=".6"/><path d="M32 39a3.4 3.4 0 0 0-1.7 6.3v3.9h3.4v-3.9A3.4 3.4 0 0 0 32 39z" fill="#8a4a10"/><path fill="#fffbe8" d="M51 6Q51 12 57 12Q51 12 51 18Q51 12 45 12Q51 12 51 6z"/><path fill="#ffd56e" d="M58 20.8Q58 24 61.2 24Q58 24 58 27.2Q58 24 54.8 24Q58 24 58 20.8z"/><path fill="#ffd56e" d="M11 12.4Q11 16 14.6 16Q11 16 11 19.6Q11 16 7.4 16Q11 16 11 12.4z"/></svg>';

// レベル解放ポップアップを表示
function showLevelUnlockPopup(level) {
    const levelName = getDifficultyLabel(level);

    // 既存のポップアップがあれば削除
    const existingPopup = document.getElementById('level-unlock-popup');
    if (existingPopup) {
        existingPopup.remove();
    }

    const popup = document.createElement('div');
    popup.id = 'level-unlock-popup';
    popup.innerHTML = `
        <div class="unlock-popup-content">
            <div class="unlock-icon">${LEVEL_UNLOCK_ICON}</div>
            <div class="unlock-title">新たなレベル解放！</div>
            <div class="unlock-level-name">${levelName}</div>
            <div class="unlock-message">さらなる高みへ！</div>
        </div>
    `;

    document.body.appendChild(popup);
    setScreenBandVars(popup);

    // 3.5秒後に自動で消える
    setTimeout(() => {
        popup.classList.add('fade-out');
        setTimeout(() => {
            popup.remove();
        }, 800);
    }, 3500);
}

/**
 * インストールの案内を「次のゲームへ」のすぐ上へ移す。出ていなくても先に移しておき、
 * あとで出たときもそこに出す（見た目は style.css の .game-over-content #pwa-install-banner）
 */
function movePwaBannerIntoResult() {
    const banner = document.getElementById('pwa-install-banner');
    const cta = gameOverContent && gameOverContent.querySelector('.new-game-cta');
    if (!banner || !cta || pwaBannerHome) return; // 閉じずに開き直したときは移したまま
    pwaBannerHome = { parent: banner.parentNode, next: banner.nextSibling };
    cta.before(banner);
}

/** 結果ダイアログを閉じたら、案内を元の場所（画面の下に固定）へ戻す */
function returnPwaBannerFromResult() {
    if (!pwaBannerHome) return;
    const banner = document.getElementById('pwa-install-banner');
    pwaBannerHome.parent.insertBefore(banner, pwaBannerHome.next);
    pwaBannerHome = null;
}

// ゲーム終了ダイアログを閉じる
function hideGameOverDialog() {
    closeRatingHelp();
    holdCheckLine(false); // 盤が見えるようになったので、線の時間をここから数え直す
    returnPwaBannerFromResult();
    if (gameOverBandStop) {
        gameOverBandStop();
        gameOverBandStop = null;
    }
    stopPromotionSequence();
    resetPromotionDecorations();
    stopSakura();
    gameOverDialog.style.display = 'none';
    setGameOverTone('tone-draw');
    resetCopyLinkFeedback();
    resetResultBoardPreview();
    currentResultDialogState = createEmptyResultDialogState();
    renderRecordsSaveStatus();
}

// SNSシェア機能。共有先は棋譜付きURL、作れないときだけ今見ているページのURLに落とす
function shareOnTwitter() {
    const kifuUrl = buildResultShareUrl();
    const shareUrl = new URL('https://twitter.com/intent/tweet');
    // 🔴 棋譜URLは url パラメータに渡さず本文に入れる。url に渡すと X 側の連結のされ方次第で
    // 「▼ 棋譜はこちら」と離れてしまう。カードは本文中のURLからも出る
    shareUrl.searchParams.set('text', buildResultShareText({ kifuUrl, embedUrl: true }));
    if (!kifuUrl) shareUrl.searchParams.set('url', window.location.href);
    openShareWindow(shareUrl.toString());
}

function shareOnFacebook() {
    const shareUrl = new URL('https://www.facebook.com/sharer/sharer.php');
    // Facebookは本文のパラメータを無視するのでURLだけ渡す
    shareUrl.searchParams.set('u', buildResultShareUrl() || window.location.href);
    openShareWindow(shareUrl.toString());
}

function shareOnLine() {
    const kifuUrl = buildResultShareUrl();
    const shareUrl = new URL('https://social-plugins.line.me/lineit/share');
    shareUrl.searchParams.set('url', kifuUrl || window.location.href);
    // URLはLINEが本文の後ろに付けるので、本文には入れない
    shareUrl.searchParams.set('text', buildResultShareText({ kifuUrl, hashtag: false }));
    openShareWindow(shareUrl.toString());
}

function copyLink() {
    const url = buildResultShareUrl() || window.location.href;
    navigator.clipboard.writeText(url).then(() => {
        resetCopyLinkFeedback();
        copyLinkButton.classList.add('copied');

        resultCopyFeedbackTimerId = setTimeout(() => {
            copyLinkButton.classList.remove('copied');
            resultCopyFeedbackTimerId = null;
        }, 1800);
    }).catch(err => {
        console.error('リンクのコピーに失敗しました:', err);
        alert('リンクのコピーに失敗しました。');
    });
}

// イベントリスナーの設定
function openRatingHelp() {
    if (!ratingHelpDialog.hidden || gameResultRank.hidden || gameResultRank.classList.contains('is-pending')) return;
    ratingHelpDialog.querySelector('details').open = false;
    setModalOpen(ratingHelpDialog, true);
    ratingHelpDialog.querySelector('.rating-help-scroll').scrollTop = 0;
    ratingHelpButton.setAttribute('aria-expanded', 'true');
    gameOverDialog.inert = true;
    document.body.classList.add('modal-open');
    document.getElementById('rating-help-title').focus({ preventScroll: true });
}

function closeRatingHelp() {
    if (ratingHelpDialog.hidden) return;
    setModalOpen(ratingHelpDialog, false);
    ratingHelpButton.setAttribute('aria-expanded', 'false');
    gameOverDialog.inert = false;
    document.body.classList.remove('modal-open');
    if (gameOverDialog.style.display === 'flex' && !gameResultRank.hidden) {
        ratingHelpButton.focus({ preventScroll: true });
    }
}

ratingHelpButton.addEventListener('click', openRatingHelp);
document.getElementById('rating-help-close').addEventListener('click', closeRatingHelp);
document.getElementById('rating-help-done').addEventListener('click', closeRatingHelp);
ratingHelpDialog.addEventListener('click', (event) => {
    if (event.target === ratingHelpDialog) closeRatingHelp();
});
ratingHelpDialog.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
        event.preventDefault();
        closeRatingHelp();
        return;
    }
    if (event.key !== 'Tab') return;
    const controls = [...ratingHelpDialog.querySelectorAll('button, summary')];
    const current = controls.indexOf(document.activeElement);
    const last = controls.length - 1;
    if (current < 0 || (event.shiftKey ? current === 0 : current === last)) {
        event.preventDefault();
        controls[event.shiftKey ? last : 0].focus();
    }
});

closeGameOverButton.addEventListener('click', () => {
    hideGameOverDialog();
    openKifuBar();
});
shareTwitterButton.addEventListener('click', () => {
    track('share', { method: 'x', content: 'result', mode: gameMode });
    shareOnTwitter();
});
shareFacebookButton.addEventListener('click', () => {
    track('share', { method: 'facebook', content: 'result', mode: gameMode });
    shareOnFacebook();
});
shareLineButton.addEventListener('click', () => {
    track('share', { method: 'line', content: 'result', mode: gameMode });
    shareOnLine();
});
copyLinkButton.addEventListener('click', () => {
    track('share', { method: 'copy', content: 'result', mode: gameMode });
    copyLink();
});

// ===================== 棋譜（表示・共有・書き出し・読み込み） =====================
// 表記変換・URL・KIF・局面の再生は src/kifu/*.ts にあり、build.sh がこのファイルの
// 後ろに束ねて連結する（グローバル KifuCore）。ここは画面と対局状態のつなぎだけ。

const kifuBarElement = document.getElementById('kifu-bar');
const kifuBarHeadElement = document.getElementById('kifu-bar-head');
const kifuBarBodyElement = document.getElementById('kifu-bar-body');
const kifuBarCountWrapElement = document.getElementById('kifu-bar-count-wrap');
const kifuBarCountElement = document.getElementById('kifu-bar-count');
const kifuBarMoveElement = document.getElementById('kifu-bar-move');
const kifuBarNextElement = document.getElementById('kifu-bar-next');
const kifuBarTurnLabelElement = document.getElementById('kifu-bar-turn-label');
const kifuBarTurnElement = document.getElementById('kifu-bar-turn');
const kifuBarRowElement = kifuBarElement ? kifuBarElement.querySelector('.kbar-row') : null;
const kifuBarWazaElement = document.getElementById('kifu-bar-waza');
const kifuListElement = document.getElementById('kifu-list');
const kifuActionsElement = document.getElementById('kifu-actions');
const kifuShareSheetElement = document.getElementById('kifu-share-sheet');
const kifuShareUrlElement = document.getElementById('kifu-share-url');
const kifuViewHeadElement = document.getElementById('kifu-shared-head');
const kifuViewTitleElement = document.getElementById('kifu-shared-title');
const kifuViewSubElement = document.getElementById('kifu-shared-sub');
const kifuViewSetupButton = document.getElementById('kifu-view-setup');
const kifuRestartViewButton = document.getElementById('kifu-restart-view');
const kifuImportModal = document.getElementById('kifu-import-modal');
const kifuImportTextElement = document.getElementById('kifu-import-text');
const kifuImportDetectElement = document.getElementById('kifu-import-detect');
const kifuImportApplyButton = document.getElementById('kifu-import-apply');
const kifuBranchModal = document.getElementById('kifu-branch-modal');
const kifuBranchTitleElement = document.getElementById('kifu-branch-title');
const kifuBranchSideRow = document.getElementById('kifu-branch-side-row');
const kifuBranchFoeRow = document.getElementById('kifu-branch-foe-row');
const kifuBranchFoeAiButton = document.getElementById('kifu-branch-foe-ai');
const kifuBranchLevelRow = document.getElementById('kifu-branch-level-row');
const kifuBranchLevelsElement = document.getElementById('kifu-branch-levels');
const kifuBranchStartButton = document.getElementById('kifu-branch-start');

let kifuBarOpen = false;
// 表記（一覧・バー）と保存（設計書 §12 の新形式）が同じ再生結果を使い回す。
// 手順が変わったときだけ並べ直すので、1手につき1回で済む
let kifuReplayCache = { key: null, replay: null, entries: [] };
let kifuListRenderedFor = null;
let kifuImportParsed = null;
let kifuBranchChoice = { side: SENTE, foe: 'ai', difficulty: null };
let kifuCopyFeedbackTimer = null;

/** ビルド前の素の shogi.js でも壊れないようにしておく（連結されていれば必ずある） */
function kifuCoreAvailable() {
    return typeof KifuCore !== 'undefined' && KifuCore !== null;
}

/** ローカル対局（COMフォールバック・チュートリアル）の最中か。
 *  /online/ のCOM戦も gameMode は 'online' のままなので、isOnlineMode() では見分けられない */
function isLocalOnlineMatch() {
    return matchmakingBridge.matchKind?.() === 'bot';
}

/**
 * この対局の全手数（いま見ている局面より後ろも含む）。
 * 🔴 相手が人間の通信対戦だけはサーバーが確定した指し手を使う。盤をサーバーの状態で
 * 置き換えるだけなので、手元の usiMoveHistory も moveHistory も育たない。
 * 🔴 逆に /online/ のCOM戦は finalizeMove を通るので手元に揃い、
 * onlineState.usiMoves のほうが空のまま残る（そちらを見ると棋譜がまるごと消える）。
 */
function kifuAllMoves() {
    if (isLocalOnlineMatch()) return usiMoveHistory.slice(0, Math.max(moveHistory.length - 1, 0));
    if (isOnlineMode()) return onlineState.usiMoves;
    return usiMoveHistory.slice(0, Math.max(moveHistory.length - 1, 0));
}

function kifuTotalPlies() {
    if (isLocalOnlineMatch()) return Math.max(moveHistory.length - 1, 0);
    if (isOnlineMode()) return onlineState.usiMoves.length;
    return Math.max(moveHistory.length - 1, 0);
}

/** いま盤に出ている手数。通信対戦は過去に戻れないので、つねに最新手 */
function kifuCurrentPly() {
    if (isOnlineMode()) return kifuTotalPlies();
    return Math.max(currentHistoryIndex, 0);
}

/** 棋譜バーを出すモードか（詰将棋は第1弾では出さない。設計書 §5） */
function kifuBarEnabled() {
    return Boolean(kifuBarElement) && gameMode !== TSUME_MODE && kifuCoreAvailable();
}

/** 一覧の行から局面へ飛べるか。通信対戦は表示のみ（対局中に戻れてはいけない） */
function canJumpInKifu() {
    return !isOnlineMode();
}

/** 棋譜を盤に載せ替えてよいモードか。通信対戦・詰将棋の盤は自分のものではない */
function canImportKifu() {
    return !isOnlineMode() && gameMode !== TSUME_MODE;
}

function kifuReplayCached() {
    const moves = kifuAllMoves();
    const initial = gameInitialPosition();
    const key = `${initial.handicap}:${initial.handicapSide}:${initial.firstPlayer}|${moves.join('|')}`;
    if (kifuReplayCache.key !== key) {
        let replay = null;
        let entries = [];
        try {
            // 前回の結果を渡すと、共通の頭の部分は並べ直さずに続きだけ足してくれる。
            // 1手指すたびに全手数を並べ直すと、終盤ほど指したときの反応が鈍る
            replay = KifuCore.replayUsiMoves(moves, kifuReplayCache.replay || undefined, initial);
            const previous = kifuReplayCache.replay?.initialPosition;
            const sameInitial = previous && JSON.stringify(previous) === JSON.stringify(initial);
            entries = KifuCore.buildNotation(moves, replay, sameInitial ? kifuReplayCache.entries : undefined);
        } catch (error) {
            console.error('棋譜を並べ直せませんでした:', error);
        }
        kifuReplayCache = { key, replay, entries };
    }
    return kifuReplayCache;
}

function kifuNotationEntries() {
    return kifuReplayCached().entries;
}

/**
 * 指し手の並びだけで保存してよいか（設計書 §12 の新形式 v2）。
 * 🔴 読み戻せない形では保存しない。ルールの食い違いや壊れたデータで
 * 遊びかけの対局が消えるのを防ぐ保険で、そのときは旧形式のまま保存する。
 */
function canSaveMovesOnly() {
    if (!kifuCoreAvailable() || isOnlineMode() || gameMode === TSUME_MODE) return false;
    const replay = kifuReplayCached().replay;
    if (!replay || !replay.ok) return false;
    if (replay.states.length !== moveHistory.length) return false;
    // 千日手判定に使うハッシュまで一致していること（ここがずれると
    // 再読み込みで千日手の判定が変わる、という一番たちの悪い壊れ方をする）
    return replay.positionHistory[replay.positionHistory.length - 1]
        === positionHistory[positionHistory.length - 1];
}

/** localStorage に書く中身。v2 は120手で約700バイト（旧形式は234KB） */
function buildSavedGameState() {
    if (canSaveMovesOnly()) {
        return { v: 2, mode: gameMode, moves: kifuAllMoves(), at: currentHistoryIndex, record: recordedGame,
            initialPosition: gameInitialPosition(), clock: savedLocalClock(), plan: aiPlan };
    }
    return {
        mode: gameMode,
        initialPosition: gameInitialPosition(),
        clock: savedLocalClock(),
        record: recordedGame,
        plan: aiPlan,
        moveHistory: moveHistory,
        currentHistoryIndex: currentHistoryIndex,
        positionHistory: positionHistory,
        checkHistory: checkHistory,
        usiMoveHistory: usiMoveHistory,
        moveCount: moveCount,
        currentPlayer: currentPlayer,
        gameOver: gameOver,
        lastMove: lastMove,
        isCheck: isCheck
    };
}

/** 再生結果を対局の履歴として載せ替える */
function applyReplayToHistory(replay) {
    moveHistory = replay.states.map(state => ({
        board: state.board,
        capturedPieces: state.capturedPieces,
        currentPlayer: state.currentPlayer,
        lastMove: state.lastMove,
        moveCount: state.moveCount,
        gameOver: state.gameOver,
        isCheck: state.isCheck
    }));
    positionHistory = replay.positionHistory;
    checkHistory = replay.checkHistory;
    usiMoveHistory = replay.usiMoves;
    currentHistoryIndex = moveHistory.length - 1;
    kifuReplayCache = { key: null, replay: null, entries: [] };
}

/** v2 の保存データから盤を組み直す。できなければ false（新規対局に落とす） */
function restoreSavedMoves(saved) {
    if (!kifuCoreAvailable()) return false;
    const moves = Array.isArray(saved.moves) ? saved.moves : [];
    let replay;
    try {
        replay = KifuCore.replayUsiMoves(moves, undefined, saved.initialPosition);
    } catch (error) {
        console.error('保存された棋譜を並べ直せませんでした:', error);
        return false;
    }
    if (!replay.ok) return false;
    currentInitialPosition = replay.initialPosition;

    applyReplayToHistory(replay);
    const at = Number(saved.at);
    currentHistoryIndex = Number.isFinite(at)
        ? Math.min(Math.max(at, 0), moveHistory.length - 1)
        : moveHistory.length - 1;

    const state = moveHistory[currentHistoryIndex];
    board = deepCopyBoard(state.board);
    capturedPieces = deepCopyCaptured(state.capturedPieces);
    recomputeKingPosCache();
    currentPlayer = state.currentPlayer;
    lastMove = state.lastMove ? { ...state.lastMove } : null;
    moveCount = state.moveCount;
    gameOver = state.gameOver ?? false;
    isCheck = state.isCheck ?? false;
    restoreRecordedGame(saved.record);
    restoreLocalClock(saved.clock);
    // 作戦の状態が無い保存（作戦機能より前のもの）は、作戦なしで続ける
    aiPlan = gameMode === 'ai' ? saved.plan ?? null : null;
    return true;
}

/**
 * 棋譜バーに出す手番の呼び方。
 * 「先手」とだけ出しても、それが自分なのか相手なのかは分からない
 * （AI対戦は後手を選べるし、通信対戦では相手が先手のこともある）。
 * 自分の担当する側が決まっているモードでは「あなた」「AI」「相手」で出す。
 * 1台を2人で使う将棋盤モードと、他人の共有棋譜を眺めているときは先手／後手（駒落ちは下手／上手）のまま。
 */
function kifuBarTurnLabel() {
    return personalSideName(currentPlayer) ?? sideName(currentPlayer);
}

// ============ 手筋・囲いの名前 ============
// 判定は src/waza/（KifuCore に相乗り）。ここは「どう出すか」だけを持つ。
// 入口は renderKifuBar() の中に置いてある。AI対戦・将棋盤・通信対戦のどれも毎手そこを通り、
// 判定に要る「指す前の局面」も kifuReplayCached() が持っているため。

const STORAGE_KEY_WAZA_FX = 'shogi_waza_fx'; // 'loud' | 'std' | 'calm' | 'none'。未保存なら標準
const STORAGE_KEY_WAZA_BOOK = 'shogi_waza_book'; // { 技のid: 'YYYY-MM-DD' }
const WAZA_FX_LEVELS = ['loud', 'std', 'calm', 'none'];
// 札と枠が残る長さ。札は盤の外に出て駒を隠さないので、相手の1手をまたいで読めるだけ残す
const WAZA_HOLD_MS = { small: 4000, mid: 5000, big: 6000 };
const WAZA_HOLD_FIRST_MS = 1500; // はじめて出した技だけ足す
const WAZA_FUDA_GAP = 2;         // 札と盤（または棋譜バーの上端）のすき間
const WAZA_FUDA_MARGIN = 8;      // 画面の下端からこれだけ空いていれば「見えている」とみなす
// 🔴 上へ逃がすときだけ余白を広く取る。スマホの上部アンカー広告（多くは50px前後）に
//    札を重ねないため。ここが取れないときは下のまま（下なら切れても名前の行から読める）
const WAZA_FUDA_TOP_MARGIN = 56;

let wazaFxLevel = 'std';
let wazaScanCache = { key: null, scan: null };
// 演出の見張り。null のあいだは鳴らさない（棋譜の読み込みや保存局面の復元で一括で入るため）
let wazaSeenMoves = null;
// 「標準」のときは同じ技のカットインを1局1回に絞る
let wazaCutInDone = new Set();
let wazaFxTimers = [];
// いま出している演出を出した側。次に「この側」が指したときだけ古い演出を消す
let wazaFxPlayer = null;
let wazaFxPly = 0; // その演出を出した手数。＜で手前に戻ったら消すため

function wazaAvailable() {
    return kifuCoreAvailable() && typeof KifuCore.scanWaza === 'function';
}

function wazaScanCached() {
    if (!wazaAvailable()) return null;
    const moves = kifuAllMoves();
    const key = kifuReplayCached().key;
    if (wazaScanCache.key !== key) {
        let scan = null;
        try {
            // 前回の結果を渡すと、共通の頭の部分は数え直さずに続きだけ足してくれる
            const sameInitial = wazaScanCache.key?.split('|', 1)[0] === key.split('|', 1)[0];
            scan = KifuCore.scanWaza(moves, kifuReplayCached().replay, sameInitial ? wazaScanCache.scan : undefined);
        } catch (error) {
            console.error('手筋を数えられませんでした:', error);
        }
        wazaScanCache = { key, scan };
    }
    return wazaScanCache.scan;
}

/** 名前を出す側。相手の手には出さない（第1弾） */
function wazaOwnSides() {
    if (isOnlineMode()) {
        return (onlineState.side === SENTE || onlineState.side === GOTE) ? [onlineState.side] : [];
    }
    if (gameMode === 'ai') {
        // 共有された棋譜は他人の対局なので、どちらの手にも名前を出す
        return isViewingSharedKifu ? [SENTE, GOTE] : [aiPlayerSide];
    }
    return [SENTE, GOTE]; // 将棋盤モードはどちらも自分
}

function wazaEntryOf(id) {
    return wazaAvailable() && KifuCore.WAZA_NAMES ? KifuCore.WAZA_NAMES[id] : null;
}

/**
 * 棋譜バーに出す名前。その手に名前があればそれを、無ければ
 * それまでに完成した形（囲い・戦法）の最後の1つを出したままにする（形が崩れたら少し待って消す。keptWaza を参照）。
 * kept が true なら「ずっと出しているほう」で、狭いときは先に引っ込める。
 */
function wazaBarHit(ply) {
    const scan = wazaScanCached();
    if (!scan) return { hit: null, kept: false };
    const current = KifuCore.wazaHitAt(scan, ply, wazaOwnSides());
    if (current) return { hit: current, kept: false };
    return { hit: KifuCore.keptWaza(scan, ply, wazaOwnSides()), kept: true };
}

function renderWazaBar(ply) {
    if (!kifuBarWazaElement || !kifuBarElement) return;
    const { hit, kept } = wazaBarHit(ply);
    const entry = wazaEntryOf(hit?.id);
    const name = entry ? entry.name : '';
    kifuBarElement.classList.toggle('kbar-kept', kept);
    if (!name) {
        kifuBarWazaElement.hidden = true;
        kifuBarWazaElement.textContent = '';
        kifuBarElement.classList.remove('has-waza');
        return;
    }
    const changed = kifuBarWazaElement.textContent !== name;
    kifuBarWazaElement.hidden = false;
    kifuBarWazaElement.textContent = name;
    kifuBarElement.classList.add('has-waza');
    if (changed) {
        kifuBarWazaElement.classList.remove('is-new');
        void kifuBarWazaElement.offsetWidth; // アニメーションを鳴らし直す
        kifuBarWazaElement.classList.add('is-new');
    }
}

/**
 * 狭いときに、入るまで順に隠す。削る順は「手番：」→ 手番 → 手数 → 指し手で、技名は最後まで残す。
 * 🔴 幅の条件を @media で書くと、広告の有無や端末の文字サイズでずれる。実際に溢れているかを見る。
 * 削るのは技名が出ているあいだだけ（消えたら元に戻す）。
 */
function fitKifuBar() {
    if (!kifuBarRowElement || !kifuBarWazaElement) return;
    const steps = [kifuBarTurnLabelElement, kifuBarTurnElement, kifuBarCountWrapElement, kifuBarMoveElement];
    for (const element of steps) element?.classList.remove('kbar-squeezed');
    if (kifuBarWazaElement.hidden) return;

    // 出したばかりの技名は最後まで残す。ずっと出している形（囲い・戦法）の名前は
    // 「手番：」の4文字までしか譲らせない。ここを無制限にすると、囲いが完成した以降ずっと
    // 手番と手数が消えたままになり、しかも指し手の文字数で1手ごとに出入りする
    const kept = kifuBarElement.classList.contains('kbar-kept');
    const limit = kept ? 1 : steps.length;
    const overflows = () => kifuBarRowElement.scrollWidth > kifuBarRowElement.clientWidth + 1;
    for (let i = 0; i < limit; i++) {
        if (!overflows()) return;
        steps[i]?.classList.add('kbar-squeezed');
    }
    // それでも入らないなら、形の名前のほうを引っ込める
    if (kept && overflows()) {
        kifuBarWazaElement.hidden = true;
        kifuBarElement.classList.remove('has-waza');
        for (const element of steps) element?.classList.remove('kbar-squeezed');
    }
}

// ---- 盤の上の演出 ----

/**
 * マスの中心（#board-stage の左上から見た位置）と一辺の長さ。
 * offsetLeft / clientWidth は変形の影響を受けないので、盤を180度回していてもこの値でよい
 * （演出も #board-stage の中にあり、盤と一緒に回る）。
 */
function wazaMetrics(x, y) {
    const cell = boardElement.clientWidth / 9;
    const border = (boardElement.offsetWidth - boardElement.clientWidth) / 2;
    return {
        x: boardElement.offsetLeft + border + (x + 0.5) * cell,
        y: boardElement.offsetTop + border + (y + 0.5) * cell,
        cell,
        border,
    };
}

/** 盤の上の飾り（枠・当たりの線・囲いの光り）だけ消す。盤の外の札は残す */
function clearWazaBoardFx() {
    wazaFxTimers.forEach(clearTimeout);
    wazaFxTimers = [];
    if (wazaFxElement) wazaFxElement.textContent = '';
}

function clearWazaEffect() {
    clearWazaBoardFx();
    wazaFxPlayer = null;
    if (wazaFudaSlotElement) wazaFudaSlotElement.textContent = '';
}

function wazaLater(ms, run) {
    wazaFxTimers.push(setTimeout(run, ms));
}

function wazaPlace(className, point) {
    const node = document.createElement('div');
    node.className = className;
    node.style.left = `${point.x}px`;
    node.style.top = `${point.y}px`;
    wazaFxElement.appendChild(node);
    return node;
}

/** 当たりの線。1マス=40 の抽象座標で引くのは renderThreatLines() と同じ。色は金（赤は警告線が使う） */
function wazaDrawLines(from, targets, point) {
    const CELL = 40;
    const HALF = CELL / 2;
    const EDGE = 16;
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', 'waza-lines');
    svg.setAttribute('viewBox', `0 0 ${CELL * 9} ${CELL * 9}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.left = `${boardElement.offsetLeft + point.border}px`;
    svg.style.top = `${boardElement.offsetTop + point.border}px`;
    svg.style.width = `${point.cell * 9}px`;
    svg.style.height = `${point.cell * 9}px`;
    for (const target of targets) {
        const cx = from.x * CELL + HALF;
        const cy = from.y * CELL + HALF;
        const tx = target.x * CELL + HALF;
        const ty = target.y * CELL + HALF;
        const dx = tx - cx;
        const dy = ty - cy;
        const dist = Math.hypot(dx, dy) || 1;
        const length = Math.max(1, dist - EDGE * 2);
        for (const kind of ['halo', 'core']) {
            const line = document.createElementNS(svgNs, 'line');
            line.setAttribute('class', kind);
            line.setAttribute('x1', cx + (dx / dist) * EDGE);
            line.setAttribute('y1', cy + (dy / dist) * EDGE);
            line.setAttribute('x2', tx - (dx / dist) * EDGE);
            line.setAttribute('y2', ty - (dy / dist) * EDGE);
            line.style.strokeDasharray = String(length);
            line.style.setProperty('--waza-len', String(length));
            svg.appendChild(line);
        }
    }
    wazaFxElement.appendChild(svg);
}

function wazaAddDust(point) {
    for (let i = 0; i < 12; i++) {
        const angle = (i / 12) * Math.PI * 2 + 0.4;
        const radius = point.cell * (0.9 + (i % 3) * 0.34);
        const node = wazaPlace('waza-dust', point);
        node.style.setProperty('--waza-dx', `${(Math.cos(angle) * radius).toFixed(1)}px`);
        node.style.setProperty('--waza-dy', `${(Math.sin(angle) * radius - point.cell * 0.3).toFixed(1)}px`);
        node.style.animationDelay = `${i * 18}ms`;
    }
}

function wazaAddCutIn(entry) {
    const band = document.createElement('div');
    band.className = 'waza-cutin';
    const flip = document.createElement('span');
    flip.className = 'waza-cutin-flip';
    const inner = document.createElement('span');
    inner.className = 'waza-cutin-inner';
    const kana = document.createElement('span');
    kana.className = 'waza-cutin-kana';
    kana.textContent = entry.kana;
    const name = document.createElement('span');
    name.className = 'waza-cutin-name';
    name.textContent = entry.name;
    inner.append(kana, name);
    flip.appendChild(inner);
    band.appendChild(flip);
    wazaFxElement.appendChild(band);
}

/** 札に出す駒の字。囲いは玉、角換わりは角（交換した後は盤に角がいない） */
function wazaFudaKoma(hit, mark) {
    if (hit.kind === 'castle') return '玉';
    if (hit.id === 'kakugawari') return '角';
    const piece = mark && board[mark.y] ? board[mark.y][mark.x] : null;
    return piece ? (pieceNames[piece.type] || '') : '';
}

/**
 * 札の置き場所。盤の外に出すので、盤の駒は1枚も隠れない。
 * 既定は盤のすぐ下（棋譜バーに重なる）。そこが画面に入らないときだけ盤の上へ逃がす。
 */
function placeWazaFuda(fuda) {
    const boardArea = boardStageElement?.parentElement;
    fuda.style.bottom = '';
    fuda.style.top = `${WAZA_FUDA_GAP}px`;
    if (!boardArea || !wazaFudaSlotElement) return;

    // 🔴 札には出てくる動き（translateY）が乗るので、位置は札の矩形ではなく
    //    入れ物（高さ0・変形なし）の位置と offsetHeight で見る
    const slotTop = wazaFudaSlotElement.getBoundingClientRect().top;
    const height = fuda.offsetHeight;
    if (slotTop + WAZA_FUDA_GAP + height <= window.innerHeight - WAZA_FUDA_MARGIN) return;

    // 入れ物は盤のすぐ下にあるので、上に出す分は「盤の高さ＋盤との間隔」を戻す。
    // 間隔は CSS の margin なので実測する（同じ値を2か所に書かない）
    const gap = wazaFudaSlotElement.offsetTop - boardArea.offsetTop - boardArea.offsetHeight;
    const above = boardArea.offsetHeight + gap + WAZA_FUDA_GAP;
    // 上も入らない（盤より画面が狭い／広告の帯に重なる）ときは下のまま
    if (slotTop - above - height < WAZA_FUDA_TOP_MARGIN) return;
    fuda.style.top = '';
    fuda.style.bottom = `${above}px`;
}

function wazaAddFuda(hit, entry, isFirst, mark) {
    if (!wazaFudaSlotElement) return;
    const fuda = document.createElement('div');
    fuda.className = 'waza-fuda';
    const card = document.createElement('span');
    card.className = 'waza-fuda-card';
    const koma = document.createElement('span');
    koma.className = 'waza-fuda-koma';
    koma.textContent = wazaFudaKoma(hit, mark);
    const text = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'waza-fuda-name';
    name.textContent = entry.name;
    const sub = document.createElement('span');
    sub.className = 'waza-fuda-sub';
    sub.textContent = isFirst ? KifuCore.WAZA_FIRST_SUB : entry.sub;
    text.append(name, sub);
    card.append(koma, text);
    fuda.appendChild(card);
    wazaFudaSlotElement.appendChild(fuda);
    placeWazaFuda(fuda);
}

/** カットインを出すか。大技は標準でも出るが、同じ技は1局1回 */
function wazaCutInFires(hit) {
    if (hit.tier === 'big') {
        if (wazaFxLevel === 'loud') return true;
        if (wazaFxLevel === 'std') return !wazaCutInDone.has(hit.id);
        return false;
    }
    if (hit.tier === 'mid') return wazaFxLevel === 'loud';
    return false;
}

function showWazaEffect(hit, isFirst) {
    clearWazaEffect();
    if (!wazaFxElement || !boardElement) return;
    if (wazaFxLevel === 'none' || hit.tier === 'none') return;
    if (!boardElement.clientWidth) return;

    const entry = wazaEntryOf(hit.id);
    const squares = hit.squares || [];
    // 光らせるマスが無い技（角換わり）は、盤に飾りを出さず札だけ出す
    const mark = squares[0];
    if (!entry) return;

    const point = mark ? wazaMetrics(mark.x, mark.y) : null;
    if (point) wazaFxElement.style.setProperty('--waza-cell', `${point.cell}px`);
    const hold = (WAZA_HOLD_MS[hit.tier] || 5000) + (isFirst ? WAZA_HOLD_FIRST_MS : 0);
    wazaFxElement.style.setProperty('--waza-hold', `${hold}ms`);
    wazaFudaSlotElement?.style.setProperty('--waza-hold', `${hold}ms`);
    wazaFxPlayer = hit.player;
    wazaFxPly = kifuCurrentPly();

    const useCutIn = Boolean(point) && wazaCutInFires(hit);
    if (useCutIn) {
        wazaCutInDone.add(hit.id);
        wazaAddCutIn(entry);
    }

    // 🔴 札はここで作りきる。盤の飾りと同じタイマーに載せると、カットインが出ている
    //    950ms のあいだに盤へ触れただけで生成ごと消える。盤の外なので同時に出てよい
    wazaAddFuda(hit, entry, isFirst, mark);
    if (!point) return;

    wazaLater(useCutIn ? 950 : 0, () => {
        if (hit.kind === 'castle') {
            // 玉から1枚ずつ。周りの歩・桂・香は面を染めずに光だけ、金・銀・玉のあとにまとめて
            const image = pieceDisplayMode === 'image' ? ' image' : '';
            [...squares, ...(hit.around || [])].forEach((square, index) => {
                const isAround = index >= squares.length;
                const metrics = wazaMetrics(square.x, square.y);
                const shape = (board[square.y][square.x]?.owner === GOTE ? ' gote' : '') + image;
                const delay = `${isAround ? squares.length * 140 + 60 : index * 140}ms`;
                if (!isAround) wazaPlace(`waza-kin${shape}`, metrics).style.animationDelay = delay;
                const glint = wazaPlace(`waza-glint${shape}`, metrics);
                glint.style.setProperty('--waza-delay', delay);
                glint.appendChild(document.createElement('b'));
            });
        } else {
            wazaPlace('waza-ring', point);
            wazaPlace('waza-frame', point);
        }
        const targets = hit.kind === 'castle' ? [] : squares.slice(1);
        if (targets.length > 0) {
            wazaDrawLines(mark, targets, point);
            // 両王手の2枚目も、枠で囲んで玉へ線を引く
            (hit.alsoFrom || []).forEach(from => {
                wazaPlace('waza-frame', wazaMetrics(from.x, from.y));
                wazaDrawLines(from, targets, point);
            });
            targets.forEach((target, index) => {
                wazaLater(120 + index * 70, () => wazaPlace('waza-target', wazaMetrics(target.x, target.y)));
            });
        }
        if (useCutIn) wazaAddDust(point);
    });
}

// ---- 手筋帳（端末ごと。図鑑のUIは作らない） ----

function wazaBookRead() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_WAZA_BOOK);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        return {};
    }
}

/** はじめて出した技なら記録して true。設定が「なし」でも記録は付ける */
function wazaMarkFirstUse(id) {
    const book = wazaBookRead();
    if (book[id]) return false;
    book[id] = new Date().toISOString().slice(0, 10);
    try {
        localStorage.setItem(STORAGE_KEY_WAZA_BOOK, JSON.stringify(book));
    } catch (error) {
        /* 保存できなくても対局は止めない */
    }
    return true;
}

/**
 * いま指した手に名前が付いていたら、記録して演出を出す。
 * 🔴 renderKifuBar() は ＜＞ の巻き戻し・棋譜の読み込み・保存局面の復元でも呼ばれるので、
 *    「前回より1手だけ伸びた」ときにしか鳴らさない。
 */
function maybeShowWaza() {
    if (!wazaAvailable()) return;
    const moves = kifuAllMoves().slice();
    const previous = wazaSeenMoves;
    wazaSeenMoves = moves;

    // 前回の並びが今回の頭とそっくり同じか（＝同じ対局の続きか）
    const sameGame = previous !== null
        && previous.length <= moves.length
        && previous.every((usi, i) => usi === moves[i]);
    if (!sameGame) {
        // 新規対局・棋譜の読み込み・枝分かれ・通信対戦の次の対局。カットインの数え直しもここで。
        // 局面が別物になったので、出しっぱなしの演出は残さない
        clearWazaEffect();
        wazaCutInDone = new Set();
        return;
    }
    if (moves.length !== previous.length + 1) {
        // 一括で入ったときは鳴らさない。ただし ＜ で手前に戻ったなら、
        // いまの局面より先の技の札が残ってしまうので消す
        if (wazaFxPlayer && kifuCurrentPly() < wazaFxPly) clearWazaEffect();
        return;
    }

    const scan = wazaScanCached();
    // 🔴 ふつうは自分が指した手の名前だけだが、角換わりは相手が取り返した手でも自分に付く
    const hit = scan ? KifuCore.wazaHitAt(scan, moves.length, wazaOwnSides()) : null;
    if (!hit) {
        // 演出を出した側がもう一度指したのに名前が無いなら、前の演出は消す（古い枠を残さない）。
        // 🔴 相手の手では消さない。将棋盤モードは両方が「自分」なので、ここを wazaOwnSides()
        //    で見ると相手が1手指しただけで札が消える
        const mover = kifuNotationEntries()[moves.length - 1]?.player;
        if (mover && mover === wazaFxPlayer) clearWazaEffect();
        return;
    }

    const isFirst = wazaMarkFirstUse(hit.id);
    track('waza_shown', { waza: hit.id, kind: hit.kind, tier: hit.tier, fx_level: wazaFxLevel });
    if (isFirst) track('waza_first', { waza: hit.id });

    // 🔴 その手で対局が終わるときは盤に何も出さない。AI対戦・将棋盤では結果ダイアログが
    //    先に全面に出て隠れ、通信対戦だけ一瞬ちらつく。名前は対局結果のまとめに載る
    if (gameOver) return;
    showWazaEffect(hit, isFirst);
}

function resetWazaState() {
    wazaScanCache = { key: null, scan: null };
    wazaSeenMoves = null;
    wazaCutInDone = new Set();
    clearWazaEffect();
}

/** 保存値（未保存なら「標準」）を状態とセレクトに反映する */
function applyWazaFxPreference(saved) {
    wazaFxLevel = WAZA_FX_LEVELS.includes(saved) ? saved : 'std';
    if (wazaFxSelect) wazaFxSelect.value = wazaFxLevel;
}

/** 囲い・戦法のうち、最後に完成した1つ（片美濃と本美濃を並べても同じ囲いの途中経過なので） */
function lastWazaOf(entries, kind) {
    return entries
        .filter(entry => entry.kind === kind)
        .reduce((best, entry) => (!best || entry.firstPly > best.firstPly ? entry : best), null);
}

/**
 * 対局結果に出す並び。大技と頭金を先に、次に囲い、戦法、小技。
 * 囲いと戦法は「最後に完成した1つ」だけを出す。
 */
function wazaResultEntries(entries) {
    const rank = entry => {
        if (entry.kind === 'strategy') return 2;
        if (entry.tier === 'big' || entry.tier === 'none') return 0;
        if (entry.tier === 'mid') return 1;
        return 3;
    };
    const lastCastle = lastWazaOf(entries, 'castle');
    const lastStrategy = lastWazaOf(entries, 'strategy');
    return entries
        .filter(entry => entry.kind === 'tesuji' || entry === lastCastle || entry === lastStrategy)
        .sort((a, b) => (rank(a) - rank(b)) || (a.firstPly - b.firstPly));
}

/**
 * 結果に添える AI の形。AI対戦だけで、戦法を優先し、無ければ囲い（どちらも最後に完成した1つ）。
 * AIが作戦の戦法を組めていれば、あとで飛車を振り直していてもその戦法を出す（選んだ戦法と札をそろえる）。
 * 角換わりは除く。技の判定が両者に付ける形なので、AIの札にしても自分の札と同じ名前が並ぶだけになる
 * （除いてから選ぶので、棒銀のあとに角を交換した対局でも棒銀が出る）。
 * 共有された棋譜は両方の手を「この対局で出した技」に出しているので、ここでは足さない
 */
function resultFoeWaza(scan) {
    if (gameMode !== 'ai' || isViewingSharedKifu) return null;
    const entries = KifuCore.summarizeWaza(scan, [getAIPlayer()]).filter(entry => entry.id !== 'kakugawari');
    return entries.find(entry => entry.kind === 'strategy' && entry.id === aiPlan?.id)
        || lastWazaOf(entries, 'strategy') || lastWazaOf(entries, 'castle');
}

function resultWazaChip(id, label, isFoe) {
    const chip = document.createElement('a');
    chip.className = isFoe ? 'result-waza-chip is-foe' : 'result-waza-chip';
    chip.href = `/waza/${id.replace(/_/g, '-')}/`; // 解説ページのURLは id の _ を - にしたもの
    chip.textContent = label;
    return chip;
}

/**
 * 対局結果の「この対局で出した技」。押すとその技の解説ページへ。
 * 札は何枚でも1列に並べ、はみ出す分は横にスクロールさせる（縦を伸ばさないため）。
 * AI対戦では最後に AI の札を1枚足す。自分の技が無い対局でも、AIの札だけで欄を出す
 */
function renderResultWaza() {
    if (!gameResultWazaElement || !gameResultWazaChipsElement) return;
    const scan = wazaScanCached();
    const owners = wazaOwnSides();
    let entries = [];
    let foe = null;
    try {
        if (scan && owners.length > 0) entries = wazaResultEntries(KifuCore.summarizeWaza(scan, owners));
        if (scan) foe = resultFoeWaza(scan);
    } catch (error) {
        entries = [];
        foe = null;
    }
    const chips = entries.map(entry => resultWazaChip(entry.id, wazaEntryOf(entry.id)?.name || '', false));
    if (foe) chips.push(resultWazaChip(foe.id, `AI：${wazaEntryOf(foe.id)?.name || ''}`, true));
    const before = gameResultWazaChipsElement.textContent;
    gameResultWazaChipsElement.replaceChildren(...chips);
    gameResultWazaElement.hidden = chips.length === 0;
    // 開いたまま描き直したとき（COM戦の返事・詰みの1手の組み直し）だけ、中身が変わっていれば先頭に戻してぼかしを付け直す。
    // 開くときは showGameOverDialog が先頭に戻し、ぼかしは開いたあと syncResultSplitLayout が付ける。
    // 🔴 閉じている間に幅を測らないこと（何も測れないのに、終局の操作の中でレイアウトを1回余計に計算させる）
    if (gameOverDialog.style.display !== 'flex') return;
    if (gameResultWazaChipsElement.textContent !== before) gameResultWazaChipsElement.scrollLeft = 0;
    syncResultWazaFade();
}

/**
 * 札の列が横にはみ出しているとき、続きがある側の端をぼかす（style.css の .is-fade-start / .is-fade-end）。
 * 幅は表示してからでないと測れないので、ダイアログを開いたあとと画面の大きさが変わったときにも呼ぶ
 * （syncResultSplitLayout から）
 */
function syncResultWazaFade() {
    const row = gameResultWazaChipsElement;
    if (!row) return;
    const max = row.scrollWidth - row.clientWidth;
    row.classList.toggle('is-fade-start', max > 1 && row.scrollLeft > 1);
    row.classList.toggle('is-fade-end', max > 1 && row.scrollLeft < max - 1);
}

function renderKifuBar() {
    if (!kifuBarEnabled()) return;
    const entries = kifuNotationEntries();
    const shown = kifuCurrentPly();

    if (shown <= 0) {
        // 開始局面のときは「0手目:」ではなく「開始局面」とだけ出す（設計書 §4）
        kifuBarCountWrapElement.hidden = true;
        kifuBarMoveElement.textContent = '開始局面';
    } else {
        kifuBarCountWrapElement.hidden = false;
        kifuBarCountElement.textContent = String(shown);
        const entry = entries[shown - 1];
        kifuBarMoveElement.textContent = entry ? KifuCore.compactNotation(entry.text) : '';
    }
    // 終局後に「手番：あなた」と出したままだと「まだ指せる」と読めてしまう。
    // 終わったことだけを出す（＜＞で途中の局面に戻れば gameOver は false に戻る）
    if (kifuBarTurnLabelElement) kifuBarTurnLabelElement.hidden = gameOver;
    kifuBarNextElement.textContent = gameOver ? '対局終了' : kifuBarTurnLabel();

    renderWazaBar(shown);
    fitKifuBar();

    if (kifuBarOpen) renderKifuList(entries);
    updateKifuActions();
    updateKifuViewHead();

    // 🔴 詰みで終わった手だけは、結果ダイアログが saveCurrentState() より先に組まれるので、
    //    その時点では最後の1手が棋譜に入っていない（頭金がまとめから抜ける）。ここで組み直す
    if (gameOverDialog && gameOverDialog.style.display === 'flex') renderResultWaza();

    // 4モードとも毎手ここを通るので、盤の演出の入口もここに置く
    maybeShowWaza();
}

/**
 * 棋譜バーの下のボタン（共有・出力／読み込み）の出し分け。
 * まだ1手も指していない開始局面では共有できる棋譜がないので、共有・出力は出さない
 * （押しても中身のないURLになるだけ）。並べる列数も残ったボタンに合わせる。
 */
function updateKifuActions() {
    if (!kifuActionsElement) return;
    const hasKifu = kifuTotalPlies() > 0;
    kifuActionsElement.classList.toggle('is-no-share', !hasKifu);
    // 通信対戦は読み込みを CSS で消しているので、共有まで消えると枠だけが残る
    kifuActionsElement.classList.toggle('is-empty', !hasKifu && !canImportKifu());
}

function renderKifuList(entries) {
    if (!kifuListElement) return;
    if (kifuListRenderedFor !== entries) {
        const fragment = document.createDocumentFragment();
        // まだ1手も指していない開始局面は、空の枠だけが残って壊れて見えるので一言出す。
        // 手が並んでいないあいだは一覧（role="list"）ではないので role も外す
        if (entries.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'kempty';
            empty.textContent = 'まだ棋譜がありません';
            fragment.appendChild(empty);
            kifuListElement.removeAttribute('role');
        } else {
            kifuListElement.setAttribute('role', 'list');
        }
        entries.forEach(entry => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'kmove';
            button.dataset.ply = String(entry.ply);
            const number = document.createElement('span');
            number.className = 'kmove-n';
            number.textContent = String(entry.ply);
            const text = document.createElement('span');
            text.textContent = entry.text;
            button.appendChild(number);
            button.appendChild(text);
            fragment.appendChild(button);
        });
        kifuListElement.replaceChildren(fragment);
        kifuListRenderedFor = entries;
    }
    kifuListElement.classList.toggle('is-readonly', !canJumpInKifu());
    highlightKifuList();
}

function highlightKifuList() {
    if (!kifuListElement) return;
    const current = kifuCurrentPly();
    for (const button of kifuListElement.children) {
        button.classList.toggle('is-current', Number(button.dataset.ply) === current);
    }
}

function scrollKifuListToCurrent() {
    if (!kifuListElement) return;
    const current = kifuListElement.querySelector('.kmove.is-current');
    if (!current) return;
    const listRect = kifuListElement.getBoundingClientRect();
    const rect = current.getBoundingClientRect();
    kifuListElement.scrollTop +=
        (rect.top - listRect.top) - (kifuListElement.clientHeight - rect.height) / 2;
}

function setKifuBarOpen(open) {
    if (!kifuBarEnabled()) return;
    kifuBarOpen = open;
    kifuBarElement.classList.toggle('is-open', open);
    kifuBarBodyElement.hidden = !open;
    kifuBarHeadElement.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
        closeKifuShareSheet();
        renderKifuBar();
        // 開いたときは、いま見ている手が見える位置まで送る
        requestAnimationFrame(scrollKifuListToCurrent);
    }
}

function openKifuBar() {
    setKifuBarOpen(true);
}

function jumpToKifuPly(ply) {
    if (!Number.isFinite(ply) || ply < 0 || ply >= moveHistory.length) return;
    restoreState(ply);
    if (gameMode === TSUME_MODE) tsumeBridge.syncFromHistory();
}

/**
 * 通知バーの副題を、いま見ている局面に合わせて書き換える。
 * 「駒を動かせば指せる」ことをここで教えるのが要点（ボタンを押さなくても始められるため）。
 */
function updateKifuViewHead() {
    if (!isSharedKifuLink || !kifuViewSubElement) return;
    const total = kifuTotalPlies();
    const finished = Boolean(moveHistory[currentHistoryIndex] && moveHistory[currentHistoryIndex].gameOver);
    const from = Math.max(currentHistoryIndex, 0);
    const where = from === 0 ? '開始局面' : `${from}手目`;
    // 終局した局面では指せないので、戻れば指せることを伝える
    kifuViewSubElement.textContent = finished
        ? `${total}手・${where}（終局）。戻ればその局面から指せます`
        : `${total}手・駒を動かすと${where}から指せます`;
}

// ---- 共有 ----

/** 共有先はいつも AI対戦ページ（/）。新しいページは作らない（設計書 §6） */
function buildKifuUrl(encoded, moveIndex) {
    const url = new URL('/', window.location.origin);
    url.searchParams.set('k', encoded);
    url.searchParams.set('m', String(Math.max(moveIndex, 0)));
    return url.toString();
}

function buildKifuShareUrl() {
    const encoded = KifuCore.encodeKifuParam(kifuAllMoves(), gameInitialPosition());
    if (encoded === null) return null;
    // 共有シートは「いま見ている局面」で開く（設計書 §6）。対局後の共有（buildResultShareUrl）が
    // 最終手を入れるのと違うのはこのため
    return buildKifuUrl(encoded, kifuCurrentPly());
}

function openKifuShareSheet() {
    const url = buildKifuShareUrl();
    if (!url) {
        showKifuToast('この棋譜は共有できませんでした。');
        return;
    }
    kifuShareUrlElement.textContent = url.replace(/^https?:\/\//, '');
    kifuShareUrlElement.dataset.url = url;
    setKifuBarOpen(false);
    kifuShareSheetElement.hidden = false;
}

function closeKifuShareSheet() {
    if (kifuShareSheetElement) kifuShareSheetElement.hidden = true;
}

function flashKifuButtonLabel(labelElement, message) {
    if (!labelElement) return;
    if (kifuCopyFeedbackTimer) clearTimeout(kifuCopyFeedbackTimer);
    const original = labelElement.dataset.label || labelElement.textContent;
    labelElement.dataset.label = original;
    labelElement.textContent = message;
    kifuCopyFeedbackTimer = setTimeout(() => {
        labelElement.textContent = original;
        kifuCopyFeedbackTimer = null;
    }, 1800);
}

async function copyKifuText(text, labelElement) {
    try {
        await navigator.clipboard.writeText(text);
        flashKifuButtonLabel(labelElement, 'コピーしました');
    } catch (error) {
        console.error('コピーに失敗しました:', error);
        showKifuToast('コピーできませんでした。長押しで選択してコピーしてください。');
    }
}

/** KIF に書く対局者名。AI対戦は難易度まで入れる（設計書 §8） */
function kifuPlayerNames() {
    if (gameMode === 'ai') {
        const label = `将棋Web（${getDifficultyLabel(aiDifficulty)}）`;
        return aiPlayerSide === SENTE
            ? { sente: 'あなた', gote: label }
            : { sente: label, gote: 'あなた' };
    }
    return { sente: sideName(SENTE), gote: sideName(GOTE) };
}

function buildKifText() {
    const names = kifuPlayerNames();
    return KifuCore.formatKif(kifuAllMoves(), {
        initialPosition: gameInitialPosition(),
        senteName: names.sente,
        goteName: names.gote,
        date: new Date(),
    });
}

function downloadKifFile() {
    // KIF は Shift_JIS が慣例だが、ブラウザだけで変換できないので UTF-8 で出す
    // （最近の棋譜ソフトは UTF-8 も読める）
    const now = new Date();
    const stamp =
        `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}` +
        `-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const blob = new Blob([buildKifText()], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `shogi-${stamp}.kif`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function shareKifuTo(service) {
    const url = kifuShareUrlElement?.dataset.url;
    if (!url) return;
    // 「▼ 棋譜はこちら」と重ならないよう、見出しは「棋譜」ではなく「指した将棋」にする
    const head = `将棋Webで指した将棋（${kifuTotalPlies()}手）`;
    if (service === 'x') {
        const share = new URL('https://twitter.com/intent/tweet');
        // 対局後の共有と同じ理由でURLは本文に入れる（buildResultShareText のコメント参照）
        share.searchParams.set('text', `${head}\n\n▼ 棋譜はこちら\n${url}\n\n#将棋Web`);
        openShareWindow(share.toString());
        return;
    }
    const share = new URL('https://social-plugins.line.me/lineit/share');
    share.searchParams.set('url', url);
    share.searchParams.set('text', `${head}\n\n▼ 棋譜はこちら`);
    openShareWindow(share.toString());
}

// ---- 読み込み ----

function openKifuImportModal() {
    if (!kifuImportModal) return;
    // 🔴 通信対戦の盤はサーバーが持っている。ここで別の棋譜を載せると、相手が次に指すまで
    // 手元だけ違う局面になる。読み込みは自分の対局（AI対戦・将棋盤）だけ
    if (!canImportKifu()) return;
    kifuImportParsed = null;
    kifuImportTextElement.value = '';
    kifuImportDetectElement.hidden = true;
    kifuImportDetectElement.classList.remove('is-error');
    kifuImportApplyButton.disabled = true;
    openFriendModal(kifuImportModal);
    kifuImportTextElement.focus();
}

/** 貼られた瞬間に形式と手数を出す。🔴 読めないときは必ず理由を出す（設計書 §9） */
function handleKifuImportInput() {
    const text = kifuImportTextElement.value;
    if (text.trim() === '') {
        kifuImportParsed = null;
        kifuImportDetectElement.hidden = true;
        kifuImportApplyButton.disabled = true;
        return;
    }
    const parsed = KifuCore.parseKifuText(text);
    kifuImportParsed = parsed.ok ? parsed : null;
    kifuImportDetectElement.hidden = false;
    kifuImportDetectElement.textContent = KifuCore.describeParsed(parsed);
    kifuImportDetectElement.classList.toggle('is-error', !parsed.ok);
    kifuImportApplyButton.disabled = !parsed.ok;
}

function applyKifuImport() {
    if (!kifuImportParsed) return;
    const moves = kifuImportParsed.moves;
    closeFriendModals();
    // 別の棋譜に入れ替わるので、共有リンクの見出しとURLは片付ける
    exitKifuView();
    stripKifuParamsFromUrl();
    // 読み込んだら棋譜を表示するだけ。対局は始めない（設計書 §9）。
    // 遊びかけの対局は上書きしないので、読み込みをやめても消えない
    enterKifuView(moves.length, '読み込まれた棋譜');
    loadKifuIntoBoard(moves, moves.length, 'imported', kifuImportParsed.initialPosition);
    showKifuToast(`${moves.length}手の棋譜を読み込みました。駒を動かすとその局面から指し継げます。`);
}

// ---- 手順を盤に載せる ----

/**
 * 手順を頭から並べ直して、指定の手数の局面を表示する。対局は始めない。
 * 失敗したら false（呼び出し側が案内に落とす）。
 */
function loadKifuIntoBoard(moves, showIndex, source = 'shared', initialPosition) {
    isViewingSharedKifu = true;
    initializeBoard(); // AIは isViewingSharedKifu のガードで動かない
    currentInitialPosition = KifuCore.normalizeInitialPosition(initialPosition);
    if (recordedGame) recordedGame.source = source;

    let replay;
    try {
        replay = KifuCore.replayUsiMoves(moves, undefined, currentInitialPosition);
    } catch (error) {
        console.error('棋譜を並べ直せませんでした:', error);
        return false;
    }
    applyReplayToHistory(replay);
    restoreState(Math.min(Math.max(showIndex, 0), moveHistory.length - 1));
    openKifuBar();
    return replay.ok;
}

// ---- この局面から指す（設計書 §11） ----

const KIFU_BRANCH_CHIP_ATTRIBUTES = { side: 'branchSide', foe: 'branchFoe' };

function setKifuBranchChoice(key, value) {
    kifuBranchChoice[key] = value;
    const attribute = KIFU_BRANCH_CHIP_ATTRIBUTES[key];
    if (!attribute) return;
    const selector = key === 'side' ? '[data-branch-side]' : '[data-branch-foe]';
    kifuBranchModal.querySelectorAll(selector).forEach(chip => {
        chip.classList.toggle('is-on', chip.dataset[attribute] === value);
    });
    if (key === 'foe') syncKifuBranchRows();
}

/** 相手がAIのときだけ「強さ」を選ばせる。自分で両方なら選ぶものが無い */
function syncKifuBranchRows() {
    if (kifuBranchLevelRow) kifuBranchLevelRow.hidden = kifuBranchChoice.foe !== 'ai';
    // 将棋盤モードで「自分で両方」を選んでいる間は、手番を決める意味がない
    if (kifuBranchSideRow) kifuBranchSideRow.hidden = kifuBranchChoice.foe !== 'ai';
}

/**
 * 「強さ」の選択肢を作る。解放済みのレベルだけを出す（＝いまAI対戦で選べる強さ）。
 * 🔴 既存の難易度モーダルは選んだ瞬間に対局を消して初期化するので、そちらの経路は使わない。
 */
function renderKifuBranchLevels() {
    if (!kifuBranchLevelsElement) return;
    kifuBranchLevelsElement.textContent = '';
    const unlockedLevels = getUnlockedLevels();
    DIFFICULTY_LEVELS.forEach(def => {
        if (!isLevelUnlocked(def.value, unlockedLevels)) return;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip';
        chip.dataset.branchLevel = def.value;
        chip.textContent = def.label;
        chip.classList.toggle('is-on', def.value === kifuBranchChoice.difficulty);
        chip.setAttribute('aria-pressed', def.value === kifuBranchChoice.difficulty ? 'true' : 'false');
        kifuBranchLevelsElement.appendChild(chip);
    });
}

function setKifuBranchLevel(value) {
    if (!isValidDifficulty(value) || !isLevelUnlocked(value)) return;
    kifuBranchChoice.difficulty = value;
    renderKifuBranchLevels();
}

function openKifuBranchModal() {
    if (!kifuBranchModal) return;
    const from = Math.max(currentHistoryIndex, 0);
    kifuBranchTitleElement.textContent = from === 0 ? '開始局面から指す' : `${from}手目から指す`;
    kifuBranchFoeAiButton.textContent = 'AIと対戦';
    if (kifuBranchStartButton) {
        kifuBranchStartButton.textContent = from === 0 ? '開始局面から指す' : `${from}手目から指す`;
    }
    kifuBranchChoice.difficulty = aiDifficulty;
    // 駒落ちの「減らさない側」は印まで付けると幅360pxで2行に割れるので、印は平手だけ
    const handicapped = gameInitialPosition().handicap !== 'none';
    kifuBranchModal.querySelectorAll('[data-branch-side]').forEach(chip => {
        const side = chip.dataset.branchSide;
        chip.textContent = handicapped ? ownSideName(side) : `${side === SENTE ? '☗' : '☖'} ${sideName(side)}`;
    });
    setKifuBranchChoice('side', aiPlayerSide);
    // 将棋盤モードの既定は「自分で両方」。そのページに居る＝両方指すつもりで来ているため
    setKifuBranchChoice('foe', gameMode === 'pvp' ? 'self' : 'ai');
    renderKifuBranchLevels();
    openFriendModal(kifuBranchModal);
}

/** 🔴 その場で履歴を切る。切らないと scheduleAIMoveIfNeeded のガードでAIが指し始めない */
function truncateHistoryToCurrent() {
    moveHistory = moveHistory.slice(0, currentHistoryIndex + 1);
    positionHistory = positionHistory.slice(0, currentHistoryIndex + 1);
    checkHistory = checkHistory.slice(0, currentHistoryIndex + 1);
    usiMoveHistory = usiMoveHistory.slice(0, currentHistoryIndex);
    kifuReplayCache = { key: null, replay: null, entries: [] };
}

/** 🔴 ?k= と &m= を落とす。残すとリロードで棋譜表示に戻り、指した手が消えたように見える */
function stripKifuParamsFromUrl() {
    try {
        const url = new URL(window.location.href);
        if (!url.searchParams.has('k') && !url.searchParams.has('m') && !url.searchParams.has('start')) return;
        url.searchParams.delete('k');
        url.searchParams.delete('m');
        url.searchParams.delete('start');
        history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    } catch (error) {
        console.error('URLの整理に失敗しました:', error);
    }
}

/**
 * 別のページで指し継ぐときの受け渡し。好みは localStorage 経由で伝わるので、
 * URLには手順（k）と手数（m）と「閲覧ではなく対局」の印（start=1）だけ載せる。
 */
function jumpToOtherModeAndPlay(path) {
    const encoded = KifuCore.encodeKifuParam(usiMoveHistory.slice(0, currentHistoryIndex), gameInitialPosition());
    if (encoded === null) {
        showKifuToast('この局面から指し始められませんでした。');
        return false;
    }
    // 移動先で読み直されるので、選んだ手番と強さは先に保存しておく
    saveToLocalStorage();
    window.location.href = `${path}?k=${encoded}&m=${currentHistoryIndex}&start=1`;
    return true;
}

function startPlayingFromCurrentPosition() {
    const wantsAi = kifuBranchChoice.foe === 'ai';
    if (wantsAi && isValidDifficulty(kifuBranchChoice.difficulty)) {
        // 🔴 難易度モーダル側のハンドラは対局を消して初期化するので、ここでは直接入れる
        aiDifficulty = kifuBranchChoice.difficulty;
        renderDifficultyUi();
    }
    if (wantsAi) {
        aiPlayerSide = kifuBranchChoice.side;
        updateAiPlayerSideRadios(aiPlayerSide);
    }

    // 「自分で両方」は将棋盤モードそのもの、AI対戦はAI対戦ページそのものなので、
    // 足りないほうのページへ移す（設計書 §11）
    if (gameMode === 'ai' && !wantsAi) {
        jumpToOtherModeAndPlay('/board/');
        return;
    }
    if (gameMode === 'pvp' && wantsAi) {
        jumpToOtherModeAndPlay('/');
        return;
    }

    closeFriendModals();
    truncateHistoryToCurrent();
    isViewingSharedKifu = false;
    resetLocalClock();
    exitKifuView();

    applyBoardOrientation();
    stripKifuParamsFromUrl();

    renderBoard();
    renderCapturedPieces();
    updateInfo();
    updateHistoryButtons();
    saveToLocalStorage();
    scheduleAIMoveIfNeeded();
    setKifuBarOpen(false);
}

/**
 * 棋譜を見ている途中で駒を動かしたときに、その1手で対局へ切り替える。
 * ボタンを押さなくても指し継げるのが既定の動き（設計書 §11）。
 * @returns {string} 画面に出す案内の文。呼び出し側が clearMoveHint() より後で出す
 */
function beginPlayFromKifu(side) {
    const from = Math.max(currentHistoryIndex, 0);
    gameStartedFrom = 'kifu'; // 途中局面から指し継ぐので initializeBoard を通らない
    isViewingSharedKifu = false;
    aiPlan = null; // 指し継いだ対局では作戦を使わない
    exitKifuView();
    stripKifuParamsFromUrl();

    // AI対戦では、動かした側が「あなた」になる。盤も自分側が手前に回る
    const playingAsAi = gameMode === 'ai';
    if (playingAsAi) {
        aiPlayerSide = side;
        updateAiPlayerSideRadios(aiPlayerSide);
    }
    resetLocalClock();
    applyBoardOrientation();

    setKifuBarOpen(false);

    // 盤が回る理由を添えておかないと事故に見える
    const where = from === 0 ? '開始局面' : `${from}手目`;
    const who = playingAsAi
        ? `（あなた：${ownSideName(side)}／AI：${getDifficultyLabel(aiDifficulty)}）`
        : '';
    return `${where}から対局を始めました${who}`;
}

// ---- 棋譜を見ている画面（共有リンク・読み込みの両方。設計書 §6） ----

/** @param {string} title 「共有された棋譜」または「読み込まれた棋譜」 */
function enterKifuView(totalMoves, title) {
    isSharedKifuLink = true;
    document.body.classList.add('kifu-shared');
    if (kifuViewHeadElement) kifuViewHeadElement.hidden = false;
    if (kifuViewTitleElement) kifuViewTitleElement.textContent = title;
    // k に入っているのは指し手だけ。難易度や日付は分からないので手数だけ出す
    if (kifuViewSubElement) kifuViewSubElement.textContent = `${totalMoves}手`;
    if (kifuRestartViewButton) kifuRestartViewButton.style.display = 'inline-block';
    applyBoardOrientation();
}

function exitKifuView() {
    // 🔴 早期returnを入れないこと。読めない k= で開いたときは、描画前に付けた
    // body.kifu-shared（モードタブ・難易度・新規対局を隠す）だけが残っていて
    // isSharedKifuLink は false のまま。そこで抜けると操作できない画面が残る
    isSharedKifuLink = false;
    document.body.classList.remove('kifu-shared');
    if (kifuViewHeadElement) kifuViewHeadElement.hidden = true;
    if (kifuRestartViewButton) kifuRestartViewButton.style.display = 'none';
}

/** 盤に重ねる案内を、理由の説明として出す（4秒で引っ込む既存の仕組みを使う） */
function showKifuToast(message) {
    setMoveHint({ text: message, attackers: [], kingPos: null }, null, { force: true });
}

const OPPONENT_TURN_NOTICE = 'ここは相手の手番です。＜ ＞ で自分の手番の局面に移ると指せます';

/**
 * 🔴 過去の局面に戻っていて、そこが相手の手番か。
 * この局面では自分もAIも指せないので、何も言わないと「AIが動かない」に見える。
 * 最新局面でAIが考えている最中は該当しない（そこは「思考中」表示の担当）。
 */
function isStuckOnOpponentTurn() {
    if (gameMode !== 'ai' || isOnlineMode() || gameOver || isViewingSharedKifu) return false;
    if (currentHistoryIndex >= moveHistory.length - 1) return false;
    return currentPlayer !== aiPlayerSide;
}

/**
 * 上の局面に着いたときの案内。＜＞・棋譜一覧で着地した時点と、駒に触れた時点の両方で出す。
 * 設定の「王手の詳細を盤面に表示」（動かせない理由の案内も兼ねる）がOFFでも出す（親切な案内ではなく理由の説明のため。設計書 §10）。
 */
function noticeOpponentTurnIfStuck() {
    if (!isStuckOnOpponentTurn()) return;
    showKifuToast(OPPONENT_TURN_NOTICE);
}

/** /?k=… で開いたときの起動。読めなければ、ふつうの対局画面に落とす（設計書 §6） */
function bootSharedKifu(params) {
    const startImmediately = params.get('start') === '1';
    const decoded = KifuCore.decodeKifuData(params.get('k'));
    const moves = decoded?.moves;

    loadPreferencesOnlyFromLocalStorage();

    if (!moves) {
        exitKifuView();
        isViewingSharedKifu = false;
        stripKifuParamsFromUrl();
        if (!loadFromLocalStorage()) initializeBoard();
        showKifuToast('棋譜を読み取れませんでした。リンクが途中で切れている可能性があります。');
        return;
    }

    const showIndex = KifuCore.clampMoveIndex(params.get('m'), moves.length);
    // 盤の向きを先手側に固定してから並べる（初期化の途中で上下が入れ替わらないように）
    if (!startImmediately) enterKifuView(moves.length, '共有された棋譜');
    loadKifuIntoBoard(moves, showIndex, 'shared', decoded.initialPosition);

    if (startImmediately) {
        // 別のモードの「この局面から指す」から移ってきた場合。そのまま対局として続ける。
        // 手番と強さは移る前に保存されているので、読み込んだ好みをそのまま使う
        kifuBranchChoice = {
            side: aiPlayerSide,
            foe: gameMode === 'ai' ? 'ai' : 'self',
            difficulty: aiDifficulty,
        };
        startPlayingFromCurrentPosition();
    }
}

// ---- 画面のつなぎ ----

if (kifuBarHeadElement) {
    kifuBarHeadElement.addEventListener('click', () => {
        if (!kifuBarOpen && !kifuShareSheetElement.hidden) {
            closeKifuShareSheet();
        }
        setKifuBarOpen(!kifuBarOpen);
    });
}

if (kifuListElement) {
    kifuListElement.addEventListener('click', (event) => {
        const button = event.target.closest('.kmove');
        if (!button || !canJumpInKifu()) return;
        jumpToKifuPly(Number(button.dataset.ply));
    });
}

document.getElementById('kifu-action-share')?.addEventListener('click', openKifuShareSheet);
document.getElementById('kifu-action-import')?.addEventListener('click', openKifuImportModal);
document.getElementById('kifu-share-back')?.addEventListener('click', () => {
    closeKifuShareSheet();
    setKifuBarOpen(true);
});
document.getElementById('kifu-copy-url')?.addEventListener('click', () => {
    const url = kifuShareUrlElement?.dataset.url;
    if (!url) return;
    track('share', { method: 'copy', content: 'kifu', mode: gameMode });
    copyKifuText(url, document.getElementById('kifu-copy-url-label'));
});
document.getElementById('kifu-share-x')?.addEventListener('click', () => {
    track('share', { method: 'x', content: 'kifu', mode: gameMode });
    shareKifuTo('x');
});
document.getElementById('kifu-share-line')?.addEventListener('click', () => {
    track('share', { method: 'line', content: 'kifu', mode: gameMode });
    shareKifuTo('line');
});
document.getElementById('kifu-copy-kif')?.addEventListener('click', () => {
    track('share', { method: 'kif', content: 'kifu', mode: gameMode });
    copyKifuText(buildKifText(), document.getElementById('kifu-copy-kif-label'));
});
document.getElementById('kifu-download-kif')?.addEventListener('click', () => {
    track('share', { method: 'kif', content: 'kifu', mode: gameMode });
    downloadKifFile();
});

kifuViewSetupButton?.addEventListener('click', openKifuBranchModal);
kifuRestartViewButton?.addEventListener('click', () => jumpToKifuPly(0));

kifuImportTextElement?.addEventListener('input', handleKifuImportInput);
kifuImportTextElement?.addEventListener('paste', () => setTimeout(handleKifuImportInput, 0));
kifuImportApplyButton?.addEventListener('click', applyKifuImport);
document.getElementById('kifu-import-close')?.addEventListener('click', closeFriendModals);
document.getElementById('kifu-import-cancel')?.addEventListener('click', closeFriendModals);
document.getElementById('kifu-import-backdrop')?.addEventListener('click', closeFriendModals);

document.getElementById('kifu-branch-close')?.addEventListener('click', closeFriendModals);
document.getElementById('kifu-branch-backdrop')?.addEventListener('click', closeFriendModals);
document.getElementById('kifu-branch-start')?.addEventListener('click', startPlayingFromCurrentPosition);
kifuBranchModal?.querySelectorAll('[data-branch-side]').forEach(chip => {
    chip.addEventListener('click', () => setKifuBranchChoice('side', chip.dataset.branchSide));
});
kifuBranchModal?.querySelectorAll('[data-branch-foe]').forEach(chip => {
    chip.addEventListener('click', () => setKifuBranchChoice('foe', chip.dataset.branchFoe));
});
// 強さの選択肢は解放状態に応じて作り直されるので、コンテナへの委譲で束ねる
kifuBranchLevelsElement?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-branch-level]');
    if (chip) setKifuBranchLevel(chip.dataset.branchLevel);
});

// ページ読み込み時の初期化。
// 詰将棋モードの起動は shogi-tsume.js（このファイルの後に読み込む別スクリプト）に
// 入っているので、全スクリプトの評価が終わる DOMContentLoaded まで待ってから呼ぶ。
function bootGame() {
    prepareRecordsStorage();
    loadLocalMatchPrefs();
    // まずレベル解放状態を反映
    renderDifficultyUi();

    // gameMode はファイル冒頭でパスから確定済み（/ = ai, /board/ = pvp, /online/ = online）。
    // 旧形式の ?mode= / ?room= はWorker側でパス形式へリダイレクトしている。
    const urlRoom = new URLSearchParams(window.location.search).get('room');

    // 友達対戦の前回設定（手番・持ち時間）を復元
    loadFriendPrefs();

    if (gameMode === ONLINE_MODE) {
        // オンライン対戦の局面はサーバーが持っているのでローカルには保存も復元もしない
        loadPreferencesOnlyFromLocalStorage();
        initializeBoard();
        updateOnlineUiState();

        // 🔴 合流より先に start() を呼ぶこと。表示名を用意するのは start() の中の
        //    setupNameInput で、onlineJoinRoom は body を組む時点で getStoredPlayerName() を
        //    読む。逆順にすると、招待URLで初めて来た人だけ名前なし（相手から「匿名プレイヤー」）
        //    のまま対局が始まる。名前は合流時にしか書き込まないので、その対局中ずっと直らない
        matchmakingBridge.start?.();
        if (urlRoom && urlRoom.trim() !== '') {
            previewFriendInvite(urlRoom);
        }
    } else if (gameMode === TSUME_MODE) {
        // 詰将棋は当日の問題がHTMLに焼き込まれている。対局状態は保存しない
        loadPreferencesOnlyFromLocalStorage();
        tsumeBridge.start();
        updateOnlineUiState();
    } else {
        // ai または pvp モード
        const params = new URLSearchParams(window.location.search);
        const reloadedFrom = takeReloadedGameFrom();
        if (params.has('k') && kifuCoreAvailable()) {
            // 共有された棋譜。🔴 眺めている間は遊びかけの対局に触らない（設計書 §12）
            bootSharedKifu(params);
        } else if (!loadFromLocalStorage()) {
            // localStorageから復元を試み、失敗したら新規ゲームを開始
            if (reloadedFrom) gameStartFrom = reloadedFrom;
            initializeBoard();
        }
        updateOnlineUiState();
        // 相手の手番の局面で終わっていた対局を開き直した場合。
        // 🔴 requestAnimationFrame で遅らせないこと。タブが裏に居るあいだ呼ばれず、
        // 出るはずの案内が出ない。位置決めは getBoundingClientRect() が採寸を強制するので
        // ここで直接呼んで問題ない
        noticeOpponentTurnIfStuck();
    }

    // 表示モードが画像の場合は初期ロード時にプリロード
    if (pieceDisplayMode === 'image') {
        preloadPieceImages();
    }
}

// index.html はどちらのスクリプトも defer で読み込む。defer は必ず DOMContentLoaded より
// 前に評価が終わるので、ここで待てば shogi-tsume.js の登録が済んだ状態で起動できる。
// index.html の defer を外すと起動しなくなるので注意。
document.addEventListener('DOMContentLoaded', () => {
    // 保存データが消えていた人だけ、設定と進み具合を戻し終わる（または待つ上限が来る）まで駒を並べない
    if (storageRestore) storageRestore.then(bootGame);
    else bootGame();
});

// --- PWA インストールバナー ---
let deferredPrompt = null;
let hasShownInstallBanner = false;

// iOS検出
function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isInStandaloneMode() {
    return window.matchMedia('(display-mode: standalone)').matches ||
        window.navigator.standalone === true;
}

// beforeinstallpromptイベントをキャッチ
window.addEventListener('beforeinstallprompt', (e) => {
    // デフォルトのブラウザプロンプトを防止
    e.preventDefault();
    // イベントを保存して後で使用
    deferredPrompt = e;
    console.log('PWA install prompt captured');
});

// PWAインストールバナーを表示
function showPWAInstallBanner() {
    // 既に表示済みの場合はスキップ
    if (hasShownInstallBanner) {
        return;
    }

    // 既にインストール済みかチェック（standaloneモードで動作中）
    if (isInStandaloneMode()) {
        return;
    }

    // localStorageでバナーを閉じたかチェック
    const bannerDismissed = localStorage.getItem('pwa-banner-dismissed');
    if (bannerDismissed) {
        const dismissedTime = parseInt(bannerDismissed, 10);
        // 7日間は再表示しない
        if (Date.now() - dismissedTime < 7 * 24 * 60 * 60 * 1000) {
            return;
        }
    }

    // iOSの場合は専用モーダルを表示
    if (isIOS()) {
        showIOSInstallModal();
        hasShownInstallBanner = true;
        return;
    }

    // Android/PCの場合は通常のバナー（プロンプトがある場合のみ）
    if (!deferredPrompt) {
        return;
    }

    const banner = document.getElementById('pwa-install-banner');
    if (banner) {
        // 画面の下に固定して出すので、PCでは下のアンカー広告の上へ持ち上げる
        setModalOpen(banner, true, 'flex');
        hasShownInstallBanner = true;
    }
}

// iOSインストールモーダルを表示
function showIOSInstallModal() {
    const modal = document.getElementById('ios-install-modal');
    if (modal) {
        setModalOpen(modal, true, 'flex');
        // iOSはインストールを促す案内しか出せない（承諾・拒否はブラウザ側で分からない）
        track('pwa_prompt', { result: 'ios_view' });
    }
}

// iOSインストールモーダルを非表示
function hideIOSInstallModal() {
    const modal = document.getElementById('ios-install-modal');
    if (modal) setModalOpen(modal, false, 'flex');
}

// PWAインストールバナーを非表示
function hidePWAInstallBanner() {
    const banner = document.getElementById('pwa-install-banner');
    if (banner) setModalOpen(banner, false, 'flex');
}

// インストールボタンのイベントリスナー
document.addEventListener('DOMContentLoaded', () => {
    const installBtn = document.getElementById('pwa-install-btn');
    const closeBtn = document.getElementById('pwa-install-close');

    if (installBtn) {
        installBtn.addEventListener('click', async () => {
            if (!deferredPrompt) {
                return;
            }

            // インストールプロンプトを表示
            deferredPrompt.prompt();

            // ユーザーの選択を待つ
            const { outcome } = await deferredPrompt.userChoice;
            console.log(`PWA install prompt outcome: ${outcome}`);
            track('pwa_prompt', { result: outcome === 'accepted' ? 'accept' : 'dismiss' });

            // プロンプトは一度しか使えない
            deferredPrompt = null;
            hidePWAInstallBanner();
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            track('pwa_prompt', { result: 'dismiss' });
            hidePWAInstallBanner();
            // 閉じた時刻を保存（7日間は再表示しない）
            localStorage.setItem('pwa-banner-dismissed', Date.now().toString());
        });
    }

    // iOSモーダルのイベントリスナー
    const iosModalClose = document.getElementById('ios-modal-close');
    const iosModalOk = document.getElementById('ios-modal-ok');
    const iosModalOverlay = document.querySelector('.ios-modal-overlay');

    const closeIOSModal = () => {
        hideIOSInstallModal();
        // 閉じた時刻を保存（7日間は再表示しない）
        localStorage.setItem('pwa-banner-dismissed', Date.now().toString());
    };

    if (iosModalClose) {
        iosModalClose.addEventListener('click', closeIOSModal);
    }
    if (iosModalOk) {
        iosModalOk.addEventListener('click', closeIOSModal);
    }
    if (iosModalOverlay) {
        iosModalOverlay.addEventListener('click', closeIOSModal);
    }
});

// appinstalledイベント（インストール完了時）
window.addEventListener('appinstalled', () => {
    console.log('PWA was installed');
    track('pwa_install', {});
    hidePWAInstallBanner();
    deferredPrompt = null;
});
