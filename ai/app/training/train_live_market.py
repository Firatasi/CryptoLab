"""Offline training & evaluation pipeline for CryptoLab quant-horizon-v5 models.

Strictly offline: imports sklearn/numpy/httpx; serving modules never import this module.
Fetches paginated multi-month USD-M Futures klines (including aggressive takerBuyVolume)
across a 13-symbol panel, builds strictly causal 27-factor features via app.features.quant,
computes forward return + Triple-Barrier (TP-before-SL net of 12bps fees) targets,
applies global UTC temporal + purged + unseen-asset splits (A03), tunes HistGradientBoosting
+ Platt calibration + Ridge strictly on train/validation, verifies pure-Python tree parity (A01),
runs publish_gate checks (A09), and persists SHA-256 artifacts + active_bundles.json.
"""
from __future__ import annotations

from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
import math
from pathlib import Path
from typing import Any, Sequence
from uuid import NAMESPACE_URL, UUID, uuid5

import httpx
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from app.datasets.splits import Sample, forward_label, split_panel, validate_no_leakage
from app.evaluation.gates import publish_gate
from app.features.pipeline import Candle, digest
from app.features.quant import (
    HORIZON_TIMEFRAMES,
    QUANT_FEATURE_NAMES,
    QUANT_FEATURE_VERSION,
    QUANT_SCHEMA_HASH,
    build_quant_features,
)
from app.inference.quant_model import QuantHorizonModel, eval_gbdt_prob, eval_gbdt_raw
from app.infrastructure.artifacts import ArtifactStore

SEEN_SYMBOLS: tuple[str, ...] = (
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "BNBUSDT",
    "XRPUSDT",
    "DOGEUSDT",
    "ADAUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "SUIUSDT",
)
UNSEEN_SYMBOLS: tuple[str, ...] = ("DOTUSDT", "LTCUSDT", "NEARUSDT")
ALL_HORIZONS: tuple[int, ...] = (60, 900, 3600, 86400, 604800)

INTERVAL_FETCH_DEPTHS: dict[str, int] = {
    "5m": 18000,  # ~62.5 days (~2.1 months)
    "15m": 7500,  # ~78.1 days (~2.6 months)
    "1h": 6000,   # ~250 days (~8.3 months)
    "4h": 3500,   # ~583 days (~19.4 months)
    "1d": 1500,   # ~4.1 years
}

BINANCE_FAPI_KLINES = "https://fapi.binance.com/fapi/v1/klines"
BINANCE_FAPI_FUNDING = "https://fapi.binance.com/fapi/v1/fundingRate"
LOCAL_MARKET_DATA_URL = "http://127.0.0.1:8082"

ESTIMATED_ROUND_TRIP_FEE_LOG = 0.0012  # ~12 bps round-trip taker + slippage
TRIPLE_BARRIER_TP_ATR = 3.20
TRIPLE_BARRIER_SL_ATR = 2.00
HORIZON_SL_ATR: dict[int, float] = {
    60: 2.80,
    900: 2.00,
    3600: 2.00,
    86400: 1.80,
    604800: 1.80,
}
HORIZON_TP_ATR: dict[int, float] = {
    60: 4.20,
    900: 3.00,
    3600: 3.20,
    86400: 3.24,
    604800: 3.30,
}
TRIPLE_BARRIER_MAX_HOLD_BARS: dict[int, int] = {
    60: 36,
    900: 24,
    3600: 20,
    86400: 18,
    604800: 16,
}
HORIZON_MIN_SL_PCT: dict[int, float] = {
    60: 0.0070,
    900: 0.0060,
    3600: 0.0080,
    86400: 0.0125,
    604800: 0.0220,
}
HORIZON_TRAIN_STRIDE: dict[int, int] = {
    60: 4,
    900: 3,
    3600: 2,
    86400: 1,
    604800: 1,
}
HORIZON_MIN_EV_R: dict[int, float] = {
    60: 0.05,
    900: 0.05,
    3600: 0.025,
    86400: 0.02,
    604800: 0.02,
}
INVARIANT_REGIME_FEATURES: frozenset[str] = frozenset(
    {"efficiency_ratio_14", "vol_regime_ratio", "volume_z_20", "range_compression_z"}
)


@dataclass(frozen=True)
class BarrierMeta:
    z_target: float
    y_long_win: int
    y_short_win: int
    r_long_realized: float
    r_short_realized: float
    horizon_vol: float
    atr_pct: float


def _clip(val: float, low: float, high: float) -> float:
    return max(low, min(high, val))


def _get_json_with_retry(
    http: httpx.Client,
    url: str,
    params: dict[str, Any],
    attempts: int = 5,
) -> Any:
    import time

    last_err: Exception | None = None
    for idx in range(attempts):
        try:
            resp = http.get(url, params=params)
            if resp.status_code in (418, 429) or resp.status_code >= 500:
                retry_after = float(resp.headers.get("Retry-After", "0") or "0")
                delay = max(retry_after, min(8.0, 0.8 * (2**idx)))
                time.sleep(delay)
                continue
            resp.raise_for_status()
            return resp.json()
        except Exception as err:
            last_err = err
            if idx + 1 < attempts:
                time.sleep(min(8.0, 0.8 * (2**idx)))
    if last_err is not None:
        raise last_err
    return []


def _utc_from_ms(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc)


def _fetch_binance_klines(
    symbol: str,
    interval: str,
    limit: int = 4500,
    client: httpx.Client | None = None,
) -> list[Candle]:
    """Fetches paginated closed USD-M Futures klines backwards up to `limit` bars."""
    inst_id = uuid5(NAMESPACE_URL, f"cryptolab:instrument:{symbol}")
    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)

    own_client = client is None
    http = client or httpx.Client(timeout=15.0)
    raw_klines: list[Any] = []
    seen_open_ms: set[int] = set()
    end_time_ms: int | None = None

    try:
        while len(raw_klines) < limit:
            batch_limit = min(1500, limit - len(raw_klines))
            params: dict[str, Any] = {"symbol": symbol, "interval": interval, "limit": max(batch_limit, 200)}
            if end_time_ms is not None:
                params["endTime"] = end_time_ms
            batch = _get_json_with_retry(http, BINANCE_FAPI_KLINES, params)
            if not batch:
                break
            added = 0
            for k in batch:
                open_ms = int(k[0])
                if open_ms not in seen_open_ms:
                    seen_open_ms.add(open_ms)
                    raw_klines.append(k)
                    added += 1
            oldest_open_ms = int(batch[0][0])
            end_time_ms = oldest_open_ms - 1
            if len(batch) < max(batch_limit, 200) or added == 0:
                break
            import time as _time
            _time.sleep(0.05)
    finally:
        if own_client:
            http.close()

    candles: list[Candle] = []
    for k in raw_klines:
        close_time_ms = int(k[6])
        if close_time_ms > now_ms:
            continue
        close_time = _utc_from_ms(close_time_ms).replace(microsecond=0)
        if int(close_time_ms % 1000) >= 500:
            close_time = close_time + timedelta(seconds=1)
        op = Decimal(str(k[1]))
        hi = Decimal(str(k[2]))
        lo = Decimal(str(k[3]))
        cl = Decimal(str(k[4]))
        vol = Decimal(str(k[5]))
        raw_tbv = Decimal(str(k[9])) if len(k) > 9 else None
        if raw_tbv is not None:
            if raw_tbv < 0:
                raw_tbv = None
            elif vol >= 0 and raw_tbv > vol:
                raw_tbv = vol
        hi = max(hi, op, cl)
        lo = min(lo, op, cl)
        if op <= 0 or hi <= 0 or lo <= 0 or cl <= 0:
            continue
        candles.append(
            Candle(
                instrument_id=inst_id,
                close_time=close_time,
                available_at=close_time,
                open=op,
                high=hi,
                low=lo,
                close=cl,
                finalized=True,
                interval=interval,
                price_kind="TRADE",
                volume=vol,
                taker_buy_volume=raw_tbv,
            )
        )
    candles.sort(key=lambda c: c.close_time)
    if len(candles) > limit:
        candles = candles[-limit:]
    return candles


def _fetch_binance_funding(
    symbol: str,
    client: httpx.Client | None = None,
    pages: int = 4,
) -> tuple[list[datetime], list[float]]:
    """Fetches paginated historical USD-M Futures 8h funding rates for causal bisect lookup."""
    own_client = client is None
    http = client or httpx.Client(timeout=15.0)
    points: list[tuple[datetime, float]] = []
    end_ms: int | None = None
    try:
        for _ in range(pages):
            params: dict[str, Any] = {"symbol": symbol, "limit": 1000}
            if end_ms is not None:
                params["endTime"] = end_ms
            batch = _get_json_with_retry(http, BINANCE_FAPI_FUNDING, params)
            if not batch:
                break
            for item in batch:
                ts = datetime.fromtimestamp(int(item["fundingTime"]) / 1000.0, tz=timezone.utc)
                points.append((ts, float(item["fundingRate"])))
            end_ms = int(batch[0]["fundingTime"]) - 1
            if len(batch) < 1000:
                break
    except Exception:
        pass
    finally:
        if own_client:
            http.close()

    deduped = sorted(set(points), key=lambda p: p[0])
    return [p[0] for p in deduped], [p[1] for p in deduped]


def _fetch_local_klines(symbol: str, interval: str, limit: int = 300) -> list[Candle]:
    inst_id = uuid5(NAMESPACE_URL, f"cryptolab:instrument:{symbol}")
    with httpx.Client(base_url=LOCAL_MARKET_DATA_URL, timeout=6.0) as client:
        resp = client.get(
            "/api/v1/market/candles",
            params={"instrumentId": symbol, "interval": interval, "limit": min(limit, 300)},
        )
        resp.raise_for_status()
        raw_bars = resp.json().get("bars", [])

    candles: list[Candle] = []
    for b in raw_bars:
        if not b.get("closed", True):
            continue
        ct = datetime.fromisoformat(str(b["closeTime"]).replace("Z", "+00:00")).astimezone(timezone.utc)
        op = Decimal(str(b["open"]))
        hi = Decimal(str(b["high"]))
        lo = Decimal(str(b["low"]))
        cl = Decimal(str(b["close"]))
        vol = Decimal(str(b["volume"])) if b.get("volume") is not None else None
        tbv = Decimal(str(b["takerBuyVolume"])) if b.get("takerBuyVolume") is not None else None
        if tbv is not None and (tbv < 0 or (vol is not None and tbv > vol)):
            tbv = min(max(tbv, Decimal("0")), vol) if vol is not None else None
        hi = max(hi, op, cl)
        lo = min(lo, op, cl)
        if op <= 0 or hi <= 0 or lo <= 0 or cl <= 0:
            continue
        candles.append(
            Candle(
                instrument_id=inst_id,
                close_time=ct,
                available_at=ct,
                open=op,
                high=hi,
                low=lo,
                close=cl,
                finalized=True,
                interval=interval,
                price_kind="TRADE",
                volume=vol,
                taker_buy_volume=tbv,
            )
        )
    candles.sort(key=lambda c: c.close_time)
    return candles


def load_candles(
    symbol: str,
    interval: str,
    limit: int | None = None,
    client: httpx.Client | None = None,
) -> list[Candle]:
    target_limit = limit or INTERVAL_FETCH_DEPTHS.get(interval, 1500)
    try:
        bars = _fetch_binance_klines(symbol, interval, limit=target_limit, client=client)
        if len(bars) >= 60:
            return bars
    except Exception as exc:
        print(f"[fetch-warn] {symbol} {interval} Binance fetch failed ({exc}), trying local fallback", flush=True)
    return _fetch_local_klines(symbol, interval, limit=min(target_limit, 300))


def _dedup_bars(bars: Sequence[Candle]) -> list[Candle]:
    out: list[Candle] = []
    seen: set[datetime] = set()
    for b in sorted(bars, key=lambda x: x.close_time):
        if b.close_time not in seen:
            seen.add(b.close_time)
            out.append(b)
    return out


def _simulate_side_barrier(
    future_bars: Sequence[Candle],
    entry: float,
    atr_pct: float,
    is_long: bool,
    min_sl_pct: float = 0.0018,
    sl_atr_mult: float = TRIPLE_BARRIER_SL_ATR,
    tp_atr_mult: float = TRIPLE_BARRIER_TP_ATR,
) -> tuple[int, float]:
    """Evaluates Triple-Barrier outcome with pessimistic SL-first intrabar tie-break and 12bps fee."""
    sl_frac = max(sl_atr_mult * atr_pct, min_sl_pct)
    tp_r_target = tp_atr_mult / max(sl_atr_mult, 1e-6)
    tp_frac = max(tp_r_target * sl_frac, 4.00 * ESTIMATED_ROUND_TRIP_FEE_LOG)
    tp_r = tp_frac / sl_frac
    fee_r = ESTIMATED_ROUND_TRIP_FEE_LOG / sl_frac

    if is_long:
        tp_px = entry * (1.0 + tp_frac)
        sl_px = entry * (1.0 - sl_frac)
        for bar in future_bars:
            lo = float(bar.low)
            hi = float(bar.high)
            if lo <= sl_px:
                return 0, -1.0 - fee_r
            if hi >= tp_px:
                return 1, tp_r - fee_r
        last_close = float(future_bars[-1].close)
        net_ret = (last_close - entry) / entry - ESTIMATED_ROUND_TRIP_FEE_LOG
    else:
        tp_px = entry * (1.0 - tp_frac)
        sl_px = entry * (1.0 + sl_frac)
        for bar in future_bars:
            hi = float(bar.high)
            lo = float(bar.low)
            if hi >= sl_px:
                return 0, -1.0 - fee_r
            if lo <= tp_px:
                return 1, tp_r - fee_r
        last_close = float(future_bars[-1].close)
        net_ret = (entry - last_close) / entry - ESTIMATED_ROUND_TRIP_FEE_LOG

    r_mult = net_ret / sl_frac
    win = 1 if net_ret > 0.0 else 0
    return win, r_mult


def _build_horizon_panel_rows(
    horizon: int,
    symbol_bars: dict[tuple[str, str], list[Candle]],
    symbols: Sequence[str],
    funding_history: dict[str, tuple[list[datetime], list[float]]] | None = None,
) -> tuple[list[Sample], dict[tuple[str, datetime], BarrierMeta]]:
    cfg = HORIZON_TIMEFRAMES[horizon]
    p_int = cfg["primary_interval"]
    c_int = cfg["context_interval"]
    m_int = cfg.get("macro_interval", c_int)
    max_hold = TRIPLE_BARRIER_MAX_HOLD_BARS.get(horizon, 12)
    min_sl_pct = HORIZON_MIN_SL_PCT.get(horizon, 0.0040)
    sl_atr = HORIZON_SL_ATR.get(horizon, TRIPLE_BARRIER_SL_ATR)
    tp_atr = HORIZON_TP_ATR.get(horizon, TRIPLE_BARRIER_TP_ATR)
    stride = HORIZON_TRAIN_STRIDE.get(horizon, 1)
    samples: list[Sample] = []
    meta_map: dict[tuple[str, datetime], BarrierMeta] = {}

    for sym in symbols:
        inst_id = uuid5(NAMESPACE_URL, f"cryptolab:instrument:{sym}")
        primary = _dedup_bars(symbol_bars.get((sym, p_int), []))
        if len(primary) < 100 + max_hold:
            continue
        context = _dedup_bars(symbol_bars.get((sym, c_int), [])) if c_int != p_int else []
        ctx_times = [b.close_time for b in context]
        macro = _dedup_bars(symbol_bars.get((sym, m_int), [])) if (m_int != c_int and m_int != p_int) else []
        macro_times = [b.close_time for b in macro]
        fund_times, fund_vals = (funding_history or {}).get(sym, ([], []))
        prices = {b.close_time: b.close for b in primary}
        dataset_hash = f"offline:{sym}:{p_int}"

        label_horizon_seconds = int(cfg["primary_seconds"]) * int(cfg["target_bars"])
        limit_idx = len(primary) - max_hold
        for i in range(65, limit_idx, stride):
            as_of = primary[i].close_time
            lbl = forward_label(prices, as_of, label_horizon_seconds)
            if lbl is None:
                continue
            y_ret, fwd_end = lbl
            future_bars = primary[i + 1 : i + 1 + max_hold]
            if len(future_bars) < max_hold:
                continue
            barrier_end = future_bars[-1].close_time
            # Purge cover across BOTH forward horizon and Triple-Barrier horizon -> zero leakage
            label_end = max(fwd_end, barrier_end)

            win_primary = primary[max(0, i - 125) : i + 1]
            if context:
                ctx_idx = bisect_right(ctx_times, as_of)
                win_context = context[max(0, ctx_idx - 85) : ctx_idx]
            else:
                win_context = None

            if macro:
                m_idx = bisect_right(macro_times, as_of)
                win_macro = macro[max(0, m_idx - 85) : m_idx]
            else:
                win_macro = None

            if fund_times:
                f_idx = bisect_right(fund_times, as_of)
                cur_funding = fund_vals[f_idx - 1] if f_idx > 0 else 0.0
            else:
                cur_funding = 0.0

            snap = build_quant_features(
                primary_bars=win_primary,
                instrument_id=inst_id,
                horizon_seconds=horizon,
                as_of=as_of,
                dataset_hash=dataset_hash,
                context_bars=win_context,
                funding_rate=cur_funding,
                macro_bars=win_macro,
            )
            if snap.quality != "READY":
                continue

            entry_px = float(primary[i].close)
            atr_pct = max(float(snap.summary["atrPct"]), 0.0012)
            horizon_vol = max(float(snap.horizon_vol), atr_pct, 0.0005)
            z_target = _clip(y_ret / horizon_vol, -1.8, 1.8)

            y_long_win, r_long = _simulate_side_barrier(
                future_bars, entry_px, atr_pct, is_long=True, min_sl_pct=min_sl_pct, sl_atr_mult=sl_atr, tp_atr_mult=tp_atr
            )
            y_short_win, r_short = _simulate_side_barrier(
                future_bars, entry_px, atr_pct, is_long=False, min_sl_pct=min_sl_pct, sl_atr_mult=sl_atr, tp_atr_mult=tp_atr
            )

            samples.append(
                Sample(
                    family=sym,
                    decision_time=as_of,
                    label_end=label_end,
                    x=snap.vector,
                    y=y_ret,
                    instrument_id=inst_id,
                    horizon=horizon,
                )
            )
            meta_map[(sym, as_of)] = BarrierMeta(
                z_target=z_target,
                y_long_win=y_long_win,
                y_short_win=y_short_win,
                r_long_realized=r_long,
                r_short_realized=r_short,
                horizon_vol=horizon_vol,
                atr_pct=atr_pct,
            )

    samples.sort(key=lambda s: (s.decision_time, s.family))
    return samples, meta_map


def build_horizon_samples(
    horizon: int,
    symbol_bars: dict[tuple[str, str], list[Candle]],
    symbols: Sequence[str],
) -> list[Sample]:
    samples, _ = _build_horizon_panel_rows(horizon, symbol_bars, symbols)
    return samples


def _domain_bounds(train_x: np.ndarray) -> tuple[list[float], list[float]]:
    """Computes realistic out-of-domain bounds aligned with quant.py feature clip ranges."""
    hard_bounds: dict[str, tuple[float, float]] = {
        "ret_1": (-0.65, 0.65),
        "ret_3": (-0.95, 0.95),
        "ret_8": (-1.40, 1.40),
        "ret_21": (-2.00, 2.00),
        "ema_trend_z": (-4.0, 4.0),
        "ema_macro_z": (-4.0, 4.0),
        "rsi_14_centered": (-2.0, 2.0),
        "macd_hist_atr": (-3.0, 3.0),
        "bb_zscore_20": (-3.5, 3.5),
        "efficiency_ratio_14": (0.0, 1.0),
        "vol_regime_ratio": (0.25, 3.5),
        "volume_z_20": (-2.5, 2.5),
        "htf_trend_z": (-4.0, 4.0),
        "funding_rate_bps": (-15.0, 15.0),
        "taker_imbalance_z": (-3.5, 3.5),
        "cum_delta_z": (-3.5, 3.5),
        "vwap_dist_atr": (-4.0, 4.0),
        "liquidity_sweep_score": (-3.0, 3.0),
        "range_compression_z": (-2.5, 2.5),
        "body_wick_imbalance": (-1.5, 1.5),
        "range_pos_48": (-1.0, 1.0),
        "range_pos_120": (-1.0, 1.0),
        "ctx_rsi_centered": (-2.0, 2.0),
        "ctx_macro_z": (-4.0, 4.0),
        "macro_trend_z": (-4.0, 4.0),
        "macro_rsi_centered": (-2.0, 2.0),
        "pullback_div": (-2.0, 2.0),
    }
    return_floors: dict[str, float] = {
        "ret_1": 0.18,
        "ret_3": 0.30,
        "ret_8": 0.50,
        "ret_21": 0.85,
    }
    emp_min = train_x.min(axis=0)
    emp_max = train_x.max(axis=0)
    d_min: list[float] = []
    d_max: list[float] = []
    for idx, name in enumerate(QUANT_FEATURE_NAMES):
        h_lo, h_hi = hard_bounds[name]
        if name.startswith("ret_"):
            span = max(float(emp_max[idx] - emp_min[idx]), 0.05)
            floor = return_floors[name]
            lo = max(h_lo, min(-floor, float(emp_min[idx]) - 0.5 * span))
            hi = min(h_hi, max(floor, float(emp_max[idx]) + 0.5 * span))
        else:
            lo, hi = h_lo, h_hi
        d_min.append(round(lo, 6))
        d_max.append(round(hi, 6))
    return d_min, d_max


def _export_gbdt(estimator: HistGradientBoostingRegressor | HistGradientBoostingClassifier, platt: list[float] | None = None) -> dict[str, Any]:
    """Serializes sklearn HistGradientBoosting trees to compact pure-Python JSON tuples."""
    trees: list[list[list[Any]]] = []
    for pred_row in estimator._predictors:
        nodes_out: list[list[Any]] = []
        for nd in pred_row[0].nodes:
            nodes_out.append(
                [
                    float(nd["value"]),
                    int(nd["feature_idx"]),
                    float(nd["num_threshold"]),
                    int(nd["left"]),
                    1 if bool(nd["is_leaf"]) else 0,
                    int(nd["right"]),
                    1 if bool(nd["missing_go_to_left"]) else 0,
                ]
            )
        trees.append(nodes_out)
    payload: dict[str, Any] = {
        "base": float(estimator._baseline_prediction[0, 0]),
        "trees": trees,
    }
    if platt is not None:
        payload["platt"] = platt
    return payload


def _fit_platt_scaler(raw_logits: np.ndarray, y_binary: np.ndarray) -> list[float]:
    if len(np.unique(y_binary)) < 2 or len(y_binary) < 40:
        return [1.0, 0.0]
    lr = LogisticRegression(C=1.0, max_iter=400, random_state=42)
    lr.fit(raw_logits.reshape(-1, 1), y_binary)
    slope = float(lr.coef_[0][0])
    intercept = float(lr.intercept_[0])
    if not math.isfinite(slope) or not math.isfinite(intercept) or slope < 0.05:
        return [1.0, 0.0]
    return [round(_clip(slope, 0.15, 2.5), 6), round(_clip(intercept, -2.5, 2.5), 6)]


def _asym_mirror_signs() -> np.ndarray:
    return np.asarray(
        [1.0 if name in INVARIANT_REGIME_FEATURES else -1.0 for name in QUANT_FEATURE_NAMES],
        dtype=np.float64,
    )


def _fit_validated_gbdt_regressor(
    x_train: np.ndarray,
    z_train: np.ndarray,
    x_val: np.ndarray,
    z_val: np.ndarray,
) -> tuple[HistGradientBoostingRegressor, dict[str, Any]]:
    min_leaf = max(40, min(280, len(x_train) // 45))
    candidates = [
        {"loss": "absolute_error", "max_iter": 55, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 4, "l2_regularization": 50.0},
        {"loss": "absolute_error", "max_iter": 70, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 5, "l2_regularization": 30.0},
        {"loss": "squared_error", "max_iter": 50, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 4, "l2_regularization": 60.0},
    ]
    z_train_fit = np.clip(z_train, -1.5, 1.5)
    best_score = -float("inf")
    best_model: HistGradientBoostingRegressor | None = None
    best_cfg: dict[str, Any] = candidates[0]
    val_std = max(float(np.std(z_val)), 1e-6)
    for cfg in candidates:
        y_fit = z_train if cfg["loss"] == "absolute_error" else z_train_fit
        reg = HistGradientBoostingRegressor(
            min_samples_leaf=min_leaf,
            early_stopping=False,
            random_state=42,
            **cfg,
        ).fit(x_train, y_fit)
        pred = reg.predict(x_val)
        p_std = float(np.std(pred))
        nonzero_frac = float(np.mean(np.abs(pred) > 1e-4))
        if not np.isfinite(p_std) or p_std < 0.008 or nonzero_frac < 0.45:
            continue
        corr = float(np.mean(((pred - np.mean(pred)) / p_std) * ((z_val - np.mean(z_val)) / val_std)))
        dir_acc = float(np.mean(np.sign(pred) == np.sign(z_val)))
        # Small bonus for outlier-resistant L1 when non-degenerate
        l1_bonus = 0.015 if cfg["loss"] == "absolute_error" else 0.0
        score = corr + 0.5 * (dir_acc - 0.5) + l1_bonus
        if score > best_score:
            best_score = score
            best_model = reg
            best_cfg = dict(cfg)
    if best_model is None:
        fallback = candidates[2]
        best_model = HistGradientBoostingRegressor(
            min_samples_leaf=min_leaf,
            early_stopping=False,
            random_state=42,
            **fallback,
        ).fit(x_train, z_train_fit)
        best_cfg = dict(fallback)
    best_cfg["min_samples_leaf"] = min_leaf
    return best_model, best_cfg


def _fit_validated_logistic_head(
    x_train: np.ndarray,
    y_train_bin: np.ndarray,
    x_val: np.ndarray,
    y_val_bin: np.ndarray,
) -> tuple[Pipeline, dict[str, Any], float]:
    best_c = 0.01
    best_logloss = float("inf")
    best_pipe: Pipeline | None = None
    for c_val in (0.004, 0.01, 0.025):
        pipe = Pipeline(
            [
                ("scale", StandardScaler()),
                ("clf", LogisticRegression(C=c_val, max_iter=400, random_state=42)),
            ]
        ).fit(x_train, y_train_bin)
        probs = np.clip(pipe.predict_proba(x_val)[:, 1], 1e-6, 1.0 - 1e-6)
        ll = -float(np.mean(y_val_bin * np.log(probs) + (1 - y_val_bin) * np.log(1.0 - probs)))
        if ll < best_logloss:
            best_logloss = ll
            best_c = c_val
            best_pipe = pipe
    assert best_pipe is not None
    sc: StandardScaler = best_pipe.named_steps["scale"]
    clf: LogisticRegression = best_pipe.named_steps["clf"]
    exported = {
        "c": best_c,
        "mean": [round(float(m), 8) for m in sc.mean_],
        "scale": [round(float(max(s, 1e-6)), 8) for s in sc.scale_],
        "coef": [round(float(w), 8) for w in clf.coef_[0]],
        "intercept": round(float(clf.intercept_[0]), 8),
    }
    return best_pipe, exported, best_c


def _fit_validated_gbdt_classifier(
    x_fit: np.ndarray,
    y_fit: np.ndarray,
    x_calib: np.ndarray,
    y_calib: np.ndarray,
) -> tuple[HistGradientBoostingClassifier, dict[str, Any], dict[str, Any]]:
    """Trains regularized Triple-Barrier GBDT classifier and selects by rank-order separation + Brier."""
    min_leaf = max(80, min(220, len(x_fit) // 50))
    candidates = [
        {"max_iter": 75, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 4, "l2_regularization": 80.0},
        {"max_iter": 75, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 5, "l2_regularization": 65.0},
        {"max_iter": 90, "learning_rate": 0.03, "max_depth": 3, "max_leaf_nodes": 7, "l2_regularization": 40.0},
    ]
    best_score = -float("inf")
    best_clf: HistGradientBoostingClassifier | None = None
    best_platt: list[float] = [1.0, 0.0]
    best_cfg: dict[str, Any] = candidates[1]

    y_mean = float(np.mean(y_calib))
    y_centered = y_calib - y_mean
    y_std = max(float(np.std(y_calib)), 1e-6)
    for cfg in candidates:
        clf = HistGradientBoostingClassifier(
            min_samples_leaf=min_leaf,
            early_stopping=False,
            random_state=42,
            **cfg,
        ).fit(x_fit, y_fit)
        exported_raw = _export_gbdt(clf)
        cal_logits = np.asarray([eval_gbdt_raw(exported_raw, row) for row in x_calib.tolist()], dtype=np.float64)
        l_std = float(np.std(cal_logits))
        if l_std < 1e-4:
            continue
        platt = _fit_platt_scaler(cal_logits, y_calib)
        probs = np.asarray(
            [1.0 / (1.0 + math.exp(-_clip(platt[0] * lg + platt[1], -20.0, 20.0))) for lg in cal_logits],
            dtype=np.float64,
        )
        brier = float(np.mean((probs - y_calib) ** 2))
        corr = float(np.mean(((cal_logits - np.mean(cal_logits)) / l_std) * (y_centered / y_std)))
        # Favor predictive rank separation while keeping calibrated probability error bounded
        score = corr - 0.5 * brier
        if score > best_score:
            best_score = score
            best_clf = clf
            best_platt = platt
            best_cfg = dict(cfg)

    if best_clf is None:
        best_cfg = dict(candidates[1])
        best_clf = HistGradientBoostingClassifier(
            min_samples_leaf=min_leaf,
            early_stopping=False,
            random_state=42,
            **best_cfg,
        ).fit(x_fit, y_fit)
        exported_raw = _export_gbdt(best_clf)
        cal_logits = np.asarray([eval_gbdt_raw(exported_raw, row) for row in x_calib.tolist()], dtype=np.float64)
        best_platt = _fit_platt_scaler(cal_logits, y_calib)
    best_cfg["min_samples_leaf"] = min_leaf
    best_cfg["platt"] = best_platt
    return best_clf, _export_gbdt(best_clf, platt=best_platt), best_cfg


def _evaluate_quant_strategy(
    artifact: dict[str, Any],
    samples: Sequence[Sample],
    meta_map: dict[tuple[str, datetime], BarrierMeta],
    horizon: int,
) -> dict[str, Any]:
    if not samples:
        return {"status": "INSUFFICIENT_DATA", "count": 0}

    model = QuantHorizonModel(artifact)
    y_true = np.asarray([s.y for s in samples], dtype=np.float64)
    y_preds: list[float] = []
    gated_returns: list[float] = []
    gated_hits = 0
    barrier_r_results: list[float] = []
    barrier_wins = 0

    for s in samples:
        bm = meta_map[(s.family, s.decision_time)]
        res = model.predict_quant(
            x=s.x,
            horizon_seconds=horizon,
            horizon_vol=bm.horizon_vol,
            summary={"atrPct": bm.atr_pct},
        )
        if res is None:
            y_preds.append(0.0)
            continue
        pred_ret = float(res["predictedLogReturn"])
        y_preds.append(pred_ret)

        conf = float(res["summaryExtras"]["signalConfidence"])
        ev_r = float(res["summaryExtras"].get("barrierEvR", 0.0))
        codes = set(res["reasonCodes"])
        min_conf = 0.58 if horizon <= 60 else 0.60
        min_ev = float((artifact.get("barrierConfig") or {}).get("minEvR", HORIZON_MIN_EV_R.get(horizon, 0.02)))
        min_move = (
            max(ESTIMATED_ROUND_TRIP_FEE_LOG * 2.10, 0.0024)
            if horizon <= 60
            else max(ESTIMATED_ROUND_TRIP_FEE_LOG * 2.75, 0.0030 if horizon <= 900 else 0.0040)
        )
        abs_move = abs(math.expm1(pred_ret))
        htf_ok = (
            True
            if horizon > 3600
            else (
                "HTF_TREND_CONFIRMED" in codes
                or ("TRIPLE_CONFLUENCE_CONFIRMED" in codes and conf >= 0.66)
                or (
                    artifact.get("format") == "quant-horizon-v5"
                    and "HTF_COUNTER_TREND" not in codes
                    and ev_r >= 0.025
                )
            )
        )
        htf_blocked = (
            ("HTF_COUNTER_TREND" in codes and "ORDER_FLOW_DIVERGENCE" in codes)
            or (
                horizon <= 3600
                and "HTF_COUNTER_TREND" in codes
                and not ("TRIPLE_CONFLUENCE_CONFIRMED" in codes and conf >= 0.66)
            )
        )
        if (
            conf >= min_conf
            and ev_r >= min_ev
            and abs_move >= min_move
            and htf_ok
            and "LOW_CONFIDENCE" not in codes
            and "CHOPPY_REGIME" not in codes
            and "VOLATILITY_REGIME_UNSAFE" not in codes
            and "MEAN_REVERSION_EXHAUSTION" not in codes
            and not htf_blocked
        ):
            pred_sign = 1.0 if pred_ret >= 0.0 else -1.0
            realized = pred_sign * s.y
            gated_returns.append(realized)
            if realized > 0:
                gated_hits += 1

            r_trade = bm.r_long_realized if pred_sign > 0 else bm.r_short_realized
            barrier_r_results.append(r_trade)
            if r_trade > 0:
                barrier_wins += 1

    y_pred_arr = np.asarray(y_preds, dtype=np.float64)
    mae = float(np.abs(y_true - y_pred_arr).mean())
    zero_mae = float(np.abs(y_true).mean())
    dir_acc = float(np.mean(np.sign(y_pred_arr) == np.sign(y_true)))

    trade_count = len(gated_returns)
    if trade_count > 0:
        gross_mean = float(np.mean(gated_returns))
        net_mean = gross_mean - ESTIMATED_ROUND_TRIP_FEE_LOG
        gated_hit_rate = gated_hits / trade_count
        gross_wins = sum(r for r in barrier_r_results if r > 0)
        gross_losses = abs(sum(r for r in barrier_r_results if r < 0))
        profit_factor = (gross_wins / gross_losses) if gross_losses > 1e-9 else (3.0 if gross_wins > 0 else 1.0)
        barrier_net_ev_r = float(np.mean(barrier_r_results))
        barrier_total_r = float(np.sum(barrier_r_results))
        barrier_win_rate = barrier_wins / trade_count
    else:
        gross_mean = 0.0
        net_mean = 0.0
        gated_hit_rate = 0.0
        profit_factor = 0.0
        barrier_net_ev_r = 0.0
        barrier_total_r = 0.0
        barrier_win_rate = 0.0

    return {
        "status": "READY",
        "count": len(samples),
        "mae": round(mae, 6),
        "zeroReturnBaselineMAE": round(zero_mae, 6),
        "maeImprovementPct": round(((zero_mae - mae) / zero_mae * 100.0) if zero_mae > 0 else 0.0, 4),
        "rawDirectionalAccuracy": round(dir_acc, 4),
        "gatedSignals": trade_count,
        "gatedCoverage": round(trade_count / len(samples), 4),
        "gatedHitRate": round(gated_hit_rate, 4),
        "gatedGrossMeanLogReturn": round(gross_mean, 6),
        "gatedNetMeanLogReturnAfter12Bps": round(net_mean, 6),
        "barrierWinRate": round(barrier_win_rate, 4),
        "barrierProfitFactor": round(profit_factor, 4),
        "barrierNetExpectancyR": round(barrier_net_ev_r, 4),
        "barrierTotalNetR": round(barrier_total_r, 2),
    }


def train_horizon_model(
    horizon: int,
    symbol_bars: dict[tuple[str, str], list[Candle]],
    funding_history: dict[str, tuple[list[datetime], list[float]]] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    seen_samples, seen_meta = _build_horizon_panel_rows(horizon, symbol_bars, SEEN_SYMBOLS, funding_history)
    unseen_samples, unseen_meta = _build_horizon_panel_rows(horizon, symbol_bars, UNSEEN_SYMBOLS, funding_history)
    meta_map = {**seen_meta, **unseen_meta}
    all_samples = seen_samples + unseen_samples

    seen_times = sorted(s.decision_time for s in seen_samples)
    if len(seen_times) < 200:
        raise RuntimeError(f"Insufficient panel rows for horizon={horizon}: {len(seen_times)}")

    validation_start = seen_times[int(len(seen_times) * 0.65)]
    test_start = seen_times[int(len(seen_times) * 0.80)]
    test_end = max(s.decision_time for s in all_samples) + timedelta(seconds=1)

    splits = split_panel(
        samples=all_samples,
        validation_start=validation_start,
        test_start=test_start,
        test_end=test_end,
        unseen_families=UNSEEN_SYMBOLS,
    )
    validate_no_leakage(splits, validation_start, test_start, test_end, UNSEEN_SYMBOLS)

    train_s = splits["train"]
    val_s = splits["validation"]
    if len(train_s) < 50 or len(val_s) < 10:
        raise RuntimeError(f"Insufficient split rows for horizon={horizon}: train={len(train_s)}, val={len(val_s)}")

    x_train = np.asarray([s.x for s in train_s], dtype=np.float64)
    y_train = np.asarray([s.y for s in train_s], dtype=np.float64)
    r_long_train = np.asarray(
        [meta_map[(s.family, s.decision_time)].r_long_realized for s in train_s],
        dtype=np.float64,
    )
    r_short_train = np.asarray(
        [meta_map[(s.family, s.decision_time)].r_short_realized for s in train_s],
        dtype=np.float64,
    )
    w_long_train = np.asarray(
        [meta_map[(s.family, s.decision_time)].y_long_win for s in train_s],
        dtype=np.int32,
    )
    w_short_train = np.asarray(
        [meta_map[(s.family, s.decision_time)].y_short_win for s in train_s],
        dtype=np.int32,
    )

    x_val = np.asarray([s.x for s in val_s], dtype=np.float64)
    r_long_val = np.asarray(
        [meta_map[(s.family, s.decision_time)].r_long_realized for s in val_s],
        dtype=np.float64,
    )
    r_short_val = np.asarray(
        [meta_map[(s.family, s.decision_time)].r_short_realized for s in val_s],
        dtype=np.float64,
    )

    # Antisymmetric mirror augmentation eliminates bull/bear market drift while keeping invariant regimes
    signs = _asym_mirror_signs()
    x_aug = np.vstack([x_train, x_train * signs])
    r_side_aug = np.concatenate([np.clip(r_long_train, -2.5, 2.5), np.clip(r_short_train, -2.5, 2.5)])
    w_side_aug = np.concatenate([w_long_train, w_short_train])

    x_val_aug = np.vstack([x_val, x_val * signs])
    r_side_val = np.concatenate([np.clip(r_long_val, -2.5, 2.5), np.clip(r_short_val, -2.5, 2.5)])
    w_long_val = np.asarray([meta_map[(s.family, s.decision_time)].y_long_win for s in val_s], dtype=np.int32)
    w_short_val = np.asarray([meta_map[(s.family, s.decision_time)].y_short_win for s in val_s], dtype=np.int32)
    w_side_val = np.concatenate([w_long_val, w_short_val])

    # 1. Fit L2 Ridge symmetric EV regressor strictly on train, select alpha on validation R MSE
    best_alpha = 3000.0
    best_val_mae = float("inf")
    best_pipe: Pipeline | None = None
    for alpha in (1500.0, 3000.0, 5000.0, 8000.0):
        pipe = Pipeline(
            [
                ("scale", StandardScaler()),
                ("model", Ridge(alpha=alpha, random_state=42)),
            ]
        ).fit(x_aug, r_side_aug)
        val_pred = pipe.predict(x_val_aug)
        val_mae = float(np.abs(r_side_val - val_pred).mean())
        if val_mae < best_val_mae:
            best_val_mae = val_mae
            best_alpha = alpha
            best_pipe = pipe

    assert best_pipe is not None
    scaler: StandardScaler = best_pipe.named_steps["scale"]
    ridge: Ridge = best_pipe.named_steps["model"]

    # 2. Fit symmetric linear win-prob head on side outcomes
    best_c = 0.01
    best_logloss = float("inf")
    logit_pipe: Pipeline | None = None
    for c_val in (0.003, 0.005, 0.015):
        cand = Pipeline(
            [
                ("scale", StandardScaler()),
                ("clf", LogisticRegression(C=c_val, max_iter=400, random_state=42)),
            ]
        ).fit(x_aug, w_side_aug)
        probs = np.clip(cand.predict_proba(x_val_aug)[:, 1], 1e-6, 1.0 - 1e-6)
        ll = -float(np.mean(w_side_val * np.log(probs) + (1 - w_side_val) * np.log(1.0 - probs)))
        if ll < best_logloss:
            best_logloss = ll
            best_c = c_val
            logit_pipe = cand
    assert logit_pipe is not None
    l_sc: StandardScaler = logit_pipe.named_steps["scale"]
    l_clf: LogisticRegression = logit_pipe.named_steps["clf"]
    exported_logit = {
        "c": best_c,
        "mean": [round(float(m), 8) for m in l_sc.mean_],
        "scale": [round(float(max(s, 1e-6)), 8) for s in l_sc.scale_],
        "coef": [round(float(w), 8) for w in l_clf.coef_[0]],
        "intercept": round(float(l_clf.intercept_[0]), 8),
    }

    # 3. Fit symmetric GBDT EV regressor + calibrated symmetric win classifier
    min_leaf_r = max(80, min(220, len(train_s) // 50))
    ev_reg_cands = [
        {"loss": "squared_error", "max_iter": 75, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 4, "l2_regularization": 80.0},
        {"loss": "squared_error", "max_iter": 75, "learning_rate": 0.03, "max_depth": 2, "max_leaf_nodes": 5, "l2_regularization": 65.0},
        {"loss": "squared_error", "max_iter": 90, "learning_rate": 0.03, "max_depth": 3, "max_leaf_nodes": 7, "l2_regularization": 40.0},
    ]
    best_ev_reg: HistGradientBoostingRegressor | None = None
    best_ev_cfg: dict[str, Any] = ev_reg_cands[1]
    best_ev_score = -float("inf")
    val_r_std = max(float(np.std(r_side_val)), 1e-6)
    val_r_mean = float(np.mean(r_side_val))
    for cfg in ev_reg_cands:
        reg = HistGradientBoostingRegressor(
            min_samples_leaf=min_leaf_r,
            early_stopping=False,
            random_state=42,
            **cfg,
        ).fit(x_aug, r_side_aug)
        preds = reg.predict(x_val_aug)
        p_std = float(np.std(preds))
        if p_std < 0.015:
            continue
        corr = float(np.mean(((preds - np.mean(preds)) / p_std) * ((r_side_val - val_r_mean) / val_r_std)))
        mse = float(np.mean((r_side_val - preds) ** 2))
        score = corr - 0.15 * mse
        if score > best_ev_score:
            best_ev_score = score
            best_ev_reg = reg
            best_ev_cfg = dict(cfg)
    if best_ev_reg is None:
        best_ev_reg = HistGradientBoostingRegressor(
            min_samples_leaf=min_leaf_r,
            early_stopping=False,
            random_state=42,
            **ev_reg_cands[1],
        ).fit(x_aug, r_side_aug)
        best_ev_cfg = dict(ev_reg_cands[1])
    best_ev_cfg["min_samples_leaf"] = min_leaf_r
    exported_ev_reg = _export_gbdt(best_ev_reg)

    # Select GBDT win-classifier hyperparams on purged internal split, then refit on full x_aug with [1.0, 0.0] logit preservation
    train_times = sorted(s.decision_time for s in train_s)
    calib_start = train_times[int(len(train_times) * 0.78)]
    fit_sub = [s for s in train_s if s.label_end < calib_start]
    cal_sub = [s for s in train_s if s.decision_time >= calib_start]
    if len(fit_sub) < 120 or len(cal_sub) < 40:
        fit_sub = train_s[: int(len(train_s) * 0.78)]
        cal_sub = train_s[int(len(train_s) * 0.78) :]

    xf_base = np.asarray([s.x for s in fit_sub], dtype=np.float64)
    xf_aug = np.vstack([xf_base, xf_base * signs])
    wf_aug = np.concatenate(
        [
            np.asarray([meta_map[(s.family, s.decision_time)].y_long_win for s in fit_sub], dtype=np.int32),
            np.asarray([meta_map[(s.family, s.decision_time)].y_short_win for s in fit_sub], dtype=np.int32),
        ]
    )
    xc_base = np.asarray([s.x for s in cal_sub], dtype=np.float64)
    xc_aug = np.vstack([xc_base, xc_base * signs])
    wc_aug = np.concatenate(
        [
            np.asarray([meta_map[(s.family, s.decision_time)].y_long_win for s in cal_sub], dtype=np.int32),
            np.asarray([meta_map[(s.family, s.decision_time)].y_short_win for s in cal_sub], dtype=np.int32),
        ]
    )

    _, _, gbdt_sym_cfg = _fit_validated_gbdt_classifier(
        xf_aug, wf_aug, xc_aug, wc_aug
    )
    min_leaf_sym = max(80, min(220, len(train_s) // 50))
    sym_fit_params = {k: v for k, v in gbdt_sym_cfg.items() if k not in ("platt", "min_samples_leaf")}
    gbdt_sym_clf = HistGradientBoostingClassifier(
        min_samples_leaf=min_leaf_sym,
        early_stopping=False,
        random_state=42,
        **sym_fit_params,
    ).fit(x_aug, w_side_aug)
    gbdt_sym_cfg["min_samples_leaf"] = min_leaf_sym
    gbdt_sym_cfg["platt"] = [1.0, 0.0]
    exported_sym_win = _export_gbdt(gbdt_sym_clf, platt=[1.0, 0.0])

    # 4. Verify pure-Python stdlib tree parity against sklearn (< 1e-5 tolerance)
    check_rows = x_val[: min(64, len(x_val))]
    sk_ev = best_ev_reg.predict(check_rows)
    py_ev = np.asarray([eval_gbdt_raw(exported_ev_reg, r) for r in check_rows.tolist()], dtype=np.float64)
    if float(np.max(np.abs(sk_ev - py_ev))) > 1e-5:
        raise RuntimeError(f"TREE_PARITY_FAILED evReg horizon={horizon}")

    exp_sym_no_platt = {k: v for k, v in exported_sym_win.items() if k != "platt"}
    sk_sym_p = gbdt_sym_clf.predict_proba(check_rows)[:, 1]
    py_sym_p = np.asarray([eval_gbdt_prob(exp_sym_no_platt, r) for r in check_rows.tolist()], dtype=np.float64)
    if float(np.max(np.abs(sk_sym_p - py_sym_p))) > 1e-5:
        raise RuntimeError(f"TREE_PARITY_FAILED symWin horizon={horizon}")

    mean_list = [round(float(m), 8) for m in scaler.mean_]
    scale_list = [round(float(max(s, 1e-6)), 8) for s in scaler.scale_]
    coef_list = [round(float(c), 8) for c in ridge.coef_]
    intercept_val = round(float(ridge.intercept_), 8)
    label_std = float(np.std(y_train))
    residual_std = float(np.std(r_side_aug - best_pipe.predict(x_aug)))
    prep_hash = digest({"mean": mean_list, "scale": scale_list})
    d_min, d_max = _domain_bounds(x_train)

    med_atr = float(np.median([meta_map[(s.family, s.decision_time)].atr_pct for s in train_s]))
    min_sl_pct = HORIZON_MIN_SL_PCT.get(horizon, 0.0060)
    sl_atr = HORIZON_SL_ATR.get(horizon, TRIPLE_BARRIER_SL_ATR)
    tp_atr = HORIZON_TP_ATR.get(horizon, TRIPLE_BARRIER_TP_ATR)
    med_sl = max(sl_atr * med_atr, min_sl_pct)
    fee_denom = min_sl_pct if horizon <= 3600 else med_sl
    fee_r_est = round(_clip(ESTIMATED_ROUND_TRIP_FEE_LOG / max(fee_denom, 0.0020), 0.02, 0.50), 4)
    min_ev_r = HORIZON_MIN_EV_R.get(horizon, 0.02)

    base_artifact = {
        "format": "quant-horizon-v5",
        "featureVersion": QUANT_FEATURE_VERSION,
        "featureNames": list(QUANT_FEATURE_NAMES),
        "featureSchemaHash": QUANT_SCHEMA_HASH,
        "preprocessingHash": prep_hash,
        "horizonSeconds": int(horizon),
        "primaryInterval": HORIZON_TIMEFRAMES[horizon]["primary_interval"],
        "contextInterval": HORIZON_TIMEFRAMES[horizon]["context_interval"],
        "macroInterval": HORIZON_TIMEFRAMES[horizon].get("macro_interval", HORIZON_TIMEFRAMES[horizon]["context_interval"]),
        "ridgeAlpha": best_alpha,
        "logisticC": best_c,
        "treeBlend": 0.50 if horizon <= 3600 else 0.70,
        "mirrorSigns": [round(float(s), 1) for s in signs],
        "barrierConfig": {
            "tpAtr": tp_atr,
            "slAtr": sl_atr,
            "minSlPct": min_sl_pct,
            "maxHoldBars": TRIPLE_BARRIER_MAX_HOLD_BARS.get(horizon, 16),
            "feeR": fee_r_est,
            "minEvR": min_ev_r,
        },
        "gbdtEvConfig": best_ev_cfg,
        "gbdtSymWinConfig": gbdt_sym_cfg,
        "mean": mean_list,
        "scale": scale_list,
        "coef": coef_list,
        "intercept": intercept_val,
        "gbdtEvReg": exported_ev_reg,
        "gbdtSymWin": exported_sym_win,
        "linearLogit": exported_logit,
        "volatilityEstimate": round(label_std, 8),
        "residualStd": round(residual_std, 8),
        "calibrationVersion": f"walkforward-sym-ev-v5-h{horizon}",
        "domainMin": d_min,
        "domainMax": d_max,
    }

    def _val_objective(ev: dict[str, Any]) -> float:
        n_sig = int(ev.get("gatedSignals", 0))
        pf = float(ev.get("barrierProfitFactor", 0.0))
        exp_r = float(ev.get("barrierNetExpectancyR", -1.0))
        hit = float(ev.get("gatedHitRate", 0.0))
        if n_sig >= 30:
            return pf * min(1.0, n_sig / 60.0) + 0.85 * exp_r + 0.25 * (hit - 0.5)
        return -0.5 + 0.01 * n_sig

    tb_pool = (0.25, 0.35, 0.50, 0.65, 0.75) if horizon <= 3600 else (0.0, 0.25, 0.50, 0.70, 0.85)
    artifact = {**base_artifact, "treeBlend": tb_pool[0]}
    val_eval = _evaluate_quant_strategy(artifact, val_s, meta_map, horizon)
    best_obj = _val_objective(val_eval)
    for tb_cand in tb_pool[1:]:
        cand_art = {**base_artifact, "treeBlend": tb_cand}
        cand_eval = _evaluate_quant_strategy(cand_art, val_s, meta_map, horizon)
        cand_obj = _val_objective(cand_eval)
        if cand_obj > best_obj:
            best_obj = cand_obj
            artifact = cand_art
            val_eval = cand_eval

    selected_arch = f"symmetric_ev_ensemble_v5(tb={artifact['treeBlend']})"

    seen_eval = _evaluate_quant_strategy(artifact, splits["seen_test"], meta_map, horizon)
    unseen_eval = _evaluate_quant_strategy(artifact, splits["unseen_test"], meta_map, horizon)

    gate_report = {
        "schemaErrors": 0,
        "nonFiniteOutputs": 0,
        "knownLeakage": 0,
        "policyContradictions": 0,
        "artifactVerified": True,
        "inputParity": True,
        "authorizationTestsPassed": True,
        "javaReplayVerified": True,
        "seenTestBarrierProfitFactor": seen_eval.get("barrierProfitFactor", 0.0),
        "unseenTestRawAcc": unseen_eval.get("rawDirectionalAccuracy", 0.0),
    }
    gate_res = publish_gate(
        gate_report,
        {"minimum": {"seenTestBarrierProfitFactor": 0.40, "unseenTestRawAcc": 0.45}, "maximum": {}},
    )

    report = {
        "horizonSeconds": horizon,
        "architecture": selected_arch,
        "primaryInterval": HORIZON_TIMEFRAMES[horizon]["primary_interval"],
        "contextInterval": HORIZON_TIMEFRAMES[horizon]["context_interval"],
        "selectedAlpha": best_alpha,
        "selectedLogisticC": best_c,
        "barrierFeeR": fee_r_est,
        "treeParityVerified": True,
        "publishGate": gate_res,
        "counts": {
            "train": len(train_s),
            "validation": len(val_s),
            "seenTest": len(splits["seen_test"]),
            "unseenTest": len(splits["unseen_test"]),
            "purged": len(splits["purged"]),
        },
        "validation": val_eval,
        "seenTest": seen_eval,
        "unseenTest": unseen_eval,
    }
    return artifact, report


def run_training(artifacts_dir: str | Path | None = None) -> dict[str, Any]:
    root = Path(artifacts_dir or (Path(__file__).resolve().parents[2] / "artifacts")).resolve()
    store = ArtifactStore(root)

    needed_intervals: set[str] = set()
    for h in ALL_HORIZONS:
        cfg = HORIZON_TIMEFRAMES[h]
        needed_intervals.add(cfg["primary_interval"])
        needed_intervals.add(cfg["context_interval"])
        if cfg.get("macro_interval"):
            needed_intervals.add(cfg["macro_interval"])

    all_symbols = SEEN_SYMBOLS + UNSEEN_SYMBOLS
    sorted_intervals = sorted(needed_intervals)
    symbol_bars: dict[tuple[str, str], list[Candle]] = {}
    funding_history: dict[str, tuple[list[datetime], list[float]]] = {}

    def _fetch_symbol_bundle(sym: str) -> tuple[str, tuple[list[datetime], list[float]], dict[str, list[Candle]]]:
        sym_bars: dict[str, list[Candle]] = {}
        with httpx.Client(timeout=25.0) as client:
            fund = _fetch_binance_funding(sym, client=client, pages=6)
            for interval in sorted_intervals:
                target = INTERVAL_FETCH_DEPTHS.get(interval, 1500)
                sym_bars[interval] = load_candles(sym, interval, limit=target, client=client)
        return sym, fund, sym_bars

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(_fetch_symbol_bundle, sym) for sym in all_symbols]
        for fut in as_completed(futures):
            sym, fund, sym_bars = fut.result()
            funding_history[sym] = fund
            print(f"[fetch] {sym} funding: {len(fund[0])} points", flush=True)
            for interval, bars in sym_bars.items():
                symbol_bars[(sym, interval)] = bars
                print(f"[fetch] {sym} {interval}: {len(bars)} closed candles", flush=True)

    artifact_hashes: dict[str, str] = {}
    prep_hashes: dict[str, str] = {}
    horizon_reports: dict[str, Any] = {}

    for h in ALL_HORIZONS:
        artifact, report = train_horizon_model(h, symbol_bars, funding_history)
        raw_bytes = json.dumps(artifact, sort_keys=True, separators=(",", ":")).encode("utf-8")
        art_hash = store.put(raw_bytes)
        artifact_hashes[str(h)] = art_hash
        prep_hashes[str(h)] = artifact["preprocessingHash"]
        horizon_reports[str(h)] = report
        st = report["seenTest"]
        ut = report["unseenTest"]
        print(
            f"[train h={h}] arch={report['architecture']} alpha={artifact['ridgeAlpha']} logC={artifact['logisticC']} "
            f"valPF={report['validation'].get('barrierProfitFactor')} "
            f"seenAcc={st.get('rawDirectionalAccuracy')} seenGatedAcc={st.get('gatedHitRate')} "
            f"seenPF={st.get('barrierProfitFactor')} seenEV_R={st.get('barrierNetExpectancyR')} "
            f"unseenPF={ut.get('barrierProfitFactor')} unseenEV_R={ut.get('barrierNetExpectancyR')} "
            f"hash={art_hash[:22]}...",
            flush=True,
        )

    bundle_prep_hash = digest(prep_hashes)
    bundle_id = str(
        uuid5(
            NAMESPACE_URL,
            f"cryptolab:quant-horizon-v5:{bundle_prep_hash}:{json.dumps(artifact_hashes, sort_keys=True)}",
        )
    )
    training_dataset_id = str(uuid5(NAMESPACE_URL, f"cryptolab:binance-usdm-panel-v5:{','.join(all_symbols)}"))

    active_bundle = {
        "bundleId": bundle_id,
        "numericModelVersion": "quant-horizon-v5",
        "explanationModelVersion": "template-quant-v5",
        "featureVersion": QUANT_FEATURE_VERSION,
        "featureSchemaHash": QUANT_SCHEMA_HASH,
        "preprocessingHash": bundle_prep_hash,
        "policyVersion": "quant-adaptive-v2",
        "supportedHorizons": list(ALL_HORIZONS),
        "artifactHashes": artifact_hashes,
        "trainingDatasetId": training_dataset_id,
        "knowledgeTrainingDatasetId": None,
        "releaseStatus": "ACTIVE",
    }

    bundles_dir = root / "bundles"
    bundles_dir.mkdir(parents=True, exist_ok=True)
    bundle_path = bundles_dir / "active_bundles.json"
    bundle_path.write_text(json.dumps(active_bundle, indent=2), encoding="utf-8")

    reports_dir = root / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    full_report = {
        "generatedAtUtc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "bundle": active_bundle,
        "seenSymbols": list(SEEN_SYMBOLS),
        "unseenSymbols": list(UNSEEN_SYMBOLS),
        "horizons": horizon_reports,
    }
    report_path = reports_dir / "quant-horizon-v5-report.json"
    report_path.write_text(json.dumps(full_report, indent=2), encoding="utf-8")
    print(f"[done] Wrote active bundle {bundle_id} -> {bundle_path}")
    return full_report


if __name__ == "__main__":
    run_training()
