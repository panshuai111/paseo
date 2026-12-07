import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const maxBytes = 1024 ** 3;
const chunkSize = 8 * 1024 ** 2;
const recentSeconds = 5 * 60;
const messageApi = "/open-apis/im/v1/messages";
const mentionsAttachment =
  /(?:上面|上一条|刚(?:刚|才)?发|前面).{0,20}(?:附件|压缩包|文件|图片|视频|音频|zip)|(?:attachment|file|image|archive)\s+(?:above|I just sent)/iu;

export function needsAttachmentLookup(source) {
  return Boolean(
    source.attachmentRefs?.length || source.replyTo || mentionsAttachment.test(source.text),
  );
}

export function attachmentRefs(type, content, messageId) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const refs = new Map();
  function add(node, resourceType) {
    const key = resourceType === "image" ? node.image_key : node.file_key;
    if (typeof key !== "string" || !/^(?:img|file)_[\w-]{1,240}$/.test(key)) return;
    const name = typeof node.file_name === "string" ? node.file_name : "";
    refs.set(key, { messageId, key, type: resourceType, name });
  }
  if (type === "image") add(parsed, "image");
  else if (["file", "media", "audio", "video"].includes(type)) add(parsed, "file");
  else if (type === "post" && Array.isArray(parsed.content)) {
    for (const row of parsed.content) {
      if (!Array.isArray(row)) continue;
      for (const node of row) {
        if (!node || typeof node !== "object") continue;
        if (node.tag === "img") add(node, "image");
        else if (["file", "media", "audio", "video"].includes(node.tag)) add(node, "file");
      }
    }
  }
  return [...refs.values()].slice(0, 8);
}

class AttachmentError extends Error {
  constructor(reason, code, retry = false) {
    super(reason);
    this.code = code;
    this.retry = retry;
  }
}

function metadata(result) {
  if (result?.code !== 0) throw new AttachmentError("飞书拒绝读取消息", result?.code);
  return result.data;
}

function safeName(input, fallback) {
  const value = basename(input.replaceAll("\\", "/"))
    // eslint-disable-next-line no-control-regex -- Strip control characters from remote file names.
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim();
  return value && value !== "." && value !== ".." && Buffer.byteLength(value) <= 220
    ? value
    : fallback;
}

function responseName(response) {
  const value = response.headers.get("content-disposition") || "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {}
  }
  return /filename="([^"]+)"/i.exec(value)?.[1] || "";
}

async function loadCached(directory) {
  try {
    const file = JSON.parse(await readFile(join(directory, "metadata.json"), "utf8"));
    if ((await stat(file.path)).size === file.size) return file;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return undefined;
}

async function verifyBinary(response) {
  const media = (response.headers.get("content-type") || "").split(";")[0];
  if (
    response.ok &&
    response.body &&
    (media !== "application/json" ||
      response.status === 206 ||
      response.headers.has("content-disposition"))
  )
    return;
  const error = media === "application/json" ? await response.json().catch(() => null) : null;
  if (media !== "application/json") await response.body?.cancel();
  throw new AttachmentError(
    "飞书附件下载失败",
    error?.code ?? response.status,
    response.status === 429 || response.status >= 500,
  );
}

async function writeBody(response, file, expected, limit) {
  let written = 0;
  for await (const bytes of response.body) {
    written += bytes.byteLength;
    if (written > limit) throw new AttachmentError("附件超过桥接下载上限");
    await file.writeFile(bytes);
  }
  if (!written || (expected !== undefined && written !== expected))
    throw new AttachmentError("附件下载不完整");
  return written;
}

export function createAttachments({ client, origin, directory, request = fetch }) {
  const downloading = new Map();
  function readMessage(id) {
    return client.request({
      method: "GET",
      url: messageApi + "/" + encodeURIComponent(id),
      timeout: 8000,
    });
  }

  // eslint-disable-next-line complexity -- Keep attachment selection and ambiguity checks together.
  async function resolve(source) {
    if (source.attachmentRefs?.length) return source.attachmentRefs;
    if (source.replyTo) {
      const data = metadata(await readMessage(source.replyTo));
      const reply = data?.items?.find((item) => item.message_id === source.replyTo);
      if (reply?.chat_id !== source.chatId) return [];
      const attachments = attachmentRefs(reply.msg_type, reply.body?.content, reply.message_id);
      if (attachments.length || !mentionsAttachment.test(source.text)) return attachments;
    }
    if (!mentionsAttachment.test(source.text)) return [];
    const timestamp = Number(source.createdAt);
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return [];
    const end = Math.floor(timestamp / 1000);
    const data = metadata(
      await client.request({
        method: "GET",
        url: messageApi,
        params: {
          container_id_type: source.threadId ? "thread" : "chat",
          container_id: source.threadId || source.chatId,
          start_time: String(end - recentSeconds),
          end_time: String(end + 1),
          sort_type: "ByCreateTimeDesc",
          page_size: 50,
        },
        timeout: 8000,
      }),
    );
    const matches = [];
    for (const item of data?.items ?? []) {
      if (
        item.chat_id !== source.chatId ||
        item.sender?.id !== source.senderId ||
        item.sender?.sender_type !== "user" ||
        Number(item.create_time) >= timestamp ||
        (item.thread_id || undefined) !== source.threadId ||
        item.deleted
      )
        continue;
      const refs = attachmentRefs(item.msg_type, item.body?.content, item.message_id);
      if (refs.length) matches.push(refs);
    }
    if (matches.length > 1 || data?.has_more)
      throw new AttachmentError("附近可能有多份附件，请引用具体文件");
    return matches[0] ?? [];
  }

  async function readPart(url, start, last) {
    for (let attempt = 0; ; attempt++) {
      try {
        const token = await client.tokenManager.getTenantAccessToken();
        const response = await request(url, {
          headers: {
            authorization: "Bearer " + token,
            range: "bytes=" + start + "-" + last,
            "accept-encoding": "identity",
          },
          redirect: "error",
          signal: AbortSignal.timeout(90_000),
        });
        await verifyBinary(response);
        return response;
      } catch (error) {
        if (attempt >= 2 || (error instanceof AttachmentError && !error.retry)) throw error;
        await sleep(500 * (attempt + 1));
      }
    }
  }

  async function download(ref, id) {
    const location = join(directory, id);
    const cached = await loadCached(location);
    if (cached) return cached;

    const url = new URL(
      messageApi +
        "/" +
        encodeURIComponent(ref.messageId) +
        "/resources/" +
        encodeURIComponent(ref.key),
      origin,
    );
    url.searchParams.set("type", ref.type);
    await mkdir(location, { recursive: true, mode: 0o700 });
    const temporary = join(location, "." + randomUUID() + ".partial");
    const file = await open(temporary, "wx", 0o600);
    try {
      const first = await readPart(url, 0, 128 * 1024 - 1);
      const mimeType = (first.headers.get("content-type") || "application/octet-stream").split(
        ";",
      )[0];
      const fileName = safeName(
        ref.name || responseName(first),
        ref.type === "image" ? "image" : "attachment",
      );
      let expected;
      let size;
      if (first.status === 206) {
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(first.headers.get("content-range") || "");
        if (
          !range ||
          Number(range[1]) >= 128 * 1024 ||
          Number(range[1]) >= Number(range[2]) ||
          Number(range[2]) > maxBytes
        ) {
          await first.body.cancel();
          throw new AttachmentError("飞书返回的首段范围无效或附件超过 1 GiB");
        }
        expected = Number(range[2]);
        size = await writeBody(first, file, Number(range[1]) + 1, Number(range[1]) + 1);
        while (size < expected) {
          const last = Math.min(size + chunkSize, expected) - 1;
          const part = await readPart(url, size, last);
          if (
            part.status !== 206 ||
            part.headers.get("content-range") !== "bytes " + size + "-" + last + "/" + expected
          ) {
            await part.body.cancel();
            throw new AttachmentError("飞书附件分段响应不完整");
          }
          size += await writeBody(part, file, last - size + 1, last - size + 1);
        }
      } else {
        const length = first.headers.get("content-length");
        expected = length ? Number(length) : undefined;
        if (expected !== undefined && (!Number.isSafeInteger(expected) || expected > maxBytes)) {
          await first.body.cancel();
          throw new AttachmentError("附件超过桥接下载上限 1 GiB");
        }
        size = await writeBody(first, file, expected, maxBytes);
      }
      const path = join(location, "data-" + fileName);
      await file.close();
      await rename(temporary, path);
      const attachment = { type: "uploaded_file", id, path, fileName, mimeType, size };
      const manifest = temporary + ".json";
      await writeFile(manifest, JSON.stringify(attachment), { mode: 0o600, flag: "wx" });
      await rename(manifest, join(location, "metadata.json"));
      return attachment;
    } finally {
      await file.close();
      await rm(temporary, { force: true });
      await rm(temporary + ".json", { force: true });
    }
  }

  async function downloadOnce(source, ref) {
    const key = createHash("sha256")
      .update(JSON.stringify([source.chatId, ref.messageId, ref.key]))
      .digest("hex");
    if (!downloading.has(key)) {
      const pending = download(ref, key).finally(() => downloading.delete(key));
      downloading.set(key, pending);
    }
    return downloading.get(key);
  }

  return async function prepare(source) {
    const notes = [];
    const files = [];
    const refs = await resolve(source).catch((error) => {
      let detail = "飞书接口暂不可用";
      if (error.code === 230027) detail = "机器人缺少回看群消息的权限";
      else if (error instanceof AttachmentError) detail = error.message;
      notes.push("无法定位飞书附件（" + detail + "）。请引用原文件，或提供可下载链接。");
      console.warn(JSON.stringify({ event: "feishu.attachment_lookup_failed", code: error.code }));
      return [];
    });
    if (!notes.length && !refs.length && mentionsAttachment.test(source.text))
      notes.push("没有找到同一会话中可唯一关联的附件。请引用原文件后重试。");
    for (const ref of refs) {
      try {
        files.push(await downloadOnce(source, ref));
      } catch (error) {
        const fileName = safeName(ref.name, "飞书附件");
        const detail = error instanceof AttachmentError ? error.message : "连接或保存中断";
        notes.push(
          JSON.stringify(fileName) +
            " 暂不可读取（" +
            detail +
            (error.code ? "，编码 " + error.code : "") +
            "）。",
        );
        console.warn(
          JSON.stringify({ event: "feishu.attachment_download_failed", code: error.code }),
        );
      }
    }
    return {
      text: notes.length ? source.text + "\n\n[飞书附件状态]\n" + notes.join("\n") : source.text,
      attachments: files.length ? files : undefined,
    };
  };
}
