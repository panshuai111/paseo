import type { PluginClientContext } from "@getpaseo/plugin/client";

const marker = "feishu-direct-v1";

export default function register(client: PluginClientContext) {
  const user = client.addTimelineTransformer({
    id: "read-feishu-input",
    query: { itemType: "user_message" },
    transform({ item }) {
      if (!item.text.startsWith(`[${marker}]\n`)) return;
      try {
        const { input } = JSON.parse(item.text.slice(marker.length + 3));
        if (typeof input.message === "string") return { items: [{ ...item, text: input.message }] };
        if (input.task) return { items: [{ ...item, text: "已收到执行会话的结果。" }] };
      } catch {}
    },
  });
  const assistant = client.addTimelineTransformer({
    id: "read-feishu-output",
    query: { itemType: "assistant_message" },
    transform({ item }) {
      if (!item.text.includes(marker)) return;
      try {
        const value = JSON.parse(item.text);
        if (value.bridge !== marker) return;
        let text = "已处理。";
        if (value.action === "dispatch") text = `正在分派给 ${String(value.title || "执行会话")}。`;
        else if (typeof value.reply === "string" && value.reply.trim()) text = value.reply;
        return { items: [{ ...item, text }] };
      } catch {}
    },
  });
  return () => {
    user();
    assistant();
  };
}
