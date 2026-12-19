# Langfuse 本地部署与 Agent 观测配置

本项目用于在 Windows 本地（Docker Desktop）独立部署 **Langfuse** 可观测性服务，并通过 Hook / 插件集中监控 **OpenAI Codex CLI**、**Antigravity**、以及可选的 **Claude Code** 的会话流量、Token 构成（Input / Output / Cache Read）与工具调用体积分布。

- **完全本地化**：所有服务仅绑定 `127.0.0.1`，代码与 Prompt 不出本机。
- **与 `what2eat` 零冲突**：独立 Docker Compose 项目名（`langfuse-local`），避开 `what2eat` 占用的 `3000`、`3001`、`4983`、`5432`、`9090` 等端口。
- **版本说明**：官方 `main` 分支的 `docker-compose.yml` 目前默认拉取 **Langfuse v4**（`LANGFUSE_IMAGE_TAG:-4`），并包含可选的 `langfuse-ai-gateway` 容器（共 7 个容器）。如需锁定为 v3，可在 `.env` 中新增 `LANGFUSE_IMAGE_TAG=3`。

---

## 目录结构

```text
d:\projects\langfuse\
├── docker-compose.yml              # 官方 Langfuse Docker Compose 编排文件
├── docker-compose.override.yml     # 本地覆盖配置（端口隔离、env_file、MinIO 外部地址）
├── .env                            # 本地实际环境变量（已随机生成密钥，勿提交 Git）
├── .env.example                    # 环境变量模板
├── .gitignore                      # 忽略 .env 与 hooks/state.json
├── hooks/
│   └── antigravity-to-langfuse.mjs # Antigravity Stop Hook 上报脚本（零外部依赖）
├── examples/
│   ├── antigravity-hooks.json      # Antigravity 全局 hooks.json 模板
│   ├── codex-config.toml           # Codex CLI config.toml 片段
│   └── codex-langfuse.json         # Codex CLI langfuse.json 凭证模板
└── README.md                       # 本说明文档
```

---

## 端口映射（零冲突隔离）

| 服务 | 容器内端口 | 宿主机映射 | 说明 |
| :--- | :--- | :--- | :--- |
| `langfuse-web` | `3000` | `127.0.0.1:3100:3000` | Web UI & Ingestion API（避开 `3000` / `3001`） |
| `minio` | `9000` / `9001` | `127.0.0.1:19090:9000`、`127.0.0.1:19091:9001` | 对象存储 API 与控制台（避开 Prometheus `9090`） |
| `langfuse-worker` | `3030` | **不映射宿主机** | 异步事件消费与入库 |
| `langfuse-ai-gateway` | `3031` | **不映射宿主机** | 官方可选网关（未配置密钥时处于 unconfigured 状态） |
| `postgres` | `5432` | **不映射宿主机** | 仅内部网络访问（避开 `what2eat` Postgres `5432`） |
| `clickhouse` | `8123` / `9000` | **不映射宿主机** | 仅内部网络访问 |
| `redis` | `6379` | **不映射宿主机** | 仅内部网络访问 |

---

## 启动与日常管理

> 前提：本机已启动 Docker Desktop，且 `docker compose version` 为 `v2.24+`（支持 `ports: !override` 语法）。

```powershell
cd D:\projects\langfuse

# 1. 检查合并后的编排配置与服务列表
docker compose config --services

# 2. 首次启动（后台运行）
docker compose up -d

# 3. 查看容器状态（等待全部变为 healthy / running）
docker compose ps

# 4. 平时不用时暂停 / 需要时恢复（保留数据）
docker compose stop
docker compose start

# 5. 升级官方编排文件与镜像
curl.exe -fsSL -o docker-compose.yml https://raw.githubusercontent.com/langfuse/langfuse/main/docker-compose.yml
docker compose pull
docker compose up -d

# 6. 彻底重置数据库与所有数据（慎用！会清空所有历史 Trace）
docker compose down -v
```

> **提示**：`LANGFUSE_INIT_*` 无头初始化变量**仅在首次空库启动时生效**。如需修改初始组织/项目/账号/API Key，请在重置数据卷（`docker compose down -v`）后重新启动。

---

## Web UI 登录与本地 API Key

启动完成后，浏览器访问 `http://localhost:3100`：

- **组织**：`Local Dev` (`local-dev-org`)
- **项目**：`Coding Agents` (`coding-agents`)
- **登录邮箱**：`admin@local.dev`
- **登录密码**：见本机 [`.env`](.env) 中的 `LANGFUSE_INIT_USER_PASSWORD`
- **Public Key**：`pk-lf-local-agents`
- **Secret Key**：`sk-lf-local-agents`
- **Base URL**：`http://localhost:3100`

*(如重新创建 `.env`，请参考 [`.env.example`](.env.example)，注意 Docker Compose `.env` 中不要给值加双引号。)*

---

## Agent 接入配置

以下操作均不会在本次生成中自动修改你的全局用户目录，请按需手动复制或合并。

### 1. OpenAI Codex CLI（Windows）

需要 Codex `0.143+` 与 Node.js `22+`。

1. 安装官方插件：
   ```powershell
   codex plugin marketplace add langfuse/codex-observability-plugin
   ```
2. 将 [`examples/codex-config.toml`](examples/codex-config.toml) 的内容合并到 `C:\Users\liu\.codex\config.toml`：
   ```toml
   [features]
   hooks = true

   [plugins."tracing@codex-observability-plugin"]
   enabled = true
   ```
3. 将 [`examples/codex-langfuse.json`](examples/codex-langfuse.json) 复制为 `C:\Users\liu\.codex\langfuse.json`。
4. 重启 Codex CLI；首次触发 Stop Hook 时，在 Codex 中通过 `/hooks` 确认并信任该 Hook。

### 2. Antigravity（Windows）

本仓库已提供零外部依赖的 Stop Hook 脚本 [`hooks/antigravity-to-langfuse.mjs`](hooks/antigravity-to-langfuse.mjs)：
- 每轮对话结束后增量读取 `transcriptPath` 新增的 JSONL 行，游标保存在 `hooks/state.json`。
- 上报 `trace`（按 `conversationId` 归入同一 Session，打上 `["antigravity", <workspaceName>]` 标签）、`generation`（含 `input` / `cache_read_input_tokens` / `output`）以及每个工具调用的 `span`（记录入参/返回体字符数与估算 Token）。
- 若本地 Langfuse 未启动，脚本会在 5 秒超时后静默跳过，不会阻塞 Antigravity，且 `stdout` 严格输出 `{}`。

启用方式：将 [`examples/antigravity-hooks.json`](examples/antigravity-hooks.json) 合并或复制到 `C:\Users\liu\.gemini\config\hooks.json`：

```json
{
  "langfuse-tracer": {
    "enabled": true,
    "Stop": [
      {
        "type": "command",
        "command": "node D:/projects/langfuse/hooks/antigravity-to-langfuse.mjs",
        "timeout": 15
      }
    ]
  }
}
```

如需临时关闭上报，只需将 `"enabled"` 改为 `false`。

**环境变量覆盖（可选）**：脚本优先读取 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`，其次回退到读取本目录 `.env` 中的 `LANGFUSE_INIT_PROJECT_*`。

**备选（Antigravity Python SDK / OTel）**：
```powershell
pip install "google-antigravity[otel]"
$env:OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:3100/api/public/otel"
$basicAuth = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("pk-lf-local-agents:sk-lf-local-agents"))
$env:OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic $basicAuth"
```

### 3. Claude Code（可选）

```powershell
claude plugin marketplace add langfuse/Claude-Observability-Plugin
claude plugin install langfuse-observability@langfuse-observability `
  --config LANGFUSE_PUBLIC_KEY=pk-lf-local-agents `
  --config LANGFUSE_SECRET_KEY=sk-lf-local-agents `
  --config LANGFUSE_BASE_URL=http://localhost:3100
```

安装后重启 Claude Code 生效。

---

## 验证步骤

1. **健康检查接口**：
   ```powershell
   Invoke-RestMethod http://localhost:3100/api/public/health
   ```
   预期返回包含 `status: "OK"` 的 JSON。

2. **Antigravity Hook 本地回放测试**：
   ```powershell
   '{"conversationId":"test-conv","transcriptPath":"C:\\path\\to\\transcript.jsonl","modelName":"gemini-4-neon-medium","cwd":"D:\\projects\\langfuse"}' | node D:\projects\langfuse\hooks\antigravity-to-langfuse.mjs
   ```
   预期：退出码为 `0`、`stdout` 严格为 `{}`，且 `hooks/state.json` 记录已上报行号。测试完成后如不需要可删除 `hooks/state.json`。

3. **UI 确认**：
   登录 `http://localhost:3100`，进入 **Coding Agents** 项目，检查 **Sessions / Traces** 中是否出现 `antigravity` / Codex 的记录及 Token / 工具体积明细。
