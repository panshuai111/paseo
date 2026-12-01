// Real Paseo/provider check with an in-process Feishu sink. Sends no external messages.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { configSchema } from "./config.js";
import { connectPaseo } from "./paseo.js";
import { Bridge } from "./bridge.js";
import { Store, type Job } from "./store.js";

const home = mkdtempSync(join(tmpdir(), "paseo-feishu-smoke-"));
const tasks = join(home, "Tasks");
const executor = join(home, "executor");
mkdirSync(tasks);
mkdirSync(executor);
writeFileSync(
  join(tasks, "AGENTS.md"),
  `你是调度员，只派发和汇总。收到任务后 dispatch 到 ${executor}，prompt 要求执行助手不使用任何工具，只回复 BRIDGE_EXECUTOR_READY。收到执行结果后 reply 原样返回 BRIDGE_EXECUTOR_READY。`,
);
const config = configSchema.parse({
  tasksDirectory: tasks,
  stateFile: join(home, "state.sqlite"),
  paseoUrl: process.env.PASEO_URL ?? "ws://127.0.0.1:6767/ws",
  provider: process.env.PASEO_MODEL ?? "codex/gpt-6.1-sol",
  executorOptions: { sandbox_mode: "read-only", approval_policy: "never" },
  allowedUsers: ["smoke"],
  waitMs: 20_000,
});
const paseo = connectPaseo(config, process.env.PASEO_PASSWORD);
const db = new Store(config.stateFile);
const replies: string[] = [];
const bridge = new Bridge(db, config, paseo.port, {
  async reply(_source, text) {
    replies.push(text);
  },
});
const id = `smoke-${randomUUID()}`;
let passed = false;
try {
  await paseo.connect();
  await bridge.accept({
    id,
    route: `smoke:${id}`,
    chatId: "smoke",
    senderId: "smoke",
    text: "请创建执行任务并验证调度链路。",
  });
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    await bridge.tick();
    await bridge.flush();
    const job = db.get<Job>("job", id)!;
    console.info(
      JSON.stringify({ stage: job.stage, dispatcherId: job.dispatcherId, taskId: job.taskId }),
    );
    if (job.stage === "attention") throw new Error(job.error);
    if (job.stage === "done") {
      if (!job.taskId || !replies.at(-1)?.includes("BRIDGE_EXECUTOR_READY"))
        throw new Error("调度链路未完成预期执行与汇总");
      console.info(
        JSON.stringify({ result: "pass", task: db.tasks(job.route)[0], reply: replies.at(-1) }),
      );
      passed = true;
      break;
    }
  }
  if (db.get<Job>("job", id)!.stage !== "done")
    throw new Error("smoke timeout; agents are retained for inspection");
} finally {
  if (passed) {
    const job = db.get<Job>("job", id)!;
    const agentIds = [job.dispatcherId, ...db.tasks(job.route).map((task) => task.agentId)];
    for (const agentId of agentIds) {
      const agent = paseo.api.agents.ref(agentId);
      await agent.refresh();
      if (agent.cwd?.startsWith(home) && agent.workspaceId)
        await paseo.api.workspaces.ref(agent.workspaceId).archive();
    }
  } else console.error(`Inspection directory retained: ${home}`);
  await paseo.close();
  db.close();
  if (passed) rmSync(home, { recursive: true, force: true });
}
