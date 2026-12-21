import type { PluginClientContext } from "@getpaseo/plugin/client";

const legacyNotice = "来自 Hermes 飞书会话，继续对话请在飞书发送。";

export default function register(client: PluginClientContext) {
  return client.addTimelineTransformer({
    id: "hide-legacy-read-only-notice",
    query: { itemType: "notification" },
    transform({ item }) {
      if (item.level === "info" && item.message === legacyNotice) return { items: [] };
    },
  });
}
