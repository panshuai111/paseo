import { createConnection } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { taskInput, taskServerName, taskToolName } from "./task-command.js";
const agentId = z.string().uuid().parse(process.argv[2]);
const socketPath = z.string().min(1).parse(process.argv[3]);
const taskResult = z.object({ text: z.string(), isError: z.boolean().optional() });
function submit(command, signal) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let data = "";
    const abort = () => socket.destroy(new Error("请求已取消。"));
    socket.setEncoding("utf8");
    socket.setTimeout(24_000, abort);
    socket.on("connect", () =>
      socket.write(JSON.stringify({ kind: "task", input: { agentId, command } }) + "\n"),
    );
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length > 80_000) abort();
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        resolve(taskResult.parse(JSON.parse(data)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("飞书桥未返回结果。"));
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
const server = new McpServer({ name: taskServerName, version: "1.0.0" });
server.registerTool(
  taskToolName,
  {
    description: "列出、分派、跟进、查询或停止当前飞书会话关联的 Paseo 任务。",
    inputSchema: z.object({ command: taskInput.shape.command }),
  },
  async ({ command }, { signal }) => {
    try {
      const result = await submit(command, signal);
      return { content: [{ type: "text", text: result.text }], isError: result.isError };
    } catch {
      return {
        content: [{ type: "text", text: "飞书任务桥暂不可用，请在 Paseo 查看状态。" }],
        isError: true,
      };
    }
  },
);
await server.connect(new StdioServerTransport());
