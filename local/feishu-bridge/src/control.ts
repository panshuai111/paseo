import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { type Bridge, webInput } from "./bridge.js";

export async function openControl(bridge: Bridge, file: string): Promise<() => void> {
  try {
    if (!lstatSync(file).isSocket()) throw new Error("控制地址已被其他文件占用");
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let incoming = "";
    let finished = false;
    socket.setEncoding("utf8");
    socket.setTimeout(22_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (finished) return;
      incoming += chunk;
      if (Buffer.byteLength(incoming) > 80_000) {
        socket.destroy();
        return;
      }
      const end = incoming.indexOf("\n");
      if (end === -1) return;
      finished = true;
      void (async () => {
        let result: object;
        try {
          result = await bridge.submitFromPaseo(webInput.parse(JSON.parse(incoming.slice(0, end))));
        } catch {
          result = { status: "unknown" };
        }
        socket.end(JSON.stringify(result));
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => {
      server.off("error", reject);
      chmodSync(file, 0o600);
      resolve();
    });
  });
  return () => server.close();
}
