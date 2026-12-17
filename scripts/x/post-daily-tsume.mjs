#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright 2025~ Yuki Lab
//
// 公式Xに「今日の一問」（詰将棋）を予約する。投稿そのものは Buffer（無料プラン）が行う。
//
// 毎朝の詰将棋のデプロイが終わったあと、GitHub Actions（x-daily-post.yml）から動く。
// 画像はそのデプロイで配信された postImagePath() の PNG を取ってきて、Buffer に上げてから付ける
// （Buffer は画像をURLで渡す方式を 2027-04-14 に廃止する）。
// 依存パッケージは使わない（Actions で npm ci を待たずに動かすため）。
//
//   node scripts/x/post-daily-tsume.mjs            # 今日の POST_HOUR_JST 時に予約する
//   node scripts/x/post-daily-tsume.mjs --draft    # 下書きとして保存する（投稿されない。設定の確認用）
//   node scripts/x/post-daily-tsume.mjs --dry-run  # Buffer には送らず、送る内容を表示するだけ
//
// 環境変数:
//   BUFFER_API_KEY     Buffer の設定 → API で発行したキー。無ければ何もせずに終わる。
//                      画像を上げるので assets:write の権限が要る（2026-12-03 より前に作ったキーには無い）。
//                      無いキーのときは URL で渡して予約したうえで、ジョブを赤くして作り直しを促す
//   BUFFER_CHANNEL_ID  省略可。省略すると、Buffer につないだ X のアカウントが1つならそれを使う

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { POST_LEVEL, postImageAltText, postImagePath } from "../../pages/tsume-post.mjs";

export const ORIGIN = "https://shogi.yuki-lab.com";
/** 投稿する時刻（日本時間）。夜は X を見る人がいちばん多く、腰を据えて考えてもらいやすい */
export const POST_HOUR_JST = 20;
const BUFFER_API = "https://api.buffer.com";
const BUFFER_UPLOADS = "https://uploads.buffer.com/uploads";
/** 無料アカウントの上限（全角140字 = 280）。URL は長さによらず23と数えられる */
const X_TEXT_LIMIT = 280;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function jstDate(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** その日の投稿時刻（UTC の ISO 文字列）。addDays で翌日以降の同じ時刻にもできる */
export function postDueAt(date, addDays = 0) {
  const due = new Date(`${date}T${String(POST_HOUR_JST).padStart(2, "0")}:00:00+09:00`);
  due.setUTCDate(due.getUTCDate() + addDays);
  return due.toISOString();
}

/**
 * 投稿に載せるURL。その日の問題・その難易度から始まるページを開く。
 * utm_* は公式アカウント経由の訪問を、利用者がシェアした投稿からの訪問と分けて数えるため
 */
export function problemUrl(date) {
  const url = new URL("/tsume/", ORIGIN);
  url.searchParams.set("date", date);
  url.searchParams.set("level", POST_LEVEL);
  url.searchParams.set("utm_source", "x");
  url.searchParams.set("utm_medium", "social");
  url.searchParams.set("utm_campaign", "tsume_daily");
  return url.toString();
}

export function buildPostText(problem, date) {
  return [
    "【本日の詰将棋】",
    `先手の番から、${problem.moves}手で詰ませてください。`,
    "答えがわかった方はリプ欄で。",
    "",
    `🔗 盤上で動かして解けます▶ ${problemUrl(date)}`,
    "",
    "#詰将棋 #将棋Web",
  ].join("\n");
}

/**
 * X が数える文字数（twitter-text の重み付け）。ラテン文字などは1、日本語などは2、URL は23。
 * 1 と数える範囲は twitter-text の既定設定（v3）と同じ
 */
export function xWeightedLength(text) {
  const withoutUrls = text.replace(/https?:\/\/\S+/g, "");
  const urlCount = (text.match(/https?:\/\/\S+/g) ?? []).length;
  let length = urlCount * 23;
  for (const char of withoutUrls) {
    const code = char.codePointAt(0);
    const light =
      code <= 4351 ||
      (code >= 8192 && code <= 8205) ||
      (code >= 8208 && code <= 8223) ||
      (code >= 8242 && code <= 8247);
    length += light ? 1 : 2;
  }
  return length;
}

async function buffer(apiKey, query, variables) {
  const response = await fetch(BUFFER_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.errors) {
    throw new Error(`Buffer API: HTTP ${response.status} ${JSON.stringify(body?.errors ?? body)}`);
  }
  return body.data;
}

/** 投稿先の X のアカウント（Buffer では channel と呼ぶ）を決める */
async function findChannel(apiKey, wantedId) {
  const { account } = await buffer(apiKey, "query { account { organizations { id } } }");
  const channels = [];
  for (const organization of account.organizations) {
    const data = await buffer(
      apiKey,
      "query Channels($input: ChannelsInput!) { channels(input: $input) { id name service organizationId } }",
      { input: { organizationId: organization.id } },
    );
    channels.push(...data.channels);
  }
  if (wantedId) {
    const channel = channels.find((candidate) => candidate.id === wantedId);
    if (!channel) throw new Error(`BUFFER_CHANNEL_ID（${wantedId}）が Buffer に見つかりません`);
    return channel;
  }
  const xChannels = channels.filter((channel) => /^(twitter|x)$/i.test(channel.service));
  if (xChannels.length !== 1) {
    const list = channels.map((channel) => `${channel.id}（${channel.service} / ${channel.name}）`).join(", ");
    throw new Error(
      `X のアカウントが ${xChannels.length} 件あります。BUFFER_CHANNEL_ID で投稿先を指定してください: ${list}`,
    );
  }
  return xChannels[0];
}

/**
 * 同じ日の分がもう予約されているか。日次ジョブを手で再実行したときに二重に予約しないため。
 * 下書き（設定の確認で作ったもの）は数えない。調べられなかったときは予約を続ける
 * （X が同じ文面の連投を断るので、最悪でも二重には出ない）。
 */
async function alreadyScheduled(apiKey, channel, date) {
  try {
    const data = await buffer(
      apiKey,
      "query Posts($input: PostsInput!) { posts(first: 20, input: $input) { edges { node { id text status } } } }",
      {
        input: {
          organizationId: channel.organizationId,
          filter: {
            channelIds: [channel.id],
            dueAt: {
              start: new Date(`${date}T00:00:00+09:00`).toISOString(),
              end: new Date(`${date}T23:59:59+09:00`).toISOString(),
            },
          },
        },
      },
    );
    return data.posts.edges.some(
      ({ node }) => node.status !== "draft" && node.text.includes(`date=${date}`),
    );
  } catch (error) {
    console.log(`::warning::予約済みかどうかを確かめられませんでした（予約は続けます）: ${error.message}`);
    return false;
  }
}

/** デプロイ直後は反映を待つことがあるので、少し間を置いて数回見る。中身（PNG）を返す */
async function fetchImage(url) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await fetch(url).catch(() => null);
    if (response?.ok && response.headers.get("content-type")?.startsWith("image/png")) {
      return new Uint8Array(await response.arrayBuffer());
    }
    console.log(`画像がまだ見えません（${attempt}回目: ${response?.status ?? "接続失敗"}）`);
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
  throw new Error(`画像が配信されていません: ${url}（今日のデプロイが終わっているか確認してください）`);
}

/**
 * 画像を Buffer に上げて、投稿に付けるための asset の id を返す。
 * 1回の要求で送り切る tus の形（100MB まで）。上げたまま7日付けないと Buffer が消す
 */
export async function uploadImage(apiKey, organizationId, bytes, filename) {
  const base64 = (text) => Buffer.from(text).toString("base64");
  const response = await fetch(BUFFER_UPLOADS, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Tus-Resumable": "1.0.0",
      "Content-Type": "application/offset+octet-stream",
      "Upload-Length": String(bytes.byteLength),
      "Upload-Metadata": `filename ${base64(filename)},organizationId ${base64(organizationId)}`,
    },
    body: bytes,
  });
  const body = await response.text();
  if (!response.ok) {
    const hint = response.status === 403 ? "（API キーに assets:write の権限が無いと 403 になります）" : "";
    const error = new Error(`Buffer に画像を上げられませんでした: HTTP ${response.status} ${body.slice(0, 300)}${hint}`);
    error.status = response.status;
    throw error;
  }
  const asset = JSON.parse(body);
  if (!asset.id || asset.status !== "ready") {
    throw new Error(`Buffer に上げた画像が使える状態になっていません: ${body.slice(0, 300)}`);
  }
  return asset.id;
}

/**
 * createPost に渡す内容。image は上げたあとの { id }。
 * 古いキーのときだけ { url } で渡す（Buffer がこの形を消す 2027-04-14 までの間に合わせ）
 */
export function buildPostInput({ text, dueAt, image, altText, draft }) {
  return {
    text,
    schedulingType: "automatic",
    mode: "customScheduled",
    dueAt,
    assets: [{ image: { ...image, metadata: { altText } } }],
    ...(draft ? { saveToDraft: true } : {}),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const draft = args.has("--draft");
  const dryRun = args.has("--dry-run");

  const date = jstDate();
  const day = JSON.parse(readFileSync(join(ROOT, "tsume_data", "daily", `${date}.json`), "utf8"));
  const problem = day.problems.find((candidate) => candidate.level === POST_LEVEL);
  if (!problem) throw new Error(`${date} の出題に ${POST_LEVEL} がありません`);

  const text = buildPostText(problem, date);
  const length = xWeightedLength(text);
  if (length > X_TEXT_LIMIT) throw new Error(`文面が X の上限を超えています（${length}/${X_TEXT_LIMIT}）`);

  // 下書きは時刻を過ぎていても作れるよう、過ぎていたら翌日の同じ時刻にしておく（投稿はされない）
  let dueAt = postDueAt(date);
  const tooLate = Date.now() > Date.parse(dueAt) - 15 * 60 * 1000;
  if (tooLate && (draft || dryRun)) dueAt = postDueAt(date, 1);

  const imageUrl = `${ORIGIN}${postImagePath(date)}`;
  const altText = postImageAltText(problem);

  if (dryRun) {
    const input = buildPostInput({ text, dueAt, image: { id: "（上げたあとの id）" }, altText, draft });
    console.log(JSON.stringify({ ...input, imageUrl, weightedLength: length }, null, 2));
    if (tooLate && !draft) console.log(`（投稿時刻の${POST_HOUR_JST}時を過ぎているので、実際には予約しません）`);
    return;
  }
  if (tooLate && !draft) {
    console.log(`::warning::投稿時刻（${POST_HOUR_JST}時）を過ぎているので、今日は予約しません`);
    return;
  }

  const apiKey = process.env.BUFFER_API_KEY;
  if (!apiKey) {
    console.log("::notice::BUFFER_API_KEY が未設定なので、予約しません");
    return;
  }

  const channel = await findChannel(apiKey, process.env.BUFFER_CHANNEL_ID || "");
  if (!draft && (await alreadyScheduled(apiKey, channel, date))) {
    console.log(`${date} の分はもう予約されています`);
    return;
  }

  const bytes = await fetchImage(imageUrl);
  let image;
  let keyLacksUpload = false;
  try {
    image = { id: await uploadImage(apiKey, channel.organizationId, bytes, `tsume-${date}.png`) };
  } catch (error) {
    if (error.status !== 403) throw error;
    keyLacksUpload = true;
    image = { url: imageUrl };
  }

  // URL で渡すと Buffer が予約を受けるときに画像を取りに来るが、その配信拠点はここで見た拠点と
  // 別のことがある。デプロイ直後はまだ前の版のままで 404 になり、予約を断られる
  // （2026-10-16 実測: デプロイの15秒後）。断られた予約は作られないので、間を置いて送り直す
  for (let attempt = 1; ; attempt++) {
    const data = await buffer(
      apiKey,
      `mutation CreatePost($input: CreatePostInput!) {
        createPost(input: $input) {
          ... on PostActionSuccess { post { id dueAt status } }
          ... on MutationError { message }
        }
      }`,
      { input: { ...buildPostInput({ text, dueAt, image, altText, draft }), channelId: channel.id } },
    );
    const result = data.createPost;
    if (result?.post) {
      console.log(
        `${draft ? "下書きに保存しました" : "予約しました"}: ${channel.name} / ${result.post.dueAt} / id=${result.post.id}`,
      );
      break;
    }
    const message = result?.message ?? JSON.stringify(result);
    if (!image.url || attempt >= 5 || !/image/i.test(message)) throw new Error(`予約できませんでした: ${message}`);
    console.log(`Buffer が画像を読めませんでした（${attempt}回目: ${message}）。1分後に送り直します`);
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }

  if (keyLacksUpload) {
    // 予約はできたが、このままだと URL で渡す形が消える 2027-04-14 から予約できなくなる
    console.log(
      "::error::BUFFER_API_KEY に assets:write の権限がありません。今日は画像を URL で渡して予約しましたが、" +
        "Buffer が 2027-04-14 にこの形を廃止します。Buffer の設定 → API でキーを作り直して、GitHub の Secrets に登録し直してください",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
