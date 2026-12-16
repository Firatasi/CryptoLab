"""Live market-data HTTP reader bridging AI serving to market-data-service:8082.

Serving-safe: uses only stdlib + httpx + app.features.
Reads /api/v1/market/instruments, /api/v1/market/candles, /api/v1/market/quotes.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import json
from typing import Any
from uuid import UUID

import httpx

from app.features.pipeline import Candle
from app.features.quant import HORIZON_TIMEFRAMES

CANONICAL_UUID_TO_SYMBOL: dict[str, str] = {
    "11111111-1111-4111-8111-111111111111": "BTCUSDT",
    "22222222-2222-4222-8222-222222222222": "ETHUSDT",
    "33333333-3333-4333-8333-333333333333": "SOLUSDT",
    "44444444-4444-4444-8444-444444444444": "BNBUSDT",
    "55555555-5555-4555-8555-555555555555": "XRPUSDT",
    "66666666-6666-4666-8666-666666666666": "DOGEUSDT",
    "77777777-7777-4777-8777-777777777777": "ADAUSDT",
    "12121212-1212-4212-8212-121212121212": "AVAXUSDT",
    "13131313-1313-4313-8313-131313131313": "LINKUSDT",
    "14141414-1414-4414-8414-141414141414": "SUIUSDT",
}


def _parse_utc(raw: str) -> datetime:
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _dec(raw: Any) -> Decimal:
    try:
        return Decimal(str(raw))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError("INVALID_MARKET_DECIMAL") from exc


class LiveMarketDatasetReader:
    """Fetches real market candles & funding from market-data-service over localhost HTTP."""

    def __init__(self, base_url: str = "http://127.0.0.1:8082", timeout_seconds: float = 4.0) -> None:
        self.base_url = base_url.rstrip("/")
        self._client = httpx.Client(base_url=self.base_url, timeout=timeout_seconds)
        self._uuid_symbol_cache: dict[str, str] = dict(CANONICAL_UUID_TO_SYMBOL)

    def resolve_symbol(self, instrument_id: UUID) -> str:
        key = str(instrument_id).lower()
        if key in self._uuid_symbol_cache:
            return self._uuid_symbol_cache[key]
        try:
            resp = self._client.get(
                "/api/v1/market/instruments",
                params={"search": key, "limit": 5},
            )
            if resp.status_code == 200:
                items = resp.json().get("items", [])
                for item in items:
                    sym = str(item.get("symbol", "")).strip().upper()
                    if sym:
                        self._uuid_symbol_cache[key] = sym
                        return sym
        except Exception:
            pass
        # Last resort pass UUID string directly (market-data-service has sanitizeSymbol cache too)
        return str(instrument_id)

    def _fetch_candles(self, symbol_or_id: str, interval: str, instrument_id: UUID, limit: int = 240) -> list[Candle]:
        resp = self._client.get(
            "/api/v1/market/candles",
            params={"instrumentId": symbol_or_id, "interval": interval, "limit": min(limit + 1, 300)},
        )
        if resp.status_code != 200:
            raise RuntimeError(f"MARKET_CANDLES_HTTP_{resp.status_code}")

        payload = resp.json()
        raw_as_of = payload.get("asOf")
        payload_as_of = _parse_utc(str(raw_as_of)) if raw_as_of else datetime.now(timezone.utc)
        raw_bars = payload.get("bars", [])
        closed_candles: list[Candle] = []
        fallback_all: list[Candle] = []
        for bar in raw_bars:
            is_closed = bool(bar.get("closed", True))
            raw_close_time = _parse_utc(str(bar["closeTime"]))
            if not is_closed:
                raw_open_time = bar.get("openTime")
                if not raw_open_time:
                    continue
                open_time = _parse_utc(str(raw_open_time))
                if open_time > payload_as_of or (payload_as_of - open_time).total_seconds() < 10.0:
                    continue
                safe_live_time = max(open_time, payload_as_of - timedelta(seconds=5))
                close_time = min(raw_close_time, safe_live_time)
            else:
                close_time = raw_close_time
            op = _dec(bar["open"])
            hi = _dec(bar["high"])
            lo = _dec(bar["low"])
            cl = _dec(bar["close"])
            vol = _dec(bar["volume"]) if bar.get("volume") is not None else None
            raw_tbv = bar.get("takerBuyVolume")
            tbv = _dec(raw_tbv) if raw_tbv is not None else None
            if tbv is not None:
                if tbv < 0:
                    tbv = None
                elif vol is not None and tbv > vol:
                    tbv = vol
            # Guard OHLC sanity against upstream spikes/rounding
            hi = max(hi, op, cl)
            lo = min(lo, op, cl)
            if op <= 0 or hi <= 0 or lo <= 0 or cl <= 0:
                continue
            c = Candle(
                instrument_id=instrument_id,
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
                taker_buy_volume=tbv,
            )
            fallback_all.append(c)
            if is_closed:
                closed_candles.append(c)
        # Train–serve uyumu: kapalı mum sayısı yeterliyse yarım/açık mumu hariç tut
        # (aksi halde hacim/aralık özellikleri muma yeni girildiğinde yapay sapma üretir).
        min_closed = min(60, max(10, limit // 2))
        return closed_candles if len(closed_candles) >= min_closed else fallback_all

    def _compute_closed_1m_tape_guard(
        self,
        bars_1m: list[Candle],
        primary_5m_bars: list[Candle],
    ) -> tuple[float, float, str | None]:
        """Deterministic intra-minute closed-1m shock & flow check against 5m ATR."""
        if len(bars_1m) < 15 or len(primary_5m_bars) < 16:
            return 0.0, 0.0, None
        recent_5m = primary_5m_bars[-15:]
        trs = []
        for idx in range(1, len(recent_5m)):
            hi = float(recent_5m[idx].high)
            lo = float(recent_5m[idx].low)
            pc = float(recent_5m[idx - 1].close)
            trs.append(max(hi - lo, abs(hi - pc), abs(lo - pc)))
        last_close_5m = float(recent_5m[-1].close)
        atr_pct_5m = max((sum(trs) / len(trs)) / max(last_close_5m, 1e-9), 0.0015)

        tail = bars_1m[-3:]
        base_px = float(bars_1m[-4].close) if len(bars_1m) >= 4 else float(tail[0].open)
        cur_px = float(tail[-1].close)
        if base_px <= 0 or cur_px <= 0:
            return 0.0, 0.0, None
        import math as _math
        shock_z = max(-4.0, min(4.0, _math.log(cur_px / base_px) / atr_pct_5m))
        imbals: list[float] = []
        for b in tail:
            v = float(b.volume) if b.volume is not None else 0.0
            if b.taker_buy_volume is not None and v > 1e-12:
                imbals.append(2.0 * max(0.0, min(1.0, float(b.taker_buy_volume) / v)) - 1.0)
            else:
                rng = max(float(b.high) - float(b.low), cur_px * 1e-5)
                imbals.append(((float(b.close) - float(b.low)) - (float(b.high) - float(b.close))) / rng)
        avg_flow = sum(imbals) / len(imbals)
        last_1m_ts = tail[-1].close_time.isoformat()
        return shock_z, avg_flow, last_1m_ts

    def _fetch_quote_snapshot(self, symbol_or_id: str) -> tuple[float, float]:
        funding = 0.0
        spread_bps = 0.0
        try:
            resp = self._client.get(
                "/api/v1/market/quotes",
                params={"instrumentId": symbol_or_id},
            )
            if resp.status_code == 200:
                body = resp.json()
                raw = body.get("fundingRate", "0")
                val = float(raw)
                if -0.05 <= val <= 0.05:
                    funding = val
                bid_raw = body.get("bid")
                ask_raw = body.get("ask")
                if bid_raw is not None and ask_raw is not None:
                    bid = float(bid_raw)
                    ask = float(ask_raw)
                    if bid > 0 and ask >= bid:
                        mid = 0.5 * (bid + ask)
                        spread_bps = ((ask - bid) / mid) * 10000.0
        except Exception:
            pass
        return funding, spread_bps

    def _fetch_funding_rate(self, symbol_or_id: str) -> float:
        funding, _ = self._fetch_quote_snapshot(symbol_or_id)
        return funding

    def read_quant_inputs(
        self,
        instrument_id: UUID,
        horizon_seconds: int,
    ) -> dict[str, Any]:
        cfg = HORIZON_TIMEFRAMES[horizon_seconds]
        sym = self.resolve_symbol(instrument_id)
        primary_bars = self._fetch_candles(sym, cfg["primary_interval"], instrument_id, limit=299)
        if cfg["context_interval"] != cfg["primary_interval"]:
            context_bars = self._fetch_candles(sym, cfg["context_interval"], instrument_id, limit=119)
        else:
            context_bars = []
        macro_iv = cfg.get("macro_interval", cfg["context_interval"])
        if macro_iv != cfg["context_interval"] and macro_iv != cfg["primary_interval"]:
            macro_bars = self._fetch_candles(sym, macro_iv, instrument_id, limit=119)
        else:
            macro_bars = []

        micro_1m_shock_z = 0.0
        micro_1m_flow = 0.0
        micro_1m_ts: str | None = None
        if horizon_seconds <= 60:
            try:
                bars_1m = self._fetch_candles(sym, "1m", instrument_id, limit=30)
                micro_1m_shock_z, micro_1m_flow, micro_1m_ts = self._compute_closed_1m_tape_guard(bars_1m, primary_bars)
            except Exception:
                pass

        funding_rate, spread_bps = self._fetch_quote_snapshot(sym)
        last_p = primary_bars[-1] if primary_bars else None
        last_c = context_bars[-1] if context_bars else None
        last_m = macro_bars[-1] if macro_bars else None
        stable_spread_bucket = round(spread_bps, 1) if spread_bps > 10.0 else 0.0
        digest_seed = json.dumps(
            {
                "symbol": sym,
                "horizon": horizon_seconds,
                "primaryCount": len(primary_bars),
                "lastCloseTime": last_p.close_time.isoformat() if last_p else None,
                "lastClosePrice": str(last_p.close) if last_p else None,
                "lastVolume": str(last_p.volume) if last_p and last_p.volume is not None else None,
                "lastTakerBuy": (
                    str(last_p.taker_buy_volume)
                    if last_p and last_p.taker_buy_volume is not None
                    else None
                ),
                "contextLastCloseTime": last_c.close_time.isoformat() if last_c else None,
                "contextLastClosePrice": str(last_c.close) if last_c else None,
                "macroLastCloseTime": last_m.close_time.isoformat() if last_m else None,
                "macroLastClosePrice": str(last_m.close) if last_m else None,
                "micro1mCloseTime": micro_1m_ts,
                "fundingRate": round(funding_rate, 5),
                "spreadBucket": stable_spread_bucket,
            },
            sort_keys=True,
        ).encode("utf-8")
        return {
            "symbol": sym,
            "primary_bars": primary_bars,
            "context_bars": context_bars,
            "macro_bars": macro_bars,
            "funding_rate": funding_rate,
            "spread_bps": spread_bps,
            "micro_1m_shock_z": micro_1m_shock_z,
            "micro_1m_flow": micro_1m_flow,
            "content_hash": "sha256:" + sha256(digest_seed).hexdigest(),
        }

    def read(self, dataset_id: UUID, snapshot_id: UUID, instrument_id: UUID) -> tuple[list[Candle], str]:
        sym = self.resolve_symbol(instrument_id)
        bars = self._fetch_candles(sym, "1m", instrument_id, limit=120)
        return bars, self.dataset_hash(dataset_id)

    def dataset_hash(self, dataset_id: UUID) -> str:
        return "sha256:" + sha256(str(dataset_id).encode("utf-8")).hexdigest()
