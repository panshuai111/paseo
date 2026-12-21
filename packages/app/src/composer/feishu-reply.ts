import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  dispatchComposerAgentMessage,
  type DispatchComposerAgentMessageInput,
} from "@/composer/actions";

const pluginId = "feishu-direct";

export function useFeishuReplyAvailability(input: {
  client: DaemonClient | null | undefined;
  serverId: string;
  agentId: string;
  enabled: boolean;
  connected: boolean;
}) {
  const { client, serverId, agentId, enabled, connected } = input;
  const key = JSON.stringify([serverId, agentId]);
  const [supportedFor, setSupportedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || !client || !connected) return;
    let cancelled = false;
    void client.invokePluginRpc(pluginId, "conversation.reply_scope", { agentId }).then(
      (reply) => {
        if (!cancelled && hasTrueField(reply, "supported")) setSupportedFor(key);
        return undefined;
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [agentId, client, connected, enabled, key]);

  return enabled && supportedFor === key;
}

type ScopedSubmission = Omit<DispatchComposerAgentMessageInput, "client" | "messageId"> & {
  client: DaemonClient;
  serverId: string;
  replyInFeishu: boolean;
  submissionError: string;
};

export function useSendScopedFeishuMessage() {
  const pending = useRef<{ key: string; messageId: string } | null>(null);

  return useCallback(async (input: ScopedSubmission) => {
    const { client, serverId, replyInFeishu, submissionError, ...message } = input;
    const key = JSON.stringify([
      serverId,
      message.agentId,
      message.text,
      message.attachments,
      replyInFeishu,
    ]);
    let submission = pending.current;
    if (submission?.key !== key) {
      submission = { key, messageId: `paseo-scope:${crypto.randomUUID()}` };
      pending.current = submission;
    }

    await dispatchComposerAgentMessage({
      ...message,
      messageId: submission.messageId,
      client: {
        uploadFile: (file) => client.uploadFile(file),
        getLastServerInfoMessage: () => client.getLastServerInfoMessage(),
        sendAgentMessage: async (agentId, text, options) => {
          const reply = await client.invokePluginRpc(pluginId, "conversation.submit_scoped", {
            agentId,
            text,
            messageId: options.messageId,
            images: options.images ?? [],
            attachments: options.attachments,
            replyInFeishu,
          });
          if (!hasTrueField(reply, "accepted")) throw new Error(submissionError);
        },
      },
    });

    if (pending.current === submission) pending.current = null;
  }, []);
}

function hasTrueField(response: unknown, field: string): boolean {
  return Boolean(
    response &&
    typeof response === "object" &&
    field in response &&
    (response as Record<string, unknown>)[field] === true,
  );
}
