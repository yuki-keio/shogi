// SPDX-License-Identifier: GPL-3.0-only

// 運営者への通知（Discord）。届かなくても呼び出し元の処理は続ける。

import type { Env } from "./env";

export async function notifyDiscord(env: Env, title: string, message: string): Promise<void> {
  const url = env.DISCORD_WEBHOOK_URL;
  if (!url) return;
  try {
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
          },
        ],
      }),
    });
    if (!res.ok) console.error("discord webhook failed:", res.status);
  } catch (e) {
    console.error("discord webhook error:", e);
  }
}
