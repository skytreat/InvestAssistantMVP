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
          trades: [],
          roundTrips: [],
          skipped: [],
          attribution: [],
        }),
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
    expect(getMock).toHaveBeenCalledWith('/simulations/wufu-rotation');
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

  it('非 admin 不显示立即运行', async () => {
    useUserStore.setState({ token: 'tok', refreshToken: null, username: 'user', role: 'user' });
    renderWithRouter(<Simulation />);

    await screen.findByTestId('simulation-detail');
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull();
  });
});
