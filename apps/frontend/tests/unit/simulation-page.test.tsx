/**
 * 模拟回测页 —— 列表/详情渲染、admin 触发、非 admin 不显示触发按钮。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Simulation from '../../src/pages/Simulation';
import { mockResponse, renderWithRouter } from '../helpers';
import { useUserStore } from '../../src/store/user';

const { getMock, postMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
}));

vi.mock('../../src/api/client', () => ({
  api: { get: getMock, post: postMock },
  onSessionExpired: () => () => {},
  emitSessionExpired: () => {},
  currentPath: () => '/simulation',
}));

const PROFILE = {
  id: 'wufu-rotation',
  strategyId: 'wufu-rotation',
  strategyVersion: '5.2.0-m3',
  label: '五福轮动',
  startDate: '2023-01-03',
  initialCash: 100000,
  benchmarkSymbol: 'sh510300',
  displayOrder: 1,
  enabled: true,
  latestRunId: 'sim-wufu-rotation',
  status: 'success',
  lastStartedAt: '2026-01-05T09:00:00.000Z',
  lastFinishedAt: '2026-01-05T09:01:00.000Z',
  lastError: null,
  lastEndDate: '2026-01-05',
};

const RUN = {
  runId: 'sim-wufu-rotation',
  strategyId: 'wufu-rotation',
  strategyVersion: '5.2.0-m3',
  strategyName: '五福轮动',
  startDate: '2023-01-03',
  endDate: '2026-01-05',
  initialCash: 100000,
  benchmarkSymbol: 'sh510300',
  status: 'success',
  finishedAt: '2026-01-05T09:01:00.000Z',
  rules: {
    commissionRate: 0.0001,
    minCommission: 5,
    slippageRate: 0.0001,
    stampDutyRate: 0,
    transferFeeRate: 0,
  },
};

const METRICS = {
  cumulativeReturn: 2.1954,
  cagr: 0.4743,
  sharpeRatio: 1.23,
  maxDrawdownRatio: 0.2091,
  calmarRatio: 2.27,
  winRate: 0.5,
  averageExposure: 0.91,
  closedRoundTrips: 514,
  sortinoRatio: 1.86,
  annualizedVolatility: 0.3211,
  alphaAnnualized: 0.3605,
  beta: 0.5614,
  profitLossRatio: 1.29,
  averageHoldingDays: 2.7,
  turnoverAnnualized: 277.4,
  finalEquity: 319537.75,
  maxDrawdownAmount: 66543.21,
};

function installApiMock() {
  getMock.mockImplementation((url: string) => {
    if (url === '/simulations') {
      return Promise.resolve(
        mockResponse({
          latestQuoteDate: '2026-01-05',
          items: [{ profile: PROFILE, run: RUN, metrics: METRICS }],
        }),
      );
    }
    if (url === '/simulations/wufu-rotation') {
      return Promise.resolve(
        mockResponse({
          latestQuoteDate: '2026-01-05',
          profile: PROFILE,
          run: RUN,
          metrics: METRICS,
          equity: [
            { date: '2023-01-03', equity: 100000, drawdownRatio: 0, exposure: 0.9 },
            { date: '2026-01-05', equity: 319537.75, drawdownRatio: 0.1, exposure: 0.8 },
          ],
          trades: [
            {
              seq: 0,
              date: '2023-01-03',
              symbol: 'sz161725',
              side: 'buy',
              qty: 87200,
              price: 1.1461146,
              fee: 9.99,
              slippageCost: 10.01,
              reason: 'candidate-top',
            },
          ],
          roundTrips: [
            {
              seq: 0,
              symbol: 'sz161725',
              openDate: '2023-01-03',
              closeDate: '2023-01-05',
              qty: 87200,
              pnl: -911.79,
              returnPct: -0.0091,
              exitReason: 'out-of-candidate',
              proceeds: 99049.29,
            },
          ],
          skipped: [
            { seq: 0, date: '2024-10-08', symbol: 'sh515400', side: 'buy', qty: 0, reason: 'limit-up' },
          ],
          attribution: [
            {
              bucketType: 'symbol',
              bucketKey: 'sz161725',
              contributionPct: 0.25,
              pnl: 12345.6,
              tradeCount: 42,
            },
            {
              bucketType: 'branch_tag',
              bucketKey: 'normal->normal',
              contributionPct: 2.2,
              pnl: 99999,
              tradeCount: 229,
            },
          ],
        }),
      );
    }
    if (url === '/symbols/names') {
      return Promise.resolve(
        mockResponse({ sz161725: '白酒LOF', sh515400: '芯片ETF', sh510300: '沪深300ETF' }),
      );
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  installApiMock();
  useUserStore.setState({ token: 'tok', refreshToken: null, username: 'admin', role: 'admin' });
});

describe('模拟回测页', () => {
  it('渲染策略卡片与详情指标，并显示净值图', async () => {
    renderWithRouter(<Simulation />);

    expect((await screen.findAllByText('五福轮动')).length).toBeGreaterThan(0);
    expect(await screen.findByTestId('simulation-detail')).toBeInTheDocument();
    expect(screen.getByText('累计收益')).toBeInTheDocument();
    expect(screen.getAllByText('219.54%').length).toBeGreaterThan(0);
    expect(screen.getAllByText('47.43%').length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/模拟回测净值与回撤/)).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith('/simulations');
    // 更多指标
    expect(screen.getByText('索提诺')).toBeInTheDocument();
    expect(screen.getByText('1.86')).toBeInTheDocument();
    expect(screen.getByText('年化Alpha')).toBeInTheDocument();
    expect(screen.getByText('36.05%')).toBeInTheDocument();
    expect(screen.getByText('期末净值')).toBeInTheDocument();
    // 费率口径（本轮实际生效 = run.rules）+ 实际摩擦汇总
    expect(screen.getByText(/费率口径与实际摩擦（本轮实际生效）/)).toBeInTheDocument();
    expect(screen.getByText('佣金率')).toBeInTheDocument();
    expect(screen.getByText(/万1（0\.0100%）/)).toBeInTheDocument();
    expect(screen.getByText('¥5/笔')).toBeInTheDocument();
    expect(screen.getByText('累计佣金')).toBeInTheDocument();
    // 佣金/滑点金额在卡片与成交表各出现一次
    expect(screen.getAllByText('9.99').length).toBeGreaterThan(0);
    expect(screen.getByText('累计滑点成本')).toBeInTheDocument();
    expect(screen.getAllByText('10.01').length).toBeGreaterThan(0);
    // 调仓细节：成交佣金/滑点分列、完整回合、跳过、标的贡献
    expect(screen.getByText(/成交原因分布/)).toBeInTheDocument();
    expect(screen.getByText(/candidate-top ×1/)).toBeInTheDocument();
    expect(screen.getByText(/完整回合（开仓→平仓）/)).toBeInTheDocument();
    expect(screen.getAllByText('out-of-candidate').length).toBeGreaterThan(0);
    expect(screen.getByText(/跳过调仓（共 1 条）/)).toBeInTheDocument();
    expect(screen.getAllByText(/原因分布/).length).toBeGreaterThan(0);
    expect(screen.getByText(/标的贡献/)).toBeInTheDocument();
    expect(screen.getByText('12,345.6')).toBeInTheDocument();
    // 标的展示「名称(代码)」：成交/回合/归因（sz161725）、跳过（sh515400）、基准（sh510300）
    expect((await screen.findAllByText('白酒LOF(sz161725)')).length).toBeGreaterThan(0);
    expect(await screen.findByText('芯片ETF(sh515400)')).toBeInTheDocument();
    expect(await screen.findByText(/沪深300ETF\(sh510300\)/)).toBeInTheDocument();
    // 超链接不变：名称（代码）仍指向 K 线（成交/回合/归因三处链接 href 一致）
    for (const link of screen.getAllByRole('link', { name: /白酒LOF\(sz161725\)/ })) {
      expect(link).toHaveAttribute('href', '/kline?symbol=sz161725');
    }
    expect(getMock).toHaveBeenCalledWith('/simulations/wufu-rotation', { timeout: 60_000 });
  });

  it('admin 点击立即运行会 POST 并提示已提交', async () => {
    postMock.mockResolvedValue(mockResponse({ accepted: true, skipped: false, endDate: '2026-01-05' }));
    renderWithRouter(<Simulation />);

    const button = await screen.findByRole('button', { name: '立即运行' });
    await userEvent.click(button);

    await waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock.mock.calls[0]?.[0]).toBe('/simulations/wufu-rotation/run');
    expect(postMock.mock.calls[0]?.[1]).toEqual({ force: false });
    expect(await screen.findByText(/已提交后台运行/)).toBeInTheDocument();
  });

  it('运行中时强制重跑复选框与立即运行按钮均禁用（PRD §4.4）', async () => {
    const runningProfile = { ...PROFILE, status: 'running' };
    getMock.mockImplementation((url: string) => {
      if (url === '/simulations') {
        return Promise.resolve(
          mockResponse({
            latestQuoteDate: '2026-01-05',
            items: [{ profile: runningProfile, run: RUN, metrics: METRICS }],
          }),
        );
      }
      if (url === '/simulations/wufu-rotation') {
        return Promise.resolve(
          mockResponse({
            latestQuoteDate: '2026-01-05',
            profile: runningProfile,
            run: RUN,
            metrics: METRICS,
            equity: [],
            trades: [],
            roundTrips: [],
            skipped: [],
            attribution: [],
          }),
        );
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });
    renderWithRouter(<Simulation />);

    await screen.findByTestId('simulation-detail');
    expect(screen.getByRole('checkbox', { name: /强制重跑/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '运行中…' })).toBeDisabled();
  });

  it('来回切换策略时详情走内存缓存，不重复全量下载', async () => {
    const dualProfile = { ...PROFILE, id: 'dualmomentum', strategyId: 'dualmomentum', label: '双动量轮动' };
    getMock.mockImplementation((url: string) => {
      if (url === '/simulations') {
        return Promise.resolve(
          mockResponse({
            latestQuoteDate: '2026-01-05',
            items: [
              { profile: PROFILE, run: RUN, metrics: METRICS },
              { profile: dualProfile, run: RUN, metrics: METRICS },
            ],
          }),
        );
      }
      if (url === '/simulations/wufu-rotation' || url === '/simulations/dualmomentum') {
        const profile = url.includes('dualmomentum') ? dualProfile : PROFILE;
        return Promise.resolve(
          mockResponse({
            latestQuoteDate: '2026-01-05',
            profile,
            run: RUN,
            metrics: METRICS,
            equity: [],
            trades: [],
            roundTrips: [],
            skipped: [],
            attribution: [],
          }),
        );
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });
    const detailCalls = () =>
      getMock.mock.calls.filter((c) => typeof c[0] === 'string' && c[0].startsWith('/simulations/')).length;
    renderWithRouter(<Simulation />);

    await screen.findByTestId('simulation-detail');
    await waitFor(() => expect(detailCalls()).toBe(1));

    await userEvent.click(screen.getByRole('button', { name: /双动量轮动/ }));
    await waitFor(() => expect(detailCalls()).toBe(2));

    // 切回五福：版本签名未变，命中缓存，不再发起详情请求
    await userEvent.click(screen.getByRole('button', { name: /五福轮动/ }));
    await waitFor(() => expect(screen.getByTestId('simulation-detail')).toBeInTheDocument());
    expect(detailCalls()).toBe(2);
  });

  it('非 admin 不显示立即运行', async () => {
    useUserStore.setState({ token: 'tok', refreshToken: null, username: 'user', role: 'user' });
    renderWithRouter(<Simulation />);

    await screen.findByTestId('simulation-detail');
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull();
  });
});
