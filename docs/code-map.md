# code-map.md — 代码级依赖索引

> **定位**：本文件是**代码级依赖索引**，补充 `docs/client/SDD.md` §1.2 的**系统级**架构图（进程 / 数据流 / 谁写哪个库）。
> 本文件只回答「**代码放在哪 / 哪个目录 import 了哪个目录**」，不复述任何架构与业务事实——架构以 `SDD.md` / `AGENTS.md` 为准，业务规则以需求文档为准。
> 所有图由 import 实测生成：`node scripts/scan-imports.mjs`（2026-12-11 扫描）。代码大改后重跑并同步本文件。
> §4-§6 面向 C#/.NET 背景读者：概念映射 / 阅读顺序 / 实操技巧，结论均来自本仓实测。

## 0. Monorepo 拓扑（npm workspaces）

```mermaid
graph LR
  C["packages/core（8 文件 · 零业务依赖）<br/>movingWeightedCost / RSI-MACD / kdj / bollinger / 插件契约"]
  B["apps/backend（Fastify · 143 文件）"]
  F["apps/frontend（React SPA · 95 文件）<br/>只发静态资源，不 import core"]
  TDX["tdx2db（Go 外部二进制）<br/>systemd timer 17:00"]
  B -->|import @invest/core| C
  F -.->|fetch /api/*（HTTP）| B
  TDX -->|写入| D[("DuckDB 行情层")]
  B -->|只读 · 批量 IN 查询| D
  B -->|读写（WAL）| S[("SQLite 业务层")]
```

实测结论：**前端 0 处引用 `@invest/core`**（AGENTS.md 硬约束，扫描验证通过）；前后端仅经 HTTP 通信。

## 1. 后端 `apps/backend/src`（143 文件）

文件分布：`services/` 104 · `routes/` 27 · `cli/` 4 · `config/` 3 · `lib/` 2 · `data/` 1 · `db/` 1 · `server.ts` 1

```mermaid
graph TD
  subgraph BE["apps/backend/src"]
    server["server.ts<br/>入口 ≈ Program.cs"]
    routes["routes/（27）<br/>index.ts 注册全部路由"]
    services["services/（104，枢纽）<br/>顶层 ~30 文件 + paper/ broker/ backtest/ patterns/ simulation/<br/>validator · pluginEngine · scheduler · backup · marketData ..."]
    db["db/（1）duckdb.ts<br/>DuckDB 只读访问 + 写哨兵 watcher"]
    config["config/（3）<br/>ConfigStore（SQLite + DDL）"]
    lib["lib/（2）<br/>envelope.ts · errorMessages.ts"]
    data["data/（1）<br/>etf-name-overrides"]
    cli["cli/（4）CLI 工具"]
  end
  core["packages/core<br/>纯算法 + 插件契约"]
  ext["npm：fastify · @fastify/cors · @fastify/schedule<br/>better-sqlite3 · @duckdb/node-api<br/>bcryptjs · pinyin-pro · toad-scheduler · node:*"]
  DUCK[("DuckDB 行情层（只读）")]
  SQLITE[("SQLite 业务层（WAL）")]

  server --> routes
  server -->|init| config
  server -->|init| db
  server -->|registerCronJobs| services
  routes -->|26| lib
  routes -->|25| services
  routes -->|19| config
  routes -->|7| db
  services -->|68（服务间互调）| services
  services -->|20| config
  services -->|18| db
  services -->|2| data
  cli --> services
  cli --> config
  cli --> db

  routes -.->|算法/类型复用| core
  services -.-> core
  cli -.-> core
  BE --> ext
  db -->|IN 批量查询| DUCK
  config -->|读写| SQLITE
  services -->|读写| SQLITE
```

**读法**：`services/` 是业务枢纽（占代码量约 73%）。任何功能的典型链路是 `routes/xxx.ts → services/xxx.ts → db + config + core`；路由层自己很薄，几乎不做逻辑。

**目录职责速查**

| 路径 | 职责 | 典型内容 |
|---|---|---|
| `server.ts` | 进程入口（≈ Program.cs） | 注册 CORS / ConfigStore / DuckDB 写哨兵 / 路由 / cron |
| `routes/` | HTTP 路由层（薄） | `index.ts` 统一注册；26 个业务路由，做参数校验 + 调 service + `lib/envelope` 包响应 |
| `services/` | 业务逻辑层（枢纽，约 73%） | `validator.ts`(C1-C12) · `pluginEngine.ts` · `scheduler.ts` · `marketData.ts` · `signalService.ts` · `backup.ts` · `auth.ts` … |
| `services/paper/` | 纸面交易 | 账户 / 持仓 / 成交 / 日结（11 文件） |
| `services/broker/` | 券商账单导入与对账 | 10 文件 |
| `services/backtest/` | 策略回测引擎 | 7 文件 |
| `services/patterns/` | K 线形态识别 | 双底 / 头肩等（5 文件） |
| `services/simulation/` | 模拟盘 profile 执行 | `runner.ts` |
| `db/` | DuckDB 只读访问 | `duckdb.ts`：按需开关 + tdx2db 写哨兵轮询 |
| `config/` | SQLite 连接与 DDL | `configStore.ts`（单例）· `comboSchema.ts` · `systemLogTypes.ts` |
| `lib/` | 路由层公共件 | `envelope.ts`（响应包络）· `errorMessages.ts`（错误码文案） |
| `cli/` | 手工运维脚本 | 资产分类同步 / 信号评级 / 形态扫描 / 信号重放 |
| `data/` | 静态字典数据 | ETF 名称覆盖表 |

## 2. 前端 `apps/frontend/src`（95 文件）

文件分布：`components/` 53 · `pages/` 20 · `indicators/` 9 · `api/` 4 · `store/` 2 · `theme/` 2 · `utils/` 2 · `App.tsx` · `main.tsx`

```mermaid
graph TD
  subgraph FE["apps/frontend/src"]
    main["main.tsx"]
    App["App.tsx<br/>路由 + 布局 + 主题"]
    pages["pages/（20）"]
    components["components/（53）<br/>KlineChart（运行时动态加载 klinecharts）<br/>KlineMiniChart 手写 Canvas（klineCanvas.ts）"]
    indicators["indicators/（9）<br/>基于 fast-technical-indicators"]
    api["api/（4）axios 封装"]
    store["store/（2）zustand"]
    theme["theme/（2）设计 Token"]
    utils["utils/（2）"]
  end
  extFE["npm：react · react-dom · react-router-dom<br/>zustand · axios · fast-technical-indicators<br/>klinecharts（K 线页动态 import，独立 chunk）"]
  BEAPI["后端 routes/（Fastify）"]

  main --> App
  App --> pages
  App --> components
  App -->|init| store
  App --> theme
  App --> api
  pages -->|16| api
  pages -->|16| components
  pages -->|19| theme
  pages -->|5| store
  pages -->|2| indicators
  components -->|47| theme
  components -->|18| api
  components -->|5| indicators
  components -->|4| store
  indicators --> theme
  api <-->|1+1（runtime 环）| store
  FE --> extFE
  api ==>|axios /api/*| BEAPI
```

**读法**：从 `main.tsx → App.tsx`（路由/布局）进入，再进 `pages/`。`theme/` 被引用最多（47 处，即设计 Token 消费方），不必深追。

**目录职责速查**

| 路径 | 职责 | 典型内容 |
|---|---|---|
| `main.tsx` | 入口 | 挂载 React + Router |
| `App.tsx` | 根组件 | 路由表（页面懒加载）+ 全局布局 |
| `pages/` | 路由级页面（20） | 一个 URL 一页；`paper/` 子目录 · `_shared.tsx` 公共片段 |
| `components/` | 可复用组件 + 前端领域逻辑（53） | 交易/持仓（`TradeFormModal` · `PositionCard` · `positionDomain`）· K 线套件（`KlineChart` · `KlineMiniChart` · `klineCanvas`）· 信号 · Admin 面板 · 通用 UI · hooks（`useAssetNames` 等） |
| `api/` | 后端访问层 | `client.ts`（axios）· `envelope.ts` · `errors.ts` · `errorMessages.ts` |
| `store/` | 全局客户端状态（zustand） | `user.ts`（登录态）· `watch.ts`（自选） |
| `indicators/` | 指标计算与图表适配 | `chartBars.ts` · `chartIndicators.ts`（klinecharts 自定义指标）· `kdj.ts` · `bollinger.ts` · `klineOverlays.ts` · `klinePatterns.ts` |
| `theme/` | 设计 Token | `tokens.ts` · `styles.ts` |
| `styles/` | 全局样式 | `global.css` |
| `utils/` | 纯工具函数 | `jwt.ts` · `path.ts` |

## 3. `packages/core`（8 文件）

```
src/index.ts             重导出全部公共 API（≈ 程序集的公共门面）
src/movingWeightedCost.ts  移动加权成本（golden 数据集逐位断言）
src/plugin.ts            插件接口契约（StrategyPlugin / ParamField 等）
src/indicators/          adapters · kdj · bollinger（基于 fast-technical-indicators）
```

- 零业务依赖；ESM + CJS 双格式输出。后端走 gitignored 的 `packages/core/dist`（CJS）。
- **改 core 后必须 `npm run build -w @invest/core`**，否则后端 `tsc` 类型不传导（AGENTS.md 记录的类型盲区）。

## 4. C#/.NET → TS + Node 概念映射

> 面向 C# 背景：语法大部分可直接迁移，先建立映射，再注意 4 个关键差异。

| C#/.NET | 本项目（TypeScript + Node） |
|---|---|
| `.sln` + `.csproj` | 根 `package.json` + 各 workspace 的 `package.json`（npm ≈ NuGet） |
| .NET Runtime | Node.js 22+（systemd 管理普通进程，无 IIS / Kestrel） |
| `class` / `interface` / 泛型 | 同名概念，语法几乎一致（含 `public/private`、`readonly`） |
| `async/await`、`Task<T>` | `async/await`、`Promise<T>`（无 `CancellationToken`） |
| 可空引用类型 `string?` | `string \| null` 或可选属性 `?`（仅编译期检查） |
| LINQ `Where/Select/Sum` | `.filter()/.map()/.reduce()` |
| `enum` | TS `enum` 或 `as const` 对象；项目里多用联合类型 |
| `namespace` / `using` | `import` / `export`，**一个文件即一个模块** |
| `Environment.GetEnvironmentVariable` | `process.env.XXX` |
| ASP.NET Core Minimal API | Fastify：`server.get('/api/x', handler)`（路由插件 ≈ middleware） |
| ADO.NET / Microsoft.Data.Sqlite | better-sqlite3：**同步 API** + `prepare().get/all/run()` |
| xUnit / NUnit | Vitest：`describe/it/expect`（≈ `[Fact]` / `Assert`） |
| WPF / Blazor | React + Vite（SPA 只发静态资源，与后端仅走 HTTP） |
| 内置 DI 容器 | 无 DI：手写单例 / 工厂 + `server.ts` 显式初始化（如 `ConfigStore` 单例） |

**4 个关键差异（最容易踩）**

1. **结构化类型**：TS 看「形状」不看类型名，形状一致即可互赋；`as` 只是编译期断言，不改变运行时行为。
2. **类型擦除**：interface / type 在运行时不存在，不能用于 `is` 判断或反射；需要运行时校验时写类型守卫函数。
3. **没有值类型**：数字统一 `number`（无 `int/long/decimal`），金额精度按既有算法口径处理。
4. **ESM 相对导入带 `.js` 后缀**：如 `import { ok } from '../lib/envelope.js'`，TS 编译期解析到 `envelope.ts`，照写即可（后端源码实测）。

## 5. 阅读顺序建议（C# 背景）

1. `packages/core/src`（纯算法、零框架，≈ 一个独立类库）——先读 `movingWeightedCost.ts` + `tests/fixtures/golden/`（移动加权成本 / RSI / MACD 逐位断言），建立信心。
2. 后端入口 `server.ts`（≈ Program.cs）→ `routes/health.ts`（最小链路：路由 → 服务 → DB）。
3. 跟一条真实调用链：`routes/signal.ts` → `services/signalService.ts` → `db/duckdb.ts` / `config/configStore.ts`；再横向看 `services/validator.ts`（C1-C12）与 `services/pluginEngine.ts`。
4. 前端：`main.tsx` → `App.tsx`（路由表 + 懒加载）→ 任选一页 `pages/` → 其调用的 `api/` 封装 → 回到后端对应路由。
5. 测试当规格读：`tests/unit/` 覆盖各 service（文件名多为功能 / 任务号），先看测试再读实现。
6. 需要系统级视图时回 `docs/client/SDD.md` §1.2；硬约束看 `AGENTS.md`。

## 6. 实操技巧

| 场景 | 做法 |
|---|---|
| 读不懂某个值从哪来 | VS Code 悬停看推断类型，`F12` 跳定义，全仓搜索 |
| 改完验证 | 只跑改动文件：`npx vitest run <file> --config apps/backend/vitest.config.ts`（前端换成 `apps/frontend/vitest.config.ts`）；全量回归交给 CI |
| 类型检查 | `npm run typecheck`；**改 core 后先 `npm run build -w @invest/core`**（后端 tsc 走 gitignored 的 dist） |
| 起后端调试 | `npm run dev`（默认 127.0.0.1:8080）；用隔离库 `SQLITE_DB_PATH=<临时路径>`；收尾按 AGENTS.md 四步杀进程树 |
| SQLite | better-sqlite3 是同步 API（不用 `await`）；语句一律 prepared（`?` 参数），禁止拼接 SQL |
| DuckDB | 只读、按需开关，禁止写入；批量取价用一次 `IN (...)`，禁止逐标的循环 |
| 前后端共享代码？ | 不共享：只走 HTTP + 契约；算法一致性靠 golden / 契约测试 |
| 看最新依赖方向 | 重跑 `node scripts/scan-imports.mjs`，同步本文件 |

## 7. 备注（实测发现，非规格）

- **调度器不是两套**：`@fastify/schedule`（server.ts 注册）与 `toad-scheduler`（services/scheduler.ts）是**上下层关系**——toad-scheduler 是 @fastify/schedule 的底层实现，scheduler.ts 直接用其 `CronJob + AsyncTask` 注册 4 段 cron（见该文件头 T21 注释）。
- **klinecharts 是运行时依赖，但按需加载**：`KlineChart.tsx` 在 React.lazy 的 K 线页 chunk 内用 `await import('klinecharts')` 动态加载（首屏不下载；`import type` 仅取类型）。库**只负责渲染**（蜡烛 / 十字光标 / 缩放 / overlay），指标值由前端算好经自定义 `calc` 灌入，避免与 core 双口径（DEC-11 推翻 U21 旧决策，SDD §2.5）。
- **手写 Canvas 只剩小图场景**：`KlineMiniChart`（持仓详情 Modal，T67）用 `klineCanvas.ts` 手绘，**故意不接 klinecharts**：避免把图表库拉进非 K 线页 chunk，并避免 components → pages 反向依赖（D-8 裁决 / T66 首屏不变量）。
- **`api/` ↔ `store/` 是真实 runtime 环**：`api/client.ts` 读 `store/user`（取登录 token），`store/watch.ts` 调 `api/*`。改动任一侧时注意影响面。
- **`routes/ → lib/` 26 处**：`envelope.ts`（响应包络）与 `errorMessages.ts`（业务错误码文案）是路由层公共件。
- **扫描口径**：只扫三个 `src`（跳过 `tests/`、`dist/` 等构建产物；`*.d.ts` 计入）；import 由 **TypeScript AST** 解析（注释 / 字符串里的 import 不计），`import type` / `export type` / `typeof import('x')` 等类型位置单独标注（脚本输出 runtime 与 type-only 分列），边上的数字为 import 该目录的文件数（含 type-only）。「前端 0 处引用 `@invest/core`」为**源码级**结论。
