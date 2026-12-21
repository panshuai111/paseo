# 部署 Paseo Enhanced

本文对应增强版 0.22.1。先在独立目录验证服务端和网页，再迁移已有实例。部署时记录实际提交号，生产环境用该提交重建。项目源码、运行状态和凭证分别存放。

`main` 维护稳定增强版，`upstream` 记录对应的官方版本，`feature/*` 用于开发，`release/*` 保留可部署的版本。下方使用发布分支。

## 1. 从源码构建

使用非 root 用户、Git、Node.js 22.20.0 或 24 LTS，以及 npm 10 或 11。本文在 Node.js 24.13.1 和 npm 11.8.0 上验证过构建。保留 Git 元数据，安装阶段会配置提交钩子。在目标系统上安装依赖，避免跨架构复制原生模块。

```bash
git clone --branch release/0.22.1-enhanced https://github.com/panshuai111/paseo.git
cd paseo
git rev-parse HEAD
npm ci
npm run build:server
npm run build:daemon-web-ui
node packages/cli/dist/index.js --version
test -s packages/server/dist/server/web-ui/index.html
```

命令行应报告 `0.22.1`。以服务端、CLI 和网页来自同一次构建为准。需要 Mac 客户端时，在具备 Xcode 工具链和签名配置的 Mac 上另跑 `npm run build:desktop`，产物在 `packages/desktop/release/`。内部试用的本地签名包不能当作已公证的发行包分发。

## 2. 隔离试运行

在第一个终端从仓库根目录执行。选一个未占用的端口，不复用现有服务的状态目录。第二个终端需要同一个 `PASEO_HOME`。

```bash
export PASEO_HOME="$(mktemp -d "$HOME/.paseo-check.XXXXXX")"
echo "$PASEO_HOME"
export PASEO_LISTEN=127.0.0.1:6771
export PASEO_WEB_UI_ENABLED=true PASEO_RELAY_ENABLED=false
node packages/cli/dist/index.js daemon run --home "$PASEO_HOME"
```

在第二个终端把第一行的目录换成上一步的输出。等服务就绪后执行。

```bash
export PASEO_HOME="$HOME/.paseo-check.EXAMPLE"
cli() { node packages/cli/dist/index.js "$@" --home "$PASEO_HOME"; }
cli daemon status
cli ls --all --global --json
cli provider ls
cli plugin ls
curl -fsS http://127.0.0.1:6771/ -o /dev/null
```

网页可能先于状态检查就绪。如果出现 `not_ready`，等待几秒再运行 `cli daemon status`。检查 `localDaemon: running`、`connectedDaemon: reachable` 和版本。打开网页，选择直接连接，主机填 `127.0.0.1`，端口填 `6771`，本地回环测试关闭 SSL。验证工作区、模型列表和一轮无副作用的对话。完成后按 Ctrl+C 停止测试实例。未安装或未单独登录的模型提供商可能不可用。

## 3. 独立服务

每个信任范围使用独立的系统用户、`PASEO_HOME`、端口和模型账号。服务账号只能访问自己需要的文件。将完整构建放入版本目录，用 `/opt/paseo/current` 指向选定版本。下面以 Linux systemd 为例，先按环境调整 Node 路径、用户和目录。

```ini
[Unit]
Description=Paseo Enhanced
After=network-online.target

[Service]
User=paseo
WorkingDirectory=/opt/paseo/current
EnvironmentFile=/etc/paseo/runtime.env
ExecStart=/usr/bin/node /opt/paseo/current/packages/cli/dist/index.js daemon run --home /home/paseo/.paseo
Restart=on-failure
TimeoutStopSec=60
UMask=0077
RuntimeDirectory=paseo
RuntimeDirectoryMode=0700
Environment=XDG_RUNTIME_DIR=/run/paseo
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

把单元保存为 `/etc/systemd/system/paseo.service`。以下为 `/etc/paseo/runtime.env` 的非敏感部分。通过本机的密钥管理方式另行写入随机的 `PASEO_PASSWORD`。文件由 root 持有，权限为 0600，不纳入版本控制。

```dotenv
PASEO_HOME=/home/paseo/.paseo
PASEO_LISTEN=127.0.0.1:6767
PASEO_WEB_UI_ENABLED=true
PASEO_WEB_UI_DIST_DIR=/opt/paseo/current/packages/server/dist/server/web-ui
PASEO_RELAY_ENABLED=false
PASEO_HOSTNAMES=localhost,paseo.example.com
```

确认端口空闲、密码已配置并替换示例域名后，首次安装运行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now paseo.service`。已有服务按下面的升级步骤操作。由服务账号使用同一状态目录检查 CLI，不要同时用 CLI 和 systemd 启动两个实例。

## 4. 远程访问和插件

- 同机反向代理向回环地址转发 HTTP 和 `/ws`，保留 Host 和 WebSocket 升级头。使用 HTTPS，限制访问来源。跨机代理只允许受信入口访问后端端口。
- 客户端直接连接填写域名、443、SSL 和独立密码。检查证书域名、无密码连接被拒绝、认证后的主机 ID 和工作区。不凭首页能打开判定接入成功。
- 启用目录插件前阅读[插件信任边界](plugins.md)。在状态目录的 `config.json` 合并 `pluginsEnabled: true` 和各插件的目录配置，使用绝对路径。每次升级核对路径和 `requirements.paseo`，用 `plugin ls` 检查运行状态。
- 回复建议位于 `local/reply-suggestions/plugin`。文件预览位于 `local/file-artifacts/plugin`，部署前查阅[系统依赖和文件权限](../local/file-artifacts/plugin/OVERVIEW.md)。该插件可访问服务账号在工作区外可读的文件，共享机器应先隔离账号。
- [飞书桥接](https://github.com/panshuai111/paseo-feishu/tree/855a40d2ec2eca985ab6a62ffc2117d0c749e6fa)单独部署。推荐配套提交 `855a40d2ec2eca985ab6a62ffc2117d0c749e6fa`，按该版本的 README 配置机器人、会话范围和消息回传。另有 [Hermes 会话插件](../local/hermes-feishu-sync/README.md)。同一个机器人仅启用一个收消息入口。

下面以回复建议为例。在隔离实例的 `$PASEO_HOME/config.json` 中合并以下配置，替换为实际路径。已有 `plugins` 时保留其他键。确认所有启用的插件都可信后，用第二节的 `cli reload` 和 `cli plugin ls` 检查 `reply-suggestions` 是否为 `running`。

```json
{
  "pluginsEnabled": true,
  "plugins": {
    "reply-suggestions": {
      "source": "directory",
      "path": "/opt/paseo/current/local/reply-suggestions/plugin",
      "enabled": true,
      "required": false
    }
  }
}
```

## 5. 升级与回滚

1. 先按第二节验证新版本。记录当前程序路径、版本和插件清单。用 `ls --all --global --json` 保存会话 ID 和状态，检查排队消息、终端任务、定时任务和桥接待投递项。清单可能含敏感信息，仅在私有目录保存。
2. 暂停新任务入口，等运行中的任务结束。需要中断时先获得使用方确认，记录原会话、最后成功步骤和外部副作用。默认不会自动续跑，见[会话恢复规则](agent-lifecycle.md)。
3. 停止旧服务后备份完整状态目录、服务配置和桥接数据库，保留权限以及 SQLite 伴随文件。确认备份可读。保留旧程序，不覆盖原目录。
4. 切换版本指针，更新插件路径，启动服务。复查第二节和第四节的项目，再比对会话 ID、定时任务及执行记录。空闲会话重启后可变为 `closed`，仍可继续。仅在核对任务未完成后才从原会话续接，避免重复投递。
5. 验收失败时先停新服务，另存切换后新增的数据。恢复旧指针、旧配置和配套快照后再启动。不要用旧程序直接打开已经迁移的新数据库。最后恢复桥接入口并核对投递状态。
