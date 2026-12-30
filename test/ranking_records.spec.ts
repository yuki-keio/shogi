// SPDX-License-Identifier: GPL-3.0-only

// ランキングに使う記録：週の始まりの実力値と週間のポイント、使った戦法、名前と表示設定。

import { createExecutionContext, env, runDurableObjectAlarm, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import type { Env } from "../src/worker/env";
import { displayRating, INTERNAL_START, rankOf, START_RANK, weekNo, type Score } from "../src/worker/rating";
import { applyBotRating, applyMatchRating, touchPlayer } from "../src/worker/rating_store";
import { firstStrategies, saveStrategies } from "../src/worker/strategies";
import { signBotTicket } from "../src/worker/token";
import type { Move } from "../src/worker/shogi_engine";
import { stopClock } from "./stop-clock";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MONDAY = Date.parse("2026-12-28T00:00:00+09:00");
const WEEK = weekNo(MONDAY);

type Stored = {
  rating: number; updated_at: number; name: string | null; rank_hidden: number; strat: string;
  wk: number | null; wk_rating: number | null; wk_games: number; wk_prev_at: number | null;
  wk_beaten: number; pw_beaten: number;
};
const stored = (uid = A) =>
  env.DB.prepare("SELECT * FROM player_rating WHERE uid = ?1").bind(uid).first<Stored>();

async function seed(uid: string, columns: Partial<Stored> & { best_rank?: number } = {}) {
  const row = { rating: 1100, best_rank: START_RANK, updated_at: MONDAY - 10 * DAY, ...columns };
  const names = Object.keys(row);
  await env.DB
    .prepare(`INSERT INTO player_rating (uid, ${names.join(", ")}) VALUES (?, ${names.map(() => "?").join(", ")})`)
    .bind(uid, ...Object.values(row))
    .run();
}

let gameSeq = 0;
async function play(nowMs: number, senteScore: Score = 1) {
  const before = (await stored())?.rating ?? INTERNAL_START;
  await applyMatchRating(env.DB, { roomCode: `WEEK${++gameSeq}`, senteUid: A, goteUid: B, senteScore, nowMs });
  return before;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM rated_game");
  await env.DB.exec("DELETE FROM player_rating");
});

describe("週の記録", () => {
  it("月曜0時（日本時間）で週が変わる", () => {
    expect(weekNo(MONDAY - 1)).toBe(WEEK - 1);
    expect(weekNo(MONDAY + 7 * DAY - 1)).toBe(WEEK);
    expect(weekNo(MONDAY + 7 * DAY)).toBe(WEEK + 1);
  });

  it("初めての1局では、始まりの実力値を初期値にする", async () => {
    await play(MONDAY + HOUR);
    expect(await stored()).toMatchObject({
      wk: WEEK, wk_rating: INTERNAL_START, wk_games: 1, wk_prev_at: 0,
    });
  });

  it("同じ週の2局目からは始まりの実力値を変えず、翌週の1局目で始め直す", async () => {
    await play(MONDAY + HOUR);
    await play(MONDAY + 2 * DAY);
    expect(await stored()).toMatchObject({ wk: WEEK, wk_rating: INTERNAL_START, wk_games: 2, wk_prev_at: 0 });

    const start = await play(MONDAY + 7 * DAY);
    expect(start).not.toBe(INTERNAL_START);
    expect(await stored()).toMatchObject({
      wk: WEEK + 1, wk_rating: start, wk_games: 1, wk_prev_at: MONDAY + 2 * DAY,
    });
  });

  it("列を足す前からいる人は、次の1局の前の実力値が始まりになる", async () => {
    await seed(A);
    await play(MONDAY + HOUR);
    expect(await stored()).toMatchObject({
      wk: WEEK, wk_rating: 1100, wk_games: 1, wk_prev_at: MONDAY - 10 * DAY, wk_beaten: 1500, pw_beaten: 0,
    });
  });

  it("実力値が動くCOM戦も1局に数える", async () => {
    await applyBotRating(env.DB, { ticketId: "t", uid: A, score: 1, comRating: INTERNAL_START, nowMs: MONDAY + HOUR });
    expect(await stored()).toMatchObject({ wk: WEEK, wk_rating: INTERNAL_START, wk_games: 1 });
  });

  it("実力値が動かないCOM戦は、週と時刻だけを進める", async () => {
    await play(MONDAY + HOUR);
    const start = (await stored())!.rating;
    await touchPlayer(env.DB, A, MONDAY + 8 * DAY);
    expect(await stored()).toMatchObject({
      rating: start, updated_at: MONDAY + 8 * DAY,
      wk: WEEK + 1, wk_rating: start, wk_games: 0, wk_prev_at: MONDAY + HOUR,
    });
    await play(MONDAY + 9 * DAY);
    expect(await stored()).toMatchObject({ wk_rating: start, wk_games: 1, wk_prev_at: MONDAY + HOUR });
  });

  it("二重に届いた対局では、週の記録も動かない", async () => {
    const game = { roomCode: "SAME", senteUid: A, goteUid: B, senteScore: 1 as const, nowMs: MONDAY + HOUR };
    await applyMatchRating(env.DB, game);
    const once = await stored();
    await expect(applyMatchRating(env.DB, { ...game, nowMs: MONDAY + 7 * DAY })).rejects.toThrow();
    expect(await stored()).toEqual(once);
  });
});

describe("週間のポイント", () => {
  const beaten = async (uid = A) => {
    const row = (await stored(uid))!;
    return [row.wk_beaten, row.pw_beaten];
  };

  it("人に勝つと、相手の対局前の実力値が足される。負けと引き分けでは増えも減りもしない", async () => {
    await seed(A, { rating: 1200 });
    await seed(B, { rating: 1300 });
    await play(MONDAY, 1);
    expect([await beaten(A), await beaten(B)]).toEqual([[displayRating(1300), 0], [0, 0]]);

    const winner = displayRating((await stored(A))!.rating);
    await play(MONDAY + HOUR, 0);
    await play(MONDAY + 2 * HOUR, 0.5);
    expect([await beaten(A), await beaten(B)]).toEqual([[displayRating(1300), 0], [winner, 0]]);
  });

  it("同じ相手との連戦では、その日の3局目が半分、4局目が4分の1になり、5局目からは増えない", async () => {
    let total = 0;
    for (const [i, scale] of [1, 1, 0.5, 0.25, 0, 0].entries()) {
      total += Math.round(displayRating((await stored(B))?.rating ?? INTERNAL_START) * scale);
      await play(MONDAY + i * HOUR);
      expect(await beaten()).toEqual([total, 0]);
    }
    await play(MONDAY + DAY);
    expect((await beaten())[0]).toBeGreaterThanOrEqual(total + 1400);
  });

  it("連戦の数には、負けと引き分けも入る", async () => {
    await play(MONDAY, 0);
    await play(MONDAY + HOUR, 0.5);
    const opponent = displayRating((await stored(B))!.rating);
    await play(MONDAY + 2 * HOUR);
    expect((await beaten())[0]).toBe(Math.round(opponent / 2));
  });

  it("COM戦では、実力値が動いても動かなくても増えない", async () => {
    await play(MONDAY + HOUR);
    await applyBotRating(env.DB, { ticketId: "t", uid: A, score: 1, comRating: 1300, nowMs: MONDAY + 2 * HOUR });
    await touchPlayer(env.DB, A, MONDAY + 3 * HOUR);
    expect(await beaten()).toEqual([1500, 0]);
    await applyBotRating(env.DB, { ticketId: "u", uid: B, score: 1, comRating: 1300, nowMs: MONDAY + 2 * HOUR });
    expect(await beaten(B)).toEqual([0, 0]);
  });

  it("日曜の終わりまでがその週で、次の週の最初の対局で前の週へ移る", async () => {
    await play(MONDAY + 7 * DAY - 1);
    expect(await beaten()).toEqual([1500, 0]);
    await play(MONDAY + 7 * DAY, 0);
    expect(await beaten()).toEqual([0, 1500]);
    await play(MONDAY + 8 * DAY);
    const [now] = await beaten();
    expect(now).toBeGreaterThan(0);
    expect(await beaten()).toEqual([now, 1500]);
  });

  it("次の週の最初がCOM戦でも前の週へ移る", async () => {
    await play(MONDAY + HOUR);
    await touchPlayer(env.DB, A, MONDAY + 7 * DAY);
    expect(await beaten()).toEqual([0, 1500]);
    await touchPlayer(env.DB, A, MONDAY + 8 * DAY);
    expect(await beaten()).toEqual([0, 1500]);
  });

  it("1週空いたら、前の週のポイントは残さない", async () => {
    await play(MONDAY + HOUR);
    await play(MONDAY + 14 * DAY, 0);
    expect(await stored()).toMatchObject({ wk: WEEK + 2, wk_prev_at: MONDAY + HOUR, wk_beaten: 0, pw_beaten: 0 });
  });
});

describe("使った戦法", () => {
  stopClock();

  it("それぞれが最初に組んだ戦法を1つ選ぶ", () => {
    expect(firstStrategies(["2h6h", "8b5b"])).toEqual({ sente: "a", gote: "b" });
    expect(firstStrategies(["2h6h", "8b5b", "6h5h"])).toEqual({ sente: "a", gote: "b" });
    expect(firstStrategies(["7g7f", "3c3d"])).toEqual({});
  });

  it("石田流は三間飛車に含め、嬉野流は飛ばして次の戦法を選ぶ", () => {
    expect(firstStrategies(["7g7f", "3c3d", "7f7e", "8c8d", "2h7h", "8d8e", "7h7f"])).toEqual({ sente: "c" });
    expect(firstStrategies(["7i6h", "3c3d", "8h7i", "8c8d", "2h5h"])).toEqual({ sente: "b" });
  });

  it("角換わりは両者に付く", () => {
    const moves = ["7g7f", "8c8d", "2g2f", "8d8e", "8h7g", "3c3d", "7i8h", "4a3b", "6i7h", "2b7g+", "8h7g"];
    expect(firstStrategies(moves)).toEqual({ sente: "g", gote: "g" });
  });

  it("新しい順に30局分だけ残し、戦法の無い局は書かない", async () => {
    await seed(A, { strat: "b".repeat(30) });
    await seed(B, { strat: "c" });
    await saveStrategies(env.DB, { sente: A, gote: B }, ["2h6h", "3c3d"]);
    expect((await stored(A))!.strat).toBe("a" + "b".repeat(29));
    expect((await stored(B))!.strat).toBe("c");
  });

  const ROOK = (fromX: number, y: number, toX: number): Move => ({ type: "move", fromX, fromY: y, toX, toY: y });
  let roomSeq = 0;
  async function finishedRoom(matchType: "matchmaking" | "invite") {
    const code = `STRT${String(++roomSeq).padStart(6, "3")}`;
    const room = env.MATCH_ROOM.getByName(code);
    const rank = matchType === "matchmaking" ? START_RANK : undefined;
    await room.createRoom({
      roomCode: code, uid: A, displayName: null, sidePref: "sente", tcType: "per_move", tcSeconds: 30, matchType, bestRank: rank,
    });
    await room.join({ uid: B, displayName: null, bestRank: rank });
    const first = await room.submitMove({ side: "sente", uid: A, expectedRevision: 0, move: ROOK(7, 7, 3) });
    if (!first.ok) throw new Error("move failed");
    await room.submitMove({ side: "gote", uid: B, expectedRevision: first.match.revision, move: ROOK(1, 1, 4) });
    const ended = await room.resign({ side: "sente", uid: A, expectedRevision: null });
    expect(ended.ok).toBe(true);
    return room;
  }

  it("だれかと対戦の終局の後に、両者へ1回だけ付く", async () => {
    const room = await finishedRoom("matchmaking");
    expect((await stored(A))!.strat).toBe("");
    await runDurableObjectAlarm(room);
    await runDurableObjectAlarm(room);
    expect([(await stored(A))!.strat, (await stored(B))!.strat]).toEqual(["a", "b"]);
  });

  it("友達対戦では付かない", async () => {
    await seed(A);
    await runDurableObjectAlarm(await finishedRoom("invite"));
    expect((await stored(A))!.strat).toBe("");
  });

  it("保存に失敗しても、対局記録は残る", async () => {
    await env.RECORDS.exec("DELETE FROM online_game_record");
    const room = await finishedRoom("matchmaking");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await env.DB.exec("ALTER TABLE player_rating RENAME TO player_rating_off");
    try {
      await runDurableObjectAlarm(room);
    } finally {
      await env.DB.exec("ALTER TABLE player_rating_off RENAME TO player_rating");
      vi.restoreAllMocks();
    }
    expect(await env.RECORDS.prepare("SELECT COUNT(*) FROM online_game_record").first("COUNT(*)")).toBe(1);
  });
});

describe("名前と表示設定", () => {
  let ipSeq = 0;
  async function request(path: string, init: RequestInit & { ip?: string } = {}) {
    const ctx = createExecutionContext();
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? `198.51.100.${++ipSeq}`);
    const res = await worker.fetch(
      new Request(`https://example.com${path}`, { ...init, headers }) as never, env as unknown as Env, ctx,
    );
    res.webSocket?.accept();
    res.webSocket?.close();
    await waitOnExecutionContext(ctx);
    return res;
  }
  const send = (body: unknown, ip?: string) =>
    request("/api/rank-profile", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ip });
  const seek = (query: string) => request(`/api/match/ws?uid=${A}${query}`, { headers: { Upgrade: "websocket" } });

  it("相手を探し始めたときの名前と設定が入る", async () => {
    await seed(A);
    await seek("&name=Player1234");
    expect(await stored()).toMatchObject({ name: "Player1234", rank_hidden: 0 });
    await seek("&name=taro&hr=1");
    expect(await stored()).toMatchObject({ name: "taro", rank_hidden: 1 });
    await seek("");
    expect(await stored()).toMatchObject({ name: null, rank_hidden: 0 });
  });

  it("1局も指していない人の行は作らない", async () => {
    await seek("&name=taro");
    expect((await send({ uid: A, hidden: true })).status).toBe(200);
    expect(await stored()).toBeNull();
  });

  it("設定だけを変えると名前は変わらず、名前を空にすると匿名になる", async () => {
    await seed(A, { name: "taro" });
    await send({ uid: A, hidden: true });
    expect(await stored()).toMatchObject({ name: "taro", rank_hidden: 1 });
    await send({ uid: A, hidden: false, name: "ｊｉｒｏ!" });
    expect(await stored()).toMatchObject({ name: "jiro", rank_hidden: 0 });
    await send({ uid: A, hidden: false, name: null });
    expect((await stored())!.name).toBeNull();
  });

  it("相手に出さない名前は保存しない", async () => {
    await seed(A, { name: "taro" });
    await send({ uid: A, hidden: false, name: "COM" });
    expect((await stored())!.name).toBeNull();
  });

  it("対局中に変えた名前と設定は、終局しても元に戻らない", async () => {
    await seed(A);
    await seek("&name=taro");
    await send({ uid: A, hidden: true, name: "jiro" });
    await play(MONDAY + HOUR);
    expect(await stored()).toMatchObject({ name: "jiro", rank_hidden: 1, wk_games: 1 });
  });

  it("設定が付いていない要求と、続けて何度も送られた要求は断る", async () => {
    await seed(A, { name: "taro" });
    expect((await send({ uid: A, name: "jiro" })).status).toBe(400);
    expect((await send({ hidden: true })).status).toBe(400);
    expect((await request("/api/rank-profile")).status).toBe(405);
    expect(await stored()).toMatchObject({ name: "taro", rank_hidden: 0 });
    const statuses = new Set<number>();
    for (let i = 0; i < 21; i++) statuses.add((await send({ uid: A, hidden: false }, "192.0.2.9")).status);
    expect([...statuses]).toEqual([200, 429]);
  });
});

it("初段以上の人がCOM戦をすると、返事は変わらず最後に対局した時刻だけが新しくなる", async () => {
  await seed(A, { rating: 1218, best_rank: rankOf(2000), updated_at: Date.now() - 40 * DAY });
  const ticket = await signBotTicket({ jti: crypto.randomUUID(), uid: A, exp: Date.now() + 60_000 }, env.TOKEN_SECRET);
  const submit = async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("https://example.com/api/bot-result", {
      method: "POST", body: JSON.stringify({ ticket, side: "gote", result: "lose", difficulty: "medium" }),
    }) as never, env as unknown as Env, ctx);
    await waitOnExecutionContext(ctx);
    return res.json<any>();
  };
  const answer = await submit();
  expect(answer.outcome).toMatchObject({ rated: false, skipped: "frozen" });
  expect(await stored()).toMatchObject({ rating: 1218, wk: weekNo(Date.now()), wk_games: 0 });
  expect((await stored())!.updated_at).toBeGreaterThan(Date.now() - DAY);

  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.exec("ALTER TABLE player_rating RENAME COLUMN wk TO wk_off");
  try {
    expect(await submit()).toEqual(answer);
  } finally {
    await env.DB.exec("ALTER TABLE player_rating RENAME COLUMN wk_off TO wk");
    vi.restoreAllMocks();
  }
});
