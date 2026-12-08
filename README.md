# Multi-Agent Orchestration & Autonomous Handoff Plugin (`multi-agent-handoff`)

为 **Antigravity** 设计的多智能体双向协同与自主兜底插件，深度打通 **Antigravity** 与 **DeepSeek Harness (`dsh`)**，并采用 **统一编排总线 (`OrchestratorBus`) + 标准化适配器 (`IAgentAdapter`)** 架构，支持即插即用接入 Codex、Claude Code、本地 OpenAI 兼容模型等任意第三方 AI。

---

## 一、 本机环境探测结果（已自动预填）

| 组件 | 探测结果 | 配置位置 |
| :--- | :--- | :--- |
| **Node.js 运行时** | `v24.22.1+`（原生支持执行 TypeScript，零第三方依赖） | `mcp_config.json` / `hooks.json` |
| **DeepSeek Harness CLI** | `dsh v0.2.1+`（默认读取 `DSH_COMMAND` 环境变量或 PATH 中的 `dsh`） | `agents.config.json` |
| **DeepSeek Harness 模式** | 支持 `headless --json -`（标准 CLI 静默模式）与 `web --no-open`（HTTP 模式） | `agents.config.json` (`transport: "cli"` / `"http"`) |
| **Antigravity 插件目录** | `~/.gemini/config/plugins/multi-agent-handoff/` | 全局插件自动发现目录 |

---

## 二、 架构与数据流转图

```mermaid
flowchart TB
    User([用户]) --> AGY[Antigravity 会话]
    AGY -->|主动: MCP delegate_to_peer_agent| MCP[MCP Server + 状态面板 ui://]
    AGY -->|被动: PostToolUse 连续报错 / Stop 异常中断| HOOKS[Lifecycle Hooks]

    MCP --> BUS[OrchestratorBus 统一编排总线]
    HOOKS --> BUS

    BUS --> CB[CircuitBreaker 熔断器<br/>max_hops / 超时 / 重复错误指纹]
    BUS --> LOCK[WorkspaceLockManager<br/>原子文件锁 .maoh-lock.json + Git Diff]
    BUS --> LOG[AuditLogger<br/>handoff-audit.jsonl + live-state.json]
    BUS --> RPC[HandoffCallbackServer<br/>127.0.0.1 HTTP RPC + Bearer Token]

    BUS --> REG[AdapterRegistry 适配器注册中心]
    REG --> A1[AntigravityAdapter]
    REG --> A2[DeepSeekHarnessAdapter<br/>dsh headless CLI / web HTTP]
    REG --> A3[CustomAgentAdapter<br/>Codex / Claude Code / OpenAI 兼容]

    A2 -->|反向交接: POST /handoff 或 [[HANDOFF_REQUEST]]| RPC
    RPC -->|反向接力| BUS
    CB -->|全部失败或超限| User
```

---

## 三、 核心特性

1. **双向静默兜底**：
   - **正向接管（Antigravity → DeepSeek Harness）**：支持主动调用 MCP 工具 `delegate_to_peer_agent`，以及 `hooks.json` 的 `PostToolUse`（连续报错达阈值自动提醒静默交接）与 `Stop`（捕获 `ERROR` / `MAX_INVOCATIONS` / `MAX_TOKEN_BUDGET_EXCEEDED` 自动静默拉起 DeepSeek Harness 接力）。
   - **反向回传（DeepSeek Harness → Antigravity）**：通过本地 HTTP RPC 回调通道（`MAOH_CALLBACK_URL` + `MAOH_CALLBACK_TOKEN`）与结构化文本标记 `[[HANDOFF_REQUEST]]...[[/HANDOFF_REQUEST]]` 双通道，将中间产物与瓶颈无缝交回 Antigravity。
2. **标准化 `HandoffPayload`**：自动采集 `task_id`、`original_goal`、`workspace_context`（含 `git branch`、`modified_files`、`git diff`）、`attempt_history`、`handoff_reason`、`hop_count`。
3. **熔断与防死循环保护**：内置 `max_hops`（默认 4）、单次执行超时（默认 180s）与归一化错误指纹重复检测；仅当熔断触发时生成 `HumanInterventionReport` 汇总请求人工介入。
4. **共享工作区原子锁**：通过 `fs.open(..., 'wx')` 原子创建 `.maoh-lock.json`，防止并发写冲突，自动记录每次交接修改的文件。
5. **侧边栏状态面板与审计日志**：`check_handoff_status` 工具内置 Antigravity MCP App 侧边栏（`aux_pane`），实时展示 `当前执行者：DeepSeek Harness | 交接次数：1/4` 与完整 `handoff-audit.jsonl` 协同时间线。

---

## 四、 运行端到端联调测试

```powershell
node --test tests/e2e-handoff.test.ts
```

---

## 五、 如何接入第 3 个 AI（如 Codex / Claude Code / 本地模型）

**无需修改核心调度逻辑（`OrchestratorBus`）**，只需两步：

### 方式 A：零代码接入（推荐，复用 `CustomAgentAdapter`）
1. 打开 `agents.config.json`，将内置的 `codex-cli`、`claude-code` 或 `local-openai-compatible` 项的 `"enabled"` 改为 `true`（或新增一项）：
   ```json
   {
     "id": "codex-cli",
     "name": "Codex CLI",
     "kind": "cli-generic",
     "enabled": true,
     "priority": 80,
     "capabilities": ["coding", "debugging", "testing"],
     "transport": "cli",
     "cli": {
       "command": "codex",
       "args": ["exec", "-"],
       "input_mode": "stdin"
     }
   }
   ```
   > 若接入 OpenAI 兼容接口（如 Ollama / vLLM / OpenRouter），将 `"kind"` 设为 `"openai-compatible"`、`"transport"` 设为 `"http"`，配置 `http.base_url`、`http.model` 和 `http.api_key_env` 即可。
2. 将新 Agent 的 `id` 加入 `fallback_chain`（例如 `["deepseek-harness", "codex-cli", "antigravity"]`），保存即生效。

### 方式 B：编写自定义适配器（特殊协议/SDK）
1. 在 `src/adapters/` 下新建 `my-agent-adapter.ts`，继承 `BaseAgentAdapter` 并实现 `healthCheck()`、`execute(taskPayload)`、`cancel(taskId)`。
2. 在 `src/core/adapter-registry.ts` 中调用 `this.registerFactory('my-agent', (entry) => new MyAgentAdapter(entry))`。
3. 在 `agents.config.json` 中添加对应条目并加入 `fallback_chain`。
