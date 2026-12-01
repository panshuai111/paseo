import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import { z } from "zod";
import { configSchema } from "./config.js";
import { updateEnvironment, writePrivate } from "./private-files.js";

const brandSchema = z.enum(["feishu", "lark"]);
type Brand = z.infer<typeof brandSchema>;
const origins: Record<Brand, string> = {
  feishu: "https://accounts.feishu.cn",
  lark: "https://accounts.larksuite.com",
};
const sessionSchema = z.object({
  domain: brandSchema,
  deviceCode: z.string().min(1),
  verificationUrl: z.url(),
  interval: z.number().int().min(1),
  expiresAt: z.number(),
});
type RegistrationSession = z.infer<typeof sessionSchema>;
const beginSchema = z.object({
  device_code: z.string().min(1),
  verification_uri_complete: z.url(),
  interval: z.number().int().positive().default(5),
  expire_in: z.number().int().positive().default(600),
});
const resultSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  user_info: z.object({ open_id: z.string().min(1), tenant_brand: z.string().optional() }),
});

async function registrationRequest(
  domain: Brand,
  body: Record<string, string>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(`${origins[domain]}/oauth/v1/app/registration`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
  } catch {
    throw new Error("registration_network_error");
  }
  // Pending authorization uses HTTP 400 with a JSON status, just as in Hermes.
  try {
    return z.record(z.string(), z.unknown()).parse(await response.json());
  } catch {
    throw new Error(`registration_invalid_response_http_${response.status}`);
  }
}

export async function beginRegistration(directory: string, domain: Brand = "feishu") {
  const environmentFile = join(directory, "env");
  if (
    existsSync(environmentFile) &&
    /^FEISHU_APP_ID=.+/m.test(readFileSync(environmentFile, "utf8"))
  ) {
    throw new Error("该实例已配置飞书应用，未启动新的注册流程");
  }
  const sessionFile = join(directory, "registration.json");
  if (existsSync(sessionFile)) {
    const previous = sessionSchema.parse(JSON.parse(readFileSync(sessionFile, "utf8")));
    if (previous.expiresAt > Date.now())
      throw new Error("已有未过期的扫码流程，请完成扫码后运行 poll");
  }
  const init = await registrationRequest(domain, { action: "init" });
  if (
    !Array.isArray(init.supported_auth_methods) ||
    !init.supported_auth_methods.includes("client_secret")
  ) {
    throw new Error("飞书当前注册入口不支持 client_secret，未创建应用");
  }
  const begin = beginSchema.parse(
    await registrationRequest(domain, {
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id",
    }),
  );
  const session: RegistrationSession = {
    domain,
    deviceCode: begin.device_code,
    verificationUrl: begin.verification_uri_complete,
    interval: begin.interval,
    expiresAt: Date.now() + begin.expire_in * 1000,
  };
  writePrivate(sessionFile, `${JSON.stringify(session)}\n`);
  const png = join(directory, "registration-qr.png");
  // Keep the returned authorization URL unchanged, including its query string.
  await QRCode.toFile(png, session.verificationUrl, {
    width: 360,
    margin: 3,
    errorCorrectionLevel: "M",
  });
  chmodSync(png, 0o600);
  return {
    status: "awaiting_scan",
    verificationUrl: session.verificationUrl,
    qrFile: png,
    expiresAt: new Date(session.expiresAt).toISOString(),
    intervalSeconds: session.interval,
  };
}

export async function pollRegistration(directory: string) {
  const sessionFile = join(directory, "registration.json");
  const session = sessionSchema.parse(JSON.parse(readFileSync(sessionFile, "utf8")));
  if (Date.now() >= session.expiresAt) return { status: "expired" };
  const resultFile = join(directory, "registration-result.json");
  const raw = existsSync(resultFile)
    ? (JSON.parse(readFileSync(resultFile, "utf8")) as unknown)
    : await registrationRequest(session.domain, {
        action: "poll",
        device_code: session.deviceCode,
        tp: "ob_app",
      });
  const ready = resultSchema.safeParse(raw);
  if (ready.success) {
    // Preserve a completed registration if writing config fails after a one-time credential response.
    writePrivate(resultFile, `${JSON.stringify(ready.data)}\n`);
    return saveRegistration(directory, session, ready.data);
  }
  const pending = z
    .object({
      error: z.string(),
      user_info: z.object({ tenant_brand: z.string().optional() }).optional(),
    })
    .parse(raw);
  if (pending.user_info?.tenant_brand === "lark" && session.domain !== "lark")
    session.domain = "lark";
  if (pending.error === "slow_down") session.interval += 5;
  writePrivate(sessionFile, `${JSON.stringify(session)}\n`);
  if (pending.error === "authorization_pending" || pending.error === "slow_down")
    return { status: "awaiting_scan", intervalSeconds: session.interval };
  if (pending.error === "access_denied") {
    session.expiresAt = 0;
    writePrivate(sessionFile, `${JSON.stringify(session)}\n`);
    return { status: "denied" };
  }
  if (pending.error === "expired_token") return { status: "expired" };
  throw new Error("registration_unexpected_status");
}

function saveRegistration(
  directory: string,
  session: RegistrationSession,
  result: z.infer<typeof resultSchema>,
) {
  const configFile = join(directory, "config.json");
  const domain = result.user_info.tenant_brand === "lark" ? "lark" : session.domain;
  const config = configSchema.parse({
    ...JSON.parse(readFileSync(configFile, "utf8")),
    feishuDomain: domain,
    allowedUsers: [result.user_info.open_id],
  });
  const environmentFile = join(directory, "env");
  const environment = existsSync(environmentFile) ? readFileSync(environmentFile, "utf8") : "";
  writePrivate(
    environmentFile,
    updateEnvironment(environment, {
      FEISHU_APP_ID: result.client_id,
      FEISHU_APP_SECRET: result.client_secret,
      FEISHU_BRIDGE_CONFIG: configFile,
    }),
  );
  writePrivate(configFile, `${JSON.stringify(config, null, 2)}\n`);
  rmSync(join(directory, "registration.json"), { force: true });
  rmSync(join(directory, "registration-result.json"), { force: true });
  rmSync(join(directory, "registration-qr.png"), { force: true });
  return {
    status: "configured",
    credentialsSaved: true,
    initialAccess: "scanner_only",
    configFile,
  };
}
