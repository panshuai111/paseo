import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const pluginAgentInput = z.object({ agentId: z.uuid() });
const capability = defineRpc({
  name: "conversation.reply_scope",
  input: pluginAgentInput,
  output: z.object({ supported: z.boolean() }),
});
const submission = defineRpc({
  name: "conversation.submit_scoped",
  input: pluginAgentInput.extend({
    messageId: z.templateLiteral(["paseo-scope:", z.uuid()]),
    text: z.string(),
    images: z.array(z.object({ data: z.string(), mimeType: z.string() })),
    attachments: z.array(z.json()).optional(),
    replyInFeishu: z.boolean(),
  }),
  output: z.object({ accepted: z.boolean() }),
});
const socketPath = join(homedir(), ".local/state/paseo-feishu-direct/control.sock");

function callBridge(request: object, timeoutMs = 1800): Promise<unknown> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let reply = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.setTimeout(timeoutMs, () => socket.destroy());
    socket.on("data", (chunk: string) => {
      reply += chunk;
    });
    socket.once("error", () => resolve(null));
    socket.once("close", () => {
      try {
        resolve(JSON.parse(reply));
      } catch {
        resolve(null);
      }
    });
  });
}

export default function register(server: PluginServerContext) {
  server.handle(capability, async ({ agentId }, { paseo }) => {
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!agent || agent.archivedAt || agent.labels["feishu-bridge.role"] !== "feishu-linked")
      return { supported: false };
    const response = await callBridge({ kind: "reply-scope-capability" });
    return { supported: z.object({ supported: z.literal(true) }).safeParse(response).success };
  });
  server.handle(submission, async (input, { paseo }) => {
    const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
    if (!agent || agent.archivedAt || agent.labels["feishu-bridge.role"] !== "feishu-linked")
      return { accepted: false };
    const response = await callBridge({ kind: "paseo-submit", input }, 10_000);
    return { accepted: z.object({ accepted: z.literal(true) }).safeParse(response).success };
  });
  return server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    if (!turnId || agent.background) return;
    const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
    if (!current || current.archivedAt || current.labels["feishu-bridge.role"] !== "feishu-linked")
      return;
    const request = {
      kind: "completed-turn",
      input: { agentId: agent.id, turnId, outcome: outcome.kind },
    };
    for (let attempt = 0; attempt < 6; attempt++) {
      if (z.object({ recorded: z.literal(true) }).safeParse(await callBridge(request)).success)
        return;
      await new Promise<void>((resolve) => setTimeout(resolve, (attempt + 1) * 500));
    }
    console.warn("Could not record a completed Feishu-linked Paseo turn.");
  });
}
