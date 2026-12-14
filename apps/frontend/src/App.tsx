import React from 'react';
import { Routes, Route, Navigate, Outlet, useLocation } from 'react-router-dom';
import Dashboard from './pages/Dashboard';
import TradeInput from './pages/TradeInput';
import Signals from './pages/Signals';
import Login from './pages/Login';
import StockScan from './pages/StockScan';
import Candidates from './pages/Candidates';
import Review from './pages/Review';
import Settings from './pages/Settings';
import NotFound from './pages/NotFound';
import PortfolioReturn from './pages/PortfolioReturn';
import StrategyEffectiveness from './pages/StrategyEffectiveness';
import RiskCheck from './pages/RiskCheck';
import PaperAccount from './pages/PaperAccount';
import Simulation from './pages/Simulation';
import { useUserStore } from './store/user';
import { NAV_ITEMS, Navbar, useIsDesktop } from './pages/_shared';
import ComplianceFooter from './components/ComplianceFooter';
import AdminGuard from './components/AdminGuard';
import SessionExpiredBanner from './components/SessionExpiredBanner';
import SideNav from './components/SideNav';
import Spinner from './components/Spinner';
import TokenExpiryNotice from './components/TokenExpiryNotice';
import { onSessionExpired } from './api/client';
import { SPACING, TYPO } from './theme/tokens';

/**
 * T66 · 路由级代码分割（SDD §2.12.5「Bundle 优化策略」）
 *
 * `Kline`（464+ 行，含 Canvas 手绘 K 线 + MACD/RSI 副图）与 `Admin`（324+ 行）
 * 体积都不小，且**都不是首屏必需** → 改为 `React.lazy` 动态 import，
 * 由 Vite 打成**独立 chunk**，只在真正访问该路由时才下载。
 *
 * ⚠️ **其它页面保持静态 import** —— 本任务只拆 Kline / Admin。
 *    Dashboard / TradeInput / Signals / StockScan / Review / Settings / Login
 *    仍是首屏可能立刻用到的，整包引入反而多一次请求。
 */
const Kline = React.lazy(() => import('./pages/Kline'));

/**
 * `Admin` 的 lazy import —— 🔴 **非 admin 不得触发 chunk 下载**（见 `AdminRoute` 注释）
 */
const Admin = React.lazy(() => import('./pages/Admin'));

/**
 * V3.8（T143/T144）：券商对账域 —— 懒加载（非首屏）+ AdminGuard（SDD_v3 §10.3 导入/补录仅 admin）
 */
const BrokerImport = React.lazy(() => import('./pages/BrokerImport'));
const BrokerReconcile = React.lazy(() => import('./pages/BrokerReconcile'));

/**
 * 登录页路由（T64）
 *
 * ⚠️ 此前**未登录时整个 `<Routes>` 都没挂载**（`if (!token) return <main><Login/></main>`），
 *   导致 `<Navigate to="/login">` 渲染不出来 —— 401 后跳登录页是「假跳转」。
 *   现在 `/login` 是**真实路由**，`<Routes>` 永远挂载。
 */
function LoginRoute() {
  return (
    <>
      <main>
        <Login />
      </main>
      {/*
        T95：合规声明「全站所有页面顶部或底部常驻」（PRD §5.9）——
        **登录页也在「全站」内**，故未登录分支同样渲染。
      */}
      <ComplianceFooter />
    </>
  );
}

/**
 * 管理员路由（T66 · lazy 版）
 *
 * 🔴 **非 admin 不得触发 Admin chunk 下载**（信息泄露面）：
 * `React.lazy` 的动态 import 是在 **lazy 组件被 reconcile（渲染）** 时才触发的，
 * 而**不是**在 `<Admin />` 这个 JSX 元素被创建时触发。
 * `AdminGuard` 在角色不是 admin 时返回 `<Navigate to="/" replace />`，
 * **根本不渲染 children** → React 永远不会去 reconcile `<Admin />` → `import()` 永不执行 → chunk 不下载。
 *
 * ⚠️ 这条不变量**只靠「不渲染 children」成立**，所以 `AdminGuard` 内部**不能**改成
 *    「先渲染再判断」或「在 Admin 内部判断角色」——那样 chunk 就会先被下载。
 *    回归用例见 `tests/unit/lazyLoading.test.tsx`（「非 admin 不加载 Admin chunk」）。
 */
function AdminRoute() {
  return (
    <AdminGuard>
      <Admin />
    </AdminGuard>
  );
}

/**
 * 受保护区域的布局壳（T64 · SDD §2.12.2 `AuthGuard` 思路）
 *
 * - 未登录 → `<Navigate to="/login" state={{ from }} replace />`
 *   （`from` = 当前路径含 query → 登录后可回原页面，PRD §5.9）；
 * - 已登录 → 渲染导航栏 + `<main>` + 子路由 + 合规声明。
 */
function ProtectedShell({ expiredFrom }: { expiredFrom: string | null }) {
  const token = useUserStore((s) => s.token);
  const role = useUserStore((s) => s.role);
  const location = useLocation();
  /** 桌面（≥1024px）才渲染左侧导航栏（PRD §5.8 #7）*/
  const isDesktop = useIsDesktop();

  // 「过期前所在的路径」优先于「当前路由路径」：
  // 会话过期是被动触发的，此刻路由可能还没跳走，用过期发生时的路径更贴近用户离开前的页面。
  const from = expiredFrom ?? `${location.pathname}${location.search}`;
  // ⚠️ `state` 必须**引用稳定** —— react-router 的 `<Navigate>` 把 `state` 放在 effect 依赖里，
  //   每次渲染都造新对象会导致「跳了又跳」的重复导航。
  const navState = React.useMemo(() => ({ from }), [from]);

  if (!token) {
    return <Navigate to="/login" state={navState} replace />;
  }

  return (
    <div
      className="page-container"
      style={{
        fontFamily: TYPO.fontFamily,
        // T76 ④：容器改 fluid —— 宽度随视口变化（上限由内层页面容器的 MAX_WIDTH 承担）
        width: '100%',
        boxSizing: 'border-box',
      }}
    >
      {/*
        T63 语义化骨架：header → main → footer。
        ⚠️ `<header>` 由 `<Navbar />` 自身渲染（见 `pages/_shared.tsx`），
        此处**不再**套一层 `<header>` —— HTML 规范禁止 `<header>` 嵌套 `<header>`。
        ⚠️ 断点 padding（≤768px → 12px）由 `styles/global.css` 的
           `@media (max-width: 768px) { .page-container { ... } }` 承担 ——
           inline style 表达不了 media query（ui-spec §5 决策 2）。
      */}
      <Navbar showFlatNav={!isDesktop} />
      {/*
        T76 ①：桌面端「左侧导航 + 内容区」两栏布局。
        ⚠️ **内容区必须 `minWidth: 0`** —— Flex 子项默认 `min-width: auto`（≈ min-content），
           长表格会把内容区撑破、进而撑破文档（G7.7 的上游因子，与
           `scrollableTableContainerStyle` 同一个坑）。
      */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: SPACING.gapRelaxed }}>
        {isDesktop && <SideNav items={NAV_ITEMS} isAdmin={role === 'admin'} />}
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* T64 · PRD §5.9：token 临近过期（剩余 < 1 天）时的轻量提示 */}
          <TokenExpiryNotice />
          {/*
            ⚠️ 下边距刻意小于上边距（16px / 8px）：上方要与导航区保持呼吸感，
               下方要紧接页面首行文本（页面标题），避免「分隔线 → 标题」出现过大的空白。
               `titleStyle` 已把 `<h1>` 的浏览器默认上边距归零，本段 8px 即最终视觉间距的一部分。
          */}
          <hr style={{ margin: '16px 0 8px' }} />
          <main>
            {/*
              T66 · `<Suspense>` 边界放在**路由出口处**（`<Outlet />` 外层），而不是 `<Routes>` 外层。
              - **为什么放这里**：`<Outlet />` 正是「会渲染 lazy 组件的那一层」。
                边界包住它 → 懒加载时**只替换主内容区**，导航栏 / 页脚保持在场（不整页闪烁）；
                若放在 `<Routes>` 外层，则整个路由树（含 Navbar / 页脚）都会被 fallback 顶掉 → 整页闪一下。
              - **为什么不会误伤普通页面**：`<Suspense>` **只有子组件真的 suspend 时才显示 fallback**。
                除 Kline / Admin 外全是静态 import，**永远不会 suspend** → 普通页面零影响、零闪烁。
              - **fallback 用 `<Spinner />`**（T65）：`role="status"` + `aria-live="polite"`，读屏可播报加载态。
            */}
            <React.Suspense fallback={<Spinner />}>
              <Outlet />
            </React.Suspense>
          </main>
        </div>
      </div>

      {/*
        T95：全局合规声明常驻（PRD §5.9，逐字文案见 `components/ComplianceFooter.tsx`）。
        「隐私声明（设置页）」与「插件安全承诺（设置页插件管理区）」已随 T76 ⑥ 落地
        （设置页「合规声明」/「插件管理」两个分区）。
      */}
      <ComplianceFooter />
    </div>
  );
}

export default function App() {
  const token = useUserStore((s) => s.token);
  /** 会话过期时「离开前所在路径」；`null` = 当前没有过期事件 */
  const [expiredFrom, setExpiredFrom] = React.useState<string | null>(null);

  // ⚠️ `state` 引用稳定（见 ProtectedShell 的同名注释）：避免 `<Navigate>` 反复导航
  const navState = React.useMemo(() => (expiredFrom !== null ? { from: expiredFrom } : null), [expiredFrom]);

  // 订阅「会话过期」事件（T64 · `api/client.ts` 的 pub/sub）
  React.useEffect(() => onSessionExpired((from) => setExpiredFrom(from)), []);

  // 重新登录成功 → 撤下过期提示条（提示条的使命结束）
  React.useEffect(() => {
    if (token) setExpiredFrom(null);
  }, [token]);

  return (
    <>
      {/*
        会话过期提示条挂在 `<Routes>` **之外** → 跳到登录页后**仍然可见**
        （PRD §5.9：过期后自动跳转登录页并保留当前页面路径）。
      */}
      <SessionExpiredBanner from={expiredFrom} />
      {/*
        过期 → 跳登录页并**保留原路径**（`state.from`）。
        ⚠️ 条件渲染 + `state` 引用稳定（见上面的 `navState`）：
          「确实要跳」时才挂载，过期状态解除后干净卸载，不会反复导航。
      */}
      {navState !== null && <Navigate to="/login" state={navState} replace />}
      <Routes>
        <Route path="/login" element={<LoginRoute />} />
        {/*
          布局路由（无 path）+ 子路由 —— react-router v6 的标准「守卫壳」写法：
          `ProtectedShell` 渲染 `<Outlet />` 承载子路由。
          ⚠️ `/login` 与布局路由互斥 → 两个分支各自**互斥地**有一个 `<main>`
          （T63「文档内至多一个 main」的成果不丢）。
        */}
        <Route element={<ProtectedShell expiredFrom={expiredFrom} />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/trade" element={<TradeInput />} />
          <Route path="/signals" element={<Signals />} />
          <Route path="/kline" element={<Kline />} />
          <Route path="/stockscan" element={<StockScan />} />
          {/* T74：候选池页（F-G3 · 候选池此前完全没有页面，后端路由也没被前端接上）*/}
          <Route path="/candidates" element={<Candidates />} />
          <Route path="/review" element={<Review />} />
          {/* V3.8 T143/T144：券商对账域（仅 admin；AdminGuard 不渲染 children ⇒ 非 admin 不下载 chunk） */}
          <Route
            path="/broker/import"
            element={
              <AdminGuard>
                <BrokerImport />
              </AdminGuard>
            }
          />
          <Route
            path="/broker/reconcile"
            element={
              <AdminGuard>
                <BrokerReconcile />
              </AdminGuard>
            }
          />
          <Route path="/portfolio/return" element={<PortfolioReturn />} />
          {/* PA-13/PA-14：纸面账户（只读账本 + 必须的手动切换阶段） */}
          <Route path="/paper" element={<PaperAccount />} />
          {/* 固定起点多策略模拟回测（独立于纸面账户） */}
          <Route path="/simulation" element={<Simulation />} />
          {/* V3.8 T150：策略有效性 / 组合体检（PRD_v3 §4.3/§5.3）
             策略配置（T148）已于 2026-11-12 并入 /settings（?tab=plugins|combos） */}
          <Route path="/strategy/effectiveness" element={<StrategyEffectiveness />} />
          <Route path="/portfolio/risk-check" element={<RiskCheck />} />
          <Route path="/settings" element={<Settings />} />
          {/* T98：管理员路由受 AdminGuard 保护 —— 非 admin 不挂载 <Admin />，故不发 admin 请求 */}
          <Route path="/admin" element={<AdminRoute />} />
          {/* 未知路由显示 404 页，不再静默跳回仪表盘（拼错的路径本该显式报错） */}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </>
  );
}
