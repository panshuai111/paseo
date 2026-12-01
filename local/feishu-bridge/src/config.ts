import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

const absolutePath = z.string().refine(isAbsolute, "必须使用绝对路径");
export const configSchema = z
  .object({
    tasksDirectory: absolutePath,
    stateFile: absolutePath,
    paseoUrl: z.url(),
    provider: z.string().regex(/^[^/]+\/.+/),
    dispatcherOptions: z
      .record(z.string(), z.unknown())
      .default({ sandbox_mode: "read-only", approval_policy: "never", web_search: "disabled" }),
    executorOptions: z.record(z.string(), z.unknown()).default({}),
    allowedUsers: z.array(z.string()).default([]),
    allowedChats: z.array(z.string()).default([]),
    allowDirectMessages: z.boolean().default(false),
    allowMentionedGroups: z.boolean().default(false),
    direct: z
      .object({
        projectName: z.string().min(1),
        executionDirectories: z.array(absolutePath).min(1),
        executionBaseRef: z.string().min(1).optional(),
        executionModeId: z.string().min(1).optional(),
        handoverFile: absolutePath.optional(),
      })
      .strict()
      .optional(),
    concurrency: z.number().int().min(1).max(16).default(2),
    waitMs: z.number().int().min(1000).default(20_000),
    feishuDomain: z.enum(["feishu", "lark"]).default("feishu"),
  })
  .strict()
  .refine(
    (v) =>
      v.allowedUsers.length + v.allowedChats.length > 0 ||
      v.allowDirectMessages ||
      v.allowMentionedGroups,
    "至少配置一种飞书消息接入方式",
  );
export type Config = z.infer<typeof configSchema>;

export function loadConfig(file: string): Config {
  const config = configSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  readInstructions(config);
  return config;
}

export function readInstructions(config: Pick<Config, "tasksDirectory">): string {
  const text = readFileSync(resolve(config.tasksDirectory, "AGENTS.md"), "utf8");
  if (!text.trim() || text.length > 64_000) throw new Error("入口 AGENTS.md 必须非空且小于 64 KB");
  if (/\{\{[A-Z_]+\}\}/.test(text)) throw new Error("入口 AGENTS.md 中还有未填写的模板变量");
  return text;
}
