import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { readInstructions } from "./config.js";
import { stableId } from "./message.js";
import { needsAttachmentLookup } from "./attachments.js";
import { ForegroundTurnActive, planSchema } from "./paseo.js";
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
export const completedTurnInput = z
  .object({
    agentId: z.string().uuid(),
    turnId: z.string().min(1).max(200),
    outcome: z.enum(["completed", "failed", "canceled"]),
  })
  .strict();
export const paseoSubmissionInput = z
  .object({
    agentId: z.uuid(),
    messageId: z.templateLiteral(["paseo-scope:", z.uuid()]),
    text: z.string(),
    images: z.array(z.object({ data: z.string(), mimeType: z.string() })),
    attachments: z.array(z.json()).optional(),
    replyInFeishu: z.boolean(),
  })
  .strict();
export function nativeConversationId(route, generation) {
  return stableId("conversation", `${route}:${generation}`);
}
function deliverySource(source) {
  const { attachmentRefs: _attachmentRefs, ...routing } = source;
  return { ...routing, text: "" };
}
export class Bridge {
  db;
  config;
  agents;
  sender;
  busy = new Set();
  busyTasks = new Set();
  attachmentInputs = new Map();
  stoppingTasks = new Set();
  flushing = false;
  constructor(db, config, agents, sender) {
    this.db = db;
    this.config = config;
    this.agents = agents;
    this.sender = sender;
  }
  async accept(source) {
    const [command, taskId] = source.text.trim().split(/\s+/);
    let route = this.db.get("route", source.route);
    if (!route) {
      route = {
        key: source.route,
        generation: 0,
        dispatcherId: this.conversationId(source.route, 0),
      };
    }
    const job = {
      id: source.id,
      source,
      route: source.route,
      dispatcherId: route.dispatcherId,
      stage: command === "/stop" ? "controlling" : "received",
    };
    if (!this.db.accept(job)) return false;
    // Future Paseo-originated delivery uses a real message from this exact route.
    if (!source.deliveryAnchor) route.source = deliverySource(source);
    this.db.put("route", route);
    const handover = this.handover(source.route);
    if (handover?.task) {
      const id = stableId("handover-task", source.route + handover.task.agentId);
      if (!this.db.get("task", id)) {
        this.db.put("task", {
          id,
          route: source.route,
          ...handover.task,
          state: "awaiting_followup",
          result: handover.summary,
        });
      }
    }
    if (command === "/new") {
      route.generation += 1;
      route.dispatcherId = this.conversationId(source.route, route.generation);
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
          await this.stopTask(task);
          this.finish(job, `已停止 ${task.id}。`);
        } catch {
          this.finish(job, `停止 ${task.id} 失败，请在 Paseo 查看，或重试 /stop。`);
        }
      }
    } else if (source.text.startsWith("[暂不支持的飞书消息类型")) {
      this.finish(job, source.text);
    } else if (!this.config.direct) {
      this.db.delivery(
        `${job.id}:ack`,
        source,
        "已接收，正在交给 Tasks 调度。可用 /status 查看任务。",
      );
    } else if (this.sender.typing && source.id.startsWith("om_") && !source.deliveryAnchor) {
      this.db.put("typing", { id: job.id });
    }
    return true;
  }
  conversationId(route, generation) {
    if (this.config.direct) return nativeConversationId(route, generation);
    return stableId("dispatcher", generation === 0 ? route : `${route}:${generation}`);
  }
  submitFromPaseo(input) {
    const route = this.boundRoute(input.agentId);
    if (
      !this.config.direct ||
      !route?.source ||
      (!input.text.trim() && !input.images.length && !input.attachments?.length)
    ) {
      return { accepted: false };
    }
    const id = stableId("paseo-submission", input.messageId);
    const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const existing = this.db.get("job", id);
    if (existing) {
      return { accepted: existing.submissionFingerprint === fingerprint };
    }
    return {
      accepted: this.db.accept({
        id,
        route: route.key,
        dispatcherId: input.agentId,
        stage: "received",
        source: {
          ...deliverySource(route.source),
          id,
          text: input.text,
          conversationOnly: true,
          replyInFeishu: input.replyInFeishu,
        },
        submissionFingerprint: fingerprint,
        paseoInput: {
          messageId: input.messageId,
          images: input.images,
          attachments: input.attachments,
        },
      }),
    };
  }
  recordCompletedTurn(input) {
    if (!this.config.direct) return;
    const route = this.boundRoute(input.agentId);
    if (!route && !this.currentBridgeJob(input.agentId)) return;
    const id = stableId("paseo-turn", JSON.stringify([input.agentId, input.turnId]));
    this.db.insert("completed-turn", {
      ...input,
      id,
      source: route?.source,
      done: false,
      attempts: 0,
    });
  }
  async tickCompletedTurns() {
    if (!this.config.direct) return;
    for (const turn of this.db.pendingCompletedTurns(Date.now())) {
      try {
        const result = await this.agents.readTurn(turn.agentId, turn.turnId);
        if (!result) throw new Error("Completed turn is not available");
        const job = this.jobForInputs(result.inputIds);
        if (job?.stage === "planning") continue;
        this.db.transaction(() => {
          if (job?.stage === "awaiting_reply") {
            if (turn.outcome === "completed" && result.text) {
              const source = this.sourceForTurn(job.source, result.lastInputIds);
              this.finish(job, result.text, source);
            } else {
              this.attention(job, "Paseo 回合未生成最终回复，请打开会话查看状态。");
            }
          } else if (!job && turn.source && turn.outcome === "completed" && result.text) {
            this.db.delivery(turn.id, { ...turn.source, conversationOnly: true }, result.text);
          }
          this.db.put("completed-turn", { ...turn, done: true });
        });
      } catch {
        turn.attempts += 1;
        turn.retryAt = Date.now() + 2_000 * Math.min(turn.attempts, 10);
        turn.done = turn.attempts >= 12;
        this.db.put("completed-turn", turn);
        if (turn.done) console.warn(JSON.stringify({ event: "paseo.turn_sync.failed" }));
      }
    }
  }
  boundRoute(agentId) {
    return this.db.all("route").find((route) => route.dispatcherId === agentId);
  }
  currentBridgeJob(agentId) {
    return this.db
      .pendingJobs()
      .find(
        (job) =>
          job.dispatcherId === agentId &&
          (job.stage === "planning" || job.stage === "awaiting_reply"),
      );
  }
  jobForInputs(inputIds) {
    const owner = inputIds
      .map((id) => this.db.get("conversation-input", id))
      .find((record) => record !== undefined);
    return owner && this.db.get("job", owner.jobId);
  }
  sourceForTurn(source, lastInputIds) {
    return this.jobForInputs(lastInputIds) ? source : { ...source, conversationOnly: true };
  }
  async taskContext(agentId) {
    const direct = this.config.direct;
    const route = this.boundRoute(agentId);
    if (!direct || !route?.source) throw new Error("当前会话没有绑定飞书聊天。");
    const turnId = await this.agents.activeTurnId(agentId);
    if (!turnId) throw new Error("当前飞书会话没有可操作的回合。");
    const currentTurn = await this.agents.readTurn(agentId, turnId);
    if (!currentTurn) throw new Error("暂时无法确认当前轮次的回复范围，请稍后重试。");
    const job = this.jobForInputs(currentTurn.inputIds);
    const pending = this.currentBridgeJob(agentId);
    if (!job && pending?.source.replyInFeishu === false)
      throw new Error("暂时无法确认当前轮次的回复范围，请稍后重试。");
    const source = this.sourceForTurn(job?.source ?? route.source, currentTurn.lastInputIds);
    return { route, turnId, job, source, direct };
  }
  async submitTask({ agentId, command }) {
    const { route, turnId, job, source, direct } = await this.taskContext(agentId);
    const tasks = this.db.tasks(route.key);
    const describe = (task) =>
      `${task.id} · ${task.title} · ${task.state}${task.result ? `\n${task.result.slice(0, 1500)}` : ""}`;
    if (command.action === "list") {
      return tasks.slice(-30).map(describe).join("\n\n") || "当前聊天没有关联任务。";
    }
    const id = stableId("task-run", JSON.stringify([agentId, turnId, command]));
    let task;
    if (command.action === "dispatch") {
      if (job?.taskResult) throw new Error("请先汇报这次任务的结果。");
      const cwd = resolveExecutionDirectory(command.cwd, direct.executionDirectories);
      const taskId = stableId("task", id);
      task = this.db.get("task", taskId) ?? {
        id: taskId,
        route: route.key,
        agentId: stableId("executor", taskId),
        cwd,
        title: command.title,
        state: "queued",
      };
    } else {
      const associated = tasks.find((candidate) => candidate.id === command.taskId);
      if (!associated) throw new Error("只能操作当前飞书聊天关联的任务。");
      task = associated;
      if (command.action === "status") return describe(task);
      if (job?.taskResult) throw new Error("请先汇报这次任务的结果。");
      if (command.action === "stop") {
        await this.stopTask(task);
        return `任务 ${task.id} 已停止。`;
      }
    }
    if (!this.db.get("task-run", id)) {
      const prompt = command.prompt;
      this.db.transaction(() => {
        this.db.put("task", task);
        this.db.put("task-run", {
          id,
          taskId: task.id,
          dispatcherId: agentId,
          source: { ...source, text: "" },
          prompt,
          stage: "queued",
        });
      });
      return `已排队执行「${task.title}」。任务 ID ${task.id}，执行会话 ID ${task.agentId}。请告知用户已受理，结果完成后会回到本会话。`;
    }
    return describe(task);
  }
  async stopTask(task) {
    if (this.stoppingTasks.has(task.id)) throw new Error("任务正在停止。");
    const runs = this.config.direct
      ? this.db.pendingTaskRuns().filter((run) => run.taskId === task.id)
      : [];
    if (runs.some((run) => run.stage === "starting")) throw new Error("任务正在提交，请稍后重试。");
    this.stoppingTasks.add(task.id);
    try {
      if (runs.length === 0 || runs.some((run) => run.stage === "running"))
        await this.agents.stop(task.agentId);
      this.db.transaction(() => {
        task.state = "stopped";
        this.db.put("task", task);
        for (const run of runs) {
          run.stage = "done";
          this.db.put("task-run", run);
        }
      });
    } finally {
      this.stoppingTasks.delete(task.id);
    }
  }
  async tickTasks() {
    if (!this.config.direct) return;
    const selected = new Set();
    const runs = this.db.pendingTaskRuns().filter((run) => {
      if (
        this.busyTasks.size + selected.size >= this.config.concurrency ||
        this.busyTasks.has(run.taskId) ||
        this.stoppingTasks.has(run.taskId) ||
        selected.has(run.taskId)
      )
        return false;
      selected.add(run.taskId);
      return true;
    });
    await Promise.all(
      runs.map(async (run) => {
        this.busyTasks.add(run.taskId);
        const task = this.db.get("task", run.taskId);
        try {
          await this.stepTaskRun(run, task);
        } catch {
          if (this.stoppingTasks.has(task.id) || this.db.get("task-run", run.id)?.stage === "done")
            return;
          task.state = "error";
          this.completeTaskRun(run, task, "执行会话未能正常完成，请在 Paseo 查看。");
        } finally {
          this.busyTasks.delete(run.taskId);
        }
      }),
    );
  }
  async stepTaskRun(run, task) {
    const messageId = stableId("task-execution-message", run.id);
    if (run.stage === "queued") {
      run.stage = "starting";
      this.db.put("task-run", run);
      const cwd = await this.agents.ensure(
        task.agentId,
        task.cwd,
        task.title,
        "executor",
        task.route,
        run.dispatcherId,
      );
      if (cwd) task.cwd = cwd;
      await this.agents.send(task.agentId, run.prompt, messageId);
      task.state = "running";
      this.db.put("task", task);
      run.stage = "running";
      this.db.put("task-run", run);
    }
    const result = await this.agents.wait(task.agentId, this.config.waitMs);
    if (!this.canReportTaskRun(run)) return;
    if (result.status === "timeout") return;
    if (result.status === "permission") {
      if (task.state !== "permission") {
        task.state = "permission";
        this.db.put("task", task);
      }
      return;
    }
    const reply =
      result.status === "idle" ? await this.agents.replyForMessage(task.agentId, messageId) : null;
    if (!this.canReportTaskRun(run)) return;
    task.state = reply ? "completed" : "error";
    this.completeTaskRun(run, task, reply || "执行会话结束，请在 Paseo 查看状态。");
  }
  canReportTaskRun(run) {
    return (
      !this.stoppingTasks.has(run.taskId) && this.db.get("task-run", run.id)?.stage === "running"
    );
  }
  completeTaskRun(run, task, result) {
    this.db.transaction(() => {
      task.result = result;
      this.db.put("task", task);
      this.db.accept({
        id: stableId("task-result", run.id),
        route: task.route,
        dispatcherId: run.dispatcherId,
        source: {
          ...run.source,
          text: `执行会话「${task.title}」状态：${task.state}\n任务 ID：${task.id}\n\n执行结果\n${result.slice(0, 24_000)}`,
        },
        stage: "received",
        taskId: task.id,
        taskResult: true,
      });
      run.stage = "done";
      this.db.put("task-run", run);
    });
  }
  // A send may have reached Paseo before a crash. Do not replay an uncertain side effect.
  recover() {
    for (const job of this.db.pendingJobs()) {
      if (["planning", "launching", "summarizing", "controlling"].includes(job.stage)) {
        this.attention(
          job,
          "桥接服务在发送或接收结果时中断，未自动重跑。请在 Paseo 检查关联会话后继续；/new 可发起独立任务。",
        );
      }
    }
    if (this.config.direct) {
      for (const run of this.db.pendingTaskRuns()) {
        if (run.stage !== "starting") continue;
        const task = this.db.get("task", run.taskId);
        task.state = "error";
        this.completeTaskRun(run, task, "桥接在提交执行会话时中断，请在 Paseo 确认执行状态。");
      }
    }
  }
  async tick() {
    const active = this.db.pendingJobs().filter((job) => job.stage !== "controlling");
    const chosen = [];
    const visited = new Set();
    for (const job of active) {
      if (chosen.length + this.busy.size >= this.config.concurrency) break;
      if (this.busy.has(job.route) || visited.has(job.route)) continue;
      visited.add(job.route);
      if (this.attachmentInputs.get(job.id)?.status === "pending") continue;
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
            this.config.direct
              ? "Paseo 回合未能正常完成，请打开会话查看状态。"
              : `处理失败：${error instanceof Error ? error.message : "未知错误"}。任务不会自动重跑，请在 Paseo 检查。`,
          );
        } finally {
          this.busy.delete(job.route);
        }
      }),
    );
  }
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      // Take the outbox snapshot first so newly finished jobs wait for their reaction cleanup.
      const deliveries = this.db.pendingDeliveries();
      await this.updateTyping();
      for (const item of deliveries) {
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
  async updateTyping() {
    const typing = this.sender.typing;
    if (!this.config.direct || !typing) return;
    const now = Date.now();
    await Promise.all(
      this.db.all("typing").map(async (item) => {
        if (item.retryAt && item.retryAt > now) return;
        const job = this.db.get("job", item.id);
        const finished = !job || job.stage === "done" || job.stage === "attention";
        if (!item.reactionId && !finished) {
          try {
            item.reactionId = await typing.start(item.id);
            this.db.put("typing", item);
          } catch {
            this.db.delete("typing", item.id);
            console.warn(JSON.stringify({ event: "feishu.typing.add_failed" }));
          }
        } else if (finished) {
          try {
            if (item.reactionId) await typing.stop(item.id, item.reactionId);
            this.db.delete("typing", item.id);
          } catch {
            item.cleanupAttempts = (item.cleanupAttempts ?? 0) + 1;
            if (item.cleanupAttempts < 5) {
              item.retryAt = Date.now() + 5_000 * 2 ** (item.cleanupAttempts - 1);
              this.db.put("typing", item);
            } else {
              this.db.delete("typing", item.id);
            }
            console.warn(JSON.stringify({ event: "feishu.typing.remove_failed" }));
          }
        }
      }),
    );
  }
  async step(job) {
    if (this.config.direct) return this.stepConversation(job);
    return this.stepTaskDispatcher(job);
  }
  async stepTaskDispatcher(job) {
    if (job.stage === "received") await this.startConversation(job);
    if (job.stage === "planning") {
      const result = await this.agents.wait(job.dispatcherId, this.config.waitMs);
      if (result.status === "timeout") return;
      if (result.status !== "idle" || !result.lastMessage)
        throw new Error(result.error ?? `调度会话状态 ${result.status}，请在 Paseo 处理`);
      job.plan = planSchema.parse(JSON.parse(result.lastMessage));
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
      const summary = planSchema.parse(JSON.parse(result.lastMessage));
      if (summary.action !== "reply") throw new Error("结果汇总返回了分派动作，已阻止重复执行");
      this.finish(job, summary.reply || job.result || "任务已结束。");
    }
    if (job.stage === "delivering") this.finish(job, job.reply ?? "任务已结束。");
  }
  prepareFeishuAttachments(job) {
    if (!this.sender.prepare || !needsAttachmentLookup(job.source)) return undefined;
    const preparation = this.attachmentInputs.get(job.id);
    if (!preparation) {
      if (this.attachmentInputs.size < this.config.concurrency) {
        this.attachmentInputs.set(job.id, { status: "pending" });
        void this.sender.prepare(job.source).then(
          (input) => this.attachmentInputs.set(job.id, { status: "ready", input }),
          (error) => this.attachmentInputs.set(job.id, { status: "failed", error }),
        );
      }
      return null;
    }
    if (preparation.status === "pending") return null;
    if (preparation.status === "failed") {
      this.attachmentInputs.delete(job.id);
      throw preparation.error;
    }
    return preparation.input;
  }
  async startLinkedConversation(job) {
    if (!job.paseoInput) {
      const handoverTitle =
        JSON.parse(job.route)[2] === "dm" ? this.handover(job.route)?.title : undefined;
      const title =
        handoverTitle ??
        (await this.sender.title?.(job.source)) ??
        `飞书 · ID ${job.source.chatId.slice(-8)}`;
      await this.agents.ensure(
        job.dispatcherId,
        this.config.tasksDirectory,
        title,
        "dispatcher",
        job.route,
      );
    }
    if (await this.agents.activeTurnId(job.dispatcherId)) return;
    const attachmentInput = job.paseoInput ? undefined : this.prepareFeishuAttachments(job);
    if (attachmentInput === null) return;
    const messageId = job.paseoInput?.messageId ?? stableId("conversation-message", job.id);
    job.stage = "planning";
    this.db.transaction(() => {
      this.save(job);
      this.db.put("conversation-input", { id: messageId, jobId: job.id });
    });
    try {
      await this.agents.send(
        job.dispatcherId,
        attachmentInput?.text ?? job.source.text,
        messageId,
        job.paseoInput?.attachments ?? attachmentInput?.attachments,
        job.paseoInput?.images,
      );
      this.attachmentInputs.delete(job.id);
    } catch (error) {
      if (!(error instanceof ForegroundTurnActive)) {
        this.attachmentInputs.delete(job.id);
        throw error;
      }
      job.stage = "received";
      this.save(job);
      return;
    }
    job.stage = "awaiting_reply";
    delete job.paseoInput;
    this.save(job);
  }
  async stepConversation(job) {
    if (job.stage === "received") {
      await this.startLinkedConversation(job);
      return;
    }
    if (job.stage === "delivering") {
      this.finish(job, job.reply);
      return;
    }
    if (job.stage !== "awaiting_reply") throw new Error("Unexpected conversation stage");
    const result = await this.agents.wait(job.dispatcherId, this.config.waitMs);
    if (this.db.get("job", job.id)?.stage !== "awaiting_reply") return;
    if (result.status === "timeout" || result.status === "permission") return;
    job.idleSince ??= Date.now();
    if (Date.now() - job.idleSince > 45_000)
      throw new Error("Paseo turn completion was not received");
    this.save(job);
  }
  async startConversation(job) {
    const instructions = readInstructions(this.config);
    const handover = this.handover(job.route);
    const title = `飞书调度 · ${job.source.chatId.slice(-12)}`;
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
  async applyPlan(job) {
    const plan = job.plan;
    if (plan.action === "reply") {
      this.finish(job, plan.reply || "请补充任务要求。");
      return;
    }
    if (plan.action === "dispatch") {
      await this.createTask(job);
    } else {
      const task = this.db.get("task", plan.taskId);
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
    const task = this.db.get("task", job.taskId);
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
  async createTask(job) {
    const plan = job.plan;
    if (
      !plan.prompt.trim() ||
      !plan.title.trim() ||
      !isAbsolute(plan.cwd) ||
      !statSync(plan.cwd).isDirectory()
    )
      throw new Error("调度返回的任务缺少有效绝对目录、标题或执行要求");
    const cwd = realpathSync(plan.cwd);
    const id = stableId("task", job.id);
    const task = {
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
  async watchTask(job) {
    const task = this.db.get("task", job.taskId);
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
    else task.state = this.db.get("task", task.id)?.state === "stopped" ? "stopped" : "completed";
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
  prompt(instructions, input) {
    return `以下是当前 Tasks/AGENTS.md（每轮重新读取）：\n${instructions}\n\n本轮输入数据：\n${JSON.stringify(input)}`;
  }
  handover(route) {
    const file = this.config.direct?.handoverFile;
    if (!file) return undefined;
    const [app, , ...scope] = JSON.parse(route);
    const entries = handoverSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return entries[route] ?? entries[JSON.stringify([app, ...scope])];
  }
  save(job) {
    this.db.put("job", job);
  }
  finish(job, reply, source = job.source) {
    job.reply = reply;
    job.stage = "delivering";
    this.save(job);
    this.db.delivery(`${job.id}:final`, source, reply);
    job.stage = "done";
    this.save(job);
  }
  attention(job, message) {
    job.stage = "attention";
    job.error = message;
    this.save(job);
    this.db.delivery(
      `${job.id}:attention`,
      job.source,
      `${message}\n调度会话：${job.dispatcherId}${job.taskId ? `\n任务：${job.taskId}` : ""}${job.result ? `\n已保存的执行结果：\n${job.result.slice(0, 8000)}` : ""}`,
    );
  }
}
function resolveExecutionDirectory(path, allowed) {
  if (!isAbsolute(path)) throw new Error("请使用已登记项目的绝对目录。");
  const cwd = realpathSync(path);
  if (!statSync(cwd).isDirectory() || !allowed.some((directory) => realpathSync(directory) === cwd))
    throw new Error("执行目录不在团队项目范围内。");
  return cwd;
}
