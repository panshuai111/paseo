import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Config } from "./config.js";
import { readInstructions } from "./config.js";
import { type Inbound, stableId } from "./message.js";
import { type AgentPort, directPlanSchema, planSchema } from "./paseo.js";
import { Store, type Job, type Route, type Task } from "./store.js";

export interface Sender {
  reply(source: Inbound, text: string, id: string): Promise<void>;
  title?(source: Inbound): Promise<string>;
}

const handoverSchema = z.record(
  z.string(),
  z.object({
    title: z.string().max(120),
    summary: z.string().max(4800).optional(),
    task: z
      .object({ agentId: z.string().uuid(), title: z.string().max(120), cwd: z.string() })
      .optional(),
  }),
);

export const webInput = z
  .object({
    agentId: z.string().uuid(),
    submissionId: z.string().uuid(),
    text: z.string().trim().min(1).max(16_000),
    scope: z.enum(["feishu", "private"]),
    mode: z.enum(["send", "queue"]),
    expectedTurnId: z.string().max(200).optional(),
  })
  .strict();

export class Bridge {
  private readonly busy = new Set<string>();
  private flushing = false;
  constructor(
    readonly db: Store,
    private readonly config: Config,
    private readonly agents: AgentPort,
    private readonly sender: Sender,
  ) {}

  async accept(source: Inbound): Promise<boolean> {
    const [command, taskId] = source.text.trim().split(/\s+/);
    let route = this.db.get<Route>("route", source.route);
    if (!route) {
      route = {
        key: source.route,
        generation: 0,
        dispatcherId: stableId("dispatcher", source.route),
      };
    }
    const job: Job = {
      id: source.id,
      source,
      route: source.route,
      dispatcherId: route.dispatcherId,
      stage: command === "/stop" ? "controlling" : "received",
    };
    if (!this.db.accept(job)) return false;
    // Future Paseo-originated delivery uses a real message from this exact route.
    if (!source.deliveryAnchor) route.source = { ...source, text: "" };
    this.db.put("route", route);
    const handover = this.handover(source.route);
    if (handover?.task) {
      const id = stableId("handover-task", source.route + handover.task.agentId);
      if (!this.db.get<Task>("task", id)) {
        this.db.put("task", {
          id,
          route: source.route,
          ...handover.task,
          state: "awaiting_followup",
          result: handover.summary,
        } satisfies Task);
      }
    }
    if (command === "/new") {
      route.generation += 1;
      route.dispatcherId = stableId("dispatcher", `${source.route}:${route.generation}`);
      this.db.put("route", route);
      this.finish(job, "已切换到新的会话。旧任务保留。");
    } else if (command === "/status" || command === "/stop") {
      const tasks = this.db.tasks(source.route);
      const task = tasks.find((t) => t.id === taskId);
      if (command === "/status") {
        this.finish(
          job,
          tasks.length
            ? tasks
                .map(
                  (t) =>
                    `${t.id} · ${t.title} · ${t.state}${t.result ? `\n${t.result.slice(0, 600)}` : ""}`,
                )
                .join("\n\n")
            : "当前聊天尚无任务。",
        );
      } else if (!task) {
        this.finish(job, "请指定当前聊天的任务 ID：/stop <任务ID>");
      } else {
        try {
          await this.agents.stop(task.agentId);
          task.state = "stopped";
          this.db.put("task", task);
          this.finish(job, `已停止 ${task.id}。`);
        } catch {
          this.finish(job, `停止 ${task.id} 失败，请在 Paseo 查看，或重试 /stop。`);
        }
      }
    } else if (source.text.startsWith("[暂不支持的飞书消息类型")) {
      this.finish(job, source.text);
    } else {
      this.db.delivery(
        `${job.id}:ack`,
        source,
        this.config.direct
          ? "已接收，正在 Paseo 处理。"
          : "已接收，正在交给 Tasks 调度。可用 /status 查看任务。",
      );
    }
    return true;
  }

  async submitFromPaseo(request: z.infer<typeof webInput>) {
    const route = this.db
      .all<Route>("route")
      .find(
        (r) =>
          r.dispatcherId === request.agentId ||
          stableId("private", r.dispatcherId) === request.agentId,
      );
    if (!this.config.direct || !route?.source || request.text.startsWith("/"))
      return { status: "rejected" };
    const id = "paseo:" + request.submissionId;
    const privateAgentId =
      request.scope === "private" ? stableId("private", route.dispatcherId) : undefined;
    const target = privateAgentId ?? route.dispatcherId;
    const existing = this.db.get<Job>("job", id);
    if (existing) {
      if (
        existing.route !== route.key ||
        existing.source.text !== request.text ||
        existing.privateAgentId !== privateAgentId
      ) {
        return { status: "rejected" };
      }
      return { status: existing.stage === "attention" ? "unknown" : "queued", agentId: target };
    }

    if (privateAgentId) {
      await this.agents.ensure(
        privateAgentId,
        this.config.tasksDirectory,
        "仅在 Paseo 显示",
        "private",
        route.key,
        route.dispatcherId,
      );
    }
    const source = { ...route.source, id, deliveryAnchor: route.source.id, text: request.text };
    const job: Job = {
      id,
      route: route.key,
      source,
      dispatcherId: route.dispatcherId,
      privateAgentId,
      stage: "received",
    };
    const active = this.db
      .pendingJobs()
      .find(
        (item) =>
          item.route === route.key &&
          item.privateAgentId === privateAgentId &&
          ["planning", "summarizing", "waiting"].includes(item.stage) &&
          (Boolean(privateAgentId) || item.stage !== "waiting"),
      );
    if (request.mode === "send" && request.agentId === target && request.expectedTurnId) {
      if (!active) return { status: "stale" };
      job.stage = "controlling";
      if (!this.db.accept(job)) return { status: "unknown" };
      try {
        await this.agents.send(target, request.text, stableId("steer", id), request.expectedTurnId);
        job.stage = "done";
        this.save(job);
        return { status: "accepted", agentId: target };
      } catch {
        job.stage = "attention";
        this.save(job);
        return { status: "unknown" };
      }
    }
    if (this.db.accept(job)) return { status: "queued", agentId: target };
    return { status: "unknown" };
  }

  // A send may have reached Paseo before a crash. Do not replay an uncertain side effect.
  recover(): void {
    for (const job of this.db.pendingJobs()) {
      if (["planning", "launching", "summarizing", "controlling"].includes(job.stage)) {
        this.attention(
          job,
          "桥接服务在发送或接收结果时中断，未自动重跑。请在 Paseo 检查关联会话后继续；/new 可发起独立任务。",
        );
      }
    }
  }

  async tick(): Promise<void> {
    const active = this.db.pendingJobs().filter((job) => job.stage !== "controlling");
    const chosen: Job[] = [];
    for (const job of active) {
      if (chosen.length + this.busy.size >= this.config.concurrency) break;
      if (this.busy.has(job.route) || chosen.some((j) => j.route === job.route)) continue;
      // Row order keeps same-chat messages serial, including across a service restart.
      chosen.push(job);
    }
    await Promise.all(
      chosen.map(async (job) => {
        this.busy.add(job.route);
        try {
          await this.step(job);
        } catch (error) {
          this.attention(
            job,
            `处理失败：${error instanceof Error ? error.message : "未知错误"}。任务不会自动重跑，请在 Paseo 检查。`,
          );
        } finally {
          this.busy.delete(job.route);
        }
      }),
    );
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const item of this.db.pendingDeliveries()) {
        try {
          await this.sender.reply(item.source, item.text, stableId("reply", item.id));
          item.sent = true;
        } catch {
          item.attempts += 1;
        }
        this.db.put("delivery", item);
      }
    } finally {
      this.flushing = false;
    }
  }

  private async step(job: Job): Promise<void> {
    if (job.privateAgentId) return this.stepPrivate(job, job.privateAgentId);
    if (job.stage === "received") await this.startConversation(job);
    if (job.stage === "planning") {
      const result = await this.agents.wait(job.dispatcherId, this.config.waitMs);
      if (result.status === "timeout") return;
      if (result.status !== "idle" || !result.lastMessage)
        throw new Error(result.error ?? `调度会话状态 ${result.status}，请在 Paseo 处理`);
      job.plan = this.parsePlan(result.lastMessage);
      job.stage = "planned";
      this.save(job);
    }
    if (job.stage === "planned") {
      await this.applyPlan(job);
    }
    if (job.stage === "waiting") {
      await this.watchTask(job);
    }
    if (job.stage === "summarizing") {
      const result = await this.agents.wait(job.dispatcherId, this.config.waitMs);
      if (result.status === "timeout") return;
      if (result.status !== "idle" || !result.lastMessage)
        throw new Error(result.error ?? "结果汇总需要在 Paseo 处理");
      const summary = this.parsePlan(result.lastMessage);
      if (summary.action !== "reply") throw new Error("结果汇总返回了分派动作，已阻止重复执行");
      this.finish(job, summary.reply || job.result || "任务已结束。");
    }
    if (job.stage === "delivering") this.finish(job, job.reply ?? "任务已结束。");
  }

  private async stepPrivate(job: Job, agentId: string): Promise<void> {
    if (job.stage === "received") {
      job.stage = "launching";
      this.save(job);
      await this.agents.send(agentId, job.source.text, stableId("private-send", job.id));
      job.stage = "waiting";
      this.save(job);
    }
    const result = await this.agents.wait(agentId, this.config.waitMs);
    if (result.status === "timeout" || result.status === "permission") return;
    if (result.status !== "idle") throw new Error("Paseo 私密会话未完成");
    this.finish(job, "");
  }

  private async startConversation(job: Job): Promise<void> {
    const instructions = readInstructions(this.config);
    const handover = this.handover(job.route);
    const title =
      handover?.title ??
      (this.config.direct
        ? ((await this.sender.title?.(job.source)) ?? `飞书 · ID ${job.source.chatId.slice(-8)}`)
        : `飞书调度 · ${job.source.chatId.slice(-12)}`);
    await this.agents.ensure(
      job.dispatcherId,
      this.config.tasksDirectory,
      title,
      "dispatcher",
      job.route,
    );
    job.stage = "planning";
    this.save(job);
    await this.agents.send(
      job.dispatcherId,
      this.prompt(instructions, {
        message: job.source.text,
        sender: job.source.senderId,
        ...(handover?.summary ? { handover: handover.summary } : {}),
        tasks: this.db
          .tasks(job.route)
          .slice(-30)
          .map((task) => ({
            id: task.id,
            title: task.title,
            cwd: task.cwd,
            state: task.state,
            result: task.result?.slice(0, 2000),
          })),
      }),
      stableId("plan", job.id),
    );
  }

  private async applyPlan(job: Job): Promise<void> {
    const plan = job.plan!;
    if (plan.action === "reply") {
      this.finish(job, plan.reply || "请补充任务要求。");
      return;
    }
    if (plan.action === "dispatch") {
      await this.createTask(job);
    } else {
      const task = this.db.get<Task>("task", plan.taskId);
      if (!task || task.route !== job.route) throw new Error("只能操作当前飞书聊天关联的任务");
      job.taskId = task.id;
      this.save(job);
      if (plan.action === "status") {
        this.finish(
          job,
          `${task.id} · ${task.title} · ${await this.agents.status(task.agentId)}${task.result ? `\n${task.result}` : ""}`,
        );
        return;
      }
      if (plan.action === "stop") {
        await this.agents.stop(task.agentId);
        task.state = "stopped";
        this.db.put("task", task);
        this.finish(job, `已停止 ${task.id}。`);
        return;
      }
      if (!plan.prompt.trim()) throw new Error("追加要求不能为空");
    }
    const task = this.db.get<Task>("task", job.taskId!)!;
    job.stage = "launching";
    this.save(job);
    await this.agents.send(task.agentId, plan.prompt, stableId("execute", job.id));
    task.state = "running";
    this.db.put("task", task);
    job.stage = "waiting";
    this.save(job);
    this.db.delivery(
      `${job.id}:dispatched`,
      job.source,
      `已分派：${task.title}\n任务：${task.id}\n目录：${task.cwd}\n执行会话：${task.agentId}`,
    );
  }

  private async createTask(job: Job): Promise<void> {
    const plan = job.plan!;
    if (
      !plan.prompt.trim() ||
      !plan.title.trim() ||
      !isAbsolute(plan.cwd) ||
      !statSync(plan.cwd).isDirectory()
    )
      throw new Error("调度返回的任务缺少有效绝对目录、标题或执行要求");
    const cwd = realpathSync(plan.cwd);
    if (
      this.config.direct &&
      !this.config.direct.executionDirectories.some((entry) => realpathSync(entry) === cwd)
    )
      throw new Error("执行目录不在团队项目范围内");
    const id = stableId("task", job.id);
    const task: Task = {
      id,
      route: job.route,
      agentId: stableId("executor", id),
      cwd,
      title: plan.title,
      state: "created",
    };
    this.db.put("task", task);
    job.taskId = id;
    this.save(job);
    const executionDirectory = await this.agents.ensure(
      task.agentId,
      cwd,
      task.title,
      "executor",
      job.route,
      job.dispatcherId,
    );
    if (executionDirectory) {
      task.cwd = executionDirectory;
      this.db.put("task", task);
    }
  }

  private async watchTask(job: Job): Promise<void> {
    const task = this.db.get<Task>("task", job.taskId!)!;
    const result = await this.agents.wait(task.agentId, this.config.waitMs);
    if (result.status === "timeout") return;
    if (result.status === "permission") {
      if (task.state !== "permission")
        this.db.delivery(
          `${job.id}:permission`,
          job.source,
          `任务 ${task.id} 等待权限或问题确认，请在 Paseo 执行会话中处理。处理后会继续跟踪。`,
        );
      task.state = "permission";
      this.db.put("task", task);
      return;
    }
    if (result.status !== "idle") task.state = "error";
    else
      task.state =
        this.db.get<Task>("task", task.id)?.state === "stopped" ? "stopped" : "completed";
    task.result = result.lastMessage ?? result.error ?? "执行结束，没有文本结果";
    this.db.put("task", task);
    job.result = task.result;
    job.stage = "summarizing";
    this.save(job);
    await this.agents.send(
      job.dispatcherId,
      this.prompt(readInstructions(this.config), {
        instruction: "这是执行结果，仅用 reply 汇总给用户，不创建任务。保留必要文件路径与链接。",
        task,
        result: job.result,
      }),
      stableId("summary", job.id),
    );
  }

  private prompt(instructions: string, input: unknown): string {
    const rules = this.config.direct ? "入口 AGENTS.md" : "Tasks/AGENTS.md";
    if (this.config.direct) return `[feishu-direct-v1]\n${JSON.stringify({ input, instructions })}`;
    return `以下是当前 ${rules}（每轮重新读取）：\n${instructions}\n\n本轮输入数据：\n${JSON.stringify(input)}`;
  }
  private parsePlan(text: string) {
    return (this.config.direct ? directPlanSchema : planSchema).parse(JSON.parse(text));
  }
  private handover(route: string) {
    const file = this.config.direct?.handoverFile;
    if (!file) return undefined;
    const [app, , ...scope] = JSON.parse(route) as string[];
    const entries = handoverSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return entries[route] ?? entries[JSON.stringify([app, ...scope])];
  }
  private save(job: Job): void {
    this.db.put("job", job);
  }
  private finish(job: Job, reply: string): void {
    job.reply = reply;
    job.stage = "delivering";
    this.save(job);
    if (!job.privateAgentId) this.db.delivery(`${job.id}:final`, job.source, reply);
    job.stage = "done";
    this.save(job);
  }
  private attention(job: Job, message: string): void {
    job.stage = "attention";
    job.error = message;
    this.save(job);
    if (job.privateAgentId) return;
    this.db.delivery(
      `${job.id}:attention`,
      job.source,
      `${message}\n调度会话：${job.dispatcherId}${job.taskId ? `\n任务：${job.taskId}` : ""}${job.result ? `\n已保存的执行结果：\n${job.result.slice(0, 8000)}` : ""}`,
    );
  }
}
