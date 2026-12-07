import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { completedTurnInput, paseoSubmissionInput } from "./bridge.js";
import { taskInput } from "./task-command.js";
export async function openControl(bridge, file) {
  try {
    if (!lstatSync(file).isSocket()) throw new Error("控制地址已被其他文件占用");
    unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let incoming = "";
    let incomingBytes = 0;
    let finished = false;
    socket.setEncoding("utf8");
    socket.setTimeout(22_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      if (finished) return;
      incoming += chunk;
      incomingBytes += Buffer.byteLength(chunk);
      if (incomingBytes > 32 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      const end = incoming.indexOf("\n");
      if (end === -1) return;
      finished = true;
      void (async () => {
        let result;
        try {
          const request = JSON.parse(incoming.slice(0, end));
          if (request.kind === "task") {
            try {
              result = { text: await bridge.submitTask(taskInput.parse(request.input)) };
            } catch (error) {
              result = {
                text: error instanceof Error ? error.message : "任务操作失败。",
                isError: true,
              };
            }
          } else if (request.kind === "paseo-submit") {
            result = bridge.submitFromPaseo(paseoSubmissionInput.parse(request.input));
          } else if (request.kind === "reply-scope-capability") {
            result = { supported: true };
          } else if (request.kind === "completed-turn") {
            bridge.recordCompletedTurn(completedTurnInput.parse(request.input));
            result = { recorded: true };
          } else {
            result = { recorded: false };
          }
        } catch {
          result = { status: "unknown" };
        }
        socket.end(JSON.stringify(result));
      })();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => {
      server.off("error", reject);
      chmodSync(file, 0o600);
      resolve();
    });
  });
  return () => server.close();
}
