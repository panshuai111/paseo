import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { beginRegistration, pollRegistration } from "./registration.js";

const [action, directory = join(homedir(), ".config/paseo-feishu-bridge")] = process.argv.slice(2);
if (!isAbsolute(directory)) throw new Error("配置目录必须使用绝对路径");
try {
  if (action === "begin") console.info(JSON.stringify(await beginRegistration(directory)));
  else if (action === "poll") console.info(JSON.stringify(await pollRegistration(directory)));
  else throw new Error("用法：node dist/onboard.js begin|poll [绝对配置目录]");
} catch (error) {
  console.error(
    JSON.stringify({
      status: "failed",
      message: error instanceof Error ? error.message : "registration_failed",
    }),
  );
  process.exitCode = 1;
}
