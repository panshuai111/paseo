import * as lark from "@larksuiteoapi/node-sdk";
import { stableId } from "./message.js";
import { createAttachments } from "./attachments.js";
export function createFeishu(appId, appSecret, brand, attachmentDirectory) {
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
  const titles = new Map();
  const sender = {
    ...(attachmentDirectory
      ? {
          prepare: createAttachments({
            client,
            origin: brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn",
            directory: attachmentDirectory,
          }),
        }
      : {}),
    typing: {
      async start(messageId) {
        const result = await client.request({
          method: "POST",
          url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
          data: { reaction_type: { emoji_type: "Typing" } },
          timeout: 2500,
        });
        if (result.code !== 0 || !result.data?.reaction_id) {
          throw new Error(`Feishu Typing reaction add failed: code=${result.code}`);
        }
        return result.data.reaction_id;
      },
      async stop(messageId, reactionId) {
        const result = await client.request({
          method: "DELETE",
          url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
          timeout: 2500,
        });
        if (result.code !== 0) {
          throw new Error(`Feishu Typing reaction delete failed: code=${result.code}`);
        }
      },
    },
    async title(source) {
      const prior = titles.get(source.route);
      if (prior) return prior;
      const directMessage = JSON.parse(source.route)[2] === "dm";
      const senderId = `ID ${source.senderId.slice(-8)}`;
      let title;
      if (directMessage) {
        let name;
        try {
          const result = await client.contact.user.get({
            path: { user_id: source.senderId },
            params: { user_id_type: "open_id" },
          });
          if (result.code === 0) name = result.data?.user?.name;
        } catch {}
        title = `私聊 · ${name || senderId}`;
      } else {
        let name;
        try {
          const result = await client.im.chat.get({ path: { chat_id: source.chatId } });
          if (result.code === 0) name = result.data?.name;
        } catch {}
        const chat = name || `群聊 · ID ${source.chatId.slice(-8)}`;
        const member = source.threadId
          ? undefined
          : await groupMemberName(client, source.chatId, source.senderId);
        const identity = source.threadId ? "话题 " + source.threadId.slice(-8) : member || senderId;
        title = chat + " · " + identity;
      }
      titles.set(source.route, title);
      return title;
    },
    reply: (source, text, id) => sendFeishuText(client.im.message, source, text, id),
  };
  return {
    sender,
    async botId() {
      const result = await client.request({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      });
      if (result.code !== 0 || !result.bot?.open_id)
        throw new Error("无法读取飞书机器人身份，请检查应用凭据");
      return result.bot.open_id;
    },
    async start(onEvent) {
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

export async function groupMemberName(client, chatId, senderId) {
  const url = "/open-apis/im/v1/chats/" + encodeURIComponent(chatId) + "/members";
  const deadline = Date.now() + 3000;
  const visited = new Set();
  let page;
  try {
    while (Date.now() < deadline && !visited.has(page)) {
      visited.add(page);
      const result = await client.request({
        method: "GET",
        url,
        params: {
          member_id_type: "open_id",
          page_size: 100,
          ...(page ? { page_token: page } : {}),
        },
        timeout: Math.max(1, deadline - Date.now()),
      });
      if (result.code !== 0) return undefined;
      const member = result.data?.items?.find((item) => item.member_id === senderId);
      if (member)
        return typeof member.name === "string"
          ? member.name.replace(/\s+/g, " ").trim() || undefined
          : undefined;
      page = result.data?.has_more ? result.data?.page_token : undefined;
      if (!page) return undefined;
    }
  } catch {}
  return undefined;
}

export async function sendFeishuText(messages, source, text, id) {
  // Stable per-part UUIDs deduplicate retries inside Feishu's deduplication window.
  const parts = chunkText(text || "（无文本结果）", 6000);
  for (const [index, part] of parts.entries()) {
    const data = {
      content: JSON.stringify({ text: part }),
      msg_type: "text",
      uuid: stableId(id, String(index)),
    };
    const result =
      source.conversationOnly && !source.threadId
        ? await messages.create({
            params: { receive_id_type: "chat_id" },
            data: { ...data, receive_id: source.chatId },
          })
        : await messages.reply({
            path: {
              message_id:
                (source.conversationOnly ? source.threadRootId : undefined) ??
                source.deliveryAnchor ??
                source.id,
            },
            data: { ...data, reply_in_thread: Boolean(source.threadId) },
          });
    if (result.code !== 0) throw new Error(`Feishu message delivery failed: code=${result.code}`);
  }
}
export function chunkText(text, limit) {
  const chars = Array.from(text);
  const parts = [];
  for (let offset = 0; offset < chars.length; offset += limit)
    parts.push(chars.slice(offset, offset + limit).join(""));
  return parts;
}
