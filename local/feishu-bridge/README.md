# Paseo 飞书任务桥

检查结果和真实验证范围见 [VALIDATION.md](VALIDATION.md)。

## 接管现有飞书助手

使用独立的服务和 SQLite 状态目录，避免改动另一个飞书应用的路由或队列。部署模板在 `deploy/paseo-feishu-direct.service`。配置中启用 `direct` 后，`tasksDirectory` 指向飞书项目的实际目录，`direct.projectName` 是 Paseo 显示名。桥为每个飞书路由创建一个原生 Paseo 工作区，在入口会话内决定是否需要分派。目标项目由入口 `AGENTS.md` 选择，桥只接受 `direct.executionDirectories` 里登记的真实目录。

Git 执行项目可配置 `direct.executionBaseRef`，为每个新任务建立自己的 worktree。桥读取项目根的 `AGENTS.md` 交给执行会话，已关联的旧任务继续使用原会话及工作目录。`direct.executionModeId` 允许为执行会话指定与所用提供商匹配的模式。

入口及执行规则模板分别见 `examples/direct-AGENTS.md` 和 `examples/data-view-AGENTS.md`。如需续接旧任务，可在运行目录内的私有 `direct.handoverFile` 按原飞书路由提供标题、已核验摘要和既有执行会话关联。飞书用户、群策略和机器人凭据配置在服务运行文件里。

原生接话入口是 `native/main.js`，配合 `plugin/` 使用。部署模板从 `dist/main.js` 启动，将 `native/` 下的运行模块打包到该目录。插件和桥通过当前服务的 `control.sock` 通信。设置 `PASEO_FEISHU_CLIENT_MODULE` 指向主机部署的 Paseo SDK。

「在飞书回复」默认开启。发送时的选择跟随消息及其执行结果，关闭后本轮内容留在原 Paseo 会话。桥把两端的消息按同一聊天排队，已开始的飞书回合可以完成原消息的回复。

先运行 `dist/main.js --check` 验证原机器人身份和 Paseo 连接。确认旧入口的飞书回合处理结束后，停止它的连接并启动 `paseo-feishu-direct`。确认该服务出现 `feishu.ready` 后检查原机器人实际收发。回滚时先停止该服务，再恢复旧入口。

## Tasks 调度模式

未配置 `direct` 时，飞书消息进入 Tasks 调度会话。调度会话根据 Tasks/AGENTS.md 选择执行项目，任务由目标项目的独立 Paseo 会话处理，结束后回到调度会话汇总并回复飞书。

## 规则归属

`config.json` 只配置 Tasks 入口目录、连接地址、模型、并发和允许接入的用户/群。项目列表、目标目录、分派与澄清策略写在 **Tasks 目录的 AGENTS.md**。程序每次调度和汇总前重新读取，无须改代码或重启桥接服务。新增项目只改提示词。执行会话不注入调度提示词，遵守执行目录自己的项目指令。

调度器通过结构化动作返回 `reply / dispatch / followup / status / stop`。程序校验字段、工作目录和任务所属聊天，然后执行。`data-view` 只出现在示例提示词中。业务角色由提示词约束；这不是操作系统权限隔离。

会话是关联的独立会话，不建立 Paseo 原生 parent/child 关系。跨项目放置由显式工作目录决定，避免 Tasks 父会话的工作区或归档生命周期干扰执行会话。

## 会话与队列

- 私聊：应用、租户、私聊 ID。
- 普通群：应用、租户、群 ID、发送人；必须明确 @机器人，@所有人无效。
- 群话题：应用、租户、群 ID、原生 `thread_id`，参与者共享；普通引用的 `root_id` 不创建话题。
- SQLite 保存消息去重、调度会话、任务映射、进度与待发送结果；同一聊天串行，跨聊天受并发配置约束。
- 群内消息对群成员可见；Paseo 网页共享访问者也能查看调度和执行会话。分开上下文不代表文件或账号权限隔离。

`/new` 切换新调度上下文，不删除或停止旧任务。`/status` 列出本聊天任务。`/stop <任务ID>` 不经过排队，直接请求停止指定执行会话。

## 安装准备

推荐扫码创建独立的团队应用。服务器准备好私有配置目录、`config.json` 和包含 Paseo 密码的 `env` 后运行：

```sh
node dist/onboard.js begin /home/paseo-team/.config/paseo-feishu-bridge
```

命令输出授权链接、二维码文件路径和过期时间，不输出 device code 或应用密钥。用团队飞书账号扫码确认，需要组织审批时完成审批。随后运行：

```sh
node dist/onboard.js poll /home/paseo-team/.config/paseo-feishu-bridge
```

`awaiting_scan` 表示尚未完成，按返回的间隔再查询；`configured` 表示凭据和扫码账号允许列表已保存。然后运行下方预检并启动服务。过期后重新 begin。初始化不会启动 Hermes，不读取或改动个人机器人凭据。

注册流程参考 Hermes 的 init → begin → poll，使用飞书返回的原始授权 URL，不附加 Hermes 标记。配置文件以 0600 原子写入，已配置应用时拒绝隐式覆盖；完成后删除临时设备码和二维码。该流程创建的新应用归扫码账号所在组织，应用名称、可见范围与组织审批以飞书页面为准。

需要 Node >=22.13、Paseo 0.16.1 和飞书企业自建机器人。代码使用锁定的 Paseo SDK 0.16.1。独立服务不安装进 Paseo daemon，不需要重启正式 Paseo。

```sh
npm ci --workspaces=false --ignore-scripts
npm run typecheck
npm test
npm run build
```

复制 `examples/config.json` 到运行用户的私有配置目录，将 Paseo 地址改为实际监听地址。ego-l20 当前为 `ws://192.168.2.41:6767/ws`，不是 loopback。将 `examples/AGENTS.md` 复制到实际 Tasks 目录，替换 `{{DATA_VIEW_DIRECTORY}}`，已有 AGENTS.md 时人工合并，不覆盖其他指令。

在权限为 0600 的 EnvironmentFile 配置以下变量，绝不提交真实值：

```sh
FEISHU_BRIDGE_CONFIG=/absolute/path/to/config.json
FEISHU_APP_ID=your_app_id
FEISHU_APP_SECRET=your_app_secret
PASEO_PASSWORD=your_host_password
```

飞书接收 `im.message.receive_v1`，发送使用机器人身份的消息回复接口。飞书后台应启用机器人、长连接事件订阅，并授予所用私聊/群 @消息接收与发送权限。上线前核对用户、群的允许列表。这里直接使用飞书官方 Node SDK，不依赖 lark-cli 的另一个应用身份。

```sh
node dist/main.js --check
```

预检只核验提示词可读、Paseo 可连接、机器人身份可读取，不监听消息、不发送消息、不创建 Agent。普通启动省略 `--check`。按目标主机实际用户、Node 路径修改 `deploy/paseo-feishu-bridge.service`，预先建立 state 目录。unit 使用 flock 防止同一实例并行启动。

## 切换与回滚

不要让 Hermes 和本服务同时监听同一个应用；飞书长连接可能分摊投递。新应用可独立试用；复用原机器人需在验收后停止 Hermes 的该入口，再启动桥接服务。保留 Hermes 配置和历史。回滚时停止桥接，再恢复原入口。不要重启 Paseo。

退出只关闭桥接连接，Paseo 的执行任务继续运行。重启后只跟踪已确认发送的执行任务，不扫描或唤醒其他历史会话。发送或汇总过程中发生崩溃且无法确定是否已送达时，记录为 attention 并提示人工检查，不自动重新派发。

## 当前边界

- 支持文字和文字中的文件/文档链接；上传的文件、图片、语音、富文本当前明确提示暂不支持，不把它们伪装成已读取。
- 结果以分段文字回复，不含流式卡片。重试使用稳定 UUID，在飞书去重窗口内去重；超出窗口仍可能重复回复，执行任务不会因此重跑。
- 权限/问题确认在 Paseo 网页处理，桥接不自动批准；处理后继续跟踪。网页中手动开始的回合不会被桥接主动打断。
- 同一聊天的追加要求在当前任务结束后处理；`/stop` 可即时停止。多个任务共享项目目录时文件并不隔离，当前未自动创建 Git worktree。
- Hermes 历史、长期记忆、定时任务不自动迁移。

实现参考 dev-hk2 Hermes `bf0203a794` 的 `gateway/session.py` 和 `plugins/platforms/feishu/adapter.py`：会话分键、native thread 判定、明确 @过滤、官方 SDK 长连接。未复制其源码或凭据。
