import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalize } from "./message.js";
import { Store, type Job } from "./store.js";
import { Bridge } from "./bridge.js";
import { configSchema } from "./config.js";
import type { AgentPort } from "./paseo.js";
import type { PaseoAgentRunResult } from "@getpaseo/client";
import { updateEnvironment, writePrivate } from "./private-files.js";

const policy = { appId: "app", botId: "bot", allowedUsers: ["alice", "bob"], allowedChats: [] };
function event(user = "alice", chat = "group", thread?: string) {
  return {
    sender: { sender_type: "user", sender_id: { open_id: user } },
    message: {
      message_id: "om_1",
      chat_id: chat,
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@bot 开始" }),
      mentions: [{ key: "@bot", id: { open_id: "bot" } }],
      thread_id: thread,
    },
  };
}
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
describe("private configuration files", () => {
  it("replaces managed entries and preserves the existing Paseo settings", () => {
    expect(
      updateEnvironment('PASEO_PASSWORD="preserved"\nFEISHU_APP_ID="old"\n', {
        FEISHU_APP_ID: "new",
        FEISHU_APP_SECRET: "private",
      }),
    ).toBe('PASEO_PASSWORD="preserved"\nFEISHU_APP_ID="new"\nFEISHU_APP_SECRET="private"\n');
  });
  it("replaces a configuration file atomically with owner-only permissions", () => {
    const d = mkdtempSync(join(tmpdir(), "bridge-private-"));
    dirs.push(d);
    const file = join(d, "config.json");
    writeFileSync(file, "old", { mode: 0o644 });
    writePrivate(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
describe("Feishu routing", () => {
  it("accepts both official SDK flattened events and raw v2 envelopes with the same scope", () => {
    const raw = { header: { app_id: "app", tenant_key: "tenant" }, event: event() };
    const flat = { ...event(), app_id: "app", tenant_key: "tenant" };
    expect(normalize(raw, policy)).toEqual(normalize(flat, policy));
    expect(JSON.parse(normalize(flat, policy)!.route)).toEqual([
      "app",
      "tenant",
      "group",
      "group",
      "user",
      "alice",
    ]);
  });
  it("separates group participants, groups and private chats but shares native topics", () => {
    const a = normalize(event(), policy)!;
    expect(a.text).toBe("开始");
    expect(a.route).not.toBe(normalize(event("bob"), policy)!.route);
    expect(a.route).not.toBe(normalize(event("alice", "other"), policy)!.route);
    expect(normalize(event("alice", "group", "topic"), policy)!.route).toBe(
      normalize(event("bob", "group", "topic"), policy)!.route,
    );
    const dm = event();
    dm.message.chat_type = "p2p";
    expect(normalize(dm, policy)!.route).not.toBe(a.route);
    const quote = event();
    Object.assign(quote.message, { root_id: "root" });
    expect(normalize(quote, policy)!.route).toBe(a.route);
  });
  it("ignores @all, bots, unknown users and empty mentions", () => {
    const all = event();
    all.message.mentions[0]!.id.open_id = "all";
    expect(normalize(all, policy)).toBeNull();
    const bot = event();
    bot.sender.sender_type = "app";
    expect(normalize(bot, policy)).toBeNull();
    expect(normalize(event("unknown"), policy)).toBeNull();
    const empty = event();
    empty.message.content = '{"text":"@bot"}';
    expect(normalize(empty, policy)).toBeNull();
  });
});
describe("durable intake", () => {
  it("deduplicates and preserves queued work across restarts", () => {
    const d = mkdtempSync(join(tmpdir(), "feishu-bridge-"));
    dirs.push(d);
    const file = join(d, "state.sqlite");
    let db = new Store(file);
    const source = normalize(event(), policy)!;
    const job: Job = {
      id: source.id,
      route: source.route,
      source,
      stage: "received",
      dispatcherId: "dispatcher",
    };
    expect(db.accept(job)).toBe(true);
    db.close();
    db = new Store(file);
    expect(db.accept(job)).toBe(false);
    expect(db.get<Job>("job", source.id)).toEqual(job);
    db.close();
  });
});

function fixture(direct = false) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-routing-"));
  dirs.push(dir);
  writeFileSync(join(dir, "AGENTS.md"), "测试调度规则 v1：项目由提示词指定");
  const config = configSchema.parse({
    tasksDirectory: dir,
    stateFile: join(dir, "state.sqlite"),
    paseoUrl: "ws://localhost:6767/ws",
    provider: "codex/test",
    allowedUsers: ["alice"],
    waitMs: 1000,
    ...(direct ? { direct: { projectName: "Hermes Feishu", executionDirectories: [dir] } } : {}),
  });
  const db = new Store(config.stateFile);
  const created: Array<{ id: string; cwd: string; role: string }> = [];
  const sent: Array<{ id: string; text: string }> = [];
  const replies: string[] = [];
  const results: PaseoAgentRunResult[] = [];
  const agents: AgentPort = {
    async ensure(id, cwd, _title, role) {
      created.push({ id, cwd, role });
    },
    async send(id, text) {
      sent.push({ id, text });
    },
    async wait() {
      const value = results.shift();
      if (!value) throw new Error("fixture has no next result");
      return value;
    },
    async stop() {},
    async status() {
      return "idle";
    },
  };
  let deliveryFails = false;
  const sender = {
    async reply(_source: unknown, text: string) {
      if (deliveryFails) throw new Error("offline");
      replies.push(text);
    },
  };
  const bridge = new Bridge(db, config, agents, sender);
  const source = normalize(event(), policy)!;
  const result = (
    lastMessage: string,
    status: PaseoAgentRunResult["status"] = "idle",
  ): PaseoAgentRunResult => ({ status, lastMessage, error: null, final: null });
  const plan = (action: string, extra: Record<string, string> = {}) =>
    JSON.stringify({
      action,
      taskId: "",
      title: "任务",
      cwd: dir,
      prompt: "执行要求",
      reply: "",
      ...(direct ? { bridge: "feishu-direct-v1" } : {}),
      ...extra,
    });
  return {
    dir,
    db,
    config,
    created,
    sent,
    replies,
    results,
    agents,
    sender,
    bridge,
    source,
    result,
    plan,
    failDelivery: (v: boolean) => {
      deliveryFails = v;
    },
  };
}

describe("direct Feishu conversations", () => {
  it("returns public results to the original topic and keeps Paseo replies on a separate agent", async () => {
    const f = fixture(true);
    f.results.push(f.result(f.plan("reply", { reply: "公开回复" })));
    const input = { ...f.source, threadId: "topic" };
    await f.bridge.accept(input);
    await f.bridge.tick();
    await f.bridge.flush();
    const publicId = f.db.get<Job>("job", input.id)!.dispatcherId;
    const privateRequest = {
      agentId: publicId,
      submissionId: "7cb5bb04-6a22-4e1a-a686-a6376e1acadb",
      scope: "private" as const,
      mode: "send" as const,
      text: "私密要求",
    };
    const privateReceipt = await f.bridge.submitFromPaseo(privateRequest);
    expect(privateReceipt.status).toBe("queued");
    expect(privateReceipt.agentId).not.toBe(publicId);
    expect(await f.bridge.submitFromPaseo(privateRequest)).toEqual(privateReceipt);
    f.results.push(f.result("私密回复"));
    await f.bridge.tick();
    await f.bridge.flush();
    expect(f.sent.at(-1)).toEqual({ id: privateReceipt.agentId, text: "私密要求" });
    expect(f.replies.at(-1)).toBe("公开回复");
    expect(f.replies.some((reply) => reply.includes("私密"))).toBe(false);
    f.db.close();
  });
});

describe("prompt-driven dispatch", () => {
  it("creates a Tasks dispatcher, executes in the model-selected directory and summarizes back", async () => {
    const f = fixture();
    f.results.push(
      f.result(f.plan("dispatch")),
      f.result("执行完成"),
      f.result(f.plan("reply", { reply: "已验证并完成" })),
    );
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    await f.bridge.flush();
    expect(f.created.map((v) => v.role)).toEqual(["dispatcher", "executor"]);
    expect(f.created[1]!.cwd).toBe(realpathSync(f.dir));
    expect(f.sent[0]!.text).toContain("测试调度规则 v1");
    expect(f.sent[1]!.text).toBe("执行要求");
    expect(f.replies.at(-1)).toBe("已验证并完成");
    expect(f.db.get<Job>("job", f.source.id)!.stage).toBe("done");
    f.db.close();
  });
  it("reads changed AGENTS.md for the next message without changing code or creating another dispatcher", async () => {
    const f = fixture();
    f.results.push(f.result(f.plan("reply", { reply: "请补充要求" })));
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    writeFileSync(join(f.dir, "AGENTS.md"), "测试调度规则 v2：新增项目");
    f.results.push(f.result(f.plan("reply", { reply: "新规则生效" })));
    await f.bridge.accept({ ...f.source, id: "om_2", text: "新要求" });
    await f.bridge.tick();
    expect(f.sent[1]!.text).toContain("测试调度规则 v2");
    expect(f.created[0]!.id).toBe(f.created[1]!.id);
    f.db.close();
  });
  it("retries only delivery after a sending failure, without rerunning the agent", async () => {
    const f = fixture();
    f.results.push(f.result(f.plan("reply", { reply: "结果" })));
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    f.failDelivery(true);
    await f.bridge.flush();
    expect(f.replies).toEqual([]);
    f.failDelivery(false);
    await f.bridge.flush();
    await f.bridge.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.replies.at(-1)).toBe("结果");
    f.db.close();
  });
  it("keeps successive same-chat messages queued behind an executing task", async () => {
    const f = fixture();
    f.results.push(f.result(f.plan("dispatch")), f.result("", "timeout"));
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    await f.bridge.accept({ ...f.source, id: "om_2", text: "补充要求" });
    f.results.push(f.result("", "timeout"));
    await f.bridge.tick();
    expect(f.sent).toHaveLength(2);
    expect(f.db.get<Job>("job", "om_2")!.stage).toBe("received");
    f.db.close();
  });
  it("resumes watching an acknowledged execution after restart without resending its prompt", async () => {
    const f = fixture();
    f.results.push(f.result(f.plan("dispatch")), f.result("", "timeout"));
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    expect(f.db.get<Job>("job", f.source.id)!.stage).toBe("waiting");
    const restarted = new Bridge(f.db, f.config, f.agents, f.sender);
    restarted.recover();
    f.results.push(f.result("完成"), f.result(f.plan("reply", { reply: "恢复后完成" })));
    await restarted.tick();
    await restarted.flush();
    expect(f.sent.filter((v) => v.text === "执行要求")).toHaveLength(1);
    expect(f.replies.at(-1)).toBe("恢复后完成");
    f.db.close();
  });
  it("does not replay an uncertain send or follow a dispatcher reference to another chat", async () => {
    const f = fixture();
    await f.bridge.accept(f.source);
    const job = f.db.get<Job>("job", f.source.id)!;
    job.stage = "launching";
    f.db.put("job", job);
    f.bridge.recover();
    await f.bridge.tick();
    expect(f.sent).toEqual([]);
    expect(f.db.get<Job>("job", f.source.id)!.stage).toBe("attention");
    f.db.put("task", {
      id: "foreign",
      route: "other",
      agentId: "private",
      cwd: f.dir,
      title: "私聊任务",
      state: "running",
    });
    f.results.push(f.result(f.plan("followup", { taskId: "foreign" })));
    await f.bridge.accept({ ...f.source, id: "om_2" });
    await f.bridge.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.id).toBe(job.dispatcherId);
    expect(f.db.get<Job>("job", "om_2")!.error).toContain("只能操作当前飞书聊天");
    f.db.close();
  });
  it("keeps permission requests pending and stops the chosen task without waiting for the queue", async () => {
    const f = fixture();
    f.results.push(f.result(f.plan("dispatch")), f.result("", "permission"));
    await f.bridge.accept(f.source);
    await f.bridge.tick();
    const taskId = f.db.get<Job>("job", f.source.id)!.taskId!;
    await f.bridge.accept({ ...f.source, id: "om_stop", text: `/stop ${taskId}` });
    expect(f.db.tasks(f.source.route)[0]!.state).toBe("stopped");
    await f.bridge.flush();
    expect(f.replies).toContain(`已停止 ${taskId}。`);
    f.db.close();
  });
  it("does not dispatch an in-flight /stop command as an ordinary prompt", async () => {
    const f = fixture();
    f.db.put("task", {
      id: "task",
      route: f.source.route,
      agentId: "executor",
      cwd: f.dir,
      title: "运行中",
      state: "running",
    });
    let release: () => void = () => {};
    f.agents.stop = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const accepting = f.bridge.accept({ ...f.source, id: "stop", text: "/stop task" });
    await f.bridge.tick();
    expect(f.sent).toEqual([]);
    expect(f.db.get<Job>("job", "stop")!.stage).toBe("controlling");
    release();
    await accepting;
    expect(f.db.get<Job>("job", "stop")!.stage).toBe("done");
    f.db.close();
  });
});
