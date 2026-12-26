// SPDX-License-Identifier: GPL-3.0-only

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { comInternalRating, INTERNAL_START, RANKS, rankOf, START_RANK } from "../src/worker/rating";
import {
  applyBotRating,
  applyMatchRating,
  botGamesToday,
  loadPlayer,
  loadView,
  pairGameNumber,
} from "../src/worker/rating_store";

const NOW = Date.parse("2026-08-25T03:00:00Z"); // 2026-08-25 12:00 JST
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";

beforeEach(async () => {
  await env.DB.exec("DELETE FROM rated_game");
  await env.DB.exec("DELETE FROM player_rating");
});

describe("loadPlayer", () => {
  it("hands back the 5級 default without creating a row", async () => {
    const player = await loadPlayer(env.DB, A);
    expect(player.rating).toBe(INTERNAL_START);
    expect(player.bestRank).toBe(START_RANK);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM player_rating").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("builds the lobby view for a brand-new player", async () => {
    const view = await loadView(env.DB, A);
    expect(view.rating).toBe(1500);
    expect(view.rankLabel).toBe("5級");
    expect(view.nextLabel).toBe("4級");
    expect(view.pointsToNext).toBe(100);
  });
});

describe("applyMatchRating", () => {
  it("moves both players in opposite directions", async () => {
    const out = await applyMatchRating(env.DB, {
      roomCode: "ROOM000001",
      senteUid: A,
      goteUid: B,
      senteScore: 1,
      nowMs: NOW,
    });
    expect(out).not.toBeNull();
    expect(out!.sente.displayDelta).toBe(37);
    expect(out!.gote.displayDelta).toBe(-7); // 負けは抑えが効く（抑えなしなら −22）
    expect((await loadPlayer(env.DB, A)).rating).toBe(1016);
    expect((await loadPlayer(env.DB, B)).rating).toBe(995);
  });

  it("refuses to apply the same room twice (batch rolls back on the PK clash)", async () => {
    const first = await applyMatchRating(env.DB, {
      roomCode: "ROOM000002",
      senteUid: A,
      goteUid: B,
      senteScore: 1,
      nowMs: NOW,
    });
    expect(first).not.toBeNull();
    const ratingAfterFirst = (await loadPlayer(env.DB, A)).rating;

    await expect(
      applyMatchRating(env.DB, {
        roomCode: "ROOM000002",
        senteUid: A,
        goteUid: B,
        senteScore: 1,
        nowMs: NOW,
      }),
    ).rejects.toThrow();

    // 1点も動いていないこと
    expect((await loadPlayer(env.DB, A)).rating).toBe(ratingAfterFirst);
    const games = await env.DB.prepare("SELECT COUNT(*) AS n FROM rated_game").first<{ n: number }>();
    expect(games?.n).toBe(1);
  });

  it("decays the 3rd, 4th and later games against the same opponent", async () => {
    const deltas: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const out = await applyMatchRating(env.DB, {
        roomCode: `ROOM00000${i}`,
        senteUid: A,
        goteUid: B,
        senteScore: 1,
        nowMs: NOW,
      });
      deltas.push(out!.sente.rating);
    }
    // 内部レートの増分で見る（実力値は倍率がかかるため）
    const steps = deltas.map((rating, i) => rating - (i === 0 ? INTERNAL_START : deltas[i - 1]));
    expect(steps[0]).toBe(16); // 1局目 そのまま
    expect(steps[1]).toBeGreaterThan(8); // 2局目 そのまま
    expect(steps[2]).toBeLessThan(steps[1]); // 3局目 半分
    expect(steps[4]).toBe(1); // 5局目以降 最小値
    expect(steps[5]).toBe(1);
  });

  it("counts the streak per day and per pair", async () => {
    expect(await pairGameNumber(env.DB, A, B, NOW)).toBe(1);
    await applyMatchRating(env.DB, {
      roomCode: "ROOM000010",
      senteUid: A,
      goteUid: B,
      senteScore: 1,
      nowMs: NOW,
    });
    expect(await pairGameNumber(env.DB, A, B, NOW)).toBe(2);
    // 相手が変われば数え直し
    expect(await pairGameNumber(env.DB, A, "cccccccc-3333-4333-8333-333333333333", NOW)).toBe(1);
    // 翌日も数え直し
    expect(await pairGameNumber(env.DB, A, B, NOW + 24 * 3600 * 1000)).toBe(1);
  });

  // 毎回ちがう相手に負ける（同じ相手との連戦の減衰が混ざらないように）
  async function lose(n: number, opts: { quickResign?: boolean; nowMs?: number; loserIsGote?: boolean } = {}) {
    const opponent = `cccccccc-3333-4333-8333-${String(n).padStart(12, "0")}`;
    const before = await loadPlayer(env.DB, A);
    const out = await applyMatchRating(env.DB, {
      roomCode: `LOSE${String(n).padStart(6, "0")}`,
      senteUid: opts.loserIsGote ? opponent : A,
      goteUid: opts.loserIsGote ? A : opponent,
      senteScore: opts.loserIsGote ? 1 : 0,
      quickResign: opts.quickResign ?? true,
      nowMs: opts.nowMs ?? NOW,
    });
    const winner = opts.loserIsGote ? out!.sente : out!.gote;
    return { lost: before.rating - (await loadPlayer(env.DB, A)).rating, gained: winner.rating - INTERNAL_START };
  }

  async function setRating(uid: string, rating: number) {
    await env.DB
      .prepare("INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(uid, rating, START_RANK, NOW)
      .run();
  }

  it("shrinks only the loser's change from the 4th quick resign of the day, whichever seat they had", async () => {
    await setRating(A, 1300);
    for (let n = 1; n <= 3; n++) {
      const { lost } = await lose(n, { loserIsGote: n % 2 === 0 });
      expect(lost).toBeGreaterThan(10);
    }
    for (let n = 4; n <= 7; n++) {
      const { lost, gained } = await lose(n, { loserIsGote: n % 2 === 0 });
      expect(lost).toBe(1);
      expect(gained).toBeGreaterThan(16); // 勝った側は普通どおり増える
    }
  });

  it("neither counts nor shrinks ordinary losses, and starts over on the next JST day", async () => {
    await setRating(A, 1300);
    for (let n = 1; n <= 5; n++) {
      expect((await lose(n, { quickResign: false })).lost).toBeGreaterThan(10);
    }
    for (let n = 6; n <= 8; n++) expect((await lose(n)).lost).toBeGreaterThan(10);
    expect((await lose(9)).lost).toBe(1);
    // すぐ投了でない負けは、上限に達したあとも普通どおり減る
    expect((await lose(10, { quickResign: false })).lost).toBeGreaterThan(10);
    // 日本時間の 23:59 はまだ同じ日、0:00 からは翌日
    expect((await lose(11, { nowMs: Date.parse("2026-08-25T14:59:59Z") })).lost).toBe(1);
    expect((await lose(12, { nowMs: Date.parse("2026-08-25T15:00:00Z") })).lost).toBeGreaterThan(10);
  });

  it("counts a quick resign once even when the same room is applied twice", async () => {
    await setRating(A, 1300);
    await lose(1);
    await expect(lose(1)).rejects.toThrow();
    await lose(2);
    expect((await lose(3)).lost).toBeGreaterThan(10);
    expect((await lose(4)).lost).toBe(1);
  });

  it("skips games with a missing or self-matched uid", async () => {
    expect(
      await applyMatchRating(env.DB, {
        roomCode: "ROOM000020",
        senteUid: A,
        goteUid: "",
        senteScore: 1,
        nowMs: NOW,
      }),
    ).toBeNull();
    expect(
      await applyMatchRating(env.DB, {
        roomCode: "ROOM000021",
        senteUid: A,
        goteUid: A,
        senteScore: 1,
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("records a draw for both sides without moving either rating", async () => {
    // 実力値に差がある2人でも、引き分けではどちらも動かない
    await env.DB
      .prepare(
        "INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1, ?2, ?3, ?4)",
      )
      .bind(A, 1200, rankOf(2000), NOW)
      .run();
    const result = await applyMatchRating(env.DB, {
      roomCode: "ROOM000030",
      senteUid: A,
      goteUid: B,
      senteScore: 0.5,
      nowMs: NOW,
    });
    expect(result!.sente.displayDelta).toBe(0);
    expect(result!.gote.displayDelta).toBe(0);
    expect((await loadPlayer(env.DB, A)).rating).toBe(1200);
    expect((await loadPlayer(env.DB, B)).rating).toBe(INTERNAL_START);
    const row = await env.DB
      .prepare("SELECT wins, losses, draws FROM player_rating WHERE uid = ?1")
      .bind(A)
      .first<{ wins: number; losses: number; draws: number }>();
    expect(row).toEqual({ wins: 0, losses: 0, draws: 1 });
  });
});

describe("applyBotRating", () => {
  it("moves half as much as a human game", async () => {
    const out = await applyBotRating(env.DB, {
      ticketId: "ticket-1",
      uid: A,
      score: 1,
      comRating: INTERNAL_START,
      nowMs: NOW,
    });
    expect(out!.rating - INTERNAL_START).toBe(8);
  });

  it("cannot be replayed with the same ticket", async () => {
    await applyBotRating(env.DB, {
      ticketId: "ticket-2",
      uid: A,
      score: 1,
      comRating: INTERNAL_START,
      nowMs: NOW,
    });
    const after = (await loadPlayer(env.DB, A)).rating;
    await expect(
      applyBotRating(env.DB, {
        ticketId: "ticket-2",
        uid: A,
        score: 1,
        comRating: INTERNAL_START,
        nowMs: NOW,
      }),
    ).rejects.toThrow();
    expect((await loadPlayer(env.DB, A)).rating).toBe(after);
  });

  it("counts COM games per day for the daily cap", async () => {
    expect(await botGamesToday(env.DB, A, NOW)).toBe(0);
    await applyBotRating(env.DB, {
      ticketId: "ticket-3",
      uid: A,
      score: 0,
      comRating: INTERNAL_START,
      nowMs: NOW,
    });
    expect(await botGamesToday(env.DB, A, NOW)).toBe(1);
    expect(await botGamesToday(env.DB, A, NOW + 24 * 3600 * 1000)).toBe(0);
  });

  it("keeps the best rank when a COM loss drags the rating down", async () => {
    const peak = rankOf(2000);
    await env.DB
      .prepare(
        "INSERT INTO player_rating (uid, rating, best_rank, updated_at) VALUES (?1, ?2, ?3, ?4)",
      )
      .bind(A, 1218, peak, NOW)
      .run();
    const out = await applyBotRating(env.DB, {
      ticketId: "ticket-4",
      uid: A,
      score: 0,
      comRating: 1218,
      nowMs: NOW,
    });
    expect(out!.bestRank).toBe(peak);
    expect(RANKS[out!.bestRank].label).toBe("初段");
    expect(out!.displayDelta).toBeLessThan(0);
  });

  it("never moves the rating on a draw, against a stronger or a weaker COM", async () => {
    const stronger = await applyBotRating(env.DB, {
      ticketId: "ticket-5",
      uid: A,
      score: 0.5,
      comRating: comInternalRating("super"),
      nowMs: NOW,
    });
    expect(stronger!.rating).toBe(INTERNAL_START);
    expect(stronger!.displayDelta).toBe(0);

    const weaker = await applyBotRating(env.DB, {
      ticketId: "ticket-6",
      uid: A,
      score: 0.5,
      comRating: comInternalRating("novice"),
      nowMs: NOW,
    });
    expect(weaker!.rating).toBe(INTERNAL_START);
    expect(weaker!.displayDelta).toBe(0);
  });

  it("still counts the COM's strength for a win or a loss", async () => {
    // 動かさないのは引き分けだけ。勝ちは格上ほど多く増え、負けは格上ほど少なく減る
    for (const score of [1, 0] as const) {
      const stronger = await applyBotRating(env.DB, {
        ticketId: `stronger-${score}`,
        uid: A,
        score,
        comRating: comInternalRating("super"),
        nowMs: NOW,
      });
      const even = await applyBotRating(env.DB, {
        ticketId: `even-${score}`,
        uid: B,
        score,
        comRating: INTERNAL_START,
        nowMs: NOW,
      });
      expect(stronger!.rating).toBeGreaterThan(even!.rating);
      await env.DB.exec("DELETE FROM player_rating");
    }
  });
});
