import { z } from "zod";
export const taskServerName = "feishu";
export const taskToolName = "feishu_tasks";
export const taskInput = z
  .object({
    agentId: z.string().uuid(),
    command: z.discriminatedUnion("action", [
      z.object({ action: z.literal("list") }).strict(),
      z
        .object({
          action: z.literal("dispatch"),
          cwd: z.string().min(1).max(4096),
          title: z.string().trim().min(1).max(120),
          prompt: z.string().trim().min(1).max(32_000),
        })
        .strict(),
      z
        .object({
          action: z.literal("followup"),
          taskId: z.string().uuid(),
          prompt: z.string().trim().min(1).max(32_000),
        })
        .strict(),
      z.object({ action: z.literal("status"), taskId: z.string().uuid() }).strict(),
      z.object({ action: z.literal("stop"), taskId: z.string().uuid() }).strict(),
    ]),
  })
  .strict();
