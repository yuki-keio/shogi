// SPDX-License-Identifier: GPL-3.0-only

// MatchRoom Durable Object — one instance and one SQLite row per online-match room.
// WebSocket Hibernation pushes state changes, client pings track liveness without
// waking the object, and alarms enforce disconnect outcomes and 24-hour expiry.
// Room logic runs single-threaded inside the DO, while revision checks remain the
// client-facing conflict protocol.

import { DurableObject } from "cloudflare:workers";
import {
  applyMove,
  createInitialGameState,
  GameState,
  GOTE,
  Move,
  Player,
  SENTE,
} from "./shogi_engine";
import { DISCONNECT_GRACE_MS, ENTRY_GRACE_MS, evaluateDisconnect, DisconnectEval } from "./disconnect";
import type {
  DisconnectInfo,
  HandicapBy,
  MatchPayload,
  MatchType,
  MoveResult,
  RoomResult,
  PublicRoomInfo,
  ReportResult,
  ServerWsMessage,
  SidePref,
  TimeControlType,
} from "./protocol";
import type { Env } from "./env";
import { QUICK_RESIGN_MAX_MOVES, type Score } from "./rating";
import { applyMatchRating, type PlayerBefore } from "./rating_store";
import { saveStrategies } from "./strategies";
import { detectLines, FP_CANDIDATE, FP_NONE, parseLineConfig, parseReportRule, wakeScorer } from "./fairplay";
import { recordReport, startReview } from "./report";
import {
  appendPly,
  clampAway,
  normalizeDevice,
  plyCount,
  saveGameRecord,
  type SavedWindows,
  UNKNOWN_PLY,
} from "./game_record";
import { normalizeInitialPosition } from "../shared/initial_position";
import type { Handicap, InitialPosition } from "../shared/initial_position";

export const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
// Mirrors `showAfterMs` inside evaluateDisconnect (disconnect.ts): how long a
// side must be unseen before the opponent sees the disconnect countdown.
const DISCONNECT_SHOW_AFTER_MS = 15_000;
// While a match is running the DO wakes at least this often as a safety net
// (silent TCP death detection + authoritative state re-sync).
const ACTIVE_TICK_MS = 60_000;
// 1つの席で同時につながっていられる接続の数（ふつうはタブ1枚に1本）。上限が無いと、つながるたびに
// 全員へ盤面を送り直すので、接続を大量に開くだけで部屋の処理が詰まる。相手の手は届いた時刻で
// 持ち時間を判定するので、詰まらせれば相手を時間切れ負けにできてしまう（設計書 §18）
const MAX_SOCKETS_PER_SIDE = 4;
// 応答の途絶えた接続の目安。画面は5秒ごと（1年キャッシュの旧版は10秒ごと）に ping を送り、
// 12秒応答が無いと黙って張り直すので、15秒応答の無い接続は捨てられた跡とみなして上限の数に入れない
const STALE_SOCKET_MS = 15_000;
// 同じ席に開いている接続（応答の途絶えたものを含む）がこの数に達したら、応答の途絶えた接続を閉じる。
// ふだんは閉じない。相手側がもう無い接続は、こちらから閉じても閉じ終わらず、終わるまで（本番で10分〜
// 1時間40分ほど）部屋が休止できずに稼働時間が課金されるため。閉じるのは黙った接続を貯める使い方を止めるときだけ
export const MAX_OPEN_SOCKETS_PER_SIDE = 8;
// 1人が10秒間に送れる要求（接続・WSのメッセージ・状態の問い合わせ・手・投了・設定・入り直し）の上限。
// 手は数秒に1回、問い合わせは3秒に1回なので、ふつうに指していて届く数ではない。1本の接続から
// 不正な手を送り続けるだけでも部屋は詰まる（手元で2万通→相手への返事が約28秒遅れた）ための歯止め
const REQUEST_WINDOW_MS = 10_000;
export const MAX_REQUESTS_PER_WINDOW = 60;
// 上限をこの回数超えた時点で、その人をその場で切断負けにする。閉じても送り続ける改造クライアントは
// 部屋に届く分を止められないので、相手を時間切れにしようとしても先に負ける形で塞ぐ。
// ブラウザは閉じられた接続から送れず、ふつうの使い方は上限の10分の1以下なので、ふつうの人は当たらない
export const FLOOD_FORFEIT_EXCESS = 300;
// Clocks start this long after the second player joins, so neither the 3s
// match-start overlay (plus its 0.7s fade) nor the moment of noticing the
// match eats into the first mover's allowance.
const MATCH_START_BUFFER_MS = 5000;
// A move arriving up to this long after turn_deadline still counts, and the
// flag falls only then. The clock on screen still reads 0:00 at the deadline;
// this only absorbs network delay (設計書 §14). The local COM game's timer in
// online-match.js uses the same grace.
const FLAG_GRACE_MS = 1000;
// だれかと対戦の対局記録（game_record.ts）は、終局の1秒後のアラームで保存する。
// 結果を配る前に入れると、全員の結果表示が D1 の書き込みぶん遅れる。
// 失敗したら少し待ってやり直し、3回で諦める（勝敗と実力値には影響させない）
const RECORD_SAVE_DELAY_MS = 1000;
const RECORD_RETRY_MS = 30_000;
const RECORD_MAX_ATTEMPTS = 3;
// 実力値が書き込まれる前に保存しない。finalizeGameOver が D1 を待っているあいだに、
// それより前に設定したアラーム（時間切れ・切断）が実行されることがあるため。
// 実力値が付かないまま（D1 の失敗など）この時間が過ぎたら、実力値なしで保存する
const RECORD_RATING_WAIT_MS = 30_000;
// Whitelisted time-control presets (seconds). Keep in sync with the
// friend-tc-total / friend-tc-per-move chip options in index.html.
export const TC_ALLOWED: Record<"total" | "per_move", readonly number[]> = {
  total: [600, 300, 180],
  per_move: [60, 30, 10],
};

type FpMeta = { sente: PlayerBefore; gote: PlayerBefore };

/** match.fp_meta（finalizeGameOver が書く）を読む。無い・壊れているときは null */
function parseFpMeta(text: string | null | undefined): FpMeta | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as FpMeta;
    const ok = (b: PlayerBefore | undefined) => typeof b?.games === "number" && typeof b?.fpState === "number";
    return ok(value?.sente) && ok(value?.gote) ? value : null;
  } catch {
    return null;
  }
}

type MatchRow = {
  room_code: string;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  expires_at: number;
  // "" means the sente seat is vacant (the creator chose gote). The column
  // stays NOT NULL because pre-existing rooms carry that constraint and
  // SQLite cannot drop it; "" is falsy so joined-checks read naturally.
  sente_uid: string;
  gote_uid: string | null;
  sente_name: string | null;
  gote_name: string | null;
  state: string; // GameState as JSON
  revision: number;
  game_over: number;
  winner: string | null;
  result_reason: string | null;
  disconnect_side: string | null;
  disconnect_deadline: number | null;
  last_seen_sente: number | null;
  last_seen_gote: number | null;
  // Friend-match settings + clocks (nullable: rooms created before this
  // feature shipped lack them until the lazy ALTERs in loadRow run).
  side_pref: string | null;
  initial_position: string | null;
  host_side: string | null;
  tc_type: string | null;
  tc_seconds: number | null;
  sente_time_ms: number | null; // total mode: remaining at turn start
  gote_time_ms: number | null;
  turn_started_at: number | null; // epoch ms; may sit in the future (start buffer)
  turn_deadline: number | null; // epoch ms; unified alarm driver for both modes
  // "invite" | "matchmaking"; NULL on rooms created before the matchmaking
  // feature shipped (read as "invite" — every old room came from an invite URL).
  match_type: string | null;
  // 実力値・段級位（だれかと対戦のみ）。段級位は入室時に引いて固定し、対局中は動かさない。
  // 実力値・変動幅・昇段ラベルは終局時に finalizeGameOver が1回だけ書く。
  // rating_delta が NULL でないことが「実力値反映ずみ」の印になる。
  sente_rank: number | null;
  gote_rank: number | null;
  sente_rank_visible: number;
  gote_rank_visible: number;
  sente_rating: number | null;
  gote_rating: number | null;
  sente_rating_delta: number | null;
  gote_rating_delta: number | null;
  sente_promoted: string | null;
  gote_promoted: string | null;
  // だれかと対戦の対局記録の材料（game_record.ts）。1手ごとの値をカンマ区切りで足していく。
  // 1手も無ければ NULL。端末の種類は並んだ時点で Matchmaker が決めて渡す
  ply_ms: string | null;
  ply_away: string | null;
  ply_away_ms: string | null;
  sente_device: string | null;
  gote_device: string | null;
  // 0 = 記録をまだ保存していない、1 = 保存した（または諦めた）
  record_state: number | null;
  // 対局前の両者の勝ち＋負け＋引き分けと、ソフト指しの自動制限の状態（JSON。finalizeGameOver が書き、
  // 記録の保存で使う）。実力値が付かなかった対局は NULL
  fp_meta: string | null;
  record_attempts: number | null;
  // その席の人がソフト指しを通報されたら 1（report.ts）
  sente_reported: number;
  gote_reported: number;
};

// 先手から見た結果。実力値は先手視点の1つの数字で持ち回す
function senteScoreFrom(winner: string | null): Score | null {
  if (winner === SENTE) return 1;
  if (winner === GOTE) return 0;
  if (winner === "draw") return 0.5;
  return null;
}

/** 投了した本人がまだ QUICK_RESIGN_MAX_MOVES 手までしか指していない投了か */
function isQuickResign(row: MatchRow): boolean {
  if (row.result_reason !== "resign") return false;
  const { moveCount } = JSON.parse(row.state) as GameState;
  // だれかと対戦は必ず平手で先手から指す。先手の手数は切り上げ、後手の手数は切り捨て
  const resignerMoves = row.winner === GOTE ? Math.ceil(moveCount / 2) : Math.floor(moveCount / 2);
  return resignerMoves <= QUICK_RESIGN_MAX_MOVES;
}

/** この対局でソフト指しを通報された人 */
function reportedUids(row: MatchRow): string[] {
  const uids = [row.sente_reported ? row.sente_uid : null, row.gote_reported ? row.gote_uid : null];
  return uids.filter((uid) => uid !== null);
}

type WsAttachment = { side: Player; uid: string; openedAt: number };

function err(code: string, message: string) {
  return { code, message };
}

export class MatchRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answer client keepalive pings without waking the object (uncharged).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---- storage helpers -------------------------------------------------

  // Created only when a room is actually created: a DO instantiated by a
  // guessed/expired room code must not write storage (a DO with zero storage
  // and no alarm simply ceases to exist — that IS the cleanup).
  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS match (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_code TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        expires_at INTEGER NOT NULL,
        sente_uid TEXT NOT NULL,
        gote_uid TEXT,
        sente_name TEXT,
        gote_name TEXT,
        state TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        game_over INTEGER NOT NULL DEFAULT 0,
        winner TEXT,
        result_reason TEXT,
        disconnect_side TEXT,
        disconnect_deadline INTEGER,
        last_seen_sente INTEGER,
        last_seen_gote INTEGER,
        side_pref TEXT,
        initial_position TEXT,
        host_side TEXT,
        tc_type TEXT,
        tc_seconds INTEGER,
        sente_time_ms INTEGER,
        gote_time_ms INTEGER,
        turn_started_at INTEGER,
        turn_deadline INTEGER,
        match_type TEXT,
        sente_rank INTEGER,
        gote_rank INTEGER,
        sente_rank_visible INTEGER NOT NULL DEFAULT 0,
        gote_rank_visible INTEGER NOT NULL DEFAULT 0,
        sente_rating INTEGER,
        gote_rating INTEGER,
        sente_rating_delta INTEGER,
        gote_rating_delta INTEGER,
        sente_promoted TEXT,
        gote_promoted TEXT,
        ply_ms TEXT,
        ply_away TEXT,
        ply_away_ms TEXT,
        sente_device TEXT,
        gote_device TEXT,
        record_state INTEGER NOT NULL DEFAULT 0,
        record_attempts INTEGER NOT NULL DEFAULT 0,
        fp_meta TEXT,
        sente_reported INTEGER NOT NULL DEFAULT 0,
        gote_reported INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  // Rooms created before the friend-settings feature lack the newer columns;
  // upgrade them in place once per DO wake. Every ALTER is individually
  // swallowed: "duplicate column" on current tables, "no such table" on
  // never-created rooms (where ALTER creates nothing, preserving the
  // zero-storage-stays-zero guarantee).
  private columnsEnsured = false;
  private ensureColumns(): void {
    if (this.columnsEnsured) return;
    for (const ddl of [
      "ALTER TABLE match ADD COLUMN started_at INTEGER",
      "ALTER TABLE match ADD COLUMN ended_at INTEGER",
      "ALTER TABLE match ADD COLUMN side_pref TEXT",
      "ALTER TABLE match ADD COLUMN initial_position TEXT",
      "ALTER TABLE match ADD COLUMN host_side TEXT",
      "ALTER TABLE match ADD COLUMN tc_type TEXT",
      "ALTER TABLE match ADD COLUMN tc_seconds INTEGER",
      "ALTER TABLE match ADD COLUMN sente_time_ms INTEGER",
      "ALTER TABLE match ADD COLUMN gote_time_ms INTEGER",
      "ALTER TABLE match ADD COLUMN turn_started_at INTEGER",
      "ALTER TABLE match ADD COLUMN turn_deadline INTEGER",
      "ALTER TABLE match ADD COLUMN match_type TEXT",
      "ALTER TABLE match ADD COLUMN sente_rank INTEGER",
      "ALTER TABLE match ADD COLUMN gote_rank INTEGER",
      "ALTER TABLE match ADD COLUMN sente_rank_visible INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE match ADD COLUMN gote_rank_visible INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE match ADD COLUMN sente_rating INTEGER",
      "ALTER TABLE match ADD COLUMN gote_rating INTEGER",
      "ALTER TABLE match ADD COLUMN sente_rating_delta INTEGER",
      "ALTER TABLE match ADD COLUMN gote_rating_delta INTEGER",
      "ALTER TABLE match ADD COLUMN sente_promoted TEXT",
      "ALTER TABLE match ADD COLUMN gote_promoted TEXT",
      "ALTER TABLE match ADD COLUMN ply_ms TEXT",
      "ALTER TABLE match ADD COLUMN ply_away TEXT",
      "ALTER TABLE match ADD COLUMN ply_away_ms TEXT",
      "ALTER TABLE match ADD COLUMN sente_device TEXT",
      "ALTER TABLE match ADD COLUMN gote_device TEXT",
      "ALTER TABLE match ADD COLUMN record_state INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE match ADD COLUMN record_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE match ADD COLUMN fp_meta TEXT",
      "ALTER TABLE match ADD COLUMN sente_reported INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE match ADD COLUMN gote_reported INTEGER NOT NULL DEFAULT 0",
    ]) {
      try {
        this.ctx.storage.sql.exec(ddl);
      } catch {
        // column already exists, or the table was never created
      }
    }
    this.columnsEnsured = true;
  }

  private loadRow(): MatchRow | null {
    this.ensureColumns();
    try {
      const rows = this.ctx.storage.sql
        .exec<MatchRow>("SELECT * FROM match WHERE id = 1")
        .toArray();
      return rows.length > 0 ? rows[0] : null;
    } catch {
      // Table does not exist: never created, or wiped by the expiry alarm.
      return null;
    }
  }

  private activeRow(nowMs: number): MatchRow | null {
    const row = this.loadRow();
    if (!row) return null;
    if (nowMs >= row.expires_at) return null; // expired; alarm will clean up
    return row;
  }

  private touch(side: Player, nowMs: number): void {
    const col = side === SENTE ? "last_seen_sente" : "last_seen_gote";
    this.ctx.storage.sql.exec(`UPDATE match SET ${col} = ? WHERE id = 1`, nowMs);
  }

  // ---- presence / disconnect -------------------------------------------

  // When the socket was last alive: its open time or its latest auto-answered ping.
  private socketLastSeen(ws: WebSocket): number {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    return Math.max(att?.openedAt ?? 0, auto?.getTime() ?? 0);
  }

  // `exclude` skips a socket that is in the middle of closing —
  // webSocketClose still sees it in getWebSockets() while the handler runs.
  private sideSocketFreshness(side: Player, exclude?: WebSocket): number | null {
    let newest: number | null = null;
    for (const ws of this.ctx.getWebSockets(side)) {
      if (ws === exclude) continue;
      const ts = this.socketLastSeen(ws);
      if (newest === null || ts > newest) newest = ts;
    }
    return newest;
  }

  /**
   * 同じ席の接続が上限に達しているか。数えるのは生きている接続だけで、応答の途絶えた接続（タブを閉じた・
   * 回線が切れた跡）は数えない。数えないまま際限なく残すと、黙った接続を貯めて上限をすり抜けられるので、
   * 開いている接続が MAX_OPEN_SOCKETS_PER_SIDE 本に達したときだけ、応答の途絶えた接続を閉じる
   */
  private sideSocketsFull(side: Player, nowMs: number): boolean {
    const open = this.ctx
      .getWebSockets(side)
      .filter((ws) => ws.readyState === 1 /* OPEN — closing sockets linger in the list */);
    const stale = open.filter((ws) => nowMs - this.socketLastSeen(ws) > STALE_SOCKET_MS);
    if (open.length >= MAX_OPEN_SOCKETS_PER_SIDE) {
      for (const ws of stale) {
        try {
          ws.close(1000, "stale");
        } catch {
          // ignore
        }
      }
    }
    return open.length - stale.length >= MAX_SOCKETS_PER_SIDE;
  }

  // 1人ごとの要求の数（uid → 数え始めた時刻と数）。眠ると消えるが、詰まらせるほど送られている間は眠らない。
  // 数えるのはトークンか座席で確かめた uid だけなので、この部屋の対局者の数より増えない
  private readonly requestCounts = new Map<string, { windowStart: number; count: number }>();

  /**
   * 要求を1つ数え、上限を超えたら true。数えるのは本人の枠だけなので、相手の要求は止めない。
   * 上限を FLOOD_FORFEIT_EXCESS 回超えた時点で、その人をその場で切断負けにする
   */
  private async limitRequest(uid: string, nowMs: number): Promise<boolean> {
    const entry = this.requestCounts.get(uid);
    if (!entry || nowMs - entry.windowStart >= REQUEST_WINDOW_MS) {
      this.requestCounts.set(uid, { windowStart: nowMs, count: 1 });
      return false;
    }
    entry.count += 1;
    if (entry.count === MAX_REQUESTS_PER_WINDOW + FLOOD_FORFEIT_EXCESS) {
      await this.forfeitFlooder(uid, nowMs);
    }
    return entry.count > MAX_REQUESTS_PER_WINDOW;
  }

  /** 送り続けた人を切断負けにする。対局中で、その人が座っているときだけ。書き込みは切断負けと同じ道を通す */
  private async forfeitFlooder(uid: string, nowMs: number): Promise<void> {
    const row = this.activeRow(nowMs);
    if (!row || row.game_over || !this.bothSeated(row)) return;
    const side: Player | null = row.sente_uid === uid ? SENTE : row.gote_uid === uid ? GOTE : null;
    if (side === null) return;
    console.warn(`[ROOM_FLOOD] ${row.room_code}: ${side} forfeited for flooding`);
    await this.finalizeDisconnect(
      row,
      {
        gameOver: true,
        winner: side === SENTE ? GOTE : SENTE,
        resultReason: "disconnect",
        disconnect_side: side,
        disconnect_deadline: new Date(nowMs).toISOString(),
      },
      nowMs,
    );
  }

  private effectiveLastSeen(
    row: MatchRow,
    side: Player,
    exclude?: WebSocket,
  ): number | null {
    const stored = side === SENTE ? row.last_seen_sente : row.last_seen_gote;
    const wsTs = this.sideSocketFreshness(side, exclude);
    if (stored === null && wsTs === null) return null;
    return Math.max(stored ?? 0, wsTs ?? 0);
  }

  private sideConnected(side: Player, nowMs: number, exclude?: WebSocket): boolean {
    const ts = this.sideSocketFreshness(side, exclude);
    // 相手に切断の帯を出し始めるのと同じ15秒で切る。長くすると、その間は切断負けの予約が
    // 入らず、帯の「残り0秒」より遅れて決着する（画面は5秒ごと、1年キャッシュの旧版は
    // 10秒ごとに ping を送るので、つながっている席が15秒を超えて黙ることはない）
    return ts !== null && nowMs - ts < DISCONNECT_SHOW_AFTER_MS;
  }

  // Both seats occupied = the match has started. (The creator may sit either
  // seat, so a single-seat check like `gote_uid` is no longer meaningful.)
  private bothSeated(row: MatchRow): boolean {
    return Boolean(row.sente_uid) && Boolean(row.gote_uid);
  }

  private tcType(row: MatchRow): TimeControlType {
    const t = row.tc_type;
    if ((t === "total" || t === "per_move") && (row.tc_seconds ?? 0) > 0) return t;
    return "none";
  }

  // だれかと対戦で、組まれてから一度も部屋に入っていない席は短い猶予にする。
  // 組まれた時点の last_seen は started_at と同じ値で、接続・問い合わせ・手のどれかが届くと進む
  private disconnectGraceMs(row: MatchRow, side: Player): number {
    if (row.match_type !== "matchmaking" || row.started_at === null) return DISCONNECT_GRACE_MS;
    const seen = this.effectiveLastSeen(row, side);
    return seen !== null && seen <= row.started_at ? ENTRY_GRACE_MS : DISCONNECT_GRACE_MS;
  }

  private evaluate(row: MatchRow, nowMs: number): DisconnectEval {
    const started = this.bothSeated(row) && !row.game_over;
    const s = this.effectiveLastSeen(row, SENTE);
    const g = this.effectiveLastSeen(row, GOTE);
    return evaluateDisconnect({
      nowMs,
      started,
      lastSeenSente: s !== null ? new Date(s).toISOString() : null,
      lastSeenGote: g !== null ? new Date(g).toISOString() : null,
      graceSenteMs: this.disconnectGraceMs(row, SENTE),
      graceGoteMs: this.disconnectGraceMs(row, GOTE),
    });
  }

  // ---- payload building --------------------------------------------------

  private toPayload(row: MatchRow, dc: DisconnectEval | null): MatchPayload {
    const gameOver = Boolean(row.game_over);
    let dcSide: Player | null = null;
    let dcDeadline: string | null = null;
    if (gameOver) {
      dcSide = (row.disconnect_side as Player | null) ?? null;
      dcDeadline =
        row.disconnect_deadline !== null
          ? new Date(row.disconnect_deadline).toISOString()
          : null;
    } else if (dc) {
      dcSide = dc.disconnect_side;
      dcDeadline = dc.disconnect_deadline;
    }
    const tcType = this.tcType(row);
    const sidePref = row.side_pref;
    const initialPosition = this.initialPosition(row);
    const hostSide = this.hostSide(row);
    return {
      room_code: row.room_code,
      created_at: new Date(row.created_at).toISOString(),
      started_at: typeof row.started_at === "number" ? new Date(row.started_at).toISOString() : null,
      ended_at: typeof row.ended_at === "number" ? new Date(row.ended_at).toISOString() : null,
      expires_at: new Date(row.expires_at).toISOString(),
      sente_joined: Boolean(row.sente_uid),
      gote_joined: Boolean(row.gote_uid),
      sente_name: row.sente_name,
      gote_name: row.gote_name,
      state: JSON.parse(row.state) as GameState,
      revision: row.revision,
      game_over: gameOver,
      winner: (row.winner as MatchPayload["winner"]) ?? null,
      result_reason: row.result_reason,
      disconnect_side: dcSide,
      disconnect_deadline: dcDeadline,
      side_pref:
        sidePref === "sente" || sidePref === "gote" || sidePref === "random"
          ? sidePref
          : null,
      initial_position: initialPosition,
      handicap: initialPosition.handicap,
      handicap_by: initialPosition.handicap === "none" || hostSide === null
        ? null
        : initialPosition.handicapSide === hostSide ? "host" : "guest",
      host_side: hostSide,
      match_type: row.match_type === "matchmaking" ? "matchmaking" : "invite",
      tc_type: tcType,
      tc_seconds: tcType === "none" ? 0 : (row.tc_seconds ?? 0),
      sente_time_ms: tcType === "total" ? (row.sente_time_ms ?? null) : null,
      gote_time_ms: tcType === "total" ? (row.gote_time_ms ?? null) : null,
      turn_deadline:
        !gameOver && typeof row.turn_deadline === "number"
          ? new Date(row.turn_deadline).toISOString()
          : null,
      server_now: new Date().toISOString(),
      sente_rank: row.sente_rank ?? null,
      gote_rank: row.gote_rank ?? null,
      sente_rank_visible: row.match_type === "matchmaking" && row.sente_rank_visible === 1,
      gote_rank_visible: row.match_type === "matchmaking" && row.gote_rank_visible === 1,
      sente_rating: row.sente_rating ?? null,
      gote_rating: row.gote_rating ?? null,
      sente_rating_delta: row.sente_rating_delta ?? null,
      gote_rating_delta: row.gote_rating_delta ?? null,
      sente_promoted: row.sente_promoted ?? null,
      gote_promoted: row.gote_promoted ?? null,
    };
  }

  private initialPosition(row: MatchRow): InitialPosition {
    return normalizeInitialPosition(row.initial_position ? JSON.parse(row.initial_position) : undefined);
  }

  private hostSide(row: MatchRow): Player | null {
    if (row.host_side === SENTE || row.host_side === GOTE) return row.host_side;
    // A waiting older room has only its creator seated. After both seats fill,
    // its creator cannot be inferred reliably and the value stays unknown.
    if (!this.bothSeated(row)) return row.sente_uid ? SENTE : row.gote_uid ? GOTE : null;
    return null;
  }

  async getPublicInfo(params: { uid?: string } = {}): Promise<{ ok: true; room: PublicRoomInfo } | { ok: false; error: { code: string; message: string } }> {
    const row = this.activeRow(Date.now());
    if (!row) return { ok: false, error: err("not_found", "Room not found (or expired)") };
    const initialPosition = this.initialPosition(row);
    const hostSide = this.hostSide(row);
    const tcType = this.tcType(row);
    return {
      ok: true,
      room: {
        room_code: row.room_code,
        revision: row.revision,
        initial_position: initialPosition,
        handicap: initialPosition.handicap,
        handicap_by: initialPosition.handicap === "none" || hostSide === null
          ? null
          : initialPosition.handicapSide === hostSide ? "host" : "guest",
        host_side: hostSide,
        side_pref: row.side_pref === "sente" || row.side_pref === "gote" || row.side_pref === "random" ? row.side_pref : null,
        tc_type: tcType,
        tc_seconds: tcType === "none" ? 0 : (row.tc_seconds ?? 0),
        joinable: !row.game_over && !this.bothSeated(row),
        rejoining: Boolean(params.uid && (row.sente_uid === params.uid || row.gote_uid === params.uid)),
        game_over: Boolean(row.game_over),
      },
    };
  }

  private toDisconnectInfo(row: MatchRow, dc: DisconnectEval | null): DisconnectInfo {
    if (row.game_over || !dc) return { side: null, deadline: null };
    return { side: dc.disconnect_side, deadline: dc.disconnect_deadline };
  }

  // ---- broadcasting ------------------------------------------------------

  private broadcastState(row: MatchRow, dc: DisconnectEval | null, exclude?: WebSocket): void {
    const match = this.toPayload(row, dc);
    const disconnect = this.toDisconnectInfo(row, dc);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      // 閉じかけの接続は飛ばす。こちらから閉じても相手が応じないと一覧に残り続けるので、
      // 送って失敗させる処理を配るたびに積み重ねない
      if (ws.readyState !== 1 /* OPEN */) continue;
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) continue;
      const msg: ServerWsMessage = { type: "state", match, disconnect, yourSide: att.side };
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        try {
          ws.close(1011, "send_failed");
        } catch {
          // ignore
        }
      }
    }
  }

  // ---- alarm scheduling ----------------------------------------------------

  private scheduleAlarm(row: MatchRow, nowMs: number, exclude?: WebSocket): void {
    let next = row.expires_at;
    if (this.bothSeated(row) && !row.game_over) {
      next = Math.min(next, nowMs + ACTIVE_TICK_MS);
      // Flag fall, once the grace is over (a past time makes the alarm fire immediately).
      if (typeof row.turn_deadline === "number") {
        next = Math.min(next, row.turn_deadline + FLAG_GRACE_MS);
      }
      for (const side of [SENTE, GOTE] as const) {
        if (this.sideConnected(side, nowMs, exclude)) continue;
        const ls = this.effectiveLastSeen(row, side, exclude);
        if (ls === null) continue;
        const show = ls + DISCONNECT_SHOW_AFTER_MS;
        const drop = ls + this.disconnectGraceMs(row, side);
        if (show > nowMs) next = Math.min(next, show);
        // 期限を過ぎていても捨てない（入り直しで予約がずれたときなど）。過去の時刻ならすぐ発火する
        next = Math.min(next, Math.max(drop, nowMs));
      }
    }
    if (this.recordPending(row)) {
      const delay = row.record_attempts
        ? RECORD_RETRY_MS
        : this.recordReady(row, nowMs)
          ? RECORD_SAVE_DELAY_MS
          : RECORD_RATING_WAIT_MS;
      next = Math.min(next, nowMs + delay);
    }
    void this.ctx.storage.setAlarm(next);
  }

  // ---- 対局記録（だれかと対戦。game_record.ts） ------------------------------

  private recordPending(row: MatchRow): boolean {
    return (
      row.match_type === "matchmaking" &&
      Boolean(row.game_over) &&
      this.bothSeated(row) &&
      (row.record_state ?? 0) === 0
    );
  }

  /** 実力値が書き込まれたか、待っても付かなかったか（RECORD_RATING_WAIT_MS） */
  private recordReady(row: MatchRow, nowMs: number): boolean {
    return row.sente_rating_delta !== null || nowMs >= (row.ended_at ?? 0) + RECORD_RATING_WAIT_MS;
  }

  /**
   * 終局した対局を記録用の D1 に1行保存する。アラーム（alarm）からだけ呼ぶ。
   * 🔴 勝敗と実力値には影響させない。失敗しても投げず、回数を数えてやり直す
   */
  private async saveRecord(row: MatchRow, nowMs: number): Promise<void> {
    const state = JSON.parse(row.state) as GameState;
    const moves = Array.isArray(state.usiMoveHistory) ? state.usiMoveHistory : [];
    // デプロイの時点で進んでいた対局は、1手ごとの列が途中からしか無い。手数と合わない記録は残さない
    const complete = [row.ply_ms, row.ply_away, row.ply_away_ms].every(
      (list) => plyCount(list) === moves.length,
    );
    // ソフト指しの自動制限（fairplay.ts）。対局前に判定済み・候補だった人は1段目を計算しない
    const meta = parseFpMeta(row.fp_meta);
    const config = parseLineConfig(this.env.FAIRPLAY_CONFIG);
    const undecided = (before: PlayerBefore | undefined) => (before?.fpState ?? FP_NONE) === FP_NONE;
    const attempts = (row.record_attempts ?? 0) + 1;
    /** 失敗を数え、もう一度やり直すなら true */
    const retryLater = (tag: string, e: unknown) => {
      this.ctx.storage.sql.exec("UPDATE match SET record_attempts = ? WHERE id = 1", attempts);
      console.warn(`[${tag}] save failed (attempt ${attempts}): ${String(e)}`);
      return attempts < RECORD_MAX_ATTEMPTS;
    };
    let windows: SavedWindows | null = null;
    if (complete) {
      try {
        windows = await saveGameRecord(
          this.env.RECORDS,
          {
            roomCode: row.room_code,
            startedAt: row.started_at,
            endedAt: row.ended_at ?? nowMs,
            senteUid: row.sente_uid,
            goteUid: row.gote_uid!,
            winner: row.winner,
            resultReason: row.result_reason,
            moves,
            plyMs: row.ply_ms ?? "",
            plyAway: row.ply_away ?? "",
            plyAwayMs: row.ply_away_ms ?? "",
            senteDevice: normalizeDevice(row.sente_device),
            goteDevice: normalizeDevice(row.gote_device),
            senteRatingAfter: row.sente_rating,
            senteRatingDelta: row.sente_rating_delta,
            goteRatingAfter: row.gote_rating,
            goteRatingDelta: row.gote_rating_delta,
            senteRank: row.sente_rank,
            goteRank: row.gote_rank,
            senteFresh: meta?.sente.games === 0,
            goteFresh: meta?.gote.games === 0,
          },
          nowMs,
          {
            windows: config
              ? { recentGames: config.recentGames, sente: undecided(meta?.sente), gote: undecided(meta?.gote) }
              : null,
          },
        );
      } catch (e) {
        if (retryLater("GAME_RECORD", e)) return;
      }
    }
    // 通報された人の再審査は、この対局も採点に入るように記録の後で始める。始められなければ記録からやり直す
    // （記録は二重に入らない）
    try {
      await this.startReviews(nowMs);
    } catch (e) {
      if (retryLater("REPORT", e)) return;
    }
    // 🔴 startReviews が通報を見終えてからここまでに await を挟まない。挟むと、その間の通報が再審査されない
    this.ctx.storage.sql.exec("UPDATE match SET record_state = 1 WHERE id = 1");
    if (config) await this.applyFairplay(config, this.loadRow() ?? row, meta, windows, nowMs);
    if (!windows) return;
    try {
      await saveStrategies(this.env.DB, { sente: row.sente_uid, gote: row.gote_uid! }, moves);
    } catch (e) {
      console.warn(`[STRATEGY] save failed: ${String(e)}`);
    }
  }

  /** この対局で通報された人の再審査を始める（report.ts）。DB を待つ間に届いた通報も拾う */
  private async startReviews(nowMs: number): Promise<void> {
    const rule = parseReportRule(this.env.FAIRPLAY_CONFIG);
    if (!rule) return;
    const started = new Set<string>();
    for (;;) {
      const row = this.loadRow();
      const uid = row && reportedUids(row).find((reported) => !started.has(reported));
      if (!uid) return;
      await startReview(this.env.DB, uid, rule.gap, nowMs);
      started.add(uid);
    }
  }

  /**
   * 1段目の線に当たった人を「候補」にし、候補の人・調査中の人・この対局で通報された人の終局を
   * 採点の Worker に知らせる（fairplay.ts）。windows は、記録を保存できなかったときは null。
   * 🔴 記録の保存の後に行い、失敗しても記録のやり直しや勝敗には響かせない（次の終局でまた判定する）
   */
  private async applyFairplay(
    config: NonNullable<ReturnType<typeof parseLineConfig>>,
    row: MatchRow,
    meta: FpMeta | null,
    windows: SavedWindows | null,
    nowMs: number,
  ): Promise<void> {
    const reported = reportedUids(row);
    for (const side of ["sente", "gote"] as const) {
      const uid = side === "sente" ? row.sente_uid : row.gote_uid;
      if (!uid) continue;
      const before = meta?.[side];
      let wake = before?.fpState === FP_CANDIDATE || before?.reviewing === true || reported.includes(uid);
      const w = windows?.[side];
      const lines = w ? detectLines(config, w.cum, w.recent) : [];
      if (lines.length > 0) {
        try {
          // 判定済みの人を候補に戻さない（対局前の状態が分からなかったときも、ここで弾く）
          const result = await this.env.DB.prepare(
            "UPDATE player_rating SET fp_state = ?1, fp_lines = ?2, fp_at = ?3 WHERE uid = ?4 AND fp_state = ?5",
          )
            .bind(FP_CANDIDATE, lines.join(","), nowMs, uid, FP_NONE)
            .run();
          if ((result.meta?.changes ?? 0) > 0) {
            wake = true;
            console.log(`[FAIRPLAY] candidate: ${lines.join(",")}`);
          }
        } catch (e) {
          console.warn(`[FAIRPLAY] candidate update failed: ${String(e)}`);
        }
      }
      if (wake) await wakeScorer(this.env.FAIRPLAY, uid, this.env.FAIRPLAY_CONFIG ?? "");
    }
  }

  // ---- rating ------------------------------------------------------------

  /**
   * 終局が確定した直後に必ず1回だけ通る道。**実力値を動かすのはここだけ**。
   * 終局の書き込み自体は詰み・投了・時間切れ・切断負けの4か所に分かれたままだが、
   * どれも「UPDATE → loadRow → ここ → broadcastState」の順で通す決まりにしてある。
   * 終局のパスを増やすときは、broadcast の前にここを呼ぶこと。
   *
   * 🔴 実力値が付かなくても対局結果は必ず配る。D1 の失敗をここで投げると、
   *    勝敗そのものが相手に届かなくなる（例外は飲んで、変動なしで先へ進める）。
   */
  private async finalizeGameOver(row: MatchRow, nowMs: number): Promise<MatchRow> {
    if (!row.game_over) return row;
    // 友達対戦は実力値対象外
    if (row.match_type !== "matchmaking") return row;
    // delta が入っている = 反映ずみ（alarm の再実行で二度払いしない）
    if (row.sente_rating_delta !== null) return row;
    const senteUid = row.sente_uid;
    const goteUid = row.gote_uid;
    if (!senteUid || !goteUid) return row;
    const senteScore = senteScoreFrom(row.winner);
    if (senteScore === null) return row;

    try {
      const applied = await applyMatchRating(this.env.DB, {
        roomCode: row.room_code,
        senteUid,
        goteUid,
        senteScore,
        quickResign: isQuickResign(row),
        nowMs,
      });
      if (!applied) return row;
      this.ctx.storage.sql.exec(
        `UPDATE match SET
           sente_rank = ?, gote_rank = ?,
           sente_rating = ?, gote_rating = ?,
           sente_rating_delta = ?, gote_rating_delta = ?,
           sente_promoted = ?, gote_promoted = ?, fp_meta = ?
         WHERE id = 1`,
        applied.sente.bestRank,
        applied.gote.bestRank,
        applied.sente.display,
        applied.gote.display,
        applied.sente.displayDelta,
        applied.gote.displayDelta,
        applied.sente.promotedTo,
        applied.gote.promotedTo,
        JSON.stringify(applied.before),
      );
      return this.loadRow() ?? row;
    } catch {
      // D1 が落ちている / 同じ room_code で既に反映されている（DO の再起動後など）。
      // どちらも「変動を出さないだけ」で対局結果は通常どおり配る
      return row;
    }
  }

  private async finalizeDisconnect(
    row: MatchRow,
    dc: DisconnectEval,
    nowMs: number,
  ): Promise<MatchRow> {
    const deadlineMs = dc.disconnect_deadline ? Date.parse(dc.disconnect_deadline) : null;
    this.ctx.storage.sql.exec(
      `UPDATE match SET game_over = 1, winner = ?, result_reason = ?, ended_at = COALESCE(ended_at, ?),
         disconnect_side = ?, disconnect_deadline = ?,
         turn_started_at = NULL, turn_deadline = NULL, revision = revision + 1
       WHERE id = 1`,
      dc.winner,
      dc.resultReason,
      nowMs,
      dc.disconnect_side,
      Number.isFinite(deadlineMs as number) ? deadlineMs : null,
    );
    const updated = await this.finalizeGameOver(this.loadRow()!, nowMs);
    this.broadcastState(updated, null);
    this.scheduleAlarm(updated, nowMs);
    return updated;
  }

  // ---- time control ------------------------------------------------------

  // The flag falls FLAG_GRACE_MS after the deadline the clients count down to.
  private isTimedOut(row: MatchRow, nowMs: number): boolean {
    return (
      this.bothSeated(row) &&
      !row.game_over &&
      typeof row.turn_deadline === "number" &&
      nowMs >= row.turn_deadline + FLAG_GRACE_MS
    );
  }

  // The side to move ran out of time: they lose. Mirrors finalizeDisconnect.
  private async finalizeTimeout(row: MatchRow, nowMs: number): Promise<MatchRow> {
    const state = JSON.parse(row.state) as GameState;
    const loser: Player = state.currentPlayer === GOTE ? GOTE : SENTE;
    const winner: Player = loser === SENTE ? GOTE : SENTE;
    const zeroLoserClock =
      this.tcType(row) === "total"
        ? `, ${loser === SENTE ? "sente_time_ms" : "gote_time_ms"} = 0`
        : "";
    this.ctx.storage.sql.exec(
      `UPDATE match SET game_over = 1, winner = ?, result_reason = 'timeout', ended_at = COALESCE(ended_at, ?),
         disconnect_side = NULL, disconnect_deadline = NULL,
         turn_started_at = NULL, turn_deadline = NULL${zeroLoserClock},
         revision = revision + 1
       WHERE id = 1`,
      winner,
      nowMs,
    );
    const updated = await this.finalizeGameOver(this.loadRow()!, nowMs);
    this.broadcastState(updated, null);
    this.scheduleAlarm(updated, nowMs);
    return updated;
  }

  // Called once when the second player joins: arm the first mover's clock.
  private initializeClocks(nowMs: number): void {
    const row = this.loadRow();
    if (!row) return;
    const tcType = this.tcType(row);
    if (tcType === "none") return;
    const allowanceMs = (row.tc_seconds ?? 0) * 1000;
    const startAt = nowMs + MATCH_START_BUFFER_MS;
    if (tcType === "total") {
      this.ctx.storage.sql.exec(
        `UPDATE match SET sente_time_ms = ?, gote_time_ms = ?,
           turn_started_at = ?, turn_deadline = ? WHERE id = 1`,
        allowanceMs,
        allowanceMs,
        startAt,
        startAt + allowanceMs,
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE match SET turn_started_at = ?, turn_deadline = ? WHERE id = 1`,
        startAt,
        startAt + allowanceMs,
      );
    }
  }

  // ---- RPC: room lifecycle -------------------------------------------------

  private resolveSidePref(pref: SidePref): Player {
    if (pref === "random") {
      return (crypto.getRandomValues(new Uint8Array(1))[0] & 1) === 1 ? SENTE : GOTE;
    }
    return pref === "gote" ? GOTE : SENTE;
  }

  async createRoom(params: {
    roomCode: string;
    uid: string;
    displayName: string | null;
    sidePref: SidePref;
    tcType: TimeControlType;
    tcSeconds: number;
    handicap?: Handicap;
    handicapBy?: HandicapBy;
    matchType?: MatchType; // default "invite": every pre-existing caller is the invite flow
    // 到達最高の段級位。Matchmaker が D1 から引いて渡す（友達対戦では渡さない）。
    // 入室時に固めるので、対局中に相手のバッジが動くことはない。
    bestRank?: number | null;
    // 端末の種類（対局記録用）。Matchmaker が並んだ時点で決めて渡す（友達対戦では渡さない）
    device?: string | null;
  }): Promise<RoomResult> {
    const now = Date.now();
    this.ensureSchema();
    if (this.loadRow()) {
      return { ok: false, error: err("room_exists", "Room already exists") };
    }
    const handicap = params.matchType === "matchmaking" ? "none" : params.handicap ?? "none";
    const resolved = this.resolveHostSeat(params.sidePref, handicap, params.handicapBy ?? "host");
    const tcType = params.matchType === "matchmaking" ? "per_move" : params.tcType;
    const tcSeconds = params.matchType === "matchmaking" ? 30 : params.tcSeconds;
    const initialPosition = normalizeInitialPosition({ handicap });
    const initialState = createInitialGameState(initialPosition);
    this.ctx.storage.sql.exec(
      `INSERT INTO match (
         id, room_code, created_at, expires_at,
         sente_uid, gote_uid, sente_name, gote_name,
         state, revision, game_over, winner, result_reason,
         disconnect_side, disconnect_deadline, last_seen_sente, last_seen_gote,
         side_pref, tc_type, tc_seconds, match_type, initial_position, host_side
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params.roomCode,
      now,
      now + ROOM_TTL_MS,
      resolved === SENTE ? params.uid : "",
      resolved === GOTE ? params.uid : null,
      resolved === SENTE ? params.displayName : null,
      resolved === GOTE ? params.displayName : null,
      JSON.stringify(initialState),
      resolved === SENTE ? now : null,
      resolved === GOTE ? now : null,
      params.sidePref,
      tcType === "none" ? null : tcType,
      tcType === "none" ? null : tcSeconds,
      params.matchType === "matchmaking" ? "matchmaking" : "invite",
      JSON.stringify(initialPosition),
      resolved,
    );
    this.storeRank(resolved, params.bestRank);
    this.storeDevice(resolved, params.device);
    const row = this.loadRow()!;
    this.scheduleAlarm(row, now);
    return {
      ok: true,
      match: this.toPayload(row, null),
      yourSide: resolved,
      disconnect: { side: null, deadline: null },
    };
  }

  // 駒落ちは駒を減らす人（上手）が後手の席に着く。招待した人の希望（先手・後手・ランダム）で決めるのは平手だけ
  private resolveHostSeat(pref: SidePref, handicap: Handicap, handicapBy: HandicapBy): Player {
    if (handicap === "none") return this.resolveSidePref(pref);
    return handicapBy === "host" ? GOTE : SENTE;
  }

  private storeRank(side: Player, bestRank: number | null | undefined): void {
    if (typeof bestRank !== "number" || !Number.isInteger(bestRank)) return;
    const col = side === SENTE ? "sente_rank" : "gote_rank";
    const visibleCol = side === SENTE ? "sente_rank_visible" : "gote_rank_visible";
    this.ctx.storage.sql.exec(`UPDATE match SET ${col} = ?, ${visibleCol} = 1 WHERE id = 1`, bestRank);
  }

  private storeDevice(side: Player, device: string | null | undefined): void {
    const kind = normalizeDevice(device);
    if (kind === null) return;
    const col = side === SENTE ? "sente_device" : "gote_device";
    this.ctx.storage.sql.exec(`UPDATE match SET ${col} = ? WHERE id = 1`, kind);
  }

  async join(params: {
    uid: string;
    displayName: string | null;
    bestRank?: number | null;
    device?: string | null;
    expectedRevision?: number;
  }): Promise<RoomResult> {
    const now = Date.now();
    const row = this.activeRow(now);
    if (!row) {
      return { ok: false, error: err("not_found", "Room not found (or expired)") };
    }

    const isSente = Boolean(row.sente_uid) && row.sente_uid === params.uid;
    const isGote = Boolean(row.gote_uid) && row.gote_uid === params.uid;
    // 入り直し（座っている本人）は、ほかの要求と同じ枠で数える。座っていない uid は Worker の IP ごとの制限に任せる
    if ((isSente || isGote) && (await this.limitRequest(params.uid, now))) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    // The creator may occupy either seat; the joiner takes whichever is empty.
    const emptySeat: Player | null = !row.sente_uid ? SENTE : !row.gote_uid ? GOTE : null;
    const assigningSeat: Player | null = !isSente && !isGote ? emptySeat : null;

    if (row.game_over && !isSente && !isGote) {
      return { ok: false, error: err("game_over", "This match has already ended") };
    }
    if (!isSente && !isGote && emptySeat === null) {
      return { ok: false, error: err("room_full", "This room is already full") };
    }
    if (assigningSeat !== null && params.expectedRevision !== undefined && params.expectedRevision !== row.revision) {
      return { ok: false, error: err("join_conflict", "Invitation conditions changed; review them again") };
    }

    if (assigningSeat !== null) {
      const uidCol = assigningSeat === SENTE ? "sente_uid" : "gote_uid";
      const nameCol = assigningSeat === SENTE ? "sente_name" : "gote_name";
      this.ctx.storage.sql.exec(
        `UPDATE match SET ${uidCol} = ?, ${nameCol} = ?, last_seen_sente = ?, last_seen_gote = ?,
           started_at = COALESCE(started_at, ?)
         WHERE id = 1`,
        params.uid,
        params.displayName,
        now,
        now,
        now,
      );
      this.storeRank(assigningSeat, params.bestRank);
      this.storeDevice(assigningSeat, params.device);
      // Both seats are now occupied: the match starts and clocks arm.
      this.initializeClocks(now);
    } else if (isSente && params.displayName && !row.sente_name) {
      this.ctx.storage.sql.exec(
        "UPDATE match SET sente_name = ? WHERE id = 1",
        params.displayName,
      );
    } else if (isGote && params.displayName && !row.gote_name) {
      this.ctx.storage.sql.exec(
        "UPDATE match SET gote_name = ? WHERE id = 1",
        params.displayName,
      );
    }

    const mySide: Player = isSente ? SENTE : isGote ? GOTE : assigningSeat!;
    this.touch(mySide, now);

    const updated = this.loadRow()!;
    const dc = updated.game_over ? null : this.evaluate(updated, now);

    if (assigningSeat !== null) {
      // The match just started, so tell the waiting creator immediately.
      this.broadcastState(updated, dc);
    }
    this.scheduleAlarm(updated, now);

    return {
      ok: true,
      match: this.toPayload(updated, dc),
      yourSide: mySide,
      disconnect: this.toDisconnectInfo(updated, dc),
    };
  }

  // Pre-join settings edit by the creator. Once the opponent joins, settings
  // are locked (match_started). A seat change invalidates the caller's token
  // side and every WS attachment/hibernation tag, so all room sockets are
  // force-closed (4001) and the Worker re-signs a token for the new seat.
  async updateSettings(params: {
    uid: string;
    sidePref: SidePref;
    tcType: TimeControlType;
    tcSeconds: number;
    handicap?: Handicap;
    handicapBy?: HandicapBy;
  }): Promise<RoomResult> {
    const now = Date.now();
    if (await this.limitRequest(params.uid, now)) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    const row = this.activeRow(now);
    if (!row) {
      return { ok: false, error: err("not_found", "Room not found (or expired)") };
    }
    if (row.game_over) {
      return { ok: false, error: err("game_over", "This match has already ended") };
    }
    if (row.match_type === "matchmaking") {
      return { ok: false, error: err("forbidden", "Matchmaking conditions are fixed") };
    }
    if (this.bothSeated(row)) {
      return {
        ok: false,
        error: err("match_started", "Opponent already joined; settings are locked"),
      };
    }
    const isSente = Boolean(row.sente_uid) && row.sente_uid === params.uid;
    const isGote = Boolean(row.gote_uid) && row.gote_uid === params.uid;
    if (!isSente && !isGote) {
      return { ok: false, error: err("forbidden", "You are not a participant of this room") };
    }

    const currentSeat: Player = isSente ? SENTE : GOTE;
    const currentPosition = this.initialPosition(row);
    const handicap = params.handicap ?? currentPosition.handicap;
    const handicapBy = params.handicapBy ?? (currentPosition.handicap === "none" || currentPosition.handicapSide === currentSeat ? "host" : "guest");
    const resolved = this.resolveHostSeat(params.sidePref, handicap, handicapBy);
    const initialPosition = normalizeInitialPosition({ handicap });
    const initialState = createInitialGameState(initialPosition);
    const seatChanged = resolved !== currentSeat;

    if (seatChanged) {
      if (resolved === SENTE) {
        this.ctx.storage.sql.exec(
          `UPDATE match SET sente_uid = ?, sente_name = ?, last_seen_sente = ?,
             gote_uid = NULL, gote_name = NULL, last_seen_gote = NULL WHERE id = 1`,
          params.uid,
          row.gote_name,
          now,
        );
      } else {
        this.ctx.storage.sql.exec(
          `UPDATE match SET gote_uid = ?, gote_name = ?, last_seen_gote = ?,
             sente_uid = '', sente_name = NULL, last_seen_sente = NULL WHERE id = 1`,
          params.uid,
          row.sente_name,
          now,
        );
      }
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4001, "seat_changed");
        } catch {
          // ignore
        }
      }
    }

    this.ctx.storage.sql.exec(
      `UPDATE match SET side_pref = ?, tc_type = ?, tc_seconds = ?,
         initial_position = ?, host_side = ?, state = ?, revision = revision + 1 WHERE id = 1`,
      params.sidePref,
      params.tcType === "none" ? null : params.tcType,
      params.tcType === "none" ? null : params.tcSeconds,
      JSON.stringify(initialPosition),
      resolved,
      JSON.stringify(initialState),
    );

    const updated = this.loadRow()!;
    const dc = this.evaluate(updated, now); // pre-start: never ends the game
    if (!seatChanged) {
      // Seats (and thus attachments) are intact; sync any other open tab.
      this.broadcastState(updated, dc);
    }
    this.scheduleAlarm(updated, now);
    return {
      ok: true,
      match: this.toPayload(updated, dc),
      yourSide: resolved,
      disconnect: this.toDisconnectInfo(updated, dc),
    };
  }

  async getStateFor(params: { side: Player; uid: string }): Promise<RoomResult> {
    const now = Date.now();
    if (await this.limitRequest(params.uid, now)) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    const row = this.activeRow(now);
    if (!row) {
      return { ok: false, error: err("not_found", "Room not found (or expired)") };
    }
    if (!this.uidMatchesSeat(row, params.side, params.uid)) {
      return { ok: false, error: err("forbidden", "You are not a participant of this room") };
    }

    if (row.game_over) {
      return {
        ok: true,
        match: this.toPayload(row, null),
        yourSide: params.side,
        disconnect: { side: null, deadline: null },
      };
    }

    this.touch(params.side, now);
    const touched = this.loadRow()!;

    if (this.isTimedOut(touched, now)) {
      const finalized = await this.finalizeTimeout(touched, now);
      return {
        ok: true,
        match: this.toPayload(finalized, null),
        yourSide: params.side,
        disconnect: { side: null, deadline: null },
      };
    }

    const dc = this.evaluate(touched, now);

    if (dc.gameOver) {
      const finalized = await this.finalizeDisconnect(touched, dc, now);
      return {
        ok: true,
        match: this.toPayload(finalized, null),
        yourSide: params.side,
        disconnect: { side: null, deadline: null },
      };
    }

    this.scheduleAlarm(touched, now);
    return {
      ok: true,
      match: this.toPayload(touched, dc),
      yourSide: params.side,
      disconnect: this.toDisconnectInfo(touched, dc),
    };
  }

  private uidMatchesSeat(row: MatchRow, side: Player, uid: string): boolean {
    if (!uid) return false; // a vacant sente seat is "", never a valid uid
    if (side === SENTE) return row.sente_uid === uid;
    return row.gote_uid !== null && row.gote_uid === uid;
  }

  // ---- RPC: gameplay -------------------------------------------------------

  async submitMove(params: {
    side: Player;
    uid: string;
    expectedRevision: number;
    move: Move;
    // 指した側が手番中に別の画面へ切り替えた回数と時間（ms）。だれかと対戦の画面だけが送る
    away?: unknown;
    awayMs?: unknown;
  }): Promise<MoveResult> {
    const now = Date.now();
    if (await this.limitRequest(params.uid, now)) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    return this.handleMove(params.side, params.uid, params.expectedRevision, params.move, now, {
      away: params.away,
      awayMs: params.awayMs,
    });
  }

  async resign(params: {
    side: Player;
    uid: string;
    expectedRevision: number | null;
  }): Promise<MoveResult> {
    const now = Date.now();
    if (await this.limitRequest(params.uid, now)) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    return this.handleResign(params.side, params.uid, params.expectedRevision, now);
  }

  /**
   * 相手をソフト指しで通報する（だれかと対戦だけ。対局中も終局後も）。相手はこの部屋の席から決める。
   * 記録の保存が済んでいればここで再審査を始め、まだなら saveRecord が始める
   */
  async report(params: { side: Player; uid: string }): Promise<ReportResult> {
    const now = Date.now();
    if (await this.limitRequest(params.uid, now)) {
      return { ok: false, error: err("rate_limited", "Too many requests") };
    }
    const row = this.activeRow(now);
    if (!row) return { ok: false, error: err("not_found", "Room not found (or expired)") };
    if (!this.uidMatchesSeat(row, params.side, params.uid)) {
      return { ok: false, error: err("forbidden", "You are not a participant of this room") };
    }
    if (row.match_type !== "matchmaking" || !this.bothSeated(row)) {
      return { ok: false, error: err("not_reportable", "This match cannot be reported") };
    }
    const target = params.side === SENTE ? GOTE : SENTE;
    const targetUid = target === SENTE ? row.sente_uid : row.gote_uid!;
    const kept = await recordReport(this.env.RECORDS, {
      roomCode: row.room_code,
      reporterUid: params.uid,
      targetUid,
      nowMs: now,
    });
    if (!kept) return { ok: false, error: err("report_limited", "Daily report limit reached") };
    this.ctx.storage.sql.exec(`UPDATE match SET ${target}_reported = 1 WHERE id = 1`);
    if (this.loadRow()?.record_state) {
      await this.startReviews(now);
      // 採点中は返事が遅れるので、通報した人を待たせない
      this.ctx.waitUntil(wakeScorer(this.env.FAIRPLAY, targetUid, this.env.FAIRPLAY_CONFIG ?? ""));
    }
    return { ok: true };
  }

  // 手と投了は HTTP・WS のどちらから来ても、ここで席の持ち主かを確かめる。WS の接続は開いた時の席を
  // 覚えているだけなので、友達対戦で席が移った後の古い接続が、相手の席として指せてしまう
  private async handleMove(
    side: Player,
    uid: string,
    expectedRevision: number,
    move: Move,
    now: number,
    opts: { exclude?: WebSocket; away?: unknown; awayMs?: unknown } = {},
  ): Promise<MoveResult> {
    const exclude = opts.exclude;
    const row = this.activeRow(now);
    if (!row) return { ok: false, error: err("not_found", "Room not found (or expired)") };
    if (!this.uidMatchesSeat(row, side, uid)) {
      return { ok: false, error: err("forbidden", "You are not a participant of this room") };
    }

    if (!this.bothSeated(row)) {
      return { ok: false, error: err("not_started", "Opponent has not joined yet") };
    }
    if (row.game_over) {
      // Keep retries idempotent by returning the authoritative final state.
      return { ok: true, match: this.toPayload(row, null) };
    }

    this.touch(side, now);
    const touched = this.loadRow()!;

    // Flag-fall check before accepting the move.
    if (this.isTimedOut(touched, now)) {
      const finalized = await this.finalizeTimeout(touched, now);
      return { ok: true, match: this.toPayload(finalized, null) };
    }

    // Disconnect timeout check before accepting the move.
    const dc = this.evaluate(touched, now);
    if (dc.gameOver) {
      const finalized = await this.finalizeDisconnect(touched, dc, now);
      return { ok: true, match: this.toPayload(finalized, null) };
    }

    if (touched.revision !== expectedRevision) {
      return {
        ok: false,
        error: err("revision_conflict", "Revision mismatch"),
        match: this.toPayload(touched, dc),
      };
    }

    const state = JSON.parse(touched.state) as GameState;
    if (!state || (state.currentPlayer !== SENTE && state.currentPlayer !== GOTE)) {
      return { ok: false, error: err("bad_state", "Corrupted match state") };
    }
    if (state.currentPlayer !== side) {
      return {
        ok: false,
        error: err("not_your_turn", "It is not your turn"),
        match: this.toPayload(touched, dc),
      };
    }

    let applied;
    try {
      applied = applyMove(state, move);
    } catch (e) {
      return {
        ok: false,
        error: err("illegal_move", `Move rejected by server: ${String(e)}`),
        match: this.toPayload(touched, dc),
      };
    }

    // Clock bookkeeping: the mover pays elapsed time (total mode) and the
    // opponent's countdown starts — unless this move ended the game.
    const tcType = this.tcType(touched);
    let clockSql = "";
    const clockParams: number[] = [];
    if (tcType === "per_move") {
      if (applied.gameOver) {
        clockSql = ", turn_started_at = NULL, turn_deadline = NULL";
      } else {
        clockSql = ", turn_started_at = ?, turn_deadline = ?";
        clockParams.push(now, now + (touched.tc_seconds ?? 0) * 1000);
      }
    } else if (tcType === "total") {
      // turn_started_at may sit in the future (start buffer) -> clamp to 0.
      const elapsed = Math.max(0, now - (touched.turn_started_at ?? now));
      const moverCol = side === SENTE ? "sente_time_ms" : "gote_time_ms";
      const moverPrev =
        (side === SENTE ? touched.sente_time_ms : touched.gote_time_ms) ?? 0;
      const moverRemain = Math.max(0, moverPrev - elapsed);
      const opponentRemain =
        (side === SENTE ? touched.gote_time_ms : touched.sente_time_ms) ?? 0;
      if (applied.gameOver) {
        clockSql = `, ${moverCol} = ?, turn_started_at = NULL, turn_deadline = NULL`;
        clockParams.push(moverRemain);
      } else {
        clockSql = `, ${moverCol} = ?, turn_started_at = ?, turn_deadline = ?`;
        clockParams.push(moverRemain, now, now + opponentRemain);
      }
    }

    // だれかと対戦の対局記録の材料を1手ぶん足す（game_record.ts）。考えた時間はサーバーが測る
    let plySql = "";
    const plyParams: string[] = [];
    if (touched.match_type === "matchmaking") {
      const thinkMs = Math.max(0, now - (touched.turn_started_at ?? now));
      const away = clampAway(opts.away, opts.awayMs, touched.tc_seconds ?? 0);
      plySql = ", ply_ms = ?, ply_away = ?, ply_away_ms = ?";
      plyParams.push(
        appendPly(touched.ply_ms, String(thinkMs)),
        appendPly(touched.ply_away, away ? String(away.count) : UNKNOWN_PLY),
        appendPly(touched.ply_away_ms, away ? String(away.ms) : UNKNOWN_PLY),
      );
    }

    if (applied.gameOver) {
      this.ctx.storage.sql.exec(
        `UPDATE match SET state = ?, revision = revision + 1,
           game_over = 1, winner = ?, result_reason = ?, ended_at = COALESCE(ended_at, ?),
           disconnect_side = NULL, disconnect_deadline = NULL${clockSql}${plySql}
         WHERE id = 1`,
        JSON.stringify(applied.state),
        applied.winner,
        applied.resultReason,
        now,
        ...clockParams,
        ...plyParams,
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE match SET state = ?, revision = revision + 1,
           disconnect_side = NULL, disconnect_deadline = NULL${clockSql}${plySql}
         WHERE id = 1`,
        JSON.stringify(applied.state),
        ...clockParams,
        ...plyParams,
      );
    }

    const updated = await this.finalizeGameOver(this.loadRow()!, now);
    const updatedDc = updated.game_over ? null : this.evaluate(updated, now);
    this.broadcastState(updated, updatedDc, exclude);
    this.scheduleAlarm(updated, now);
    return { ok: true, match: this.toPayload(updated, updatedDc) };
  }

  private async handleResign(
    side: Player,
    uid: string,
    expectedRevision: number | null,
    now: number,
    exclude?: WebSocket,
  ): Promise<MoveResult> {
    const row = this.activeRow(now);
    if (!row) return { ok: false, error: err("not_found", "Room not found (or expired)") };
    if (!this.uidMatchesSeat(row, side, uid)) {
      return { ok: false, error: err("forbidden", "You are not a participant of this room") };
    }

    if (row.game_over) {
      return { ok: true, match: this.toPayload(row, null) };
    }
    if (expectedRevision !== null && row.revision !== expectedRevision) {
      return {
        ok: false,
        error: err("revision_conflict", "Revision mismatch"),
        match: this.toPayload(row, row.game_over ? null : this.evaluate(row, now)),
      };
    }

    const winner = side === SENTE ? GOTE : SENTE;
    this.ctx.storage.sql.exec(
      `UPDATE match SET game_over = 1, winner = ?, result_reason = 'resign', ended_at = COALESCE(ended_at, ?),
         disconnect_side = NULL, disconnect_deadline = NULL,
         turn_started_at = NULL, turn_deadline = NULL, revision = revision + 1
       WHERE id = 1`,
      winner,
      now,
    );

    const updated = await this.finalizeGameOver(this.loadRow()!, now);
    this.broadcastState(updated, null, exclude);
    this.scheduleAlarm(updated, now);
    return { ok: true, match: this.toPayload(updated, null) };
  }

  // ---- WebSocket (Hibernation API) ------------------------------------------

  // The Worker verifies the player token and forwards the upgrade request with
  // x-match-side / x-match-uid headers.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { ok: false, error: err("bad_request", "Expected WebSocket upgrade") },
        { status: 400 },
      );
    }
    const side = request.headers.get("x-match-side") as Player | null;
    const uid = request.headers.get("x-match-uid");
    if ((side !== SENTE && side !== GOTE) || !uid) {
      return Response.json(
        { ok: false, error: err("unauthorized", "Missing player identity") },
        { status: 401 },
      );
    }

    const now = Date.now();
    // 送りすぎの人は部屋を読む前に断る。断られた画面は今までどおり張り直しと問い合わせに回る
    if (await this.limitRequest(uid, now)) {
      return Response.json(
        { ok: false, error: err("rate_limited", "Too many requests") },
        { status: 429 },
      );
    }
    const row = this.activeRow(now);
    if (!row) {
      return Response.json(
        { ok: false, error: err("not_found", "Room not found (or expired)") },
        { status: 404 },
      );
    }
    if (!this.uidMatchesSeat(row, side, uid)) {
      return Response.json(
        { ok: false, error: err("forbidden", "You are not a participant of this room") },
        { status: 403 },
      );
    }
    if (this.sideSocketsFull(side, now)) {
      return Response.json(
        { ok: false, error: err("rate_limited", "Too many connections for this seat") },
        { status: 429 },
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [side]);
    const attachment: WsAttachment = { side, uid, openedAt: now };
    server.serializeAttachment(attachment);

    if (!row.game_over) this.touch(side, now);
    let fresh = this.loadRow()!;
    if (this.isTimedOut(fresh, now)) {
      fresh = await this.finalizeTimeout(fresh, now);
    }
    const dc = fresh.game_over ? null : this.evaluate(fresh, now);

    // Initial state to the new socket…
    const initial: ServerWsMessage = {
      type: "state",
      match: this.toPayload(fresh, dc),
      disconnect: this.toDisconnectInfo(fresh, dc),
      yourSide: side,
    };
    server.send(JSON.stringify(initial));
    // …and let everyone else know (e.g. clears their disconnect countdown).
    this.broadcastState(fresh, dc, server);
    this.scheduleAlarm(fresh, now);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    const now = Date.now();
    // こちらから閉じた接続から届く分も数える（閉じても送り続ける改造クライアントを切断負けにするため）
    const limited = await this.limitRequest(att.uid, now);
    // こちらから閉じた接続（送りすぎ・席の移動・応答なし）から届く分は、中身を見ずに捨てる。
    // 閉じても相手が送り続ける分は配られ続け、眠った後も閉じかけのまま残る。ここが重いと、それだけで部屋が詰まる
    if (ws.readyState !== 1 /* OPEN */) return;
    if (limited) {
      try {
        ws.close(1008, "rate_limited");
      } catch {
        // ignore — close handling will pick this socket up
      }
      return;
    }
    if (typeof message !== "string") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.sendTo(ws, { type: "error", error: err("bad_json", "Invalid JSON message") });
      return;
    }
    // null・配列・数なども読めないメッセージとして返す（null のまま進むと例外で止まっていた）
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.sendTo(ws, { type: "error", error: err("bad_json", "Invalid JSON message") });
      return;
    }
    const data = parsed as {
      type?: unknown;
      reqId?: unknown;
      expectedRevision?: unknown;
      move?: unknown;
      away?: unknown;
      awayMs?: unknown;
    };

    const reqId = typeof data.reqId === "number" ? data.reqId : null;

    if (data.type === "move") {
      const expectedRevision =
        typeof data.expectedRevision === "number" && Number.isInteger(data.expectedRevision)
          ? data.expectedRevision
          : null;
      const move = data.move as Move | undefined;
      if (reqId === null || expectedRevision === null || expectedRevision < 0 ||
          !move || (move.type !== "move" && move.type !== "drop")) {
        this.sendTo(ws, { type: "error", error: err("bad_move", "Invalid move payload") });
        return;
      }
      const result = await this.handleMove(att.side, att.uid, expectedRevision, move, now, {
        exclude: ws,
        away: data.away,
        awayMs: data.awayMs,
      });
      this.sendTo(ws, { type: "ack", reqId, ...result });
      return;
    }

    if (data.type === "resign") {
      if (reqId === null) {
        this.sendTo(ws, { type: "error", error: err("bad_request", "Missing reqId") });
        return;
      }
      const expectedRevision =
        typeof data.expectedRevision === "number" && Number.isInteger(data.expectedRevision)
          ? data.expectedRevision
          : null;
      const result = await this.handleResign(att.side, att.uid, expectedRevision, now, ws);
      this.sendTo(ws, { type: "ack", reqId, ...result });
      return;
    }

    this.sendTo(ws, { type: "error", error: err("bad_request", "Unknown message type") });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.noteSocketGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.noteSocketGone(ws);
  }

  private noteSocketGone(ws: WebSocket): void {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    const now = Date.now();
    const row = this.loadRow();
    if (!row || now >= row.expires_at || row.game_over) return;
    // Freeze last_seen at the disconnect moment; the alarm chain takes it from
    // here (countdown push at +15s, forfeit at +60s — same rules as before).
    this.touch(att.side, now);
    const touched = this.loadRow()!;
    this.scheduleAlarm(touched, now, ws);
  }

  private sendTo(ws: WebSocket, msg: ServerWsMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore — close handling will pick this socket up
    }
  }

  // ---- alarm -----------------------------------------------------------------

  async alarm(): Promise<void> {
    const row = this.loadRow();
    if (!row) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const now = Date.now();

    // 24h expiry: notify clients, close sockets, and wipe all room storage.
    if (now >= row.expires_at) {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(JSON.stringify({ type: "expired" } satisfies ServerWsMessage));
          ws.close(1000, "room_expired");
        } catch {
          // ignore
        }
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }

    if (this.recordPending(row)) {
      if (this.recordReady(row, now)) await this.saveRecord(row, now);
      this.scheduleAlarm(this.loadRow()!, now);
      return;
    }

    if (this.bothSeated(row) && !row.game_over) {
      // Flag fall first: the turn deadline is exact while disconnect grace
      // is fuzzy, so a simultaneous alarm resolves deterministically.
      if (this.isTimedOut(row, now)) {
        await this.finalizeTimeout(row, now);
        return;
      }
      const dc = this.evaluate(row, now);
      if (dc.gameOver) {
        await this.finalizeDisconnect(row, dc, now);
        return;
      }
      // Periodic authoritative re-sync + disconnect countdown updates.
      this.broadcastState(row, dc);
      this.scheduleAlarm(row, now);
      return;
    }

    this.scheduleAlarm(row, now);
  }
}
