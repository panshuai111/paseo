# v0.1 验证记录 · 2026-11-25

## 代码检查

- 本目录 `npm run typecheck`、`npm run build` 通过。
- 仓库 `npm run lint -- local/feishu-bridge/src` 通过；使用仓库 format:files 格式化。
- 本目录 `npm test`：14 项通过，仅执行 src/bridge.test.ts；包含私有配置文件权限与保留已有环境配置的覆盖。
- 覆盖消息分键、原始/SDK 事件格式、@all 忽略、SQLite 重启去重、提示词热更新、调度执行汇总、发送失败重试、同聊天排队、执行等待恢复、不确定发送不重跑、跨聊天任务引用拒绝、权限等待和停止指令并发。

## 真实 Paseo 与 Codex 验证

dev-hk2 的现有 Paseo 0.16.1，Node 22.23.0。测试使用新建临时 Tasks 和 executor 目录，执行助手仅被要求回复固定标记，不修改业务文件；飞书输出由内存接收器承接。

- 调度会话：`c559aa50-4e76-4a50-ab9c-e168f975ee56`。
- 执行会话：`cd67a6ac-7aca-4993-a18b-f364a7c5042c`。
- 任务：`00855435-d99f-4c65-aa4f-566630f6c661`。
- 状态 completed，执行结果与最终调度回复均为 `BRIDGE_EXECUTOR_READY`。
- 两个临时工作区已在验证后精确归档，未重启 Paseo。

## 飞书预检

临时验证目录运行 `main.js --check`，使用 dev-hk2 现有应用凭据在进程内读取，未复制到代码或输出：

```json
{ "event": "preflight.ok", "botIdentityVerified": true, "paseoConnected": true }
```

预检不监听事件、不发送飞书消息。Hermes 网关保持运行。

## 团队部署

目标已确认为 ego-l20。程序位于 `/home/paseo-team/Projects/paseo-feishu-bridge`，实际 Tasks 指令已写入 `/home/paseo-team/Projects/Tasks/AGENTS.md`，目标项目目录为 `/home/paseo-team/Projects/data-view`。

运行用户为 paseo-team，复用 `/opt/paseo-team/runtime/node/bin/node`。配置目录权限 0700、env/config.json 权限 0600。扫码授权完成，凭据已保存；独立 systemd unit 已启用开机自启，状态 active/running，NRestarts=0。Paseo 服务未重启。

团队 Paseo 监听 `192.168.2.41:6767`，本机 loopback:6767 没有监听，因此配置采用实际内网地址。原 Paseo 的 PrivateTmp 会隐藏普通 /tmp 探针目录；团队 smoke 使用 HOME 下的独立临时目录。扫码初始化输出二维码和原始授权链接，不输出设备码或应用密钥；完成后临时设备码和二维码已从服务器删除。

团队真实模型 smoke 已通过：调度会话 `cdc4dd13-920e-4d61-a3bb-56446c76278d`，执行会话 `5ee2abf0-35ac-4c3f-a42d-0893b0545069`，任务 `0d0bafea-db83-4613-a762-6b9ec9e4e97d`。执行与最终汇总均为 `BRIDGE_EXECUTOR_READY`。测试工作区已自动归档，未向飞书发送消息。

授权后 main.js --check 返回 preflight.ok，Paseo 连接及新机器人身份核验成功。独立机器人当前名称“小助手”，日志出现 feishu.ready，长连接已建立。初始允许列表仅含扫码账号（1 个用户、0 个群）。尚待用户向新机器人发送首条真实消息完成飞书收发验收，未主动发送测试消息。dev-hk2 原 Hermes 未修改。
