# React First-Screen Handoff Example (`examples/react-first-screen`)

## 范围说明（Scope）

本目录是一个**隔离的 React 19 首屏接管（First-Screen Handoff）样例**，用于验证：
1. **无 JS 可读静态壳（`shell.html`）**：首屏即可见布局与草稿输入框，禁用状态下明确区分“布局可见”与“交互未就绪”。
2. **轻量引导器 + 异步 React 接管**：`client.ts` 不直接引入 React，异步加载 `reactApp` view 模块后通过独立 `createRoot` 挂载，并精确保留接管前在静态壳中输入的多字节草稿、焦点与选区；加载失败时保留静态壳与草稿并提供不整页刷新的重试入口。
3. **自动补加载 vs 按需模块**：`auto-outline` 与 `auto-shortcuts` 在 React 接管后自动延迟加载；`ondemand-inspector` 仅在用户点击后按需加载，三者均零宿主请求。
4. **DSH `0.2.2-rc.4` 确定性宿主能力**：通过 `POST /host/analyzeDraft` 调用真实 DSH 插件计算 UTF-8 字节数与 SHA-256 摘要（无模型调用、无静态假响应）。

> **诚实边界说明**：本轮交付仅覆盖 **React 首屏接管样例**，**不是**官方完整聊天 UI（streaming / 会话历史 / 多模态工作区）的端到端验收；所有 React 依赖均隔离在本目录的 `package.json` 与 `pnpm-lock.yaml` 中，不修改根仓 `package.json`。

## 可复制命令

### 1. 安装依赖（先根仓，再样例子包）

前置步骤——安装根仓工具链（不含 React，根仓 `package.json` / `pnpm-lock.yaml` 零 React 依赖）：

```bash
pnpm install --frozen-lockfile
```

全新机器 / 空 pnpm store 首次冻结安装样例子包（需访问公开 npm registry）：

```bash
pnpm --dir examples/react-first-screen install --frozen-lockfile --ignore-workspace
```

同一 pnpm store 已填充锁定包后的离线复跑：

```bash
pnpm --dir examples/react-first-screen install --frozen-lockfile --ignore-workspace --offline
```

退出码说明：
- `0`：冻结安装成功（首次冷装从公开 registry 下载锁定依赖写入 store；后续 `--offline` 从已有 store 离线复用）。
- `1`（`ERR_PNPM_NO_OFFLINE_TARBALL`）：空 store 下直接执行 `--offline` 预期失败；须先执行一次不带 `--offline` 的冻结安装。

### 2. 构建并注册（完整 React 首屏接管 + DSH `0.2.2-rc.4` 宿主）

```bash
pnpm exec tsx examples/react-first-screen/scripts/build.ts
```

可选参数：`--work-dir <dir>`、`--db <db.sqlite>`、`--origin <url>`。

### 3. 构建并注册（`shell-only` 基线对照）

```bash
pnpm exec tsx examples/react-first-screen/scripts/build.ts --shell-only
```

### 4. 启动只读本地 Dev Server

完整样例：

```bash
pnpm exec tsx examples/react-first-screen/scripts/dev.ts --port 8787
```

`shell-only` 对照：

```bash
pnpm exec tsx examples/react-first-screen/scripts/dev.ts --shell-only --port 8787
```

### 5. 运行浏览器黑盒 E2E 验收

```bash
pnpm exec playwright test tests/react-r8/react-first-screen.e2e.test.ts --retries=0
```

### 6. 可选：独立空 store 安装边界复验（依赖公开 registry）

```bash
node tests/react-install-r8/verify-clean-install.mjs
```

在隔离临时目录与空 store 下依次验证：空 store `--offline` 边界（退出码 `1`）→ 公开 registry 冻结冷装（退出码 `0`）→ 同一 store 离线复跑（退出码 `0`）。公开 registry 不可达时自动跳过冷装两步并输出未验证说明（脚本退出码 `0`）。
