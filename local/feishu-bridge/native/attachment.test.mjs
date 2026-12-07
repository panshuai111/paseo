import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttachments } from "./attachments.js";
import { normalize } from "./message.js";
const dir = await mkdtemp(join(tmpdir(), "paseo-feishu-attachments-test-"));
try {
  const now = Date.now();
  const policy = {
    appId: "app",
    botId: "bot",
    allowDirectMessages: true,
    allowMentionedGroups: true,
    allowedUsers: [],
    allowedChats: [],
  };
  const sender = { sender_type: "user", sender_id: { open_id: "sender" } };
  const base = {
    message_id: "om_text",
    chat_id: "chat",
    create_time: String(now),
    chat_type: "group",
  };
  const mention = { key: "@_user_1", id: { open_id: "bot" } };
  const fileContent = JSON.stringify({ file_key: "file_fixture", file_name: "../../测试.zip" });
  const source = normalize(
    {
      sender,
      message: {
        ...base,
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 导入上面的压缩包" }),
        mentions: [mention],
      },
    },
    policy,
  );
  assert.equal(source.createdAt, String(now));
  assert.equal(
    normalize({ sender, message: { ...base, message_type: "file", content: fileContent } }, policy),
    null,
  );
  const rawFile = normalize(
    {
      sender,
      message: {
        ...base,
        message_id: "om_file",
        chat_type: "p2p",
        message_type: "file",
        content: fileContent,
      },
    },
    policy,
  );
  assert.equal(rawFile.attachmentRefs[0].key, "file_fixture");
  const post = normalize(
    {
      sender,
      message: {
        ...base,
        message_type: "post",
        mentions: [mention],
        content: JSON.stringify({
          content: [
            [
              { tag: "text", text: "@_user_1 看下" },
              { tag: "img", image_key: "img_fixture" },
            ],
          ],
        }),
      },
    },
    policy,
  );
  assert.equal(post.text, "看下");
  assert.equal(post.attachmentRefs[0].type, "image");
  const archive = Buffer.alloc(257 * 1024, 0x7b);
  const fileMessage = {
    message_id: "om_file",
    chat_id: "chat",
    create_time: String(now - 1200),
    sender: { id: "sender", sender_type: "user" },
    msg_type: "file",
    body: { content: fileContent },
  };
  const requests = [];
  const client = {
    tokenManager: { getTenantAccessToken: async () => "test" },
    async request(req) {
      requests.push(req);
      if (req.url.endsWith("/om_file")) return { code: 0, data: { items: [fileMessage] } };
      return {
        code: 0,
        data: {
          items: [
            { ...fileMessage, chat_id: "other" },
            { ...fileMessage, sender: { id: "other", sender_type: "user" } },
            fileMessage,
          ],
        },
      };
    },
  };
  let partCalls = 0;
  const prepare = createAttachments({
    client,
    origin: "https://test.invalid",
    directory: dir,
    request: async (url, opts) => {
      assert.equal(url.pathname, "/open-apis/im/v1/messages/om_file/resources/file_fixture");
      assert.equal(url.searchParams.get("type"), "file");
      assert.equal(opts.headers.authorization, "Bearer test");
      const [left, right] = opts.headers.range.slice(6).split("-").map(Number);
      partCalls++;
      return new Response(archive.subarray(left, right + 1), {
        status: 206,
        headers: {
          "Content-Type": "application/zip",
          "Content-Range": "bytes " + left + "-" + right + "/" + archive.length,
        },
      });
    },
  });
  const result = await prepare(source);
  assert.equal(requests[0].params.container_id, "chat");
  assert.equal(result.attachments[0].fileName, "测试.zip");
  assert.deepEqual(await readFile(result.attachments[0].path), archive);
  assert.equal(partCalls, 2);
  const quoted = await prepare({ ...source, replyTo: "om_file", text: "处理这个" });
  assert.equal(requests[1].url.endsWith("/om_file"), true);
  assert.equal(quoted.attachments[0].id, result.attachments[0].id);
  assert.equal(partCalls, 2);
  await prepare(rawFile);
  assert.equal(requests.length, 2);
  assert.equal(partCalls, 2);
  const absent = createAttachments({
    client: { request: async () => ({ code: 230027 }) },
    origin: "https://test.invalid",
    directory: dir,
  });
  const denied = await absent(source);
  assert.match(denied.text, /缺少回看群消息的权限/);
  assert.equal(denied.attachments, undefined);
  console.log("attachment regression checks passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
