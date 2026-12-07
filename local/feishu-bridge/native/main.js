import { loadConfig } from "./config.js";
import { connectPaseo } from "./paseo.js";
import { createFeishu } from "./feishu.js";
import { normalize } from "./message.js";
import { Store } from "./store.js";
import { Bridge } from "./bridge.js";
import { openControl } from "./control.js";
import { dirname, join } from "node:path";
const config = loadConfig(process.env.FEISHU_BRIDGE_CONFIG ?? "config.json");
const appId = required("FEISHU_APP_ID");
const feishu = createFeishu(
  appId,
  required("FEISHU_APP_SECRET"),
  config.feishuDomain,
  config.direct ? join(dirname(config.stateFile), "attachments") : undefined,
);
const paseo = connectPaseo(config, process.env.PASEO_PASSWORD);
await paseo.connect();
const botId = await feishu.botId();
if (process.argv.includes("--check")) {
  console.info(
    JSON.stringify({
      event: "preflight.ok",
      tasksDirectory: config.tasksDirectory,
      botIdentityVerified: true,
      paseoConnected: true,
    }),
  );
  feishu.close();
  await paseo.close();
} else {
  const db = new Store(config.stateFile);
  const bridge = new Bridge(db, config, paseo.port, feishu.sender);
  bridge.recover();
  const closeControl = config.direct
    ? await openControl(bridge, join(dirname(config.stateFile), "control.sock"))
    : undefined;
  const shutdown = new AbortController();
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const work = (async () => {
    while (!shutdown.signal.aborted) {
      try {
        await bridge.tick();
      } catch {
        console.error(JSON.stringify({ event: "worker.failed" }));
      }
      await pause(500);
    }
  })();
  const taskWork = (async () => {
    if (!config.direct) return;
    while (!shutdown.signal.aborted) {
      try {
        await bridge.tickTasks();
      } catch {
        console.error(JSON.stringify({ event: "task_worker.failed" }));
      }
      await pause(500);
    }
  })();
  const deliveries = (async () => {
    while (!shutdown.signal.aborted) {
      try {
        await Promise.all([bridge.flush(), bridge.tickCompletedTurns()]);
      } catch {
        console.error(JSON.stringify({ event: "outbox.failed" }));
      }
      await pause(config.direct ? 500 : 3000);
    }
  })();
  const heartbeat = setInterval(() => {
    console.info(
      JSON.stringify({
        event: "bridge.heartbeat",
        connection: feishu.connection().state,
        jobs: db.counts(),
      }),
    );
  }, 60_000);
  const stop = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    clearInterval(heartbeat);
    closeControl?.();
    feishu.close();
    // Disconnect observers only. Paseo owns the executing agents; they continue running.
    void (async () => {
      await Promise.allSettled([work, taskWork, deliveries]);
      await paseo.close();
      db.close();
    })();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await feishu.start(async (raw) => {
    const source = normalize(raw, {
      appId,
      botId,
      allowedUsers: config.allowedUsers,
      allowedChats: config.allowedChats,
      allowDirectMessages: config.allowDirectMessages,
      allowMentionedGroups: config.allowMentionedGroups,
    });
    if (source) await bridge.accept(source);
  });
}
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}
