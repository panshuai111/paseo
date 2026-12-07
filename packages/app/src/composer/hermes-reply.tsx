import AsyncStorage from "@react-native-async-storage/async-storage";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";

type Scope = "feishu" | "private";
export type HermesReplyMode = "send" | "queue";

export function useHermesReplyScope(
  serverId: string,
  agentId: string,
  enabled: boolean,
  initialScope: Scope = "feishu",
  preferenceKey = "hermes-reply-scope",
) {
  const key = `${preferenceKey}:${serverId}:${agentId}`;
  const [selection, setSelection] = useState<{ key: string; scope: Scope } | null>(null);
  const [saving, setSaving] = useState(false);
  const { t } = useTranslation();

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void AsyncStorage.getItem(key).then(
      (saved) => {
        if (!cancelled)
          setSelection({
            key,
            scope: saved === "private" || saved === "feishu" ? saved : initialScope,
          });
        return undefined;
      },
      () => {
        // A failed read must not silently turn a restored private draft into a public one.
        if (!cancelled) setSelection({ key, scope: "private" });
        return undefined;
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, initialScope, key]);

  const changeScope = useCallback(
    async (privateOnly: boolean) => {
      const scope = privateOnly ? "private" : "feishu";
      setSaving(true);
      try {
        await AsyncStorage.setItem(key, scope);
        setSelection({ key, scope });
      } catch {
        throw new Error(t("composer.hermes.scopeSaveFailed"));
      } finally {
        setSaving(false);
      }
    },
    [key, t],
  );
  const scope = selection?.key === key && !saving ? selection.scope : null;
  return { scope, changeScope };
}

export function HermesReplyScope({
  scope,
  disabled,
  onChange,
  feishu = false,
}: {
  scope: Scope | null;
  feishu?: boolean;
  disabled: boolean;
  onChange: (privateOnly: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = t(feishu ? "composer.feishu.replyInFeishu" : "composer.hermes.privateOnly");
  const change = useCallback(
    (checked: boolean) => onChange(feishu ? !checked : checked),
    [feishu, onChange],
  );
  return (
    <View style={styles.scope}>
      <Text style={styles.label}>{label}</Text>
      <Switch
        value={scope === (feishu ? "feishu" : "private")}
        disabled={disabled || scope === null}
        onValueChange={change}
        accessibilityLabel={label}
        testID={feishu ? "feishu-reply-scope" : "hermes-reply-scope"}
      />
    </View>
  );
}

export function useHermesReplySubmission(pluginId = "hermes-feishu-sync") {
  const previous = useRef<{ key: string; id: string; expectedTurnId?: string } | null>(null);
  const { t } = useTranslation();
  return useCallback(
    async ({
      client,
      serverId,
      agentId,
      mode,
      scope,
      text,
      hasAttachments,
      expectedTurnId,
    }: {
      client: DaemonClient | null | undefined;
      serverId: string;
      agentId: string;
      mode: HermesReplyMode;
      scope: Scope | null;
      text: string;
      hasAttachments: boolean;
      expectedTurnId: string | undefined;
    }) => {
      if (!client || !scope) throw new Error(t("composer.hermes.unavailable"));
      if (hasAttachments || text.length > 16_000 || text.startsWith("/") || !text) {
        throw new Error(t("composer.hermes.textOnly"));
      }

      const key = JSON.stringify([serverId, agentId, scope, mode, text]);
      let submission = previous.current;
      if (!submission || submission.key !== key) {
        submission = { key, id: crypto.randomUUID(), expectedTurnId };
        previous.current = submission;
      }
      let reply: unknown;
      try {
        reply = await client.invokePluginRpc(pluginId, "conversation.submit", {
          agentId,
          submissionId: submission.id,
          scope,
          mode,
          text,
          expectedTurnId: submission.expectedTurnId,
        });
      } catch {
        throw new Error(t("composer.hermes.unknown"));
      }
      const status = typeof reply === "object" && reply && "status" in reply ? reply.status : null;
      if (status && status !== "unknown" && previous.current === submission)
        previous.current = null;
      const destinationAgentId =
        typeof reply === "object" &&
        reply &&
        "agentId" in reply &&
        typeof reply.agentId === "string"
          ? reply.agentId
          : undefined;
      return { status: parseReceiptStatus(status, t), destinationAgentId };
    },
    [pluginId, t],
  );
}

function parseReceiptStatus(status: unknown, t: TFunction) {
  switch (status) {
    case "accepted":
    case "queued":
      return status;
    case "queueRequired":
      throw new Error(t("composer.hermes.queueRequired"));
    case "stale":
      throw new Error(t("composer.hermes.stale"));
    case "privateUnavailable":
      throw new Error(t("composer.hermes.privateUnavailable"));
    case "unavailable":
      throw new Error(t("composer.hermes.unavailable"));
    case "rejected":
      throw new Error(t("composer.hermes.rejected"));
    default:
      throw new Error(t("composer.hermes.unknown"));
  }
}

const styles = StyleSheet.create((theme) => ({
  scope: {
    alignSelf: "flex-end",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
