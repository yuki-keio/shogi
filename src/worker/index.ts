// SPDX-License-Identifier: GPL-3.0-only

// web-shogi Worker entry.
// Static assets are served by the assets pipeline before this code runs;
// only /api/* (and asset misses) reach this handler.

import type { Env } from "./env";
import { handleBotResult } from "./bot_result";
import {
  BACKUP_MAX_BYTES,
  backupCookie,
  loadBackupGames,
  loadBackupProfile,
  pruneInactiveBackups,
  saveBackup,
} from "./backup";
import { loadView } from "./rating_store";
import { deviceKind } from "./game_record";
import { DELIVERED_MAX, reviewFeedback, type ReviewWatch } from "./feedback_review";
import { maskBadWords } from "./name_filter";
import { isGeneratedName } from "../nickname/words";
import { generateRoomCode, isValidRoomCode, normalizeRoomCode } from "./room";
import { callRoom } from "./room_call";
import { signPlayerToken, verifyPlayerToken, TokenPayload } from "./token";
import { ROOM_TTL_MS, TC_ALLOWED } from "./match_room";
import type { HandicapBy, SidePref, TimeControlType } from "./protocol";
import type { Move, Player } from "./shogi_engine";
import { HANDICAPS } from "../shared/initial_position";
import type { Handicap } from "../shared/initial_position";
import { dispatchTsumeDaily } from "./tsume_dispatch";

export { MatchRoom } from "./match_room";
export { Matchmaker } from "./matchmaker";

// ---- responses ---------------------------------------------------------------

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { ...init, headers });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ ok: false, error: { code, message } }, { status });
}

// Map room-domain error codes to stable HTTP statuses for API clients.
const ERROR_STATUS: Record<string, number> = {
  bad_json: 400,
  bad_move: 400,
  bad_room_code: 400,
  bad_expected_revision: 400,
  illegal_move: 400,
  unauthorized: 401,
  forbidden: 403,
  room_full: 403,
  game_over: 403,
  not_your_turn: 403,
  not_found: 404,
  method_not_allowed: 405,
  not_started: 409,
  revision_conflict: 409,
  join_conflict: 409,
  match_started: 409,
  bad_time_control: 400,
  bad_handicap: 400,
  bad_ticket: 403,
  bad_kifu: 400,
  bad_backup: 400,
  backup_paused: 503,
  backup_busy: 503,
  ticket_used: 409,
  rate_limited: 429,
  bad_state: 500,
  room_exists: 500,
  room_code_exhausted: 500,
};

function resultResponse(result: { ok: boolean; error?: { code: string } }): Response {
  if (result.ok) return jsonResponse(result);
  const status = ERROR_STATUS[result.error?.code ?? ""] ?? 500;
  return jsonResponse(result, { status });
}

async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

// ---- rate limiting --------------------------------------------------------------
// In-memory, per-isolate sliding window. Approximate by design (each isolate
// keeps its own counters) but enough to stop casual abuse, per the plan (§5.6).
// create, join and info are the unauthenticated room endpoints, so all three are
// limited (join and info would otherwise let anyone spin up DO requests for
// guessed codes). Authenticated room requests are limited per player inside
// MatchRoom instead.

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_CREATES = 10;
const RATE_MAX_JOINS = 30;
// 招待の条件の確認。参加の前に1回呼ぶだけなので、参加の倍あれば足りる
const RATE_MAX_INFO = 60;
const RATE_MAX_FEEDBACK = 5;
const RATE_MAX_QUEUE = 10;
const RATE_MAX_STATS = 30;
// COM戦の結果。券が出るのは60秒に1枚なので、正当な利用がこの数に届くことはない
const RATE_MAX_BOT_RESULT = 20;
// 棋譜は200手でも600バイト程度。桁で余裕を見た上限
const BOT_RESULT_MAX_BYTES = 16 * 1024;
// 控えは終局ごとに1回。学校など多人数が同じIPから来るので、ほかより緩くしてある
// （引っかかっても次の終局でまとめて送り直すので失うものは無い）
const RATE_MAX_BACKUP = 120;
// 戻すのはデータが消えた人だけで、1人2〜3回。学校で一斉に開いても引っかからないよう多めに取る
// （uid は推測できないので、総当たりの心配はない）
const RATE_MAX_RESTORE = 300;
// 長く来ていない人の控えの掃除は、送信100回に1回くらいのついでで足りる
const BACKUP_PRUNE_CHANCE = 0.01;
const rateBuckets = new Map<string, { count: number; windowStart: number }>();

function isRateLimited(key: string, nowMs: number, max: number): boolean {
  if (rateBuckets.size > 10_000) {
    for (const [k, bucket] of rateBuckets) {
      if (nowMs - bucket.windowStart > RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  const bucket = rateBuckets.get(key);
  if (!bucket || nowMs - bucket.windowStart > RATE_WINDOW_MS) {
    rateBuckets.set(key, { count: 1, windowStart: nowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > max;
}

// ---- helpers -------------------------------------------------------------------

function isValidUid(uid: unknown): uid is string {
  return typeof uid === "string" && /^[0-9a-zA-Z-]{8,64}$/.test(uid);
}

// 他のサイトのページから送らせた要求か。このサイトのAPIを呼ぶのは自分のページの fetch だけで、
// ブラウザはそれに Sec-Fetch-Site: same-origin を付ける。ヘッダーを付けない古いブラウザや
// ブラウザ以外の送り手は判定できないので通す（それらにはレート制限だけが効く）
// 🔴 uid の Cookie を配るかどうかの判定には使わないこと。通す側に倒れているので、古いブラウザでは
//    他のサイトから他人の uid を植え付けられる（handleOnlineStats と handleBackup は別に確かめる）
function isCrossSiteRequest(request: Request): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  return site !== null && site !== "same-origin";
}

// 本文を JSON と名乗っている要求か。他のサイトのフォームは text/plain などでしか送れず、
// fetch で JSON と名乗ると事前確認（CORS）が要るので、他のサイトのページからブラウザに送らせることはできない。
// 🔴 この API が事前確認に許可を返さない前提の守り。CORS を開けるときは handleBackup の Cookie を見直すこと
function isJsonRequest(request: Request): boolean {
  const type = request.headers.get("Content-Type") ?? "";
  return type.split(";")[0].trim().toLowerCase() === "application/json";
}

// 表示名の唯一の入口（create / join / match の3経路すべてがここを通る）。
// クライアントの値は信用しない（WS直叩き対策でサーバーが本命）。
//
// 1. 自動生成の「〇〇の〇〇」は、語彙（src/nickname/words.ts）に完全一致するものだけ通す。
//    語彙が閉じているので、日本語のNG語リストを持たずに済んでいる（設計書 §5.6）。
// 2. それ以外は設計書 §5.3 の順序: 許可文字（半角英数字と _ - .）以外を除去 → 10文字 →
//    NG語の伏せ字化。日本語で好きな名前を名乗ろうとしても、ここで全部落ちて null になる。
function normalizeDisplayName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  let s: string;
  try {
    s = name.normalize("NFKC");
  } catch {
    s = name;
  }
  if (isGeneratedName(s)) return s;
  s = s.replace(/[^A-Za-z0-9_\-.]/g, "").slice(0, 10);
  s = maskBadWords(s);
  return s || null;
}

// Missing/unknown -> "sente" so pre-feature clients keep today's behavior.
function normalizeSidePref(v: unknown): SidePref {
  return v === "gote" || v === "random" ? v : "sente";
}

function normalizeHandicapSettings(
  handicap: unknown,
  handicapBy: unknown,
): { handicap?: Handicap; handicapBy?: HandicapBy } | null {
  if (handicap !== undefined && !HANDICAPS.some((preset) => preset.id === handicap)) return null;
  if (handicapBy !== undefined && handicapBy !== "host" && handicapBy !== "guest") return null;
  return { handicap: handicap as Handicap | undefined, handicapBy: handicapBy as HandicapBy | undefined };
}

// Missing -> no time control; an explicit but invalid value -> null (=> 400).
function normalizeTimeControl(
  v: unknown,
): { type: TimeControlType; seconds: number } | null {
  if (v === undefined || v === null) return { type: "none", seconds: 0 };
  if (typeof v !== "object") return null;
  const tc = v as { type?: unknown; seconds?: unknown };
  if (tc.type === undefined || tc.type === "none") return { type: "none", seconds: 0 };
  if (tc.type !== "total" && tc.type !== "per_move") return null;
  const seconds = typeof tc.seconds === "number" ? tc.seconds : NaN;
  if (!TC_ALLOWED[tc.type].includes(seconds)) return null;
  return { type: tc.type, seconds };
}

async function requireToken(
  request: Request,
  env: Env,
  roomCode: string,
): Promise<TokenPayload | null> {
  const auth = request.headers.get("Authorization");
  let token: string | null = null;
  if (auth?.startsWith("Bearer ")) {
    token = auth.slice("Bearer ".length);
  }
  if (!token) return null;
  const payload = await verifyPlayerToken(token, env.TOKEN_SECRET, Date.now());
  if (!payload || payload.roomCode !== roomCode) return null;
  return payload;
}

async function issueToken(
  env: Env,
  roomCode: string,
  side: Player,
  uid: string,
): Promise<string> {
  return signPlayerToken(
    { roomCode, side, uid, exp: Date.now() + ROOM_TTL_MS },
    env.TOKEN_SECRET,
  );
}

// ---- API routing ----------------------------------------------------------------

async function handleApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Fail fast (and loudly) if the deployment forgot `wrangler secret put
  // TOKEN_SECRET` — signing tokens with a guessable default would let anyone
  // forge seat credentials.
  if (typeof env.TOKEN_SECRET !== "string" || env.TOKEN_SECRET.length < 16) {
    return errorResponse(500, "server_misconfigured", "TOKEN_SECRET is not configured");
  }

  const url = new URL(request.url);
  const segments = url.pathname.split("/").filter(Boolean); // ["api", "rooms", ...]

  if (segments[0] !== "api") {
    return errorResponse(404, "not_found", "Unknown API endpoint");
  }

  // 他のサイトから訪問者のブラウザに送らせる POST（控え・フィードバック・部屋）は受けない。
  // 通すと、人の多いページに仕込むだけで大量のIPから書き込ませたり、控えの鍵を植え付けたりできる
  if (request.method === "POST" && isCrossSiteRequest(request)) {
    return errorResponse(403, "cross_site", "Cross-site requests are not allowed");
  }

  // POST /api/feedback — store user feedback and notify Discord.
  if (segments[1] === "feedback" && segments.length === 2) {
    return handleFeedback(request, env, ctx);
  }

  // GET /api/match/ws — join the matchmaking queue (WebSocket upgrade).
  if (segments[1] === "match" && segments.length === 3 && segments[2] === "ws") {
    return handleMatchWs(request, env);
  }

  // GET /api/online-stats — approximate 「N人が対局中」 counter for the lobby.
  // ?uid= が付いているときだけ、その人の実力値も一緒に返す（通信を増やさないため
  // ロビーの取得口に相乗りさせている。30秒ごとのポーリングには付けないこと）。
  if (segments[1] === "online-stats" && segments.length === 2) {
    return handleOnlineStats(request, env);
  }

  // POST /api/bot-result — COM戦の結果申告（棋譜つき）。
  if (segments[1] === "bot-result" && segments.length === 2) {
    return handleBotResultRequest(request, env);
  }

  // POST /api/backup — 設定・進み具合・戦績の控え。POST /api/backup/restore — 控えを返す。
  if (segments[1] === "backup" && segments.length === 2) {
    return handleBackup(request, env, ctx);
  }
  if (segments[1] === "backup" && segments.length === 3 && segments[2] === "restore") {
    return handleBackupRestore(request, env);
  }

  if (segments[1] !== "rooms") {
    return errorResponse(404, "not_found", "Unknown API endpoint");
  }

  // POST /api/rooms — create a room.
  if (segments.length === 2) {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST");
    }
    return handleCreateRoom(request, env);
  }

  // /api/rooms/{code}/{action}
  if (segments.length !== 4) {
    return errorResponse(404, "not_found", "Unknown API endpoint");
  }
  const roomCode = normalizeRoomCode(segments[2]);
  if (!roomCode || !isValidRoomCode(roomCode)) {
    return errorResponse(400, "bad_room_code", "Invalid room code");
  }
  const action = segments[3];

  // Invitation conditions are visible before claiming a seat.
  if (action === "info") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Use GET");
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (isRateLimited(`info:${ip}`, Date.now(), RATE_MAX_INFO)) {
      return errorResponse(429, "rate_limited", "Too many requests; try again later");
    }
    const uid = url.searchParams.get("uid");
    const result = await callRoom(env.MATCH_ROOM, roomCode, "info", (room) =>
      room.getPublicInfo({ uid: isValidUid(uid) ? uid : undefined }),
    );
    return resultResponse(result);
  }

  if (action === "join") {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST");
    }
    const body = await parseJsonBody<{ uid?: unknown; displayName?: unknown; expectedRevision?: unknown }>(request);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (isRateLimited(`join:${ip}`, Date.now(), RATE_MAX_JOINS)) {
      return errorResponse(429, "rate_limited", "Too many join attempts; try again later");
    }
    if (!body || !isValidUid(body.uid)) {
      return errorResponse(400, "bad_request", "uid is required");
    }
    if (body.expectedRevision !== undefined && (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0)) {
      return errorResponse(400, "bad_expected_revision", "Invalid expectedRevision");
    }
    const uid = body.uid;
    const result = await callRoom(env.MATCH_ROOM, roomCode, "join", (room) =>
      room.join({
        uid,
        displayName: normalizeDisplayName(body.displayName),
        expectedRevision: body.expectedRevision as number | undefined,
      }),
    );
    if (!result.ok) return resultResponse(result);
    const token = await issueToken(env, roomCode, result.yourSide, body.uid);
    return jsonResponse({ ...result, token });
  }

  if (action === "ws") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return errorResponse(400, "bad_request", "Expected WebSocket upgrade");
    }
    const token = url.searchParams.get("token") || "";
    const payload = await verifyPlayerToken(token, env.TOKEN_SECRET, Date.now());
    if (!payload || payload.roomCode !== roomCode) {
      return errorResponse(401, "unauthorized", "Missing or invalid token");
    }
    const headers = new Headers(request.headers);
    headers.set("x-match-side", payload.side);
    headers.set("x-match-uid", payload.uid);
    return callRoom(env.MATCH_ROOM, roomCode, "ws", (room) => room.fetch(new Request(request, { headers })));
  }

  if (action === "state") {
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Use GET");
    }
    const payload = await requireToken(request, env, roomCode);
    if (!payload) {
      return errorResponse(401, "unauthorized", "Missing or invalid token");
    }
    const result = await callRoom(env.MATCH_ROOM, roomCode, "state", (room) =>
      room.getStateFor({ side: payload.side, uid: payload.uid }),
    );
    return resultResponse(result);
  }

  if (action === "move") {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST");
    }
    const payload = await requireToken(request, env, roomCode);
    if (!payload) {
      return errorResponse(401, "unauthorized", "Missing or invalid token");
    }
    const body = await parseJsonBody<{
      expectedRevision?: unknown;
      move?: unknown;
      away?: unknown;
      awayMs?: unknown;
    }>(request);
    if (!body) return errorResponse(400, "bad_json", "Invalid JSON body");
    const expectedRevision =
      typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision)
        ? body.expectedRevision
        : null;
    if (expectedRevision === null || expectedRevision < 0) {
      return errorResponse(400, "bad_expected_revision", "expectedRevision is required");
    }
    const move = body.move as Move | undefined;
    if (!move || (move.type !== "move" && move.type !== "drop")) {
      return errorResponse(400, "bad_move", "Invalid move payload");
    }
    const result = await callRoom(env.MATCH_ROOM, roomCode, "move", (room) =>
      room.submitMove({
        side: payload.side,
        uid: payload.uid,
        expectedRevision,
        move,
        // 対局記録用（手番中に別の画面へ切り替えた回数と時間）。値は部屋の側で丸める
        away: body.away,
        awayMs: body.awayMs,
      }),
    );
    return resultResponse(result);
  }

  // POST /api/rooms/{code}/settings — pre-join settings edit by the creator.
  // The seat may move, so the response always carries a freshly signed token.
  if (action === "settings") {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST");
    }
    const payload = await requireToken(request, env, roomCode);
    if (!payload) {
      return errorResponse(401, "unauthorized", "Missing or invalid token");
    }
    const body = await parseJsonBody<{ side?: unknown; tc?: unknown; handicap?: unknown; handicap_by?: unknown }>(request);
    if (!body) return errorResponse(400, "bad_json", "Invalid JSON body");
    const tc = normalizeTimeControl(body.tc);
    if (!tc) return errorResponse(400, "bad_time_control", "Invalid time control");
    const handicap = normalizeHandicapSettings(body.handicap, body.handicap_by);
    if (!handicap) return errorResponse(400, "bad_handicap", "Invalid handicap");
    const result = await callRoom(env.MATCH_ROOM, roomCode, "settings", (room) =>
      room.updateSettings({
        uid: payload.uid,
        sidePref: normalizeSidePref(body.side),
        tcType: tc.type,
        tcSeconds: tc.seconds,
        ...handicap,
      }),
    );
    if (!result.ok) return resultResponse(result);
    const token = await issueToken(env, roomCode, result.yourSide, payload.uid);
    return jsonResponse({ ...result, token });
  }

  if (action === "resign") {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST");
    }
    const payload = await requireToken(request, env, roomCode);
    if (!payload) {
      return errorResponse(401, "unauthorized", "Missing or invalid token");
    }
    const body = (await parseJsonBody<{ expectedRevision?: unknown }>(request)) ?? {};
    const expectedRevision =
      typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision)
        ? body.expectedRevision
        : null;
    const result = await callRoom(env.MATCH_ROOM, roomCode, "resign", (room) =>
      room.resign({
        side: payload.side,
        uid: payload.uid,
        expectedRevision,
      }),
    );
    return resultResponse(result);
  }

  return errorResponse(404, "not_found", "Unknown API endpoint");
}

// ---- matchmaking -----------------------------------------------------------------

// The queue lives in the single global Matchmaker DO. This handler only does
// the edge work: validation, rate limiting, display-name normalization, then
// forwards the upgrade with x-mm-* identity headers (the same pattern as the
// room WebSocket route). The name is percent-encoded to stay header-safe.
async function handleMatchWs(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(400, "bad_request", "Expected WebSocket upgrade");
  }
  const url = new URL(request.url);
  const uid = url.searchParams.get("uid");
  if (!isValidUid(uid)) {
    return errorResponse(400, "bad_request", "uid is required");
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`queue:${ip}`, Date.now(), RATE_MAX_QUEUE)) {
    // HTTP 429 だと new WebSocket() には接続失敗(1006)としか見えず、クライアントが
    // 文言を出し分けられない。いったん 101 で受けてから error を送って閉じる
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    try {
      server.send(
        JSON.stringify({
          type: "error",
          error: { code: "rate_limited", message: "Too many queue attempts; try again later" },
        }),
      );
      server.close(1000, "rate_limited");
    } catch {
      // ignore
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  const name = normalizeDisplayName(url.searchParams.get("name"));
  const headers = new Headers(request.headers);
  headers.set("x-mm-uid", uid);
  if (name) headers.set("x-mm-name", encodeURIComponent(name));
  else headers.delete("x-mm-name");
  headers.set("x-mm-bot", url.searchParams.get("bot") === "0" ? "0" : "1");
  // hr=1 = この人は段級位を出さない設定。相手に渡す値を Matchmaker が null にする
  headers.set("x-mm-hr", url.searchParams.get("hr") === "1" ? "1" : "0");
  // v=2 = 2026-10-18 以降の画面。COMまでの秒数を段級位で変えてよいかを Matchmaker が見分ける
  headers.set("x-mm-v", url.searchParams.get("v") === "2" ? "2" : "1");
  // 対局記録用の端末の種類。t=1 = 画面がタッチ端末（iPad は Mac と同じ名乗り方をするので見分けに使う）
  const device = deviceKind(request.headers.get("User-Agent"), url.searchParams.get("t") === "1");
  if (device) headers.set("x-mm-device", device);
  else headers.delete("x-mm-device");
  // bl = この人がブロックした相手の符号（カンマ区切り）。中身の検証は Matchmaker の parseBlockKeys
  const blocked = url.searchParams.get("bl");
  if (blocked) headers.set("x-mm-bl", blocked.slice(0, 2048));
  else headers.delete("x-mm-bl");
  const stub = env.MATCHMAKER.getByName("global");
  return stub.fetch(new Request(request, { headers }));
}

// Display-only approximation; a failure must never break the lobby, so every
// error path degrades to {"playing": 0} (spec §4.2).
async function handleOnlineStats(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Use GET");
  }
  const url = new URL(request.url);
  // 表示用の近似値に全世界で1個の Matchmaker DO を叩くので、雑な連打だけは止める
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`stats:${ip}`, Date.now(), RATE_MAX_STATS)) {
    return jsonResponse({ playing: 0 });
  }
  const uid = url.searchParams.get("uid");
  let playing = 0;
  try {
    const stub = env.MATCHMAKER.getByName("global");
    const stats = await stub.getStats();
    playing = typeof stats.playing === "number" ? stats.playing : 0;
  } catch {
    playing = 0;
  }
  if (!isValidUid(uid)) return jsonResponse({ playing });
  // 控えの鍵の Cookie もここで配る。対局を終える前にブラウザのデータが消えても、段級位は戻せる。
  // 🔴 このサイトのページからだと確かめられた要求（Sec-Fetch-Site: same-origin）にだけ配る。
  // 他のサイトから開かせたURL（?uid=好きな値）で配ると、データの無い人に他人が決めた uid を
  // 持たせられ、その人の控えを読まれてしまう。ヘッダーを付けない古いブラウザは見分けられないので
  // 配らない（その人たちには、控えを送ったときの返事で配られる）
  const headers = request.headers.get("Sec-Fetch-Site") === "same-origin"
    ? { "Set-Cookie": backupCookie(uid) }
    : undefined;
  try {
    return jsonResponse({ playing, rating: await loadView(env.DB, uid) }, { headers });
  } catch {
    // 実力値が引けなくても人数表示は壊さない
    return jsonResponse({ playing }, { headers });
  }
}

async function handleBackup(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST");
  }
  // 🔴 JSON と名乗る要求だけ受ける。返事で uid の Cookie を配るので、ヘッダーを付けない古いブラウザに
  //    他のサイトのフォームから送らせた控え（text/plain）で、他人の uid を植え付けられないようにする
  if (!isJsonRequest(request)) {
    return errorResponse(415, "unsupported_media_type", "Use application/json");
  }
  const length = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(length) && length > BACKUP_MAX_BYTES) {
    return errorResponse(400, "bad_request", "Payload too large");
  }
  const text = await request.text();
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`backup:${ip}`, now, RATE_MAX_BACKUP)) {
    return errorResponse(429, "rate_limited", "Too many backups; try again later");
  }
  // Content-Length の無い送り方でも上限を守る
  if (text.length > BACKUP_MAX_BYTES) {
    return errorResponse(400, "bad_request", "Payload too large");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return errorResponse(400, "bad_json", "Invalid JSON body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return errorResponse(400, "bad_json", "Invalid JSON body");
  }
  const uid = (body as { uid?: unknown }).uid;
  if (!isValidUid(uid)) {
    return errorResponse(400, "bad_request", "uid is required");
  }
  const result = await saveBackup(env.BACKUP, uid, body as Record<string, unknown>, now);
  if (!result.ok) return resultResponse(result);
  if (Math.random() < BACKUP_PRUNE_CHANCE) {
    ctx.waitUntil(pruneInactiveBackups(env.BACKUP, now).catch((e) => console.error("backup prune failed:", e)));
  }
  return jsonResponse({ ok: true }, { headers: { "Set-Cookie": backupCookie(uid) } });
}

// 控えは保存したJSONを展開してそのまま返す（読み直して組み直さない）。
// 設定と進み具合（part=profile）は、ページを開いた直後にこれを待ってから駒を並べるので小さく保つ。
// 棋譜（part=games）は並べ終わってから別に取りに来る
async function handleBackupRestore(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST");
  }
  const body = await parseJsonBody<{ uid?: unknown; part?: unknown }>(request);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`restore:${ip}`, Date.now(), RATE_MAX_RESTORE)) {
    return errorResponse(429, "rate_limited", "Too many restores; try again later");
  }
  if (!body || !isValidUid(body.uid)) {
    return errorResponse(400, "bad_request", "uid is required");
  }
  const payload = body.part === "games"
    ? `{"ok":true,"games":${await loadBackupGames(env.BACKUP, body.uid)}}`
    : `{"ok":true,"profile":${(await loadBackupProfile(env.BACKUP, body.uid)) ?? "null"}}`;
  return new Response(payload, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

// COM戦の結果。検証の中身は bot_result.ts（ここは入口の作法だけ）。
async function handleBotResultRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST");
  }
  const length = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(length) && length > BOT_RESULT_MAX_BYTES) {
    return errorResponse(400, "bad_request", "Payload too large");
  }
  const body = await parseJsonBody<Record<string, unknown>>(request);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`bot-result:${ip}`, Date.now(), RATE_MAX_BOT_RESULT)) {
    return errorResponse(429, "rate_limited", "Too many submissions; try again later");
  }
  if (!body) return errorResponse(400, "bad_json", "Invalid JSON body");
  const result = await handleBotResult(env, body, Date.now());
  return resultResponse(result);
}

async function handleCreateRoom(request: Request, env: Env): Promise<Response> {
  const now = Date.now();
  // Read the body before rate limiting so the request stream is always consumed.
  const body = await parseJsonBody<{
    uid?: unknown;
    displayName?: unknown;
    side?: unknown;
    tc?: unknown;
    handicap?: unknown;
    handicap_by?: unknown;
  }>(request);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`create:${ip}`, now, RATE_MAX_CREATES)) {
    return errorResponse(429, "rate_limited", "Too many rooms created; try again later");
  }

  if (!body || !isValidUid(body.uid)) {
    return errorResponse(400, "bad_request", "uid is required");
  }
  const displayName = normalizeDisplayName(body.displayName);
  const sidePref = normalizeSidePref(body.side);
  const tc = normalizeTimeControl(body.tc);
  if (!tc) return errorResponse(400, "bad_time_control", "Invalid time control");
  const handicap = normalizeHandicapSettings(body.handicap, body.handicap_by);
  if (!handicap) return errorResponse(400, "bad_handicap", "Invalid handicap");
  const uid = body.uid;

  // Retry on the astronomically unlikely room-code collision.
  for (let attempt = 0; attempt < 8; attempt++) {
    const roomCode = generateRoomCode(10);
    const result = await callRoom(env.MATCH_ROOM, roomCode, "createRoom", (room) =>
      room.createRoom({
        roomCode,
        uid,
        displayName,
        sidePref,
        tcType: tc.type,
        tcSeconds: tc.seconds,
        ...handicap,
      }),
    );
    if (!result.ok && result.error.code === "room_exists") continue;
    if (!result.ok) return resultResponse(result);
    const token = await issueToken(env, roomCode, result.yourSide, body.uid);
    return jsonResponse({ ...result, token });
  }
  return errorResponse(500, "room_code_exhausted", "Failed to allocate a unique room code");
}

// ---- feedback --------------------------------------------------------------------

const FEEDBACK_MAX_LENGTH = 2000;
const FEEDBACK_UA_MAX_LENGTH = 255;
// 診断情報(meta)はJSON文字列で保存。超過分は切り捨てる（フィードバック本文を最優先し、
// meta が原因で送信を失敗させない）。
const FEEDBACK_META_MAX_LENGTH = 4000;
// クライアントのモード選択チップと対応。未知の値は黙って捨てる。
const FEEDBACK_MODES = new Set(["ai", "pvp", "online", "tsume"]);

// ユーザーが任意選択した「問題が起きたモード」を検証してJSON文字列にする。
// 何も残らなければ null（列もNULLのまま）。
function normalizeFeedbackModes(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const modes = [...new Set(value.filter(
    (v): v is string => typeof v === "string" && FEEDBACK_MODES.has(v),
  ))];
  return modes.length > 0 ? JSON.stringify(modes) : null;
}

// クライアントが自動添付した診断情報。中身は信用せず、プレーンなobjectだけJSONにする。
// ここでは切らない（切るのは保存の直前だけ）。
function feedbackMetaJson(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  try {
    const json = JSON.stringify(value);
    if (!json || json === "{}") return null;
    return json;
  } catch {
    return null;
  }
}

// 保存用。DBを太らせないため上限で切り捨てる。
// 🔴 切った文字列はJSONとして壊れているので、要約（summarizeFeedbackMeta）は
//    必ず切る前のものから作ること。順番を逆にすると JSON.parse が失敗し、
//    Discordの「状況（自動）」欄がまるごと出なくなる。
function truncateFeedbackMeta(json: string | null): string | null {
  if (json === null) return null;
  return json.slice(0, FEEDBACK_META_MAX_LENGTH);
}

async function handleFeedback(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST");
  }
  // Reject obviously oversized bodies before parsing them into memory
  // (2000 chars of JSON-escaped UTF-8 stays far below this).
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 64_000) {
    return errorResponse(413, "payload_too_large", "Body too large");
  }
  // Read the body before rate limiting so the request stream is always consumed.
  const body = await parseJsonBody<{
    message?: unknown;
    website?: unknown;
    modes?: unknown;
    context?: unknown;
  }>(request);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (isRateLimited(`feedback:${ip}`, Date.now(), RATE_MAX_FEEDBACK)) {
    return errorResponse(429, "rate_limited", "Too many submissions; try again later");
  }
  if (!body) return errorResponse(400, "bad_json", "Invalid JSON body");

  // Honeypot: bots that fill the hidden field get a fake success and no row.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return jsonResponse({ ok: true });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > FEEDBACK_MAX_LENGTH) {
    return errorResponse(400, "bad_request", "message is required (max 2000 chars)");
  }

  const ua = (request.headers.get("User-Agent") || "").slice(0, FEEDBACK_UA_MAX_LENGTH);
  const modes = normalizeFeedbackModes(body.modes);
  const metaJson = feedbackMetaJson(body.context);
  const reporter = feedbackReporter(body.context);
  // 🔴 要約は保存用に切り詰める前に作る。順番を逆にすると JSON.parse が失敗して
  //    Discordの「状況（自動）」欄がまるごと出なくなる。
  const summary = summarizeFeedbackMeta(metaJson);
  const inserted = await env.DB
    .prepare("INSERT INTO feedback (message, ua, modes, meta, reporter) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(message, ua, modes, truncateFeedbackMeta(metaJson), reporter)
    .run();

  // D1 is the source of truth; Discord is best-effort and must not affect the response.
  // 審査もここに含める。投稿した人は判定を待たず、結果も知らされない
  ctx.waitUntil(reviewAndNotify(env, inserted.meta.last_row_id, message, modes, summary, reporter));
  return jsonResponse({ ok: true });
}

// 端末ごとの匿名ID（meta.reporter）。形の合わないものは無いものとして扱う
function feedbackReporter(context: unknown): string | null {
  const reporter = (context as { reporter?: unknown } | null)?.reporter;
  return typeof reporter === "string" && /^[0-9a-f]{8}$/.test(reporter) ? reporter : null;
}

// 通知しないと判定された投稿がこの数に達した人を要注意として扱う（期限なしで数える）
const FEEDBACK_WATCH_DISCARDS = 2;

// 要注意の人なら、その人が前に運営者へ届けた意見を返す。読めなければ要注意でない扱いで審査を続ける
async function loadReviewWatch(env: Env, id: number, reporter: string | null): Promise<ReviewWatch | null> {
  if (!reporter) return null;
  try {
    const [discards, delivered] = await env.DB.batch<{ n?: number; text?: string | null }>([
      env.DB
        .prepare("SELECT count(*) AS n FROM feedback WHERE reporter = ?1 AND review_verdict = 'discard'")
        .bind(reporter),
      // 届けた意見は、要約して届けたものも原文で渡す（要約は運営者に見せるためのもので、審査は原文で正確に行う）
      env.DB
        .prepare(
          `SELECT message AS text
             FROM feedback
            WHERE reporter = ?1 AND id < ?2 AND (review_verdict IS NULL OR review_verdict <> 'discard')
            ORDER BY id DESC LIMIT ?3`,
        )
        .bind(reporter, id, DELIVERED_MAX),
    ]);
    if ((discards.results[0]?.n ?? 0) < FEEDBACK_WATCH_DISCARDS) return null;
    return { delivered: delivered.results.flatMap((row) => (row.text ? [row.text] : [])) };
  } catch (e) {
    console.error("feedback watch lookup failed:", e);
    return null;
  }
}

// 意見を審査して、結果に応じて通知する。鍵が無ければ審査せず原文を通知する。
// 通知しない投稿も含めて、原文は消さずに残す
export async function reviewAndNotify(
  env: Env,
  id: number,
  message: string,
  modes: string | null,
  summary: string,
  reporter: string | null = null,
): Promise<void> {
  if (!env.ANTHROPIC_API_KEY) {
    await notifyDiscord(env, message, modes, summary);
    return;
  }
  const watch = await loadReviewWatch(env, id, reporter);
  const review = await reviewFeedback(message, env.ANTHROPIC_API_KEY, watch);
  // 保存より先に通知する（D1 が止まっても通知を巻き込まないため）
  if (review.verdict === "summary") {
    await notifyDiscord(env, review.summary, modes, summary, `将棋Web フィードバック（AI要約 #${id}）`);
  } else if (review.verdict === "unreviewed") {
    await notifyDiscord(env, message, modes, summary, "将棋Web フィードバック（未審査）");
  } else if (review.verdict === "pass") {
    await notifyDiscord(env, message, modes, summary);
  }
  try {
    await env.DB
      .prepare("UPDATE feedback SET review_verdict = ?1, review_reason = ?2, review_summary = ?3 WHERE id = ?4")
      .bind(review.verdict, review.reason, review.summary, id)
      .run();
  } catch (e) {
    console.error("feedback review save failed:", e);
  }
}

// 通知を見ただけで状況がわかるよう、metaの主要項目を1行に要約する。
// meta はクライアント由来なので、型が合わない項目は黙って飛ばす。
// 🔴 渡すのは切り詰める前のJSON（feedbackMetaJson の戻り値）。切ったあとの文字列を
//    渡すと JSON.parse に失敗して、まるごと空文字が返る。
export function summarizeFeedbackMeta(metaJson: string | null): string {
  if (!metaJson) return "";
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(metaJson) as Record<string, unknown>;
  } catch {
    return "";
  }
  const parts: string[] = [];
  // 端末ごとの匿名ID。連投が同じ人からかを見分けるためだけに出す
  if (typeof meta.reporter === "string" && /^[0-9a-f]{8}$/.test(meta.reporter)) {
    parts.push(`id:${meta.reporter}`);
  }
  if (typeof meta.mode === "string") parts.push(`mode:${meta.mode}`);
  // 戦績・技図鑑のページから送られたとき。from:article は技の解説記事の最後のボタンから
  if (typeof meta.page === "string") parts.push(`page:${meta.page.slice(0, 100)}`);
  if (typeof meta.from === "string") parts.push(`from:${meta.from.slice(0, 20)}`);
  if (typeof meta.build === "string") parts.push(meta.build);
  const ai = meta.ai as Record<string, unknown> | undefined;
  if (ai && typeof ai === "object" && typeof ai.difficulty === "string") {
    parts.push(`難易度:${ai.difficulty}`);
  }
  const game = meta.game as Record<string, unknown> | undefined;
  if (game && typeof game === "object" && typeof game.moveCount === "number") {
    parts.push(`${game.moveCount}手`);
  }
  // 通信対戦で最後につまずいたこと（クライアントが1日以内のものだけ付ける）。例: join_failed/game_over
  const issue = meta.onlineIssue as Record<string, unknown> | undefined;
  if (issue && typeof issue === "object" && typeof issue.kind === "string" && typeof issue.code === "string") {
    const ago = typeof issue.minutesAgo === "number" ? `（${issue.minutesAgo}分前）` : "";
    parts.push(`通信:${issue.kind.slice(0, 20)}/${issue.code.slice(0, 20)}${ago}`);
  }
  if (Array.isArray(meta.errors)) {
    parts.push(meta.errors.length > 0 ? `⚠️JSエラー${meta.errors.length}件` : "エラーなし");
  }
  // 棋譜が長すぎて途中から載せられなかったとき（クライアントが movesTotal を付ける）
  if (typeof meta.movesTotal === "number") {
    parts.push(`棋譜は末尾のみ（全${meta.movesTotal}手）`);
  }
  // D1に残るほうは切れている、という目印。ふつうは出ない（クライアントが手前で収めるため）
  if (metaJson.length > FEEDBACK_META_MAX_LENGTH) parts.push("⚠️保存は途中まで");
  return parts.join(" / ").slice(0, 900);
}

// summary は summarizeFeedbackMeta() の戻り値。ここで meta を受け取って要約しないのは、
// 切り詰める前のJSONから作らせるため（呼び出し側で作って渡す）。
async function notifyDiscord(
  env: Env,
  message: string,
  modes: string | null,
  summary: string,
  title = "将棋Web フィードバック",
): Promise<void> {
  const url = env.DISCORD_WEBHOOK_URL;
  if (!url) return;
  try {
    const fields: Array<{ name: string; value: string }> = [];
    if (modes) fields.push({ name: "問題のモード（申告）", value: modes.slice(0, 900) });
    if (summary) fields.push({ name: "状況（自動）", value: summary });
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [
          {
            title,
            description: message.slice(0, 1900),
            color: 0x9a3b00,
            timestamp: new Date().toISOString(),
            fields,
          },
        ],
      }),
    });
    if (!res.ok) console.error("discord webhook failed:", res.status);
  } catch (e) {
    console.error("discord webhook error:", e);
  }
}

// ---- entry ------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, ctx);
      } catch (e) {
        // RPC の例外は stack に文面が載らないことがあるので、文面も別に出す
        console.error("API error:", String(e), e);
        return errorResponse(500, "internal_error", "Internal server error");
      }
    }
    return env.ASSETS.fetch(request);
  },

  // 定期実行は詰将棋のジョブの起動だけ（wrangler.jsonc の triggers）。予定を足すときは controller.cron で振り分ける
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.GITHUB_DISPATCH_TOKEN) {
      console.log("tsume dispatch skipped: GITHUB_DISPATCH_TOKEN is not set");
      return;
    }
    const failure = await dispatchTsumeDaily(env.GITHUB_DISPATCH_TOKEN);
    if (failure === null) return;
    console.error("tsume dispatch failed:", failure);
    // 起動できないと GitHub の予約実行（半日ほど遅れる）だけに戻り、それだけでは誰も気付かないので知らせる
    await notifyDiscord(
      env,
      `詰将棋の毎日のジョブを起動できませんでした。GitHub の予約実行で遅れて動きます。\n${failure}`,
      null,
      "",
      "将棋Web 詰将棋のジョブの起動に失敗",
    );
  },
} satisfies ExportedHandler<Env>;
