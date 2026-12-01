import * as lark from "@larksuiteoapi/node-sdk";
import { stableId, type Inbound } from "./message.js";
import type { Sender } from "./bridge.js";

export function createFeishu(appId: string, appSecret: string, brand: "feishu" | "lark") {
  const domain = brand === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({ appId, appSecret, domain, loggerLevel: lark.LoggerLevel.error });
  const ws = new lark.WSClient({
    appId,
    appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.error,
    autoReconnect: true,
    extraUaTags: ["channel"],
    source: "paseo-feishu-bridge",
    onReady: () => console.info(JSON.stringify({ event: "feishu.ready" })),
    onReconnecting: () => console.warn(JSON.stringify({ event: "feishu.reconnecting" })),
  });
  const titles = new Map<string, string>();
  const sender: Sender = {
    async title(source) {
      const prior = titles.get(source.route);
      if (prior) return prior;
      const directMessage = JSON.parse(source.route)[2] === "dm";
      const senderId = `ID ${source.senderId.slice(-8)}`;
      let title: string;
      if (directMessage) {
        let name: string | undefined;
        try {
          const result = await client.contact.user.get({
            path: { user_id: source.senderId },
            params: { user_id_type: "open_id" },
          });
          if (result.code === 0) name = result.data?.user?.name;
        } catch {}
        title = `私聊 · ${name || senderId}`;
      } else {
        let name: string | undefined;
        try {
          const result = await client.im.chat.get({ path: { chat_id: source.chatId } });
          if (result.code === 0) name = result.data?.name;
        } catch {}
        const chat = name || `群聊 · ID ${source.chatId.slice(-8)}`;
        title = `${chat} · ${source.threadId ? "话题 " + source.threadId.slice(-8) : senderId}`;
      }
      titles.set(source.route, title);
      return title;
    },
    async reply(source: Inbound, text: string, id: string) {
      // Stable per-part UUIDs deduplicate retries inside Feishu's deduplication window.
      const parts = chunkText(text || "（无文本结果）", 6000);
      for (const [index, part] of parts.entries()) {
        const result = await client.im.message.reply({
          path: { message_id: source.deliveryAnchor ?? source.id },
          data: {
            content: JSON.stringify({ text: part }),
            msg_type: "text",
            uuid: stableId(id, String(index)),
            reply_in_thread: Boolean(source.threadId),
          },
        });
        if (result.code !== 0) throw new Error(`Feishu reply failed: code=${result.code}`);
      }
    },
  };
  return {
    sender,
    async botId(): Promise<string> {
      const result = await client.request<{ code?: number; bot?: { open_id?: string } }>({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      });
      if (result.code !== 0 || !result.bot?.open_id)
        throw new Error("无法读取飞书机器人身份，请检查应用凭据");
      return result.bot.open_id;
    },
    async start(onEvent: (raw: unknown) => Promise<void>) {
      const dispatcher = new lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data) => {
          await onEvent(data);
        },
      });
      await ws.start({ eventDispatcher: dispatcher });
    },
    close: () => ws.close(),
    connection: () => ws.getConnectionStatus(),
  };
}

export function chunkText(text: string, limit: number): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let offset = 0; offset < chars.length; offset += limit)
    parts.push(chars.slice(offset, offset + limit).join(""));
  return parts;
}
