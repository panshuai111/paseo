import { createHash } from "node:crypto";
import { z } from "zod";

const eventSchema = z.object({
  header: z.object({ app_id: z.string(), tenant_key: z.string().optional() }).optional(),
  sender: z.object({
    sender_type: z.string(),
    sender_id: z.object({ open_id: z.string() }),
    tenant_key: z.string().optional(),
  }),
  message: z.object({
    message_id: z.string(),
    chat_id: z.string(),
    chat_type: z.enum(["p2p", "group"]),
    message_type: z.string(),
    content: z.string(),
    thread_id: z.string().optional(),
    parent_id: z.string().optional(),
    root_id: z.string().optional(),
    create_time: z.string().optional(),
    mentions: z
      .array(z.object({ key: z.string(), id: z.object({ open_id: z.string().optional() }) }))
      .optional(),
  }),
});

export interface Inbound {
  id: string;
  route: string;
  chatId: string;
  senderId: string;
  threadId?: string;
  replyTo?: string;
  deliveryAnchor?: string;
  title?: string;
  text: string;
}

export interface IntakePolicy {
  appId: string;
  botId: string;
  allowedUsers: string[];
  allowedChats: string[];
  allowDirectMessages?: boolean;
  allowMentionedGroups?: boolean;
}

// Hermes reference: adapter.py uses native thread_id only; quoted replies also have root_id.
export function normalize(raw: unknown, policy: IntakePolicy): Inbound | null {
  const parsed = eventSchema.safeParse(eventPayload(raw));
  if (!parsed.success) return null;
  const { message: m, sender, header } = parsed.data;
  if (header && header.app_id !== policy.appId) return null;
  if (sender.sender_type !== "user" || sender.sender_id.open_id === policy.botId) return null;
  const senderId = sender.sender_id.open_id;
  // A configured group grants its members access; a configured user may also DM the bot.
  const explicitlyAllowed =
    policy.allowedUsers.includes(senderId) || policy.allowedChats.includes(m.chat_id);
  const open = m.chat_type === "p2p" ? policy.allowDirectMessages : policy.allowMentionedGroups;
  if (!explicitlyAllowed && !open) return null;
  const mentions = m.mentions ?? [];
  if (m.chat_type === "group" && !mentions.some((v) => v.id.open_id === policy.botId)) return null;
  let text = messageText(m.message_type, m.content);
  if (text === null) return null;
  for (const mention of mentions.filter((v) => v.id.open_id === policy.botId))
    text = text.split(mention.key).join("");
  text = text.trim();
  if (!text || text.length > 24_000) return null;
  const tenant = tenantKey(header, sender);
  const scope = sessionScope(m.chat_type, m.chat_id, senderId, m.thread_id);
  return {
    id: m.message_id,
    route: JSON.stringify([policy.appId, tenant, ...scope]),
    chatId: m.chat_id,
    senderId,
    threadId: m.thread_id || undefined,
    replyTo: m.parent_id || m.root_id || undefined,
    text,
  };
}

function tenantKey(
  header: { tenant_key?: string } | undefined,
  sender: { tenant_key?: string },
): string {
  return header?.tenant_key ?? sender.tenant_key ?? "self";
}

function eventPayload(raw: unknown): unknown {
  const envelope = z.object({ event: z.unknown(), header: z.unknown().optional() }).safeParse(raw);
  if (envelope.success) return { ...Object(envelope.data.event), header: envelope.data.header };
  // The official Node SDK flattens v2 header and event before invoking the handler.
  const flattened = z
    .object({ app_id: z.string(), tenant_key: z.string().optional() })
    .safeParse(raw);
  if (flattened.success) return { ...Object(raw), header: flattened.data };
  return raw;
}

function messageText(type: string, content: string): string | null {
  if (type === "post") {
    const post = z
      .object({
        title: z.string().optional(),
        content: z.array(
          z.array(
            z.object({
              tag: z.string(),
              text: z.string().optional(),
              href: z.string().optional(),
            }),
          ),
        ),
      })
      .safeParse(safeJson(content));
    if (post.success) {
      const lines = post.data.content.map((row) =>
        row
          .map((node) => {
            if (node.tag === "a" && node.href) return `${node.text ?? ""} ${node.href}`.trim();
            if (node.tag === "text") return node.text ?? "";
            return "";
          })
          .join(""),
      );
      const message = [post.data.title, ...lines].filter(Boolean).join("\n").trim();
      if (message) return message;
    }
  }
  if (type !== "text") return `[暂不支持的飞书消息类型：${type}。请发送文字或文件链接。]`;
  const body = z.object({ text: z.string() }).safeParse(safeJson(content));
  return body.success ? body.data.text : null;
}

function sessionScope(type: string, chatId: string, senderId: string, threadId?: string): string[] {
  if (type === "p2p") return ["dm", chatId];
  if (threadId) return ["group", chatId, "thread", threadId];
  return ["group", chatId, "user", senderId];
}

export function stableId(namespace: string, value: string): string {
  const hex = createHash("sha256").update(`${namespace}:${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
