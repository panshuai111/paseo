import { homedir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const response = z.object({
  status: z.enum(["accepted", "queued", "stale", "rejected", "unknown", "unavailable"]),
  agentId: z.string().uuid().optional(),
});
const submission = defineRpc({
  name: "conversation.submit",
  input: z.object({
    agentId: z.string().uuid(),
    submissionId: z.string().uuid(),
    text: z.string().trim().min(1).max(16_000),
    scope: z.enum(["private", "feishu"]),
    mode: z.enum(["send", "queue"]),
    expectedTurnId: z.string().max(200).optional(),
  }),
  output: response,
});

const socketPath = join(homedir(), ".local/state/paseo-feishu-direct/control.sock");

function submit(request: object): Promise<z.infer<typeof response>> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.setTimeout(24_000, () => socket.destroy());
    socket.on("error", () => resolve({ status: "unavailable" }));
    socket.on("data", (chunk: string) => {
      raw += chunk;
    });
    socket.on("end", () => {
      try {
        resolve(response.parse(JSON.parse(raw)));
      } catch {
        resolve({ status: "unknown" });
      }
    });
    socket.on("close", () => resolve({ status: "unknown" }));
  });
}

export default function register(server: PluginServerContext) {
  server.handle(submission, async (request, { paseo }) => {
    const agent = (await paseo.agents.ref(request.agentId).refresh())?.agent;
    const role = agent?.labels["feishu-bridge.role"];
    if (!agent || agent.archivedAt || (role !== "conversation" && role !== "private")) {
      return { status: "rejected" as const };
    }
    return submit(request);
  });
  return () => {};
}
