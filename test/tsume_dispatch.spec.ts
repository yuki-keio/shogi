// SPDX-License-Identifier: GPL-3.0-only

// 詰将棋の毎日のジョブを Worker の定期実行から起動する：送る中身、送り直す条件、失敗の知らせ。
// GitHub と Discord は作り物に置き換える（本物は呼ばない）。

import { createScheduledController, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import { dispatchTsumeDaily } from "../src/worker/tsume_dispatch";

const DISCORD_URL = "https://discord.test/webhook";
const GITHUB_URL = "https://api.github.com/repos/yuki-keio/shogi/actions/workflows/tsume-daily.yml/dispatches";

function stubNetwork(githubAnswers: Array<() => Response>) {
  const github: Array<{ headers: Headers; body: unknown }> = [];
  const discord: Array<{ title: string; description: string }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === DISCORD_URL) {
      discord.push(JSON.parse(String(init?.body)).embeds[0]);
      return new Response(null, { status: 204 });
    }
    expect(url).toBe(GITHUB_URL);
    github.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const answer = githubAnswers[github.length - 1];
    if (!answer) throw new Error("想定より多く送った");
    return answer();
  });
  return { github, discord };
}

const noWait = async () => {};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dispatchTsumeDaily", () => {
  it("main で「その日の分が済んでいれば何もしない」を付けて起動する", async () => {
    const { github } = stubNetwork([() => new Response(null, { status: 204 })]);
    expect(await dispatchTsumeDaily("token-x", noWait)).toBeNull();
    expect(github).toHaveLength(1);
    expect(github[0].body).toEqual({ ref: "main", inputs: { skip_if_done: "true" } });
    expect(github[0].headers.get("Authorization")).toBe("Bearer token-x");
    expect(github[0].headers.get("User-Agent")).toBeTruthy();
  });

  it("GitHub が一時的に落ちているときは送り直す", async () => {
    const waits: number[] = [];
    const { github } = stubNetwork([
      () => new Response("unavailable", { status: 503 }),
      () => {
        throw new TypeError("network error");
      },
      () => Response.json({ workflow_run_id: 1 }),
    ]);
    expect(await dispatchTsumeDaily("t", async (ms) => void waits.push(ms))).toBeNull();
    expect(github).toHaveLength(3);
    expect(waits).toHaveLength(2);
  });

  it("トークンの誤りは送り直さずに理由を返す", async () => {
    const { github } = stubNetwork([() => new Response('{"message":"Bad credentials"}', { status: 401 })]);
    const failure = await dispatchTsumeDaily("t", noWait);
    expect(failure).toContain("401");
    expect(failure).toContain("Bad credentials");
    expect(github).toHaveLength(1);
  });

  it("3回とも落ちていたら諦める", async () => {
    const down = () => new Response("down", { status: 502 });
    const { github } = stubNetwork([down, down, down]);
    expect(await dispatchTsumeDaily("t", noWait)).toContain("502");
    expect(github).toHaveLength(3);
  });
});

describe("scheduled", () => {
  async function runCron(extraEnv: Record<string, string>) {
    await worker.scheduled(createScheduledController({ cron: "0 19 * * *", scheduledTime: Date.now() }), {
      ...env,
      ...extraEnv,
    });
  }

  it("トークンが無ければ何もしない（知らせもしない）", async () => {
    const { github, discord } = stubNetwork([]);
    await runCron({ GITHUB_DISPATCH_TOKEN: "", DISCORD_WEBHOOK_URL: DISCORD_URL });
    expect(github).toHaveLength(0);
    expect(discord).toHaveLength(0);
  });

  it("起動できたら知らせない", async () => {
    const { github, discord } = stubNetwork([() => new Response(null, { status: 204 })]);
    await runCron({ GITHUB_DISPATCH_TOKEN: "t", DISCORD_WEBHOOK_URL: DISCORD_URL });
    expect(github).toHaveLength(1);
    expect(discord).toHaveLength(0);
  });

  it("起動できなかったら Discord に知らせる", async () => {
    const { discord } = stubNetwork([() => new Response("Not Found", { status: 404 })]);
    await runCron({ GITHUB_DISPATCH_TOKEN: "t", DISCORD_WEBHOOK_URL: DISCORD_URL });
    expect(discord).toHaveLength(1);
    expect(discord[0].description).toContain("404");
  });
});
