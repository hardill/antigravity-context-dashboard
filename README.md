# Antigravity Context Dashboard

一个**官方插件机制、纯只读、零第三方依赖、纯离线计价**的 Google Antigravity Sidecar 监控插件，用于在右侧辅助栏实时查看当前会话的上下文窗口占用、构成拆解、生成速度（TTFT / `tok/s` / 吞吐趋势）、离线 USD 参考费用、短间隔掉缓存异常检测、子智能体汇总、模型配额、近 53 周用量热力图以及历史对话全文检索。

> **安全声明**：本插件完全遵循 Antigravity 官方 `plugin` + `sidecar` 规范，**不开启 CDP 调试端口、不修改 `app.asar` 或任何客户端二进制文件、不发起任何外部 HTTP 请求**，所有数据均在本地通过只读 RPC 与本地 SQLite / JSONL 会话记录读取，不会上传任何数据。

---

## 核心功能

- **上下文监控（Context）**
  - **双上限进度条与构成拆解**：同时展示「压缩阈值（推荐上限）」与「模型物理窗口」，并从本地 SQLite `gen_metadata` 解析上下文各部分占用比例（System Prompt / Skills / Chat Messages 等）。
  - **压缩次数与本地 5 分钟缓存观察窗**：自动识别会话中的压缩事件，并基于最近一次请求时间显示本地估算缓存观察窗倒计时。
  - **生成性能与吞吐趋势**：展示最近一次调用的 **TTFT（首字延迟）**、流式生成速度（`tok/s`）、抗异常峰值速率（IQR 过滤），以及近期轮次的吞吐折线图。
  - **离线 USD 参考费用与掉缓存标红**：内置主流模型离线 Standard API USD 单价（支持「当前价 / 标准价」切换，无外部汇率/联网请求），自动检测短间隔缓存归零、骤降或持续未命中（自动排除压缩步骤）并标红提示。
  - **子智能体统计与本地分支快照导出**：汇总当前会话调用的 `invoke_subagent` 子会话用量与费用；支持选择截止轮次，将截断后的 Markdown 与 JSONL 快照导出至会话 `scratch/` 目录。
- **模型配额（Quotas）**
  - 实时读取当前账号下各可用模型的剩余配额百分比、窗口上限、压缩阈值及配额重置倒计时。
- **用量看板（History）**
  - 合并读取本机 Antigravity Desktop 与 CLI 的 `conversations/*.db`（`node:sqlite` 只读模式，不可用时自动降级为 `transcript.jsonl`）与历史会话日志。
  - 支持时间范围筛选（今日 / 近 24 小时 / 本周 / 本月 / 近 30 天 / 全部历史）、**12 周 / 53 周活跃热力图**（含异常日圆点标记）、**模型分布**、**项目分布**及可按模型/状态/掉缓存异常筛选的**请求明细**。
- **全文检索（Search）**
  - 对本地 Desktop 与 CLI 的历史对话正文、代码块、命令及输出进行全文检索，支持高亮片段复制与一键跳转到对应会话。
- **跨会话自动跟随 & 一行精简模式**
  - 支持「⚡ 自动跟随当前活跃会话」，切换或新建对话时自动同步；支持右上角 `▴ 精简` / `▾ 展开` 切换单行状态条与完整面板，并自动跟随 Antigravity 深浅色主题。

---

## 效果展示

### 1. 一行精简模式（折叠状态）
![一行精简模式](docs/images/04-compact-bar.png)

### 2. 上下文监控面板
![上下文监控面板](docs/images/01-context-tab.png)

### 3. 模型配额面板
![模型配额面板](docs/images/02-quota-tab.png)

### 4. 用量看板与 53 周热力图
![用量看板与 53 周热力图](docs/images/03-history-tab.png)

---

## 安装方式

本仓库根目录即为一个完整的标准 Antigravity 插件目录，无需编译或安装额外 npm 依赖，直接克隆到本机全局插件目录即可。

### 方法一：Git 一键克隆安装（推荐）

**Windows (PowerShell)：**
```powershell
git clone https://github.com/hardill/antigravity-context-dashboard.git "$env:USERPROFILE\.gemini\config\plugins\context-dashboard"
```

**macOS / Linux：**
```bash
git clone https://github.com/hardill/antigravity-context-dashboard.git ~/.gemini/config/plugins/context-dashboard
```

### 方法二：下载 ZIP 手动安装

1. 点击 GitHub 页面右上角 **Code -> Download ZIP** 下载源码压缩包。
2. 解压后，将文件夹重命名为 `context-dashboard`，放入全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\context-dashboard`
   - **macOS / Linux**：`~/.gemini/config/plugins/context-dashboard`

---

## 使用说明

1. **打开面板**：安装完成后，Antigravity 会自动发现并启用插件。可在右侧辅助栏打开 **Context Dashboard**，或在对话中让 Agent 打开 Context Dashboard 面板。
2. **切换会话**：下拉框默认选中 `⚡ 自动跟随当前活跃会话`，也可以手动选择任意历史会话查看。
3. **精简 / 展开**：点击右上角 `▴ 精简` / `▾ 展开` 按钮切换单行状态条与完整仪表盘（状态保存在本地）。
4. **管理插件**：可在 Antigravity 的 Customizations / Plugins 页面随时启用、禁用或卸载 `context-dashboard`。

### 更新与卸载

- **更新**：在插件目录执行 `git pull`，然后在面板点击刷新按钮（或禁用再重新启用插件使后台 Sidecar 进程重载）。
- **卸载**：在 Customizations 页面点击卸载，或直接删除 `~/.gemini/config/plugins/context-dashboard` 目录。

---

## 目录结构

```text
antigravity-context-dashboard/
├── plugin.json                              # 插件清单与 sidecar 入口声明 (v2.0.0)
├── assets/
│   └── logo.svg                             # 插件图标
├── skills/
│   └── context-dashboard/
│       └── SKILL.md                         # Agent 调用与面板导航指引
├── sidecars/
│   └── context_board/
│       ├── sidecar.json                     # Sidecar 运行配置 (SIDECAR_UI_ENTRYPOINT_AUX_PANE)
│       ├── package.json
│       ├── main.mjs                         # Sidecar HTTP 服务与 API 路由
│       ├── index.html                       # 面板页面结构
│       ├── styles.css                       # 自适应深浅色主题样式
│       ├── app.js                           # 前端交互、看板筛选与自动轮询逻辑
│       └── lib/
│           ├── protobuf.mjs                 # 本地 Protobuf 线格式解码器
│           ├── database.mjs                 # 只读 SQLite 会话数据库读取器
│           ├── pricing.mjs                  # 纯离线 USD 参考定价模块
│           ├── metrics.mjs                  # 速率、掉缓存异常、上下文拆解与子智能体指标
│           ├── ls-client.mjs                # 只读 Language Server RPC 客户端
│           ├── history-scanner.mjs          # 本地 Desktop + CLI 用量扫描与 53 周热力图
│           ├── transcript-search.mjs        # 本地对话全文检索
│           └── snapshot-export.mjs          # 本地分支快照导出器
└── docs/
    └── images/                              # README 展示截图
```

---

## 致谢与协议

- **开源协议**：[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）
- **参考致谢**：v2.0.0 中的本地 SQLite 解析、掉缓存异常检测、离线 USD 定价口径、全文检索与分支快照格式等无风险纯本地分析能力，参考并适配自开源项目 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（MIT License）。
