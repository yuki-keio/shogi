// SPDX-License-Identifier: GPL-3.0-only

// Shared types for the online-match API (Worker routes / MatchRoom DO / client).
// The wire payload uses stable snake_case fields expected by the browser client.
// Player uids are never exposed because a uid doubles as the reconnect credential;
// clients receive joined-state booleans and a per-connection `yourSide` instead.

import type { GameState, Move, Player } from "./shogi_engine";
import type { Handicap, InitialPosition } from "../shared/initial_position";

export type Winner = "sente" | "gote" | "draw" | null;

// Friend-match time control. "total" = sudden death (切れ負け), "per_move" =
// a fixed allowance per move (1手ごと). Enforced server-side by the DO alarm.
export type TimeControlType = "none" | "total" | "per_move";

// The creator's stored seat preference; "random" is preserved so the lobby UI
// can restore the selection after a reload (the resolved seat is `yourSide`).
export type SidePref = "sente" | "gote" | "random";

export type HandicapBy = "host" | "guest";

export type PublicRoomInfo = {
  room_code: string;
  revision: number;
  initial_position: InitialPosition;
  handicap: Handicap;
  handicap_by: HandicapBy | null;
  host_side: Player | null;
  side_pref: SidePref | null;
  tc_type: TimeControlType;
  tc_seconds: number;
  joinable: boolean;
  rejoining: boolean;
  game_over: boolean;
};

// How the room came to exist: "invite" = friend match via invite URL,
// "matchmaking" = seats assigned by the Matchmaker DO. Mechanism-based names
// on purpose — no "quick"/"random"/"casual" (they would go stale if rated
// play is ever layered on top of the same mechanisms).
export type MatchType = "invite" | "matchmaking";

export type MatchPayload = {
  room_code: string;
  created_at: string; // ISO
  started_at: string | null; // ISO; both players seated, unknown for older rooms
  ended_at: string | null; // ISO; fixed when the game ends, never the reconnect time
  expires_at: string; // ISO
  sente_joined: boolean;
  gote_joined: boolean;
  sente_name: string | null;
  gote_name: string | null;
  state: GameState;
  revision: number;
  game_over: boolean;
  winner: Winner;
  result_reason: string | null;
  disconnect_side: Player | null;
  disconnect_deadline: string | null; // ISO
  side_pref: SidePref | null;
  initial_position: InitialPosition;
  handicap: Handicap;
  handicap_by: HandicapBy | null;
  host_side: Player | null;
  match_type: MatchType;
  tc_type: TimeControlType;
  tc_seconds: number; // 0 when tc_type === "none"
  sente_time_ms: number | null; // remaining at turn start (total mode only)
  gote_time_ms: number | null;
  turn_deadline: string | null; // ISO; the mover's clock reads 0:00 here (the flag falls FLAG_GRACE_MS later)
  server_now: string; // ISO; lets clients offset their clock skew
  // 実力値・段級位（match_type === "matchmaking" のときだけ入る。友達対戦では null）。
  // 段級位は入室時に引いた値で、対局中は動かない。実力値と変動幅は終局時に入る。
  // payload は両者共通。自分の結果カードは値を読み、戦績の相手情報は
  // 入室時に固定した rank_visible と端末の非表示設定を確認してから表示する。
  sente_rank: number | null;
  gote_rank: number | null;
  sente_rank_visible: boolean;
  gote_rank_visible: boolean;
  sente_rating: number | null; // 実力値（内部レートではない）
  gote_rating: number | null;
  sente_rating_delta: number | null;
  gote_rating_delta: number | null;
  sente_promoted: string | null; // 昇級・昇段したときだけラベルが入る
  gote_promoted: string | null;
};

export type DisconnectInfo = {
  side: Player | null;
  deadline: string | null; // ISO
};

export type ApiError = { code: string; message: string };

// DO RPC results (also serialized into HTTP/WS responses).
export type RoomResult =
  | { ok: true; match: MatchPayload; yourSide: Player; disconnect: DisconnectInfo }
  | { ok: false; error: ApiError; match?: MatchPayload };

export type MoveResult =
  | { ok: true; match: MatchPayload }
  | { ok: false; error: ApiError; match?: MatchPayload };

export type ReportResult = { ok: true } | { ok: false; error: ApiError };

// Client -> server WebSocket messages.
export type ClientWsMessage =
  | { type: "move"; reqId: number; expectedRevision: number; move: Move }
  | { type: "resign"; reqId: number; expectedRevision: number };

// Matchmaker queue: server -> client messages (GET /api/match/ws). Clients
// send nothing on this socket ("ping" keepalives are auto-answered; cancelling
// is just closing it — with code 4001 since 2026-10-18). After "matched" / "bot"
// the server closes the socket.
export type MatchmakerServerMessage =
  | {
      type: "queued";
      playing: number;
      // COMに切り替わるまでの秒数（60 / 120）。COMを切っている人は null
      botAfter: number | null;
      // 待った時間（ms）。3分以内に並び直した人は前の接続から引き継いだ分を含む
      waitedMs: number;
    }
  | {
      type: "matched";
      room_code: string;
      token: string;
      yourSide: Player;
      opponentName: string | null;
      opponentRank: number | null;
      // 相手の今の実力値（成立カードに出す）。段級位を隠している人と、読めなかったときは null
      opponentRating: number | null;
      // 相手のブロック用の符号（token.ts の blockKey）。作れなかったときは null
      opponentKey: string | null;
    }
  // ticket = COM戦の結果を1回だけ申告できる署名つきの引換券。
  // 60秒待った人にしか出さないので、1人あたり60秒に1枚が構造的な上限になる。
  | { type: "bot"; ticket: string | null }
  | { type: "error"; error: ApiError };

// Server -> client WebSocket messages.
export type ServerWsMessage =
  | {
      type: "state";
      match: MatchPayload;
      disconnect: DisconnectInfo;
      yourSide: Player;
    }
  | ({ type: "ack"; reqId: number } & MoveResult)
  | { type: "expired" }
  | { type: "error"; error: ApiError };
