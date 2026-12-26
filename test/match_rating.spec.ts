// SPDX-License-Identifier: GPL-3.0-only

// 「だれかと対戦」の終局で実力値が動くこと。終局の書き込みは詰み・投了・時間切れ・
// 切断負けの4か所に分かれているが、実力値を動かすのは finalizeGameOver の1か所だけ。
// ここではその1か所が「必ず1回だけ」通ることを確かめる。

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { FLOOD_FORFEIT_EXCESS, MAX_REQUESTS_PER_WINDOW, type MatchRoom } from "../src/worker/match_room";
import { RANKS, START_RANK } from "../src/worker/rating";
import { loadPlayer } from "../src/worker/rating_store";

const UID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const UID_B = "bbbbbbbb-2222-4222-8222-222222222222";

let roomSeq = 0;
function nextCode() {
  roomSeq += 1;
  return `RATE${String(roomSeq).padStart(6, "2")}`;
}

async function setUpRoom(
  matchType: "matchmaking" | "invite",
  ranks: { a?: number | null; b?: number | null } = {},
  uids: { a: string; b: string } = { a: UID_A, b: UID_B },
) {
  const code = nextCode();
  const stub = env.MATCH_ROOM.getByName(code);
  const created = await stub.createRoom({
    roomCode: code,
    uid: uids.a,
    displayName: null,
    sidePref: "sente",
    tcType: "per_move",
    tcSeconds: 30,
    matchType,
    bestRank: ranks.a === undefined ? START_RANK : ranks.a,
  });
  if (!created.ok) throw new Error("createRoom failed");
  const joined = await stub.join({
    uid: uids.b,
    displayName: null,
    bestRank: ranks.b === undefined ? START_RANK : ranks.b,
  });
  if (!joined.ok) throw new Error("join failed");
  // sidePref "sente" なので A=先手 / B=後手 で固定
  return { code, stub };
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM rated_game");
  await env.DB.exec("DELETE FROM player_rating");
});

describe("終局で実力値が動く", () => {
  it("moves both players and reports the delta on the payload (投了)", async () => {
    const { stub } = await setUpRoom("matchmaking");
    const result = await stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    expect(result.ok).toBe(true);
    const match = result.ok ? result.match : null;

    // 先手が投了 = 後手の勝ち
    expect(match!.gote_rating_delta).toBe(37);
    expect(match!.sente_rating_delta).toBe(-7); // 負けは抑えが効く（抑えなしなら −22）
    expect(match!.gote_rating).toBe(1537);
    expect(match!.sente_rating).toBe(1493);
    expect((await loadPlayer(env.DB, UID_B)).rating).toBe(1016);
    expect((await loadPlayer(env.DB, UID_A)).rating).toBe(995);
  });

  it("moves both players when a player is forfeited for flooding the room (切断負けとして)", async () => {
    const { stub } = await setUpRoom("matchmaking");
    // 1人10秒60回の上限を300回超えた時点で、送った側の切断負けになる。その1回手前まで数えた状態から1回送る
    await runInDurableObject(stub, (instance: MatchRoom) => {
      const counts = (instance as unknown as {
        requestCounts: Map<string, { windowStart: number; count: number }>;
      }).requestCounts;
      counts.set(UID_A, { windowStart: Date.now(), count: MAX_REQUESTS_PER_WINDOW + FLOOD_FORFEIT_EXCESS - 1 });
    });
    await stub.getStateFor({ side: "sente", uid: UID_A });
    const result = await stub.getStateFor({ side: "gote", uid: UID_B });
    const match = result.ok ? result.match : null;

    expect(match!.winner).toBe("gote");
    expect(match!.result_reason).toBe("disconnect");
    expect(match!.gote_rating_delta).toBe(37);
    expect(match!.sente_rating_delta).toBe(-7);
    expect((await loadPlayer(env.DB, UID_B)).rating).toBe(1016);
  });

  it("moves neither player on a draw, even between unequal players (両者切断)", async () => {
    await env.DB
      .prepare("INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(UID_A, 1200, START_RANK, Date.now())
      .run();
    const { stub } = await setUpRoom("matchmaking");
    await runInDurableObject(stub, async (_instance: MatchRoom, state) => {
      state.storage.sql.exec(
        "UPDATE match SET last_seen_sente = ?, last_seen_gote = ? WHERE id = 1",
        Date.now() - 90_000,
        Date.now() - 90_000,
      );
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stub);
    const result = await stub.getStateFor({ side: "gote", uid: UID_B });
    const match = result.ok ? result.match : null;

    expect(match!.winner).toBe("draw");
    expect(match!.sente_rating_delta).toBe(0);
    expect(match!.gote_rating_delta).toBe(0);
    expect((await loadPlayer(env.DB, UID_A)).rating).toBe(1200);
    expect((await loadPlayer(env.DB, UID_B)).rating).toBe(1000);
  });

  it("leaves 友達対戦 alone", async () => {
    const { stub } = await setUpRoom("invite");
    const result = await stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    const match = result.ok ? result.match : null;
    expect(match!.sente_rating_delta).toBeNull();
    expect(match!.gote_rating_delta).toBeNull();
    expect(match!.sente_rank_visible).toBe(false);
    expect(match!.gote_rank_visible).toBe(false);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM player_rating").first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("carries the badge ranks from the moment both players sat down", async () => {
    const shodan = RANKS.findIndex((r) => r.label === "初段");
    const { stub } = await setUpRoom("matchmaking", { a: START_RANK, b: shodan });
    const state = await stub.getStateFor({ side: "sente", uid: UID_A });
    const match = state.ok ? state.match : null;
    expect(match!.sente_rank).toBe(START_RANK);
    expect(match!.gote_rank).toBe(shodan);
    expect(match!.sente_rank_visible).toBe(true);
    expect(match!.gote_rank_visible).toBe(true);
  });

  it("preserves a hidden opponent's visibility while keeping their own result card values", async () => {
    const { stub } = await setUpRoom("matchmaking", { a: null });
    const before = await stub.getStateFor({ side: "gote", uid: UID_B });
    expect(before.ok && before.match.sente_rank).toBeNull();
    expect(before.ok && before.match.sente_rank_visible).toBe(false);
    expect(before.ok && before.match.gote_rank_visible).toBe(true);

    const result = await stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.match.sente_rank_visible).toBe(false);
    expect(result.match.gote_rank_visible).toBe(true);
    expect(result.match.sente_rank).not.toBeNull();
    expect(result.match.sente_rating).toBe(1493);
    expect(result.match.sente_rating_delta).toBe(-7);
    const reconnect = await stub.join({ uid: UID_A, displayName: null, bestRank: START_RANK });
    expect(reconnect.ok && reconnect.match.sente_rank_visible).toBe(false);
  });

  it("announces a promotion only on the game that crossed the line", async () => {
    // 4級の一歩手前まで持ち上げておく
    await env.DB
      .prepare("INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1,?2,?3,?4)")
      .bind(UID_B, 1043, START_RANK, Date.now())
      .run();
    const first = await setUpRoom("matchmaking");
    const won = await first.stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    expect((won.ok ? won.match : null)!.gote_promoted).toBe("4級");

    const second = await setUpRoom("matchmaking");
    const again = await second.stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    expect((again.ok ? again.match : null)!.gote_promoted).toBeNull();
  });
});

describe("すぐ投了を繰り返したとき", () => {
  // ▲7六歩 △3四歩 ▲2六歩 △8四歩
  const MOVES = [
    { type: "move" as const, fromX: 2, fromY: 6, toX: 2, toY: 5 },
    { type: "move" as const, fromX: 6, fromY: 2, toX: 6, toY: 3 },
    { type: "move" as const, fromX: 7, fromY: 6, toX: 7, toY: 5 },
    { type: "move" as const, fromX: 1, fromY: 2, toX: 1, toY: 3 },
  ];

  /** UID_A が side の席で、両者合わせて plies 手指したところで投了する。内部レートの減りを返す */
  async function resignAfter(plies: number, side: "sente" | "gote") {
    const opponent = `cccccccc-3333-4333-8333-${String(roomSeq).padStart(12, "0")}`;
    const uids = side === "sente" ? { a: UID_A, b: opponent } : { a: opponent, b: UID_A };
    const { stub } = await setUpRoom("matchmaking", {}, uids);
    for (let i = 0; i < plies; i++) {
      const mover = i % 2 === 0 ? ("sente" as const) : ("gote" as const);
      const moved = await stub.submitMove({
        side: mover,
        uid: mover === "sente" ? uids.a : uids.b,
        expectedRevision: i,
        move: MOVES[i],
      });
      expect(moved.ok).toBe(true);
    }
    const before = (await loadPlayer(env.DB, UID_A)).rating;
    const result = await stub.resign({ side, uid: UID_A, expectedRevision: null });
    expect(result.ok && result.match.result_reason).toBe("resign");
    return before - (await loadPlayer(env.DB, UID_A)).rating;
  }

  beforeEach(async () => {
    await env.DB
      .prepare("INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(UID_A, 1300, START_RANK, Date.now())
      .run();
  });

  it("counts resigns by the resigner's own moves (0 or 1), from either seat", async () => {
    // 自分の手が 0・1・1 の投了で3回。後手は両者合わせて3手でも自分は1手
    expect(await resignAfter(0, "sente")).toBeGreaterThan(10);
    expect(await resignAfter(2, "sente")).toBeGreaterThan(10);
    expect(await resignAfter(3, "gote")).toBeGreaterThan(10);
    expect(await resignAfter(1, "gote")).toBe(1);
    expect(await resignAfter(3, "gote")).toBe(1);
    // 自分が2手指していれば、すぐ投了ではない
    expect(await resignAfter(3, "sente")).toBeGreaterThan(10);
    expect(await resignAfter(4, "gote")).toBeGreaterThan(10);
  });
});

describe("二重に加算しない", () => {
  it("applies the rating exactly once no matter how often the timeout is re-checked", async () => {
    const { stub } = await setUpRoom("matchmaking");
    // 手番の締切を過去へ倒す。時間切れは alarm と、状態を読みに来た経路の両方が拾う
    await runInDurableObject(stub, async (_instance: MatchRoom, state) => {
      state.storage.sql.exec("UPDATE match SET turn_deadline = ? WHERE id = 1", Date.now() - 1000);
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stub);
    const settled = await stub.getStateFor({ side: "sente", uid: UID_A });
    expect(settled.ok && settled.match.result_reason).toBe("timeout");
    expect(settled.ok && Number.isFinite(Date.parse(settled.match.ended_at!))).toBe(true);

    // 手番だった先手が負け、後手が勝つ
    const after = await loadPlayer(env.DB, UID_B);
    expect(after.rating).toBe(1016);
    expect((await loadPlayer(env.DB, UID_A)).rating).toBe(995);
    const games = await env.DB.prepare("SELECT COUNT(*) AS n FROM rated_game").first<{ n: number }>();
    expect(games?.n).toBe(1);

    // アラームをもう一度撃っても、状態を何度読み直しても、1点も動かない
    await runInDurableObject(stub, async (_i: MatchRoom, state) => {
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stub);
    const repeated = await stub.getStateFor({ side: "sente", uid: UID_A });
    expect(repeated.ok && repeated.match.ended_at).toBe(settled.ok && settled.match.ended_at);
    await stub.getStateFor({ side: "gote", uid: UID_B });
    expect((await loadPlayer(env.DB, UID_B)).rating).toBe(after.rating);
    const games2 = await env.DB.prepare("SELECT COUNT(*) AS n FROM rated_game").first<{ n: number }>();
    expect(games2?.n).toBe(1);
  });
});

describe("実力値が付かなくても対局結果は必ず出る", () => {
  it("still ends the game when the rating write fails", async () => {
    const code = nextCode();
    // 同じ game_key を先に埋めておくと、実力値更新のバッチが必ず失敗する
    await env.DB
      .prepare("INSERT INTO rated_game (game_key, played_on, pair_key, created_at) VALUES (?1,?2,?3,?4)")
      .bind(code, "1970-01-01", "x|y", 0)
      .run();

    const stub = env.MATCH_ROOM.getByName(code);
    await stub.createRoom({
      roomCode: code,
      uid: UID_A,
      displayName: null,
      sidePref: "sente",
      tcType: "per_move",
      tcSeconds: 30,
      matchType: "matchmaking",
      bestRank: START_RANK,
    });
    await stub.join({ uid: UID_B, displayName: null, bestRank: START_RANK });

    const result = await stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
    expect(result.ok).toBe(true);
    const match = result.ok ? result.match : null;
    expect(match!.game_over).toBe(true);
    expect(match!.winner).toBe("gote");
    expect(match!.result_reason).toBe("resign");
    expect(Number.isFinite(Date.parse(match!.ended_at!))).toBe(true);
    // 変動は出ないが、勝敗はきちんと届く
    expect(match!.sente_rating_delta).toBeNull();
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM player_rating").first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });
});
