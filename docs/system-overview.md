# InvestAssistant 系统说明书（功能 · 架构 · 组件）

> **性质**：派生导航文档（总览层）。本文只回答「系统有什么、在哪、怎么连」，**不定义**业务规则与技术契约——口径冲突时以权威源为准：业务规则 `docs/client/Requirements_simplified.md`（V3 外）/ `InvestAssistantV3_NewRequirements.md`（V3）；交互 `PRD.md` / `PRD_v3.md`；技术契约 `SDD.md` / `SDD_v3.md`；行情层结构 `docs/tdx2db_schema.md`；任务与排期 `code_implementation_plan_v2.md` / `_v3.md`。
> **基线**：`main` `9535ffb`（2026-12-14，含 PR #225）。代码清点来源：路由/页面/服务/插件/调度/建表语句实测（见各表）。
> **维护规则**：新能力合入时同步更新 §2 对应行与 §7；数字（任务数、插件数、路由数）以代码清点为准，勿抄旧数。

---

## 1. 系统定位与边界

InvestAssistant 是**单人使用的 A 股投资辅助 Web 系统**：浏览器访问 React SPA 前端，Fastify 后端部署在单台服务器上并仅监听 `127.0.0.1:8080`，启用 HTTPS 时经 Caddy 以域名同域提供 `/api/*` 与静态前端（行情自动更新 → 策略信号 → 手工/券商导入交易记账 → 持仓与收益复盘 → 策略有效性与模拟回测，全链路在部署主机上闭环），不做实盘下单、不做分钟线/盘中信号（V4 候选）。

硬边界（详见 `AGENTS.md`）：

| 维度 | 约束 |
|---|---|
| 监听与入口 | Fastify 仅绑定 `127.0.0.1:8080`（不直接对外）；CORS 仅放行 Vite 开发源 `127.0.0.1:5173` / `localhost:5173`；生产环境由 Caddy（启用 HTTPS 时）以域名同域托管 SPA 静态产物并反代 `/api/*` 到 Fastify，开发环境前端为 Vite dev 5173 |
| 数据 | 三库分离：业务库 SQLite（可写、不可重建）、回测/纸面库 SQLite（`backtest.db`）、行情库 DuckDB（Node 只读、tdx2db 写、快照发布） |
| 行情写入 | 仅 tdx2db Go 二进制（systemd timer 17:00）；Node 进程对 DuckDB 只有 SELECT |
| 插件沙盒 | 自定义插件仅 `.js`、目录受限、`execute()` 50ms 硬限（不含行情 IO）、禁 eval/网络/文件系统 |
| 删除 | 业务记录一律软删除（`is_deleted`），禁物理删除 |

---

## 2. 功能说明书

### 2.1 能力域全景表

每行 = 一个能力域的完整链路（前端页面 → 后端 API → 核心服务 → 数据/调度）。端点清单以 `apps/backend/src/routes/*.ts` 实测为准（27 个文件，含 `index.ts` 注册文件）；页面以 `apps/frontend/src/App.tsx` 路由为准（16 条业务路由 + `/login` + 404 页，页面文件 18 + `_shared`）。

| 能力域 | 功能 | 前端页面（路由） | 后端 API（组） | 核心服务 | 数据落点 |
|---|---|---|---|---|---|
| 账户与权限 | 登录、注册（首用户 admin）、刷新令牌、角色管理 | `/login`、管理员页 `/admin` | `auth.ts`、`admin.ts`（users/role） | `services/auth.ts` | `user_account` |
| 持仓与记账 | 交易录入（7 类型+成交时间）、持仓聚合、除权同步、资产快照、今日动态 | 仪表盘 `/`、交易录入 `/trade` | `trade.ts`（含 `/api/holding`）、`exDividend.ts`、`assetStat.ts` | `positionCalculator`、`exDividendSync`、`assetStat` | `user_trade_record`、`user_asset_rel`、`user_asset_stat` |
| 复盘 | 交易流水、复盘编辑（买/卖逻辑分离、情绪 5 档）、交易对视图、三口径收益 | 交易复盘 `/review`、收益 `/portfolio/return` | `review.ts`（yield/trades/pairs）、`portfolio.ts` | `reviewPairs`、`portfolioReturn` | `user_trade_record` 复盘列 |
| 标的发现 | 条件选股（filter 插件+公共过滤）、候选池、批量加入、迁移标记 | 条件选股 `/stockscan`、候选池 `/candidates` | `stockscan.ts`、`candidate.ts`、`candidates.ts`、`watch.ts` | `candidateService`、`marketData` | `user_asset_rel`（watch/candidate） |
| K 线与图表 | 四复权 K 线（index/block/bstock 四值等价不复权走基表，T70 收口）、前端算指标、交易标记（4 类复权价）、形态识别标注、叠加标注 | K 线图 `/kline` | `kline.ts`、`pattern.ts`、`klineOverlay.ts` | `klineTrades`、`patterns/*` | `user_kline_overlay`（标注）；信号标记读 `user_strategy_signal` |
| 策略信号 | 12 内置插件 + 自定义插件、组合策略（AND/min）、信号生成/分级/冷却/过期、两 Tab 分组视图、采纳/忽略/关联交易、触发快照 | 策略信号 `/signals`、设置页组合 Tab `/settings` | `signal.ts`（含 snapshot/adopt/ignore/link-trade）、`plugin.ts`、`combo.ts` | `pluginEngine`、`comboStrategy`、`comboEvaluator`、`signalService`、`signalReplay` | `user_strategy_signal`、`strategy_combo(_condition)`、`user_plugin_config` |
| 策略研究 | 信号有效性评估（多周期/超额/采纳率分列/CSV）、回测引擎与 CLI、参数寻优、模拟回测（固定起点+17:15 日更）、纸面账户（影子跟随+决策理由） | 策略有效性 `/strategy/effectiveness`、模拟回测 `/simulation`、纸面账户 `/paper` | `strategy.ts`（effectiveness/outcome）、`simulation.ts`、`paper.ts` | `strategyEffectiveness`、`backtest/*`、`simulation/runner`、`paper/*` | `backtest.db`（bt_*、simulation_profile、paper_*） |
| 券商导入对账 | 文件解析（探测/编码/映射）、事实层三表、事件归一化（13 种）、跨文件去重回填、资金校验、对账报告与差额归因、批量/逐条补录、现金类建模（逆回购/货币 ETF） | 导入向导 `/broker/import`、对账报告 `/broker/reconcile` | `brokerImport.ts`、`brokerReconcile.ts` | `broker/*`（brokerParser/brokerImport/eventNormalize/brokerReconcile/brokerFundCheck/brokerReconcileReport/brokerConfirm/brokerCashModel） | `broker_trade_record`、`broker_import_batch/template`；补录写 `user_trade_record` |
| 资产分类与标的字典 | 风险/现金自动分类（规则+人工修正优先）、标的字典快照同步、拼音/免前缀联想 | 全站 `SymbolAutocomplete` 共用 | `symbolSearch.ts`、`admin.ts`（symbol-dict/refresh） | `assetClass`、`assetClassSync`、`symbolDict`、`assetCode` | `asset_class`、`symbol_dict` |
| 组合体检 | 单票占比/前十集中度（分母排除现金类）/现金比例/最大回撤、行业分布（板块口径标注） | 组合体检 `/portfolio/risk-check` | `portfolioRisk.ts` | `portfolioRisk` | 只读聚合（业务库+行情层） |
| 数据运维 | C1–C12 数据校验、17:00 更新归集、手动补跑/回放、双库备份恢复、系统日志、最新行情日展示、企微告警 | 管理员 `/admin`、仪表盘横幅 | `dataCheck.ts`、`admin.ts`、`health.ts` | `validator`、`quoteUpdateStatus`、`quoteRerun`、`backup`、`alert`、`logger` | `system_log`、备份目录 parquet/SQLite |

### 2.2 核心业务闭环（收盘后链路）

```text
17:00 systemd timer → tdx2db 写 live 库（失败自动重试 1 次）
     → quotes-update 发布只读快照（结构门 → 原子替换 → 代际标记；硬失败自动回退 .prev）
17:01 Fastify cron → 更新结果归集写 system_log → C1-C12 数据校验（失败/未触发留 ERROR，绝不假绿）
17:02 → 插件信号生成（标的域批量预取 1 次 IN 查询 → 逐标的执行 → 组合求值 → 落库 → 定级/冷却 → 回填 sub_category、snapshot_json）
17:03 → 除权事件同步（raw_gbbq → 持仓成本摊薄）
17:04 → 纸面账户日更（结算 T → 影子决策 T+1，含 onFill 历史回放保真）
17:05 → 双库备份（SQLite 恒常；DuckDB 五对象 parquet 受 ENABLE_QUOTE_BACKUP 控制）
17:15 → 模拟回测日更（子进程串行跑启用 profile，跳过已最新）
```

盘中/盘后人工链路：看仪表盘今日动态 → K 线查形态/标记 → 信号页两 Tab 看结论 → 交易录入（可从信号预填）→ 复盘补理由/情绪 → 周末看有效性页与模拟回测。

### 2.3 内置插件清单（12 个，`pluginEngine.ts` 的 `builtinPlugins` 实测）

| 类别 | 插件 |
|---|---|
| monitor（10） | `rsi_oversold`（momentum）、`macd_cross`（trend）、`support_breakdown`（trend）、`boll_reversion`（volatility）、`engulfing_reversal` / `star_reversal` / `piercing_darkcloud`（pattern）、`volume_price_breakout` / `volume_stall`（volume）、`position_risk_alert`（risk，需持仓快照） |
| filter（2，仅选股扫描） | `ma_bullish_alignment`（trend）、`volume_breakout`（volume） |

> 子分类六档：trend / momentum / volatility / volume / pattern / risk（+ `custom` 兜底）；`risk` 类信号在读取侧（Top5/持仓徽标）被排除。

### 2.4 关键口径索引（只给指针，不复述）

| 口径 | 权威源 |
|---|---|
| 移动加权成本 / 送股分红语义 / 双口径盈亏 | `InvestAssistantV3_NewRequirements.md` §3.4、SDD_v3 §7.3、`packages/core/src/movingWeightedCost.ts` |
| 三口径收益率、费用模型（源文件优先、反算标记） | Requirements V3 §3.5.5 / §5.4，SDD_v3 §9.5、`user_fee_config` / `fee_estimated` |
| 信号分级/冷却/过期、分组视图细则 | Requirements V3 §4.5、SDD_v3 §10.4.4、ADR-027/029（T154/T157） |
| 触发快照载荷 v1 | SDD_v3 §10.4.1「T134 触发快照」条 |
| 组合 AND + strength=min、跨境 fail-closed | SDD_v3 §10.4.1/§10.4.3、ADR-030（路线 A） |
| 纸面保真（onFill 回放）、数据质量过滤 | ADR-025（A1）、ADR-032（T156/T159） |
| 模拟回测固定起点/覆盖语义 | Requirements V3 §5.4、SDD_v3 §9.10、ADR-033 |
| 行情快照发布/回退/代际重载 | ADR-034、SDD_v3 §V3.17、文件 §4.6 门槛 |
| C1–C12 定义与执行参数 | `Requirements_simplified.md` §7.1、SDD §5.7 |

---

## 3. 架构图（部署与运行时拓扑）

```mermaid
flowchart LR
    subgraph Client["浏览器（单人）"]
        SPA["React SPA<br/>Vite build 产物"]
    end
    subgraph Host["服务器主机（OCI 云服务器 · systemd 管理）"]
        Caddy["Caddy（可选，HTTPS 时）<br/>/api 反代 · SPA 托管兜底"]
        FE["Fastify 后端 :8080<br/>127.0.0.1 only"]
        TDX["tdx2db Go 二进制<br/>17:00 timer"] 
        PUB["quotes-update<br/>flock · 发布 · 回退"]
        CRON["后端内置 cron<br/>17:01–17:15 六段"]
        subgraph DBs["三库"]
            SQLITE[("SQLite 业务库<br/>business.db")]
            BTDB[("SQLite 回测/纸面库<br/>backtest.db")]
            LIVE[("DuckDB live<br/>quotes.live.duckdb<br/>仅 tdx2db 写")]
            SERVE[("DuckDB 只读快照<br/>quotes.duckdb<br/>读者")]
        end
    end
    EXT["外部数据源<br/>通达信行情 · Tushare/东财（校验用）"]
    SPA -->|"静态资源"| Caddy --> FE
    FE -->|"REST /api"| SQLITE
    FE --> BTDB
    FE -.->|"只读 SELECT"| SERVE
    EXT --> TDX --> LIVE
    LIVE -->|"COPY → 校验 → 原子替换"| PUB --> SERVE
    CRON -.->|"触发校验/信号/除权/纸面/备份/模拟回测"| FE
    FE -.->|"每日 CD（SSH 部署）"| Host
```

要点：读者永不直读 live（写窗口不阻塞查询）；快照模式未开启时 `quotes-update` 自动退化直写 serve（旧模式）；备份在 17:05（快照发布后执行，读 serve）。

---

## 4. 组件关系图（代码结构与依赖）

```mermaid
flowchart TD
    subgraph FE["apps/frontend（Vite+React+TS，仅经 HTTP）"]
        PAGES["18 页面文件 + _shared<br/>Dashboard/Kline/Signals/<br/>Broker*/Paper/Simulation 等"]
        COMP["组件层<br/>Dialog 系/ComboEditor/<br/>AssetLink/表格组件"]
        API["api/client<br/>envelope + 错误映射"]
        PAGES --> COMP
        PAGES --> API
    end
    subgraph BE["apps/backend（Fastify + better-sqlite3）"]
        ROUTES["routes/ 27 文件<br/>按域分文件"]
        SVC["services/ 30 顶层文件<br/>递归 104（含子系统）"]
        DBL["db/duckdb.ts<br/>只读连接+代际重载"]
        CFG["config/configStore<br/>DDL/迁移/单例"]
        ENGINE["pluginEngine<br/>沙盒执行·50ms·预取共享"]
        COMBO["comboStrategy<br/>组合求值接入"]
        PAPER["paper/*<br/>影子账户"]
        SIM["simulation/runner<br/>子进程回测"]
        BROKER["broker/*<br/>导入·对账·补录"]
        BT["backtest/*<br/>引擎·寻优·归因"]
        ROUTES --> SVC
        SVC --> ENGINE
        SVC --> COMBO
        ENGINE --> COMBO
        SVC --> PAPER
        SVC --> SIM
        SVC --> BROKER
        SVC --> BT
        SVC --> DBL
        SVC --> CFG
    end
    subgraph CORE["packages/core（零业务依赖）"]
        COREALG["移动加权成本·RSI/MACD/KDJ·<br/>插件契约类型·golden 对齐"]
    end
    API -->|"fetch /api/*"| ROUTES
    SVC -.->|"后端引用（dist）"| COREALG
    ENGINE -.->|"类型契约"| COREALG
    FE2["前端浏览器端算指标副本<br/>与 core golden 逐位一致"] -.-> COREALG
```

依赖规则：`apps/frontend` **禁止** import `packages/core`（同算法双端一致靠 golden 数据集在 CI 验证）；后端经构建产物 `packages/core/dist` 引用（无 tsconfig paths，改 core 必须先 build）。完整 import 级索引见 [`code-map.md`](./code-map.md)（由 `scripts/scan-imports.mjs` 生成/可复跑）。

调度与子系统关系（文字版比图更准）：`services/scheduler.ts` 注册六段 cron（17:01 校验 `validator`、17:02 信号 `pluginEngine.executeAllPlugins`→`persistSignals`→定级冷却、17:03 除权 `exDividendSync`、17:04 纸面 `paper/decision+settle`、17:05 备份 `backup.runFullBackup`、17:15 模拟 `simulation/runner` 子进程调回测 CLI）；手动触发（Admin）与补跑（`quoteRerun`）复用同一编排函数。

---

## 5. 数据地图

### 5.1 业务库 SQLite（可写、不可重建；DDL 在 `configStore.ts` + `comboSchema.ts`，契约见 SDD §11 / SDD_v3 §11）

| 表 | 职责 |
|---|---|
| `user_account` | 用户与刷新令牌（admin/user） |
| `user_trade_record` | 交易流水（7 类型、券商维度、复盘字段、费用预估标记）；唯一性双轨：手工部分唯一索引 + 导入容忍同秒多笔 |
| `user_asset_rel` | 标的关注关系（watch/candidate；hold 派生已废弃 ADR-028，持仓以交易流水实时计算为准） |
| `user_asset_stat` | 资产快照（双口径：市值法/成本法） |
| `user_strategy_signal` | 信号行（分级/过期/冷却/采纳/关联/触发快照 `snapshot_json`） |
| `strategy_combo` / `strategy_combo_condition` | 组合策略配置与条件（`config_version` 递增规则见 SDD_v3 §10.4.1） |
| `user_plugin_config` | 插件启停与用户参数 |
| `asset_class` | 标的分类（risk/cash；规则命中 `rule_hit` + 人工修正优先） |
| `symbol_dict` | 标的字典快照（名称+拼音首字母，行情层只读同步） |
| `broker_trade_record` / `broker_import_batch` / `broker_import_template` | 券商事实层（原始行留存 `raw_row_json`、幂等键、撤销只软删事实层批次） |
| `user_fee_config` | 费率配置（佣金/最低佣金/印花税/过户费，按券商/资产类） |
| `user_kline_overlay` | K 线手动叠加标注 |
| `system_log` | 全局日志出口（校验/插件执行/行情更新/备份均落此表；脱敏在 `logger.ts` 唯一入口） |

### 5.2 回测/纸面库 SQLite（`backtest.db`，与业务库同目录）

回测表族 `bt_run/bt_equity/bt_trade/bt_round_trip/bt_attribution/bt_trial/bt_skipped/bt_metric` + `simulation_profile`（模拟回测画像）；纸面表族 `paper_account/paper_position/paper_order/paper_equity/paper_fee_config`。备份走 `backupBacktestDb` 热备份（PA-15）。

### 5.3 行情层 DuckDB（只读快照，结构以 `docs/tdx2db_schema.md` 为准，代码只读）

| 对象 | 用途 |
|---|---|
| `v_stock_qfq/bfq/hfq`、`v_etf_qfq/bfq/hfq` | 前/后/不复权日线视图（按 `raw_symbol_class.class` 分流） |
| `raw_kline_daily` | 原始日线基表 |
| `raw_gbbq` | 除权除息事件（17:03 同步源） |
| `raw_holidays` | 节假日（交易日判定） |
| `raw_symbol_name` / `raw_symbol_class` / `raw_basic_daily` | 名称/分类/市值（字典同步、选股过滤、分类权威源） |
| `raw_tdx_blocks_info/member` | 通达信板块（行业分布近似口径，须标注） |

### 5.4 备份产物

业务库每日 SQLite 热备份（30 天）；行情五对象 parquet（`QUOTE_BACKUP_OBJECTS`，7 天，受 `ENABLE_QUOTE_BACKUP` 控制）；回测/纸面库热备份。恢复：SQLite 走 `restoreSQLiteBackup` 白名单校验；行情 parquet 为运维恢复材料（`COPY ... FROM`），无产品内一键恢复。

---

## 6. 配置与运维速查

- **环境变量**（模板 `.env.template`，生产文件 `/opt/invol/IA_Prod/.env.local`）：必填 `JWT_SECRET`；路径类 `SQLITE_DB_PATH`、`DUCKDB_PATH`（serve 快照）、`BACKUP_DIR`；快照模式三件套 `TDX2DB_DBURI`/`QUOTES_SNAPSHOT_MODE=1`/`DUCKDB_GENERATION_FILE`；开关类 `ENABLE_QUOTE_BACKUP`；可选 `TUSHARE_TOKEN`（C11/C12）、`PLUGIN_ALLOWED_PATH`、`WECOM_WEBHOOK_URL` 及告警重试项。
- **systemd**：`invest-assistant.service`（后端）、`tdx2db.service` + `tdx2db-update.timer`（17:00）、`invest-alert@.service`（进程失败告警）；Caddy（可选，启用 HTTPS 域名时同域托管 SPA 并反代 `/api/*`，80→443 跳转）；每日定时 CD（CI 门禁绿后 SSH 部署）。细节见 [`deploy.md`](./deploy.md)。
- **端口**：后端 8080（可 `PORT` 覆盖，仅绑定 `127.0.0.1`）、Caddy 80（301→HTTPS）/443（启用 HTTPS 时）、Vite dev 5173、测试段 51100/51102、51200–51999（见 AGENTS.md）。
- **测试基建**：Vitest 2.1.x 三端统一；行情三档（mini/ci/full，见 ADR-008）；前端入口 `npm run test -w @invest/frontend`。

---

## 7. 文档地图（已有体系索引）

| 文档 | 回答什么 | 何时读 |
|---|---|---|
| `docs/client/Requirements_simplified.md` / `InvestAssistantV3_NewRequirements.md` | 业务规则与不变量（WHAT） | 改任何计算口径前 |
| `docs/client/PRD.md` / `PRD_v3.md` | 用户可见旅程与交互 | 改页面行为前 |
| `docs/client/ui-spec.md` | UI Token/组件规格/断点 | 改样式前 |
| `docs/client/SDD.md` / `SDD_v3.md` | 技术契约（API/DDL/SQL/门槛，HOW） | 后端开发前 |
| `docs/tdx2db_schema.md` + `_dump.sql` | 行情层真实结构（实测） | 查行情表字段前（必须 DESCRIBE 习惯） |
| `docs/client/code_implementation_plan_v2.md` / `_v3.md` | 任务/排期/验收 Gate/偏差登记 | 查任务状态与未决项 |
| `docs/adr/`（34 份 + 索引） | 决策与代价（WHY） | 问「为什么这么定」 |
| `docs/deploy.md` | 部署运维（systemd/环境变量/回滚演练） | 上线与故障时 |
| `docs/code-map.md` | 代码级依赖索引（import 扫描生成） | 陌生代码区导航 |
| `docs/backtest_cli.md` | 回测五 CLI 命令参考 | 跑回测/寻优时 |
| `docs/audit/` | 审计与验收证据（历史留档，非执行依据） | 查结论证据链 |
| `AGENTS.md` / `docs/coding-standards.md` | Agent 硬约束 / 编码规范 | 任何改动前 |

> 已知文档债：`pluginEngine.ts` 中 `getAllPlugins` 上方注释「monitor 2 个 + filter 2 个」已过期（实测 10+2，见 §2.3）——注释不是规格，改代码前先实测。
