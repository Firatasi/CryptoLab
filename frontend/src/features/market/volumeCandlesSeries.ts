import {
  customSeriesDefaultOptions,
  type CustomData,
  type CustomSeriesOptions,
  type CustomSeriesPricePlotValues,
  type CustomSeriesWhitespaceData,
  type ICustomSeriesPaneRenderer,
  type ICustomSeriesPaneView,
  type PaneRendererCustomData,
  type PriceToCoordinateConverter,
  type Time,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import { CHART_COLORS } from './chartTheme';

export interface VolumeCandleData<HorzScaleItem = Time> extends CustomData<HorzScaleItem> {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface VolumeCandlesSeriesOptions extends CustomSeriesOptions {
  upColor: string;
  downColor: string;
  upBorderColor: string;
  downBorderColor: string;
}

class VolumeCandlesRenderer implements ICustomSeriesPaneRenderer {
  private _data: PaneRendererCustomData<Time, VolumeCandleData<Time>> | null = null;
  private _options: VolumeCandlesSeriesOptions | null = null;

  update(
    data: PaneRendererCustomData<Time, VolumeCandleData<Time>>,
    options: VolumeCandlesSeriesOptions,
  ): void {
    this._data = data;
    this._options = options;
  }

  draw(
    target: CanvasRenderingTarget2D,
    priceConverter: PriceToCoordinateConverter,
  ): void {
    const data = this._data;
    const options = this._options;
    if (!data || !options || data.bars.length === 0 || !data.visibleRange) {
      return;
    }

    const from = Math.max(0, data.visibleRange.from);
    const to = Math.min(data.bars.length, data.visibleRange.to);
    if (from >= to) return;

    let maxVolume = 0;
    let volSum = 0;
    let volCount = 0;
    for (let i = from; i < to; i++) {
      const v = data.bars[i]?.originalData?.volume ?? 0;
      if (Number.isFinite(v) && v > 0) {
        if (v > maxVolume) maxVolume = v;
        volSum += v;
        volCount += 1;
      }
    }
    const avgVolume = volCount > 0 ? volSum / volCount : 0;
    const barSpacing = Math.max(2, data.barSpacing);
    const maxBodyWidth = Math.max(3, Math.floor(barSpacing * 0.92));
    const minBodyWidth = Math.max(1.5, Math.min(maxBodyWidth, barSpacing * 0.24));

    target.useMediaCoordinateSpace(({ context }) => {
      for (let i = from; i < to; i++) {
        const item = data.bars[i];
        const bar = item.originalData;
        if (!bar) continue;

        const yOpen = priceConverter(bar.open);
        const yHigh = priceConverter(bar.high);
        const yLow = priceConverter(bar.low);
        const yClose = priceConverter(bar.close);
        if (yOpen === null || yHigh === null || yLow === null || yClose === null) {
          continue;
        }

        const isUp = bar.close >= bar.open;
        const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
        const norm = maxVolume > 0 ? Math.min(1, Math.sqrt(vol / maxVolume)) : 0.5;
        const isHighVol = avgVolume > 0 && vol >= avgVolume * 1.45;
        const width = minBodyWidth + (maxBodyWidth - minBodyWidth) * norm;

        const xCenter = Math.round(item.x) + 0.5;
        const halfW = width / 2;
        const xLeft = item.x - halfW;

        const baseColor = isUp ? options.upColor : options.downColor;
        const borderColor = isUp ? options.upBorderColor : options.downBorderColor;
        const fillAlpha = isHighVol ? 0.96 : 0.38 + 0.54 * norm;

        // Fitil (high - low)
        context.save();
        context.strokeStyle = baseColor;
        context.lineWidth = isHighVol ? 1.5 : 1;
        context.beginPath();
        context.moveTo(xCenter, yHigh);
        context.lineTo(xCenter, yLow);
        context.stroke();

        // Hacim orantılı gövde
        const bodyTop = Math.min(yOpen, yClose);
        const rawBodyHeight = Math.abs(yClose - yOpen);
        const bodyHeight = Math.max(1.5, rawBodyHeight);

        context.globalAlpha = fillAlpha;
        context.fillStyle = baseColor;
        context.fillRect(xLeft, bodyTop, width, bodyHeight);

        context.globalAlpha = isHighVol ? 1 : 0.72;
        context.strokeStyle = borderColor;
        context.lineWidth = isHighVol ? 1.25 : 0.75;
        context.strokeRect(xLeft, bodyTop, width, bodyHeight);
        context.restore();
      }
    });
  }
}

export class VolumeCandlesPaneView
  implements ICustomSeriesPaneView<Time, VolumeCandleData<Time>, VolumeCandlesSeriesOptions>
{
  private _renderer = new VolumeCandlesRenderer();

  renderer(): ICustomSeriesPaneRenderer {
    return this._renderer;
  }

  update(
    data: PaneRendererCustomData<Time, VolumeCandleData<Time>>,
    seriesOptions: VolumeCandlesSeriesOptions,
  ): void {
    this._renderer.update(data, seriesOptions);
  }

  priceValueBuilder(plotRow: VolumeCandleData<Time>): CustomSeriesPricePlotValues {
    return [plotRow.high, plotRow.low, plotRow.close];
  }

  isWhitespace(
    data: VolumeCandleData<Time> | CustomSeriesWhitespaceData<Time>,
  ): data is CustomSeriesWhitespaceData<Time> {
    return !('open' in data && 'high' in data && 'low' in data && 'close' in data);
  }

  defaultOptions(): VolumeCandlesSeriesOptions {
    return {
      ...customSeriesDefaultOptions,
      color: CHART_COLORS.up,
      upColor: CHART_COLORS.up,
      downColor: CHART_COLORS.down,
      upBorderColor: CHART_COLORS.upBorder,
      downBorderColor: CHART_COLORS.downBorder,
    };
  }
}
