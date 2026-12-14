import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { http, HttpResponse } from 'msw';
import { server } from './mocks/server';
import { TEST_TOKENS } from './mocks/handlers';
import { setAccessToken } from '@/shared/api/apiClient';
import { appRoutes } from '@/app/router';
import { createTestQueryClient } from '@/app/App';
import { AuthProvider } from '@/features/auth/AuthContext';
import { ThemeProvider } from '@/features/theme/ThemeContext';
import { CandleChart } from '@/features/market/CandleChart';
import { BinanceMarketTerminal } from '@/features/market/BinanceMarketTerminal';
import {
  CHART_COLORS,
  computeAverageVolume,
  createCryptoLabChartOptions,
  getChartStyleTitle,
  resolveCandleRequestParams,
  volumeBarColor,
} from '@/features/market/chartTheme';
import { VolumeCandlesPaneView } from '@/features/market/volumeCandlesSeries';
import { mergeHistoricalAndLiveCandles } from '@/features/market/useHistoricalCandleBackfill';
import {
  clipInfiniteLine,
  computeFibExtensionLevels,
  computeFibRetracementLevels,
  computePositionRiskMetrics,
  DEFAULT_DRAWING_STYLE,
  loadDrawingsForSymbol,
  saveDrawingsForSymbol,
  type ChartDrawing,
} from '@/features/market/chartDrawings';
import {
  ChartDrawingToolbar,
  ChartQuickStyleBar,
} from '@/features/market/ChartDrawingToolbar';
import type { CandleSeriesResponse } from '@/shared/contracts/types';

function makeSeries(): CandleSeriesResponse {
  return {
    instrumentId: 'BTCUSDT',
    symbol: 'BTCUSDT',
    interval: '15m',
    asOf: '2026-12-13T00:15:00Z',
    quality: 'FRESH',
    gapCount: 0,
    bars: [
      {
        openTime: '2026-12-13T00:00:00Z',
        closeTime: '2026-12-13T00:14:59Z',
        open: '90000.00',
        high: '90500.00',
        low: '89900.00',
        close: '90400.00',
        volume: '1250.5',
        isComplete: true,
      },
      {
        openTime: '2026-12-13T00:15:00Z',
        closeTime: '2026-12-13T00:29:59Z',
        open: '90400.00',
        high: '90600.00',
        low: '90100.00',
        close: '90200.00',
        volume: '480.0',
        isComplete: false,
      },
    ],
  };
}

describe('CryptoLab grafik yenilikleri: logosuz tema, yeşil/kırmızı, hacimli mumlar ve çizim araçları', () => {
  it('TradingView atıf logosunu devre dışı bırakır ve yeşil/kırmızı mum paleti kullanır', () => {
    const opts = createCryptoLabChartOptions({
      width: 800,
      height: 460,
      timezone: 'Europe/Istanbul',
      showVolume: true,
    });

    expect(opts.layout?.attributionLogo).toBe(false);
    expect(CHART_COLORS.up).toBe('#16a34a');
    expect(CHART_COLORS.down).toBe('#dc2626');
    expect(CHART_COLORS.up).not.toBe('#0a0a0a');

    const avg = computeAverageVolume([{ volume: 100 }, { volume: 300 }]);
    expect(avg).toBe(200);
    expect(volumeBarColor({ open: 100, close: 110, volume: 120 }, avg)).toBe(CHART_COLORS.volumeUp);
    expect(volumeBarColor({ open: 100, close: 110, volume: 320 }, avg)).toBe(CHART_COLORS.volumeUpHigh);
    expect(volumeBarColor({ open: 110, close: 100, volume: 120 }, avg)).toBe(CHART_COLORS.volumeDown);
    expect(volumeBarColor({ open: 110, close: 100, volume: 320 }, avg)).toBe(CHART_COLORS.volumeDownHigh);
    expect(getChartStyleTitle('VOLUME_CANDLE')).toBe('Hacimli Mum Grafiği');
  });

  it('Hacimli Mumlar custom serisi OHLC fiyat sınırlarını ve yeşil/kırmızı varsayılanları üretir', () => {
    const view = new VolumeCandlesPaneView();
    const prices = view.priceValueBuilder({
      time: 1700000000 as never,
      open: 100,
      high: 112,
      low: 95,
      close: 108,
      volume: 550,
    });
    expect(prices).toEqual([112, 95, 108]);
    expect(view.isWhitespace({ time: 1700000000 as never })).toBe(true);
    expect(
      view.isWhitespace({
        time: 1700000000 as never,
        open: 1,
        high: 2,
        low: 1,
        close: 2,
        volume: 10,
      }),
    ).toBe(false);
    expect(view.defaultOptions().upColor).toBe('#16a34a');
    expect(view.defaultOptions().downColor).toBe('#dc2626');
  });

  it('Fibonacci, Pozisyon Risk/Ödül, Işın kırpma ve sembol bazlı çizim kalıcılığını doğru hesaplar', () => {
    const fib = computeFibRetracementLevels(
      { time: 1000, price: 100 },
      { time: 2000, price: 200 },
    );
    expect(fib.find((l) => l.ratio === 0)?.price).toBeCloseTo(200);
    expect(fib.find((l) => l.ratio === 0.5)?.price).toBeCloseTo(150);
    expect(fib.find((l) => l.ratio === 0.618)?.price).toBeCloseTo(138.2);
    expect(fib.find((l) => l.ratio === 1)?.price).toBeCloseTo(100);

    const ext = computeFibExtensionLevels(
      { time: 1000, price: 100 },
      { time: 2000, price: 150 },
      { time: 3000, price: 120 },
    );
    expect(ext.find((l) => l.ratio === 1)?.price).toBeCloseTo(170);
    expect(ext.find((l) => l.ratio === 1.618)?.price).toBeCloseTo(200.9);

    const longRR = computePositionRiskMetrics(
      'LONG_POSITION',
      { time: 1000, price: 100 },
      { time: 1600, price: 112 },
      { time: 1600, price: 96 },
    );
    expect(longRR.rewardPct).toBeCloseTo(12);
    expect(longRR.riskPct).toBeCloseTo(4);
    expect(longRR.rrRatio).toBeCloseTo(3);

    const shortRR = computePositionRiskMetrics(
      'SHORT_POSITION',
      { time: 1000, price: 200 },
      { time: 1600, price: 180 },
      { time: 1600, price: 210 },
    );
    expect(shortRR.rrRatio).toBeCloseTo(2);

    const ray = clipInfiniteLine({ x: 100, y: 100 }, { x: 200, y: 100 }, 800, 400, 'RAY');
    expect(ray?.a).toEqual({ x: 100, y: 100 });
    expect((ray?.b.x ?? 0) > 800).toBe(true);

    const btcDrawing: ChartDrawing = {
      id: 'd-1',
      tool: 'FIB_RETRACEMENT',
      points: [
        { time: 1000, price: 90000 },
        { time: 2000, price: 95000 },
      ],
      style: DEFAULT_DRAWING_STYLE,
      createdAt: 1,
    };
    saveDrawingsForSymbol('BTCUSDT', [btcDrawing]);
    expect(loadDrawingsForSymbol('BTCUSDT')).toHaveLength(1);
    expect(loadDrawingsForSymbol('ETHUSDT')).toHaveLength(0);
  });

  it('CandleChart üzerinde Mum / Hacimli Mum / Alan ve Hacim kontrollerini sunar', async () => {
    const user = userEvent.setup();
    render(
      <CandleChart
        series={makeSeries()}
        interval="15m"
        onIntervalChange={vi.fn()}
        timezone="Europe/Istanbul"
      />,
    );

    expect(screen.getByText(/Mum Grafiği · BTCUSDT/i)).toBeInTheDocument();
    const volCandleBtn = screen.getByRole('button', { name: 'Hacimli Mum' });
    await user.click(volCandleBtn);
    expect(screen.getByText(/Hacimli Mum Grafiği · BTCUSDT/i)).toBeInTheDocument();

    const volToggle = screen.getByRole('button', { name: 'Hacim' });
    expect(volToggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(volToggle);
    expect(volToggle).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByRole('button', { name: 'Alan' }));
    expect(screen.getByText(/Alan Grafiği · BTCUSDT/i)).toBeInTheDocument();
  });

  it('Ana Sayfa BinanceMarketTerminal üzerinde Hacimli Mum seçimini gösterir ve çizim araç çubuğunu yönetir', async () => {
    const user = userEvent.setup();
    server.use(
      http.get('/api/v1/market/tickers', () =>
        HttpResponse.json({
          asOf: '2026-12-13T00:00:00Z',
          source: 'BINANCE_USD_M',
          items: [
            {
              instrumentId: 'BTCUSDT',
              symbol: 'BTCUSDT',
              baseAsset: 'BTC',
              quoteAsset: 'USDT',
              exchangeId: 'BINANCE_USD_M',
              contractType: 'PERPETUAL',
              lastPrice: '90400.00',
              markPrice: '90405.00',
              indexPrice: '90398.00',
              priceChange: '400.00',
              priceChangePercent: '0.44',
              highPrice: '90800.00',
              lowPrice: '89700.00',
              volume: '5200',
              quoteVolume: '470000000',
              fundingRate: '0.0001',
              tickSize: '0.1',
              stepSize: '0.001',
              minNotional: '5',
              maxLeverage: '50',
              capabilities: { dataSupported: true, analysisReady: true, paperTradable: true, reasonCodes: [] },
            },
          ],
        }),
      ),
      http.get('/api/v1/market/candles', () => HttpResponse.json(makeSeries())),
    );

    const qc = createTestQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter>
            <BinanceMarketTerminal />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );

    const volCandleBtn = await screen.findByRole('button', { name: 'Hacimli Mum' });
    await user.click(volCandleBtn);
    expect(volCandleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/BINANCE USD-M PERPETUAL CANLI TERMİNAL/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Veriyi Yenile/i })).not.toBeInTheDocument();
  });

  it('Çizim araç çubuğu grup menülerini, Fibonacci seçimini ve hızlı stil çubuğunu açar', async () => {
    const user = userEvent.setup();
    const onSelectTool = vi.fn();
    const onChangeStyle = vi.fn();

    const { rerender } = render(
      <>
        <ChartDrawingToolbar
          activeTool="SELECT"
          onSelectTool={onSelectTool}
          magnetEnabled={false}
          onToggleMagnet={vi.fn()}
          keepTool={false}
          onToggleKeepTool={vi.fn()}
          drawingsHidden={false}
          onToggleHidden={vi.fn()}
          drawingsLocked={false}
          onToggleLocked={vi.fn()}
          canUndo={false}
          onUndo={vi.fn()}
          drawingsCount={0}
          onClearAll={vi.fn()}
        />
        <ChartQuickStyleBar
          activeTool="SELECT"
          selectedDrawing={null}
          style={DEFAULT_DRAWING_STYLE}
          onChangeStyle={onChangeStyle}
          onToggleSelectLock={vi.fn()}
          onDeleteSelected={vi.fn()}
          draftPointCount={0}
          onCancelDraft={vi.fn()}
        />
      </>,
    );

    await user.click(screen.getByRole('button', { name: /Fibonacci Araçları listesini aç/i }));
    const fibMenu = screen.getByRole('menu', { name: 'Fibonacci Araçları' });
    await user.click(within(fibMenu).getByRole('menuitem', { name: /Trend Bazlı Fib Uzantısı/i }));
    expect(onSelectTool).toHaveBeenCalledWith('FIB_EXTENSION');

    rerender(
      <>
        <ChartDrawingToolbar
          activeTool="FIB_EXTENSION"
          onSelectTool={onSelectTool}
          magnetEnabled
          onToggleMagnet={vi.fn()}
          keepTool={false}
          onToggleKeepTool={vi.fn()}
          drawingsHidden={false}
          onToggleHidden={vi.fn()}
          drawingsLocked={false}
          onToggleLocked={vi.fn()}
          canUndo
          onUndo={vi.fn()}
          drawingsCount={1}
          onClearAll={vi.fn()}
        />
        <ChartQuickStyleBar
          activeTool="FIB_EXTENSION"
          selectedDrawing={null}
          style={DEFAULT_DRAWING_STYLE}
          onChangeStyle={onChangeStyle}
          onToggleSelectLock={vi.fn()}
          onDeleteSelected={vi.fn()}
          draftPointCount={0}
          onCancelDraft={vi.fn()}
        />
      </>,
    );

    const styleBar = screen.getByTestId('chart-quick-style-bar');
    expect(within(styleBar).getByText('Trend Bazlı Fib Uzantısı')).toBeInTheDocument();
    await user.click(within(styleBar).getByRole('button', { name: 'Renk #16a34a' }));
    expect(onChangeStyle).toHaveBeenCalledWith({ color: '#16a34a' });

    const customInput = within(styleBar).getByTestId('drawing-custom-color-input');
    fireEvent.change(customInput, { target: { value: '#ff5500' } });
    expect(onChangeStyle).toHaveBeenCalledWith({ color: '#ff5500' });

    await user.click(within(styleBar).getByTestId('drawing-random-color-btn'));
    const lastColorCall = onChangeStyle.mock.calls.at(-1)?.[0] as { color?: string };
    expect(lastColorCall?.color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  afterEach(() => {
    document.documentElement.classList.remove('dark');
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = '';
  });

  it('Sistem dark mode düğmesini Çıkış butonunun hemen yanında sunar ve grafik dahil temayı değiştirir', async () => {
    const user = userEvent.setup();
    setAccessToken(TEST_TOKENS.user);
    const qc = createTestQueryClient();
    const router = createMemoryRouter(appRoutes, { initialEntries: ['/sessions'] });

    render(
      <ThemeProvider>
        <QueryClientProvider client={qc}>
          <AuthProvider>
            <RouterProvider router={router} />
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    const banner = await waitFor(() => screen.getByRole('banner'));
    const themeBtn = await within(banner).findByTestId('theme-toggle-btn');
    const logoutBtn = within(banner).getByTestId('header-logout-btn');
    expect(logoutBtn.nextElementSibling).toBe(themeBtn);
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    await user.click(themeBtn);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('cryptolab.theme')).toBe('dark');
    expect(themeBtn).toHaveAttribute('aria-pressed', 'true');

    const darkOpts = createCryptoLabChartOptions({
      width: 800,
      height: 460,
      timezone: 'Europe/Istanbul',
      showVolume: true,
      isDark: true,
    });
    expect(darkOpts.layout?.attributionLogo).toBe(false);
    expect((darkOpts.layout?.background as { color?: string })?.color).toBe('#121418');

    await user.click(themeBtn);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('cryptolab.theme')).toBe('light');
  });

  it('Ana Sayfa ve Emir Terminali grafiklerinde 1dk..1Y arası derin geçmiş ön yüklemesini, 1A ve 1Y aralıklarını destekler', async () => {
    const user = userEvent.setup();
    const fixedNow = Date.UTC(2026, 11, 13, 4, 30, 0);

    const req1m = resolveCandleRequestParams('1m', 150, fixedNow);
    expect(req1m.interval).toBe('1m');
    expect(req1m.limit).toBe(640);
    expect(req1m.initialVisibleBars).toBe(120);
    expect(fixedNow - req1m.startTime).toBeGreaterThanOrEqual(600 * 60_000);

    const req15m = resolveCandleRequestParams('15m', 120, fixedNow);
    expect(req15m.interval).toBe('15m');
    expect(req15m.limit).toBe(750);
    expect(req15m.initialVisibleBars).toBe(140);

    const req1mo = resolveCandleRequestParams('1mo', 150, fixedNow);
    expect(req1mo.interval).toBe('4h');
    expect(req1mo.limit).toBe(930);
    expect(req1mo.initialVisibleBars).toBe(180);
    expect(req1mo.cacheTag).toBe('1mo');
    expect(fixedNow - req1mo.startTime).toBeGreaterThanOrEqual(150 * 86_400_000);

    const req1y = resolveCandleRequestParams('1y', 150, fixedNow);
    expect(req1y.interval).toBe('1d');
    expect(req1y.limit).toBe(1000);
    expect(req1y.initialVisibleBars).toBe(365);
    expect(req1y.cacheTag).toBe('1y');
    expect(fixedNow - req1y.startTime).toBeGreaterThanOrEqual(990 * 86_400_000);

    const seenRequests: { interval: string | null; limit: string | null; startTime: string | null }[] = [];
    server.use(
      http.get('/api/v1/market/tickers', () =>
        HttpResponse.json({
          asOf: '2026-12-13T00:00:00Z',
          source: 'BINANCE_USD_M',
          items: [
            {
              instrumentId: 'BTCUSDT',
              symbol: 'BTCUSDT',
              baseAsset: 'BTC',
              quoteAsset: 'USDT',
              exchangeId: 'BINANCE_USD_M',
              contractType: 'PERPETUAL',
              lastPrice: '90400.00',
              markPrice: '90405.00',
              indexPrice: '90398.00',
              priceChange: '400.00',
              priceChangePercent: '0.44',
              highPrice: '90800.00',
              lowPrice: '89700.00',
              volume: '5200',
              quoteVolume: '470000000',
              fundingRate: '0.0001',
              tickSize: '0.1',
              stepSize: '0.001',
              minNotional: '5',
              maxLeverage: '50',
              capabilities: { dataSupported: true, analysisReady: true, paperTradable: true, reasonCodes: [] },
            },
          ],
        }),
      ),
      http.get('/api/v1/market/candles', ({ request }) => {
        const url = new URL(request.url);
        seenRequests.push({
          interval: url.searchParams.get('interval'),
          limit: url.searchParams.get('limit'),
          startTime: url.searchParams.get('startTime'),
        });
        return HttpResponse.json({
          ...makeSeries(),
          interval: (url.searchParams.get('interval') ?? '15m') as CandleSeriesResponse['interval'],
        });
      }),
    );

    // 1. Ana Sayfa BinanceMarketTerminal 1A ve 1Y testi
    const qcLanding = createTestQueryClient();
    const { unmount } = render(
      <QueryClientProvider client={qcLanding}>
        <AuthProvider>
          <MemoryRouter>
            <BinanceMarketTerminal />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );

    await user.click(await screen.findByRole('button', { name: '1A' }));
    await waitFor(() => {
      expect(seenRequests.some((r) => r.interval === '4h' && r.limit === '930' && Boolean(r.startTime))).toBe(true);
    });

    await user.click(await screen.findByRole('button', { name: '1Y' }));
    await waitFor(() => {
      expect(seenRequests.some((r) => r.interval === '1d' && r.limit === '1000' && Boolean(r.startTime))).toBe(true);
    });
    unmount();

    // 2. Emir Terminali TradeWorkspacePage 1A ve 1Y testi
    seenRequests.length = 0;
    setAccessToken(TEST_TOKENS.user);
    const qcTrade = createTestQueryClient();
    const tradeRouter = createMemoryRouter(appRoutes, {
      initialEntries: ['/trade/sess-1?instrumentId=BTCUSDT'],
    });
    render(
      <ThemeProvider>
        <QueryClientProvider client={qcTrade}>
          <AuthProvider>
            <RouterProvider router={tradeRouter} />
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    await user.click(await screen.findByRole('button', { name: '1A' }));
    await waitFor(() => {
      expect(tradeRouter.state.location.search).toContain('interval=1mo');
      expect(seenRequests.some((r) => r.interval === '4h' && r.limit === '930' && Boolean(r.startTime))).toBe(true);
    });

    await user.click(await screen.findByRole('button', { name: '1Y' }));
    await waitFor(() => {
      expect(tradeRouter.state.location.search).toContain('interval=1y');
      expect(seenRequests.some((r) => r.interval === '1d' && r.limit === '1000' && Boolean(r.startTime))).toBe(true);
    });
  });

  it('geçmiş ve canlı mum birleştirme yardımcısı eski mumları öne ekler, çakışmada canlı mumu korur', () => {
    const live = makeSeries();
    const older = [
      {
        openTime: '2026-12-12T23:45:00Z',
        closeTime: '2026-12-12T23:59:59Z',
        open: '89700',
        high: '90100',
        low: '89600',
        close: '90000',
        volume: '900',
        isComplete: true,
      },
      {
        // live içindeki ilk mumla ('2026-12-13T00:00:00Z') çakışan zaman damgası; live değeri korunmalı
        openTime: '2026-12-13T00:00:00Z',
        closeTime: '2026-12-13T00:14:59Z',
        open: '1',
        high: '1',
        low: '1',
        close: '1',
        volume: '1',
        isComplete: true,
      },
    ];

    const merged = mergeHistoricalAndLiveCandles(older, live);
    expect(merged?.bars).toHaveLength(3);
    expect(merged?.bars[0].openTime).toBe('2026-12-12T23:45:00Z');
    expect(merged?.bars[1].close).toBe('90400.00');
    expect(merged?.bars[2].openTime).toBe('2026-12-13T00:15:00Z');
  });

  it('kompakt Tümü açılır menüsünden tüm Binance Futures periyotlarını (30dk, 1H, 1Ay) seçer', async () => {
    const user = userEvent.setup();
    const seenIntervals: string[] = [];

    server.use(
      http.get('/api/v1/market/instruments', () =>
        HttpResponse.json({
          asOf: '2026-12-13T00:00:00Z',
          source: 'BINANCE_USD_M',
          items: [
            {
              instrumentId: 'BTCUSDT',
              symbol: 'BTCUSDT',
              baseAsset: 'BTC',
              quoteAsset: 'USDT',
              exchangeId: 'BINANCE_USD_M',
              contractType: 'PERPETUAL',
              lastPrice: '90400.00',
              markPrice: '90405.00',
              indexPrice: '90398.00',
              priceChange: '400.00',
              priceChangePercent: '0.44',
              highPrice: '90800.00',
              lowPrice: '89700.00',
              volume: '5200',
              quoteVolume: '470000000',
              fundingRate: '0.0001',
              tickSize: '0.1',
              stepSize: '0.001',
              minNotional: '5',
              maxLeverage: '50',
              capabilities: { dataSupported: true, analysisReady: true, paperTradable: true, reasonCodes: [] },
            },
          ],
        }),
      ),
      http.get('/api/v1/market/candles', ({ request }) => {
        const url = new URL(request.url);
        const iv = url.searchParams.get('interval') ?? '15m';
        seenIntervals.push(iv);
        return HttpResponse.json({
          ...makeSeries(),
          interval: iv as CandleSeriesResponse['interval'],
        });
      }),
    );

    const qc = createTestQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter>
            <BinanceMarketTerminal />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );

    const moreBtn = await screen.findByTestId('timeframe-more-btn');
    await user.click(moreBtn);
    expect(await screen.findByTestId('timeframe-more-menu')).toBeInTheDocument();

    await user.click(screen.getByTestId('timeframe-opt-30m'));
    await waitFor(() => {
      expect(seenIntervals).toContain('30m');
      expect(screen.getByTestId('timeframe-more-btn')).toHaveTextContent('30dk');
    });

    await user.click(screen.getByTestId('timeframe-more-btn'));
    await user.click(screen.getByTestId('timeframe-opt-1w'));
    await waitFor(() => {
      expect(seenIntervals).toContain('1w');
      expect(screen.getByTestId('timeframe-more-btn')).toHaveTextContent('1H');
    });

    await user.click(screen.getByTestId('timeframe-more-btn'));
    await user.click(screen.getByTestId('timeframe-opt-1M'));
    await waitFor(() => {
      expect(seenIntervals).toContain('1M');
      expect(screen.getByTestId('timeframe-more-btn')).toHaveTextContent('1Ay');
    });
  });
});
