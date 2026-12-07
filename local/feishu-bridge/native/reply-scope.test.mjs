import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Bridge, nativeConversationId } from "./bridge.js";
import { Store } from "./store.js";

const route = JSON.stringify(["app", "chat", "dm"]);
const agentId = nativeConversationId(route, 0);
const source = { id: "om_first", route, chatId: "chat", senderId: "sender", text: "from Feishu" };

test("persists each Paseo reply scope and waits for the original Feishu turn", async () => {
  const folder = mkdtempSync(join(tmpdir(), "paseo-feishu-reply-scope-"));
  const dbPath = join(folder, "bridge.sqlite");
  let store = new Store(dbPath);
  const sends = [];
  let active = null;
  const turns = new Map();
  const config = { concurrency: 1, direct: { executionDirectories: [folder] } };
  const agents = {
    ensure: async () => {},
    activeTurnId: async () => active,
    wait: async () => ({ status: "timeout" }),
    readTurn: async (_agentId, turnId) => turns.get(turnId),
    send: async (target, text, messageId, attachments, images) => {
      assert.equal(active, null);
      assert.equal(target, agentId);
      active = "turn-" + (sends.length + 1);
      sends.push({ text, messageId, attachments, images });
      turns.set(active, {
        inputIds: [messageId],
        lastInputIds: [messageId],
        text: "final " + text,
      });
    },
  };
  const privateInput = {
    agentId,
    messageId: "paseo-scope:12345678-9abc-4abc-8abc-123456789abc",
    text: "local",
    images: [{ data: "aaaa", mimeType: "image/png" }],
    attachments: [{ type: "uploaded_file", id: "fixture" }],
    replyInFeishu: false,
  };
  const publicInput = {
    ...privateInput,
    messageId: "paseo-scope:12345678-9abc-4abc-8abc-123456789abd",
    text: "shared",
    replyInFeishu: true,
  };

  try {
    let bridge = new Bridge(store, config, agents, {});
    assert(await bridge.accept(source));
    await bridge.tick();
    assert.equal(sends[0].text, source.text);
    assert.deepEqual(bridge.submitFromPaseo(privateInput), { accepted: true });
    assert.deepEqual(bridge.submitFromPaseo(privateInput), { accepted: true });
    assert.deepEqual(bridge.submitFromPaseo({ ...privateInput, replyInFeishu: true }), {
      accepted: false,
    });
    assert.deepEqual(bridge.submitFromPaseo(publicInput), { accepted: true });
    await bridge.tick();
    assert.equal(sends.length, 1);

    store.close();
    store = new Store(dbPath);
    bridge = new Bridge(store, config, agents, {});
    bridge.recover();
    async function complete({ outcome = "completed" } = {}) {
      bridge.recordCompletedTurn({ agentId, turnId: active, outcome });
      active = null;
      await bridge.tickCompletedTurns();
    }
    await complete();
    await bridge.tick();
    assert.deepEqual(sends[1], {
      text: privateInput.text,
      messageId: privateInput.messageId,
      attachments: privateInput.attachments,
      images: privateInput.images,
    });

    await bridge.submitTask({
      agentId,
      command: {
        action: "dispatch",
        cwd: folder,
        title: "fixture task",
        prompt: "fixture",
      },
    });
    const run = store.pendingTaskRuns()[0];
    assert.equal(run.source.replyInFeishu, false);
    await complete();
    await bridge.tick();
    assert.equal(sends[2].text, publicInput.text);
    await complete();
    assert.deepEqual(
      store.pendingDeliveries().map(({ text, source: delivery }) => ({
        text,
        conversationOnly: Boolean(delivery.conversationOnly),
      })),
      [
        { text: "final from Feishu", conversationOnly: false },
        { text: "final shared", conversationOnly: true },
      ],
    );

    bridge.completeTaskRun(run, store.get("task", run.taskId), "private result");
    await bridge.tick();
    assert.match(sends[3].text, /private result/);
    await complete();
    assert.equal(store.pendingDeliveries().length, 2);
  } finally {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a private error or alert cannot create a Feishu delivery", () => {
  const store = new Store(":memory:");
  try {
    const bridge = new Bridge(store, { direct: {} }, {}, {});
    const job = {
      id: "failed-private",
      source: { ...source, replyInFeishu: false },
      dispatcherId: agentId,
    };
    bridge.attention(job, "private error");
    assert.deepEqual(store.pendingDeliveries(), []);
  } finally {
    store.close();
  }
});
