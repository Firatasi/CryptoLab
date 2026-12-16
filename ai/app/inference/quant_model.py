"""Serving-safe multi-horizon quantitative inference model (quant-horizon-v5 + v4/v3 compat).

No scikit-learn, pickle, torch, or training imports permitted in serving.
All GBDT regression & Triple-Barrier classification trees execute in pure Python stdlib.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import math
from typing import Any, Sequence

from app.features.quant import (
    QUANT_FEATURE_NAMES,
    QUANT_FEATURE_NAMES_V3,
    QUANT_FEATURE_NAMES_V4,
    QUANT_SCHEMA_HASH,
    QUANT_SCHEMA_HASH_V3,
    QUANT_SCHEMA_HASH_V4,
)

INVARIANT_REGIME_FEATURE_NAMES: frozenset[str] = frozenset(
    {"efficiency_ratio_14", "vol_regime_ratio", "volume_z_20", "range_compression_z"}
)


def _clip(val: float, low: float, high: float) -> float:
    return max(low, min(high, val))


def _sigmoid(z: float) -> float:
    if z >= 35.0:
        return 1.0
    if z <= -35.0:
        return 0.0
    return 1.0 / (1.0 + math.exp(-z))


def _eval_tree(nodes: Sequence[Sequence[Any]], x: Sequence[float]) -> float:
    """Evaluates a single exported HistGradientBoosting node list in pure Python."""
    idx = 0
    steps = 0
    n_nodes = len(nodes)
    while steps < n_nodes:
        node = nodes[idx]
        # Node tuple layout: [value, feature_idx, threshold, left, is_leaf, right, missing_go_left]
        if node[4]:
            return float(node[0])
        val = x[int(node[1])]
        go_left = bool(node[6]) if math.isnan(val) else (val <= float(node[2]))
        idx = int(node[3]) if go_left else int(node[5])
        steps += 1
    raise ValueError("INVALID_ARTIFACT")


def eval_gbdt_raw(ensemble: dict[str, Any] | None, x: Sequence[float]) -> float:
    """Evaluates raw additive tree margin (base + sum of tree leaf outputs)."""
    if not ensemble:
        return 0.0
    score = float(ensemble.get("base", 0.0))
    for tree_nodes in ensemble.get("trees", ()):
        score += _eval_tree(tree_nodes, x)
    if not math.isfinite(score):
        raise ValueError("NON_FINITE_OUTPUT")
    return score


def eval_gbdt_prob(ensemble: dict[str, Any] | None, x: Sequence[float]) -> float:
    """Evaluates GBDT logit + optional validation-fitted Platt scaling [slope, intercept]."""
    if not ensemble:
        return 0.5
    raw_logit = eval_gbdt_raw(ensemble, x)
    platt = ensemble.get("platt")
    if isinstance(platt, (list, tuple)) and len(platt) == 2:
        calibrated_logit = float(platt[0]) * raw_logit + float(platt[1])
    else:
        calibrated_logit = raw_logit
    return _clip(_sigmoid(calibrated_logit), 0.01, 0.99)


def _validate_gbdt_ensemble(ensemble: Any, n_features: int) -> None:
    if not isinstance(ensemble, dict):
        raise ValueError("INVALID_ARTIFACT")
    base = ensemble.get("base")
    trees = ensemble.get("trees")
    if not isinstance(base, (int, float)) or not math.isfinite(base) or not isinstance(trees, list) or not trees:
        raise ValueError("INVALID_ARTIFACT")
    for nodes in trees:
        if not isinstance(nodes, list) or not nodes:
            raise ValueError("INVALID_ARTIFACT")
        for nd in nodes:
            if not isinstance(nd, list) or len(nd) != 7:
                raise ValueError("INVALID_ARTIFACT")
            val, f_idx, thresh, left, is_leaf, right, _ = nd
            if not math.isfinite(float(val)) or not math.isfinite(float(thresh)):
                raise ValueError("INVALID_ARTIFACT")
            if not is_leaf:
                if not (0 <= int(f_idx) < n_features):
                    raise ValueError("INVALID_ARTIFACT")
                if not (0 <= int(left) < len(nodes)) or not (0 <= int(right) < len(nodes)):
                    raise ValueError("INVALID_ARTIFACT")


def _validate_linear_head(head: Any, n_features: int) -> None:
    if not isinstance(head, dict):
        raise ValueError("INVALID_ARTIFACT")
    for field in ("mean", "scale", "coef"):
        vec = head.get(field)
        if not isinstance(vec, list) or len(vec) != n_features or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in vec):
            raise ValueError("INVALID_ARTIFACT")
    if any(float(v) <= 0.0 for v in head["scale"]):
        raise ValueError("INVALID_ARTIFACT")
    inter = head.get("intercept", 0.0)
    if not isinstance(inter, (int, float)) or not math.isfinite(float(inter)):
        raise ValueError("INVALID_ARTIFACT")


def _eval_linear(
    x: Sequence[float],
    mean: tuple[float, ...],
    scale: tuple[float, ...],
    coef: tuple[float, ...],
    intercept: float,
) -> float:
    acc = intercept
    for xi, mu, sc, wi in zip(x, mean, scale, coef):
        acc += ((xi - mu) / sc) * wi
    if not math.isfinite(acc):
        raise ValueError("NON_FINITE_OUTPUT")
    return acc


@dataclass(frozen=True)
class QuantHorizonModel:
    format: str
    feature_names: tuple[str, ...]
    feature_schema_hash: str
    preprocessing_hash: str
    horizon_seconds: int
    mean: tuple[float, ...]
    scale: tuple[float, ...]
    coef: tuple[float, ...]
    domain_min: tuple[float, ...]
    domain_max: tuple[float, ...]
    intercept: float
    volatility_estimate: float
    residual_std: float
    calibration_version: str
    gbdt_edge: dict[str, Any] | None
    gbdt_barrier_diff: dict[str, Any] | None
    gbdt_long_win: dict[str, Any] | None
    gbdt_short_win: dict[str, Any] | None
    logit_mean: tuple[float, ...]
    logit_scale: tuple[float, ...]
    logit_coef: tuple[float, ...]
    logit_intercept: float | None
    edge_std: float
    barrier_std: float
    linear_std: float
    ensemble_weights: tuple[float, float, float]
    ensemble_blend: float
    tp_r_multiple: float
    fee_r_cost: float
    a: dict[str, Any]
    mirror_signs: tuple[float, ...] = ()
    gbdt_ev_reg: dict[str, Any] | None = None
    gbdt_sym_win: dict[str, Any] | None = None
    tree_blend: float = 0.50
    min_ev_r: float = 0.02

    def __init__(self, raw: bytes | str | dict[str, Any], expected_hash: str | None = None) -> None:
        if isinstance(raw, dict):
            a = raw
        else:
            if isinstance(raw, str):
                raw = raw.encode("utf-8")
            if expected_hash is not None:
                computed = "sha256:" + sha256(raw).hexdigest()
                if computed != expected_hash:
                    raise ValueError("ARTIFACT_HASH_MISMATCH")
            a = json.loads(raw)

        fmt = a.get("format")
        if fmt == "quant-horizon-v3":
            expected_names = list(QUANT_FEATURE_NAMES_V3)
            expected_schema_hash = QUANT_SCHEMA_HASH_V3
        elif fmt == "quant-horizon-v4":
            expected_names = list(QUANT_FEATURE_NAMES_V4)
            expected_schema_hash = QUANT_SCHEMA_HASH_V4
        elif fmt == "quant-horizon-v5":
            expected_names = list(QUANT_FEATURE_NAMES)
            expected_schema_hash = QUANT_SCHEMA_HASH
        else:
            raise ValueError("FEATURE_SCHEMA_MISMATCH")

        if a.get("featureNames") != expected_names:
            raise ValueError("FEATURE_SCHEMA_MISMATCH")
        if a.get("featureSchemaHash") != expected_schema_hash:
            raise ValueError("FEATURE_SCHEMA_MISMATCH")

        expected_len = len(expected_names)
        for field in ("mean", "scale", "coef", "domainMin", "domainMax"):
            if (
                field not in a
                or len(a[field]) != expected_len
                or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in a[field])
            ):
                raise ValueError("INVALID_ARTIFACT")

        if (
            any(v <= 0 for v in a["scale"])
            or not math.isfinite(a["intercept"])
            or not math.isfinite(a["volatilityEstimate"])
            or a["volatilityEstimate"] < 0
        ):
            raise ValueError("INVALID_ARTIFACT")

        gbdt_edge = a.get("gbdtEdge")
        gbdt_barrier_diff = a.get("gbdtBarrierDiff")
        gbdt_long_win = a.get("gbdtLongWin")
        gbdt_short_win = a.get("gbdtShortWin")
        gbdt_ev_reg = a.get("gbdtEvReg")
        gbdt_sym_win = a.get("gbdtSymWin")
        linear_logit = a.get("linearLogit")
        if fmt == "quant-horizon-v4":
            _validate_gbdt_ensemble(gbdt_edge, expected_len)
            if gbdt_barrier_diff is not None:
                _validate_gbdt_ensemble(gbdt_barrier_diff, expected_len)
            else:
                _validate_gbdt_ensemble(gbdt_long_win, expected_len)
                _validate_gbdt_ensemble(gbdt_short_win, expected_len)
            if linear_logit is not None:
                _validate_linear_head(linear_logit, expected_len)
        elif fmt == "quant-horizon-v5":
            _validate_gbdt_ensemble(gbdt_ev_reg, expected_len)
            _validate_gbdt_ensemble(gbdt_sym_win, expected_len)
            _validate_linear_head(linear_logit, expected_len)

        raw_signs = a.get("mirrorSigns")
        if isinstance(raw_signs, (list, tuple)) and len(raw_signs) == expected_len:
            mirror_signs = tuple(1.0 if float(s) >= 0.0 else -1.0 for s in raw_signs)
        else:
            mirror_signs = tuple(1.0 if n in INVARIANT_REGIME_FEATURE_NAMES else -1.0 for n in expected_names)

        scales_cfg = a.get("ensembleScales") or {}
        edge_std = max(float(scales_cfg.get("edgeStd", 1.0)), 1e-4)
        barrier_std = max(float(scales_cfg.get("barrierStd", 1.0)), 1e-4)
        linear_std = max(float(scales_cfg.get("linearStd", 1.0)), 1e-4)
        raw_weights = a.get("ensembleWeights")
        if isinstance(raw_weights, (list, tuple)) and len(raw_weights) == 3:
            w_pair = (float(raw_weights[0]), float(raw_weights[1]), float(raw_weights[2]))
            w_sum = sum(max(0.0, w) for w in w_pair)
            ens_weights = tuple(max(0.0, w) / w_sum for w in w_pair) if w_sum > 1e-6 else (0.35, 0.35, 0.30)
        else:
            ens_weights = (0.35, 0.35, 0.30)

        logit_mean = tuple(float(v) for v in linear_logit["mean"]) if linear_logit else ()
        logit_scale = tuple(float(v) for v in linear_logit["scale"]) if linear_logit else ()
        logit_coef = tuple(float(v) for v in linear_logit["coef"]) if linear_logit else ()
        logit_intercept = float(linear_logit.get("intercept", 0.0)) if linear_logit else None

        barrier_cfg = a.get("barrierConfig") or {}
        tp_atr = float(barrier_cfg.get("tpAtr", 3.0))
        sl_atr = max(float(barrier_cfg.get("slAtr", 1.5)), 1e-6)
        tp_r = _clip(tp_atr / sl_atr, 1.0, 5.0)
        fee_r = _clip(float(barrier_cfg.get("feeR", 0.08)), 0.0, 1.0)
        blend = _clip(float(a.get("ensembleBlend", 0.80 if fmt in ("quant-horizon-v4", "quant-horizon-v5") else 0.0)), 0.0, 1.0)
        tree_blend = _clip(float(a.get("treeBlend", 0.50)), 0.0, 1.0)
        min_ev_r = _clip(
            float(barrier_cfg.get("minEvR", 0.05 if int(a["horizonSeconds"]) <= 900 else 0.02)),
            0.0,
            0.50,
        )

        res_std = float(a.get("residualStd", max(float(a["volatilityEstimate"]), 1e-4)))
        if not math.isfinite(res_std) or res_std <= 0:
            res_std = max(float(a["volatilityEstimate"]), 1e-4)

        object.__setattr__(self, "a", a)
        object.__setattr__(self, "format", str(fmt))
        object.__setattr__(self, "feature_names", tuple(a["featureNames"]))
        object.__setattr__(self, "feature_schema_hash", str(a["featureSchemaHash"]))
        object.__setattr__(self, "preprocessing_hash", str(a.get("preprocessingHash", "")))
        object.__setattr__(self, "horizon_seconds", int(a["horizonSeconds"]))
        object.__setattr__(self, "mean", tuple(float(x) for x in a["mean"]))
        object.__setattr__(self, "scale", tuple(float(x) for x in a["scale"]))
        object.__setattr__(self, "coef", tuple(float(x) for x in a["coef"]))
        object.__setattr__(self, "domain_min", tuple(float(x) for x in a["domainMin"]))
        object.__setattr__(self, "domain_max", tuple(float(x) for x in a["domainMax"]))
        object.__setattr__(self, "intercept", float(a["intercept"]))
        object.__setattr__(self, "volatility_estimate", float(a["volatilityEstimate"]))
        object.__setattr__(self, "residual_std", res_std)
        object.__setattr__(
            self,
            "calibration_version",
            str(a.get("calibrationVersion", "walkforward-sym-ev-v5" if fmt == "quant-horizon-v5" else ("walkforward-gbdt-triple-barrier-v4" if fmt == "quant-horizon-v4" else "walkforward-ridge-quant-v3"))),
        )
        object.__setattr__(self, "gbdt_edge", gbdt_edge)
        object.__setattr__(self, "gbdt_barrier_diff", gbdt_barrier_diff)
        object.__setattr__(self, "gbdt_long_win", gbdt_long_win)
        object.__setattr__(self, "gbdt_short_win", gbdt_short_win)
        object.__setattr__(self, "gbdt_ev_reg", gbdt_ev_reg)
        object.__setattr__(self, "gbdt_sym_win", gbdt_sym_win)
        object.__setattr__(self, "logit_mean", logit_mean)
        object.__setattr__(self, "logit_scale", logit_scale)
        object.__setattr__(self, "logit_coef", logit_coef)
        object.__setattr__(self, "logit_intercept", logit_intercept)
        object.__setattr__(self, "edge_std", edge_std)
        object.__setattr__(self, "barrier_std", barrier_std)
        object.__setattr__(self, "linear_std", linear_std)
        object.__setattr__(self, "ensemble_weights", ens_weights)
        object.__setattr__(self, "ensemble_blend", blend)
        object.__setattr__(self, "tp_r_multiple", tp_r)
        object.__setattr__(self, "fee_r_cost", fee_r)
        object.__setattr__(self, "mirror_signs", mirror_signs)
        object.__setattr__(self, "tree_blend", tree_blend)
        object.__setattr__(self, "min_ev_r", min_ev_r)

    def _in_domain(self, x: Sequence[float]) -> bool:
        if len(x) != len(self.feature_names):
            return False
        for xi, lo, hi in zip(x, self.domain_min, self.domain_max):
            if not math.isfinite(xi) or xi < lo or xi > hi:
                return False
        return True

    def predict_quant(
        self,
        x: Sequence[float],
        horizon_seconds: int,
        horizon_vol: float,
        summary: dict[str, Any],
    ) -> dict[str, Any] | None:
        if horizon_seconds != self.horizon_seconds:
            raise ValueError("INVALID_HORIZON")
        if not self._in_domain(x):
            return None

        # 1. Trained linear Ridge inference on standardized causal features
        raw_ridge = self.intercept
        for xi, mu, sc, wi in zip(x, self.mean, self.scale, self.coef):
            raw_ridge += ((xi - mu) / sc) * wi

        if not math.isfinite(raw_ridge):
            raise ValueError("NON_FINITE_OUTPUT")

        # Named feature lookups for transparent regime & alignment scoring
        idx = {name: i for i, name in enumerate(self.feature_names)}
        ema_trend_z = x[idx["ema_trend_z"]]
        ema_macro_z = x[idx["ema_macro_z"]]
        rsi_centered = x[idx["rsi_14_centered"]]
        macd_hist_atr = x[idx["macd_hist_atr"]]
        bb_z = x[idx["bb_zscore_20"]]
        eff_ratio = x[idx["efficiency_ratio_14"]]
        vol_regime = x[idx["vol_regime_ratio"]]
        volume_z = x[idx["volume_z_20"]]
        htf_trend_z = x[idx["htf_trend_z"]]
        funding_bps = x[idx["funding_rate_bps"]]
        atr_pct = float(summary.get("atrPct", 0.0))
        spread_bps = float(summary.get("spreadBps", 0.0))
        dyn_vol = max(float(horizon_vol), atr_pct, 0.0005)

        trend_composite = 0.40 * ema_trend_z + 0.25 * ema_macro_z + 0.35 * htf_trend_z
        momentum_composite = 0.50 * macd_hist_atr + 0.30 * rsi_centered - 0.20 * _clip(bb_z - 2.0, 0.0, 2.0)

        if self.format == "quant-horizon-v5" and self.gbdt_ev_reg is not None and self.gbdt_sym_win is not None:
            return self._predict_v5_ev_ensemble(
                x=x,
                idx=idx,
                raw_ridge=raw_ridge,
                dyn_vol=dyn_vol,
                atr_pct=atr_pct,
                ema_trend_z=ema_trend_z,
                rsi_centered=rsi_centered,
                bb_z=bb_z,
                eff_ratio=eff_ratio,
                vol_regime=vol_regime,
                volume_z=volume_z,
                htf_trend_z=htf_trend_z,
                funding_bps=funding_bps,
                spread_bps=spread_bps,
                summary=summary,
            )

        if self.format == "quant-horizon-v4" and self.gbdt_edge is not None:
            return self._predict_v4_gbdt(
                x=x,
                idx=idx,
                raw_ridge=raw_ridge,
                dyn_vol=dyn_vol,
                atr_pct=atr_pct,
                trend_composite=trend_composite,
                ema_trend_z=ema_trend_z,
                rsi_centered=rsi_centered,
                bb_z=bb_z,
                eff_ratio=eff_ratio,
                vol_regime=vol_regime,
                volume_z=volume_z,
                htf_trend_z=htf_trend_z,
                funding_bps=funding_bps,
                spread_bps=spread_bps,
            )

        ridge_norm = raw_ridge / max(self.volatility_estimate, 1e-4)
        composite_dir = (
            0.55 * _clip(ridge_norm, -2.5, 2.5)
            + 0.30 * _clip(trend_composite, -2.0, 2.0)
            + 0.15 * _clip(momentum_composite, -2.0, 2.0)
        )
        direction = 1.0 if composite_dir >= 0 else -1.0
        reason_codes, conviction, htf_agrees, is_choppy, extreme_stress = self._score_regime_and_conviction(
            direction=direction,
            base_conviction=0.46 + 0.18 * min(abs(composite_dir), 1.8) + 0.16 * eff_ratio,
            ema_trend_z=ema_trend_z,
            rsi_centered=rsi_centered,
            bb_z=bb_z,
            eff_ratio=eff_ratio,
            vol_regime=vol_regime,
            atr_pct=atr_pct,
            volume_z=volume_z,
            htf_trend_z=htf_trend_z,
            funding_bps=funding_bps,
            model_tag="QUANT_MODEL_V3",
        )
        signal_confidence = _clip(conviction, 0.20, 0.94)

        if signal_confidence < 0.22 or extreme_stress:
            predicted_log_return = direction * min(abs(raw_ridge) * 0.25, dyn_vol * 0.15)
            win_prob = 0.49
            if "LOW_CONFIDENCE" not in reason_codes:
                reason_codes.append("LOW_CONFIDENCE")
        else:
            if signal_confidence < 0.48 and "LOW_CONFIDENCE" not in reason_codes:
                reason_codes.append("LOW_CONFIDENCE")
            edge_gain = 0.38 + 1.00 * _clip((signal_confidence - 0.22) / 0.72, 0.0, 1.0)
            if is_choppy:
                edge_gain *= 0.85
            if htf_agrees:
                edge_gain *= 1.12
            if volume_z > 0.25:
                edge_gain *= 1.06
            min_floor = dyn_vol * (0.42 if is_choppy else 0.50)
            predicted_mag = _clip(dyn_vol * edge_gain, max(abs(raw_ridge) * 0.5, min_floor), dyn_vol * 2.2)
            if (raw_ridge >= 0 and direction > 0) or (raw_ridge < 0 and direction < 0):
                predicted_mag = max(predicted_mag, min(abs(raw_ridge) * 1.1, dyn_vol * 2.0))
            predicted_log_return = direction * predicted_mag
            win_prob = _clip(0.50 + (signal_confidence - 0.45) * 0.34, 0.48, 0.66)

        if not math.isfinite(predicted_log_return) or not math.isfinite(dyn_vol):
            raise ValueError("NON_FINITE_OUTPUT")

        return {
            "predictedLogReturn": float(predicted_log_return),
            "volatilityEstimate": float(dyn_vol),
            "calibrationVersion": self.calibration_version,
            "reasonCodes": list(dict.fromkeys(reason_codes)),
            "summaryExtras": {
                "rawRidgeReturn": round(raw_ridge, 6),
                "compositeSignal": round(composite_dir, 4),
                "signalConfidence": round(signal_confidence, 4),
                "winProbabilityEstimate": round(win_prob, 4),
            },
        }

    def _predict_v5_ev_ensemble(
        self,
        *,
        x: Sequence[float],
        idx: dict[str, int],
        raw_ridge: float,
        dyn_vol: float,
        atr_pct: float,
        ema_trend_z: float,
        rsi_centered: float,
        bb_z: float,
        eff_ratio: float,
        vol_regime: float,
        volume_z: float,
        htf_trend_z: float,
        funding_bps: float,
        spread_bps: float,
        summary: dict[str, Any],
    ) -> dict[str, Any]:
        """Pure-Python symmetric EV-ensemble (GBDT + Linear Ridge/Logit) + Multi-TF & 1m tape veto."""
        x_opp = [xi * s for xi, s in zip(x, self.mirror_signs)]

        ev_reg_long = eval_gbdt_raw(self.gbdt_ev_reg, x)
        ev_reg_short = eval_gbdt_raw(self.gbdt_ev_reg, x_opp)
        p_win_tree_long = eval_gbdt_prob(self.gbdt_sym_win, x)
        p_win_tree_short = eval_gbdt_prob(self.gbdt_sym_win, x_opp)

        ev_lin_long = raw_ridge
        ev_lin_short = self.intercept + sum(
            ((xi - mu) / sc) * wi for xi, mu, sc, wi in zip(x_opp, self.mean, self.scale, self.coef)
        )
        p_win_lin_long = _clip(
            _sigmoid(_eval_linear(x, self.logit_mean, self.logit_scale, self.logit_coef, self.logit_intercept or 0.0)),
            0.05,
            0.95,
        )
        p_win_lin_short = _clip(
            _sigmoid(_eval_linear(x_opp, self.logit_mean, self.logit_scale, self.logit_coef, self.logit_intercept or 0.0)),
            0.05,
            0.95,
        )

        # Calibrated symmetric expected R on Long vs Short barriers (net of horizon fee_r_cost)
        ev_tree_long = 0.5 * ev_reg_long + 0.5 * (p_win_tree_long * self.tp_r_multiple - (1.0 - p_win_tree_long) - self.fee_r_cost)
        ev_tree_short = 0.5 * ev_reg_short + 0.5 * (p_win_tree_short * self.tp_r_multiple - (1.0 - p_win_tree_short) - self.fee_r_cost)
        ev_lin_side_long = 0.5 * ev_lin_long + 0.5 * (p_win_lin_long * self.tp_r_multiple - (1.0 - p_win_lin_long) - self.fee_r_cost)
        ev_lin_side_short = 0.5 * ev_lin_short + 0.5 * (p_win_lin_short * self.tp_r_multiple - (1.0 - p_win_lin_short) - self.fee_r_cost)

        tb = self.tree_blend
        ev_long = tb * ev_tree_long + (1.0 - tb) * ev_lin_side_long
        ev_short = tb * ev_tree_short + (1.0 - tb) * ev_lin_side_short
        p_long = _clip(tb * p_win_tree_long + (1.0 - tb) * p_win_lin_long, 0.20, 0.85)
        p_short = _clip(tb * p_win_tree_short + (1.0 - tb) * p_win_lin_short, 0.20, 0.85)

        direction = 1.0 if ev_long >= ev_short else -1.0
        selected_ev = ev_long if direction > 0 else ev_short
        other_ev = ev_short if direction > 0 else ev_long
        ev_adv = max(0.0, selected_ev - other_ev)
        win_prob = p_long if direction > 0 else p_short

        tree_diff = (ev_tree_long - ev_tree_short) * direction
        lin_diff = (ev_lin_side_long - ev_lin_side_short) * direction
        both_agree = (tree_diff > 0.004 and lin_diff > 0.004)
        agree_count = (
            (1 if tree_diff > 0.004 else 0)
            + (1 if lin_diff > 0.004 else 0)
            + (1 if ((p_long - p_short) * direction) > 0.005 else 0)
        )

        taker_imbal_z = x[idx["taker_imbalance_z"]]
        cum_delta_z = x[idx["cum_delta_z"]]
        vwap_dist_atr = x[idx["vwap_dist_atr"]]
        sweep_score = x[idx["liquidity_sweep_score"]]
        range_comp_z = x[idx["range_compression_z"]]
        body_wick = x[idx["body_wick_imbalance"]]
        macro_trend_z = x[idx["macro_trend_z"]]
        macro_rsi_c = x[idx["macro_rsi_centered"]]
        range_pos_48 = x[idx["range_pos_48"]]

        flow_signal = (0.45 * taker_imbal_z + 0.35 * cum_delta_z + 0.50 * sweep_score) * direction
        flow_confirms = flow_signal > 0.40
        flow_conflicts = flow_signal < -0.95
        genuine_squeeze_escape = (
            1.0
            if (range_comp_z < -0.35 and flow_confirms and (sweep_score * direction) >= 0.50)
            else 0.0
        )

        base_conv = (
            0.56
            + 0.30 * _clip(selected_ev / 0.12, -0.40, 1.0)
            + 0.08 * _clip(ev_adv / 0.04, 0.0, 1.0)
            + (0.04 if both_agree else -0.02)
            + 0.04 * _clip(eff_ratio, 0.0, 1.0)
        )
        # In quant-horizon-v5, all 27 features (including HTF, macro, VWAP, BB, wick, S/R)
        # are already learned jointly in symmetric EV space; apply external vetoes only for true hazards.
        htf_agrees = (direction > 0 and htf_trend_z > 0.25) or (direction < 0 and htf_trend_z < -0.25)
        macro_agrees = (macro_trend_z * direction) > 0.25
        if self.horizon_seconds in (900, 3600):
            severe_htf_conflict = (direction * htf_trend_z) < -0.25 and selected_ev < 0.14
        else:
            severe_htf_conflict = (
                (direction * htf_trend_z) < -1.15
                and (macro_trend_z * direction) < -0.35
                and selected_ev < 0.08
            )
        is_choppy = eff_ratio < 0.14 and genuine_squeeze_escape < 0.85 and selected_ev < 0.06
        extreme_stress = vol_regime > 2.85 and atr_pct > 0.065
        crowded_funding = (direction > 0 and funding_bps > 5.0) or (direction < 0 and funding_bps < -5.0)

        reason_codes: list[str] = ["QUANT_MODEL_V5"]
        conviction = base_conv
        if htf_agrees:
            conviction += 0.03
            reason_codes.append("HTF_TREND_CONFIRMED")
        elif severe_htf_conflict:
            conviction -= 0.14
            reason_codes.append("HTF_COUNTER_TREND")
        if volume_z > 0.35:
            conviction += 0.02
            reason_codes.append("VOLUME_CONFIRMED")
        if is_choppy:
            conviction -= 0.18
            reason_codes.append("CHOPPY_REGIME")
        if crowded_funding:
            conviction -= 0.05
            reason_codes.append("HIGH_FUNDING_CAUTION")
        if extreme_stress:
            conviction -= 0.26
            reason_codes.append("VOLATILITY_REGIME_UNSAFE")
        if abs(ema_trend_z) >= 0.45 and eff_ratio >= 0.24:
            reason_codes.append("TREND_MOMENTUM_ALIGNED")

        if spread_bps > 12.0:
            conviction -= 0.14
            reason_codes.append("WIDE_SPREAD_CAUTION")
        if flow_confirms:
            conviction += 0.03
            reason_codes.append("ORDER_FLOW_CONFIRMED")
        elif flow_conflicts and selected_ev < 0.06:
            conviction -= 0.05
            reason_codes.append("ORDER_FLOW_DIVERGENCE")
        if abs(sweep_score) >= 0.65 and (sweep_score * direction) > 0:
            conviction += 0.03
            reason_codes.append("LIQUIDITY_SWEEP_ALIGNED")
        if range_comp_z < -0.55 and ev_adv > 0.03:
            reason_codes.append("SQUEEZE_BREAKOUT_SETUP")

        # Overextension warning only when extreme candle chase isn't backed by high calibrated EV
        wick_reject = (direction * body_wick) < -0.75 and (direction * bb_z) > 1.50
        sr_wall = (direction > 0 and range_pos_48 > 0.94 and taker_imbal_z < 0.10) or (
            direction < 0 and range_pos_48 < -0.94 and taker_imbal_z > -0.10
        )
        vwap_overextended = (direction * vwap_dist_atr) > 2.40 and (direction * taker_imbal_z) < 0.10
        macro_exhausted = (direction * macro_rsi_c) > 1.45 and (direction * bb_z) > 1.55
        if (wick_reject or sr_wall or vwap_overextended or macro_exhausted) and selected_ev < 0.09:
            if "MEAN_REVERSION_EXHAUSTION" not in reason_codes:
                reason_codes.append("MEAN_REVERSION_EXHAUSTION")
            conviction -= 0.12

        # Live closed-1m tape protection for h<=60: prevents buying an active flash crash or already-spent parabolic spike
        micro_shock_z = float(summary.get("micro1mShockZ", 0.0) or 0.0)
        micro_flow_z = float(summary.get("micro1mFlow", 0.0) or 0.0)
        if self.horizon_seconds <= 60 and abs(micro_shock_z) > 0.0:
            if (micro_shock_z * direction) < -1.35 and (micro_flow_z * direction) < -0.20:
                conviction -= 0.22
                reason_codes.append("ORDER_FLOW_DIVERGENCE")
                if "LOW_CONFIDENCE" not in reason_codes:
                    reason_codes.append("LOW_CONFIDENCE")
            elif (micro_shock_z * direction) > 1.75:
                conviction -= 0.14
                if "MEAN_REVERSION_EXHAUSTION" not in reason_codes:
                    reason_codes.append("MEAN_REVERSION_EXHAUSTION")

        if (
            htf_agrees
            and (direction * ema_trend_z) >= 0.20
            and (flow_confirms or macro_agrees or (abs(sweep_score) >= 0.55 and (sweep_score * direction) > 0))
        ):
            reason_codes.append("TRIPLE_CONFLUENCE_CONFIRMED")
            conviction += 0.04

        min_ev = self.min_ev_r
        min_conf = 0.18 if extreme_stress else 0.24
        signal_confidence = _clip(conviction, min_conf, 0.94)
        if selected_ev < min_ev or ev_adv < 0.015:
            signal_confidence = min(signal_confidence, 0.51)
        if "HTF_COUNTER_TREND" in reason_codes and "ORDER_FLOW_DIVERGENCE" in reason_codes:
            signal_confidence = min(signal_confidence, 0.45)

        if signal_confidence < 0.24 or extreme_stress:
            predicted_log_return = direction * min(dyn_vol * 0.12, 0.0005)
            if "LOW_CONFIDENCE" not in reason_codes:
                reason_codes.append("LOW_CONFIDENCE")
        elif selected_ev < min_ev or ev_adv < 0.015 or is_choppy or signal_confidence < 0.54:
            chop_scale = 0.24 if is_choppy else (0.22 + 0.14 * _clip(selected_ev / max(min_ev * 2.0, 0.04), 0.0, 1.0))
            predicted_log_return = direction * _clip(dyn_vol * chop_scale, dyn_vol * 0.18, dyn_vol * 0.45)
            if signal_confidence < 0.54 and "LOW_CONFIDENCE" not in reason_codes:
                reason_codes.append("LOW_CONFIDENCE")
        else:
            ev_boost = _clip((selected_ev - min_ev) / 0.14, 0.0, 1.0)
            edge_mult = 0.46 + 0.65 * ev_boost + (0.08 if htf_agrees else 0.0) + (0.06 if flow_confirms else 0.0)
            horizon_edge_floor = (
                0.0026
                if self.horizon_seconds <= 60
                else (0.0035 if self.horizon_seconds <= 900 else 0.0044)
            )
            predicted_mag = _clip(dyn_vol * edge_mult, max(dyn_vol * 0.46, horizon_edge_floor), dyn_vol * 1.85)
            predicted_log_return = direction * predicted_mag

        if not math.isfinite(predicted_log_return) or not math.isfinite(dyn_vol):
            raise ValueError("NON_FINITE_OUTPUT")

        return {
            "predictedLogReturn": float(predicted_log_return),
            "volatilityEstimate": float(dyn_vol),
            "calibrationVersion": self.calibration_version,
            "reasonCodes": list(dict.fromkeys(reason_codes)),
            "summaryExtras": {
                "evLongR": round(ev_long, 4),
                "evShortR": round(ev_short, 4),
                "modelsAgreeCount": int(agree_count),
                "pLongWin": round(p_long, 4),
                "pShortWin": round(p_short, 4),
                "barrierEvR": round(selected_ev, 4),
                "evAdvantageR": round(ev_adv, 4),
                "minEvR": round(min_ev, 4),
                "compositeSignal": round((ev_long - ev_short) * 5.0, 4),
                "signalConfidence": round(signal_confidence, 4),
                "winProbabilityEstimate": round(win_prob, 4),
            },
        }

    def _score_regime_and_conviction(
        self,
        *,
        direction: float,
        base_conviction: float,
        ema_trend_z: float,
        rsi_centered: float,
        bb_z: float,
        eff_ratio: float,
        vol_regime: float,
        atr_pct: float,
        volume_z: float,
        htf_trend_z: float,
        funding_bps: float,
        model_tag: str,
        extra_chop_escape: float = 0.0,
    ) -> tuple[list[str], float, bool, bool, bool]:
        reason_codes: list[str] = [model_tag]
        htf_agrees = (direction > 0 and htf_trend_z > 0.25) or (direction < 0 and htf_trend_z < -0.25)
        htf_conflicts = (direction > 0 and htf_trend_z < -0.85) or (direction < 0 and htf_trend_z > 0.85)
        is_choppy = eff_ratio < 0.18 and abs(ema_trend_z) < 0.45 and abs(bb_z) < 1.85 and extra_chop_escape < 0.85
        extreme_stress = vol_regime > 2.85 and atr_pct > 0.065

        exhausted_long = direction > 0 and ((rsi_centered > 0.85 and bb_z > 1.55) or bb_z > 2.05)
        exhausted_short = direction < 0 and ((rsi_centered < -0.85 and bb_z < -1.55) or bb_z < -2.05)
        crowded_funding = (direction > 0 and funding_bps > 4.5) or (direction < 0 and funding_bps < -4.5)

        conviction = base_conviction
        if htf_agrees:
            conviction += 0.08
            reason_codes.append("HTF_TREND_CONFIRMED")
        elif htf_conflicts:
            conviction -= 0.15
            reason_codes.append("HTF_COUNTER_TREND")
        if volume_z > 0.35:
            conviction += 0.04
            reason_codes.append("VOLUME_CONFIRMED")
        if is_choppy:
            conviction -= 0.15
            reason_codes.append("CHOPPY_REGIME")
        if exhausted_long or exhausted_short:
            conviction -= 0.18
            reason_codes.append("MEAN_REVERSION_EXHAUSTION")
        if crowded_funding:
            conviction -= 0.05
            reason_codes.append("HIGH_FUNDING_CAUTION")
        if extreme_stress:
            conviction -= 0.24
            reason_codes.append("VOLATILITY_REGIME_UNSAFE")
        if abs(ema_trend_z) >= 0.45 and eff_ratio >= 0.26:
            reason_codes.append("TREND_MOMENTUM_ALIGNED")
        return reason_codes, conviction, htf_agrees, is_choppy, extreme_stress

    def _predict_v4_gbdt(
        self,
        *,
        x: Sequence[float],
        idx: dict[str, int],
        raw_ridge: float,
        dyn_vol: float,
        atr_pct: float,
        trend_composite: float,
        ema_trend_z: float,
        rsi_centered: float,
        bb_z: float,
        eff_ratio: float,
        vol_regime: float,
        volume_z: float,
        htf_trend_z: float,
        funding_bps: float,
        spread_bps: float = 0.0,
    ) -> dict[str, Any]:
        """Pure-Python GBDT + Triple-Barrier symmetric ensemble inference."""
        raw_gbdt_z = eval_gbdt_raw(self.gbdt_edge, x)
        gbdt_ret = _clip(raw_gbdt_z * dyn_vol, -dyn_vol * 2.5, dyn_vol * 2.5)
        blended_ret = self.ensemble_blend * gbdt_ret + (1.0 - self.ensemble_blend) * raw_ridge

        ret_1 = x[idx["ret_1"]]
        ret_3 = x[idx["ret_3"]]
        ema_macro_z = x[idx["ema_macro_z"]]
        macd_hist_atr = x[idx["macd_hist_atr"]]
        taker_imbal_z = x[idx["taker_imbalance_z"]]
        cum_delta_z = x[idx["cum_delta_z"]]
        vwap_dist_atr = x[idx["vwap_dist_atr"]]
        sweep_score = x[idx["liquidity_sweep_score"]]
        range_comp_z = x[idx["range_compression_z"]]
        body_wick = x[idx["body_wick_imbalance"]]

        ret_1_sig = _clip(ret_1 / max(dyn_vol * 0.25, 0.0004), -1.5, 1.5)
        ret_3_sig = _clip(ret_3 / max(dyn_vol * 0.45, 0.0007), -1.5, 1.5)
        live_impulse = (
            0.26 * _clip(ema_trend_z / 1.5, -1.5, 1.5)
            + 0.14 * _clip(ema_macro_z / 1.5, -1.5, 1.5)
            + 0.22 * _clip(macd_hist_atr / 0.8, -1.5, 1.5)
            + 0.18 * _clip(htf_trend_z / 1.2, -1.5, 1.5)
            + 0.12 * _clip(taker_imbal_z + 0.5 * cum_delta_z + 0.2 * body_wick, -1.5, 1.5)
            + 0.08 * _clip(0.5 * ret_1_sig + 0.5 * ret_3_sig, -1.5, 1.5)
        )

        if self.gbdt_barrier_diff is not None:
            raw_bar_diff = eval_gbdt_raw(self.gbdt_barrier_diff, x)
            if self.logit_intercept is not None:
                raw_lin = _eval_linear(x, self.logit_mean, self.logit_scale, self.logit_coef, self.logit_intercept)
            else:
                raw_lin = raw_ridge
            z_edge = raw_gbdt_z / self.edge_std
            z_bar = raw_bar_diff / self.barrier_std
            z_lin = raw_lin / self.linear_std
            w_e, w_b, w_l = self.ensemble_weights
            raw_ens_dir = (
                w_e * _clip(z_edge, -3.0, 3.0)
                + w_b * _clip(z_bar, -3.0, 3.0)
                + w_l * _clip(z_lin, -3.0, 3.0)
            )
            impulse_w = 0.12 if self.horizon_seconds <= 60 else (0.10 if self.horizon_seconds <= 900 else 0.16)
            combined_dir = (1.0 - impulse_w) * raw_ens_dir + impulse_w * _clip(live_impulse, -1.2, 1.2)
            direction = 1.0 if combined_dir >= 0.0 else -1.0
            agree_count = (
                (1 if (z_edge * direction) > 0.04 else 0)
                + (1 if (z_bar * direction) > 0.04 else 0)
                + (1 if (z_lin * direction) > 0.04 else 0)
            )
            oppose_count = (
                (1 if (z_edge * direction) < -0.05 else 0)
                + (1 if (z_bar * direction) < -0.05 else 0)
                + (1 if (z_lin * direction) < -0.05 else 0)
            )
            models_agree = (agree_count >= 2) and (oppose_count == 0)
            abs_dir = abs(combined_dir)
            if models_agree and abs_dir >= 0.36:
                base_conv = (
                    0.54
                    + 0.14 * _clip((abs_dir - 0.36) / 1.14, 0.0, 1.0)
                    + (0.04 if agree_count == 3 else 0.0)
                    + 0.05 * _clip(eff_ratio, 0.0, 1.0)
                )
            elif models_agree:
                base_conv = 0.43 + 0.09 * _clip(abs_dir / 0.36, 0.0, 1.0) + 0.03 * _clip(eff_ratio, 0.0, 1.0)
            else:
                base_conv = 0.32 + 0.10 * _clip(abs_dir, 0.0, 1.0)
        else:
            raw_bar_diff = 0.0
            p_long_raw = eval_gbdt_prob(self.gbdt_long_win, x)
            p_short_raw = eval_gbdt_prob(self.gbdt_short_win, x)
            ev_long = p_long_raw * self.tp_r_multiple - (1.0 - p_long_raw) - self.fee_r_cost
            ev_short = p_short_raw * self.tp_r_multiple - (1.0 - p_short_raw) - self.fee_r_cost
            edge_z = blended_ret / dyn_vol
            barrier_z = (p_long_raw - p_short_raw) / 0.07
            lin_agree = (
                _eval_linear(x, self.logit_mean, self.logit_scale, self.logit_coef, self.logit_intercept) / self.linear_std
                if self.logit_intercept is not None
                else 0.0
            )
            raw_ens_dir = (
                0.34 * _clip(edge_z, -2.5, 2.5)
                + 0.50 * _clip(barrier_z, -2.5, 2.5)
                + 0.16 * _clip(lin_agree if self.logit_intercept is not None else trend_composite, -2.0, 2.0)
            )
            impulse_w = 0.12 if self.horizon_seconds <= 60 else (0.10 if self.horizon_seconds <= 900 else 0.16)
            combined_dir = (1.0 - impulse_w) * raw_ens_dir + impulse_w * _clip(live_impulse, -1.2, 1.2)
            direction = 1.0 if combined_dir >= 0.0 else -1.0
            agree_count = (
                (1 if (edge_z * direction) > 0.03 else 0)
                + (1 if (barrier_z * direction) > 0.03 else 0)
                + (1 if (lin_agree * direction) > 0.03 else 0)
            )
            oppose_count = (
                (1 if (edge_z * direction) < -0.06 else 0)
                + (1 if (barrier_z * direction) < -0.06 else 0)
                + (1 if (lin_agree * direction) < -0.06 else 0)
            )
            models_agree = (agree_count >= 2) and (oppose_count == 0) and (barrier_z * direction) > 0.02
            selected_ev_legacy = ev_long if direction > 0 else ev_short
            base_conv = (
                0.48
                + 0.42 * _clip(selected_ev_legacy, -0.25, 0.50)
                + 0.09 * _clip(abs(combined_dir), 0.0, 1.5)
                + (0.06 if models_agree else -0.08)
                + 0.07 * _clip(eff_ratio, 0.0, 1.0)
            )

        flow_signal = (0.45 * taker_imbal_z + 0.35 * cum_delta_z + 0.50 * sweep_score) * direction
        flow_confirms = flow_signal > 0.45
        flow_conflicts = flow_signal < -0.95
        genuine_squeeze_escape = (
            1.0
            if (range_comp_z < -0.35 and flow_confirms and (sweep_score * direction) >= 0.50)
            else 0.0
        )

        reason_codes, conviction, htf_agrees, is_choppy, extreme_stress = self._score_regime_and_conviction(
            direction=direction,
            base_conviction=base_conv,
            ema_trend_z=ema_trend_z,
            rsi_centered=rsi_centered,
            bb_z=bb_z,
            eff_ratio=eff_ratio,
            vol_regime=vol_regime,
            atr_pct=atr_pct,
            volume_z=volume_z,
            htf_trend_z=htf_trend_z,
            funding_bps=funding_bps,
            model_tag="QUANT_MODEL_V4",
            extra_chop_escape=genuine_squeeze_escape,
        )
        if spread_bps > 12.0:
            conviction -= 0.14
            reason_codes.append("WIDE_SPREAD_CAUTION")
        if flow_confirms:
            conviction += 0.05
            reason_codes.append("ORDER_FLOW_CONFIRMED")
        elif flow_conflicts:
            conviction -= 0.07
            reason_codes.append("ORDER_FLOW_DIVERGENCE")
        if abs(sweep_score) >= 0.65 and (sweep_score * direction) > 0:
            conviction += 0.04
            reason_codes.append("LIQUIDITY_SWEEP_ALIGNED")
        if range_comp_z < -0.55 and abs(combined_dir) > 0.45:
            reason_codes.append("SQUEEZE_BREAKOUT_SETUP")

        vwap_overextended_long = direction > 0 and vwap_dist_atr > 2.15 and taker_imbal_z < 0.15
        vwap_overextended_short = direction < 0 and vwap_dist_atr < -2.15 and taker_imbal_z > -0.15
        if vwap_overextended_long or vwap_overextended_short:
            if "MEAN_REVERSION_EXHAUSTION" not in reason_codes:
                reason_codes.append("MEAN_REVERSION_EXHAUSTION")
            conviction -= 0.14

        if (
            htf_agrees
            and (direction * ema_trend_z) >= 0.25
            and (flow_confirms or (abs(sweep_score) >= 0.55 and (sweep_score * direction) > 0))
        ):
            reason_codes.append("TRIPLE_CONFLUENCE_CONFIRMED")
            conviction += 0.06

        if (live_impulse * direction) > 0.18:
            conviction += 0.03
            reason_codes.append("IMPULSE_MOMENTUM_ALIGNED")
        elif (live_impulse * direction) < -0.35 and abs(raw_ens_dir) < 0.55:
            conviction -= 0.10

        min_conf = 0.18 if extreme_stress else 0.24
        signal_confidence = _clip(conviction, min_conf, 0.94)
        if self.gbdt_barrier_diff is not None and (not models_agree or abs(combined_dir) < 0.36):
            signal_confidence = min(signal_confidence, 0.49)
        if "HTF_COUNTER_TREND" in reason_codes and "ORDER_FLOW_DIVERGENCE" in reason_codes:
            signal_confidence = min(signal_confidence, 0.45)

        if self.gbdt_barrier_diff is not None:
            triple_confirmed = "TRIPLE_CONFLUENCE_CONFIRMED" in reason_codes
            exhausted = "MEAN_REVERSION_EXHAUSTION" in reason_codes
            # Gerçekçi 0.485 temel olasılık: düşük kaliteli / choppy sinyallerde barrierEvR < 0.02 kapısını etkinleştirir
            win_prob = _clip(
                0.485
                + 0.11 * _clip((abs(combined_dir) - 0.30) / 1.10, -0.35, 1.0)
                + (0.045 if models_agree else -0.055)
                + (0.03 if htf_agrees else 0.0)
                + (0.03 if flow_confirms else 0.0)
                + (0.035 if triple_confirmed else 0.0)
                - (0.075 if is_choppy else 0.0)
                - (0.08 if exhausted else 0.0)
                - (0.06 if spread_bps > 12.0 else 0.0),
                0.34,
                0.72,
            )
            p_long = win_prob if direction > 0 else _clip(1.0 - win_prob - 0.08, 0.22, 0.62)
            p_short = win_prob if direction < 0 else _clip(1.0 - win_prob - 0.08, 0.22, 0.62)
            selected_ev = win_prob * self.tp_r_multiple - (1.0 - win_prob) - self.fee_r_cost

            if signal_confidence < 0.22 or extreme_stress:
                predicted_log_return = direction * min(abs(blended_ret) * 0.20, dyn_vol * 0.10)
                if "LOW_CONFIDENCE" not in reason_codes:
                    reason_codes.append("LOW_CONFIDENCE")
            elif signal_confidence < 0.52 or is_choppy or selected_ev < 0.02:
                chop_scale = 0.22 if is_choppy else (0.20 + 0.14 * _clip((signal_confidence - 0.22) / 0.30, 0.0, 1.0))
                raw_align = abs(blended_ret) if (blended_ret * direction) > 0 else dyn_vol * chop_scale
                predicted_mag = _clip(0.5 * raw_align + 0.5 * dyn_vol * chop_scale, dyn_vol * 0.18, dyn_vol * 0.45)
                predicted_log_return = direction * predicted_mag
                if signal_confidence < 0.50 and "LOW_CONFIDENCE" not in reason_codes:
                    reason_codes.append("LOW_CONFIDENCE")
            else:
                strength = _clip((signal_confidence - 0.50) / 0.35, 0.0, 1.0)
                edge_mult = 0.34 + 0.55 * strength + (0.08 if htf_agrees else 0.0) + (0.06 if flow_confirms else 0.0)
                raw_anchor = abs(blended_ret) if (blended_ret * direction) > 0 else 0.0
                predicted_mag = _clip(
                    0.40 * raw_anchor + 0.60 * dyn_vol * edge_mult if raw_anchor > 0 else dyn_vol * edge_mult,
                    dyn_vol * 0.30,
                    dyn_vol * 1.40,
                )
                predicted_log_return = direction * predicted_mag
        else:
            triple_confirmed = "TRIPLE_CONFLUENCE_CONFIRMED" in reason_codes
            exhausted = "MEAN_REVERSION_EXHAUSTION" in reason_codes
            raw_win = p_long_raw if direction > 0 else p_short_raw
            win_adj = (
                (0.015 if htf_agrees else -0.025)
                + (0.02 if flow_confirms else 0.0)
                + (0.02 if triple_confirmed else 0.0)
                - (0.055 if is_choppy else 0.0)
                - (0.065 if exhausted else 0.0)
                - (0.05 if spread_bps > 12.0 else 0.0)
            )
            win_prob = _clip(raw_win + win_adj, 0.25, 0.80)
            p_long = win_prob if direction > 0 else _clip(p_long_raw, 0.20, 0.78)
            p_short = win_prob if direction < 0 else _clip(p_short_raw, 0.20, 0.78)
            selected_ev = win_prob * self.tp_r_multiple - (1.0 - win_prob) - self.fee_r_cost

            if not models_agree and abs(combined_dir) < 0.40:
                signal_confidence = min(signal_confidence, 0.51)

            if signal_confidence < 0.22 or extreme_stress:
                predicted_log_return = direction * min(abs(blended_ret) * 0.25, dyn_vol * 0.14)
                if "LOW_CONFIDENCE" not in reason_codes:
                    reason_codes.append("LOW_CONFIDENCE")
            elif signal_confidence < 0.52 or is_choppy or selected_ev < 0.02:
                chop_scale = 0.26 if is_choppy else (0.24 + 0.14 * _clip((signal_confidence - 0.22) / 0.30, 0.0, 1.0))
                raw_align = abs(blended_ret) if (blended_ret * direction) > 0 else dyn_vol * chop_scale
                predicted_mag = _clip(0.45 * raw_align + 0.55 * dyn_vol * chop_scale, dyn_vol * 0.24, dyn_vol * 0.48)
                predicted_log_return = direction * predicted_mag
                if (signal_confidence < 0.52 or selected_ev < 0.0) and "LOW_CONFIDENCE" not in reason_codes:
                    reason_codes.append("LOW_CONFIDENCE")
            else:
                prob_sep = _clip(abs(p_long - p_short) / 0.10, 0.0, 1.2)
                edge_gain = 0.40 + 0.75 * _clip((signal_confidence - 0.48) / 0.42, 0.0, 1.0) + 0.16 * prob_sep
                if htf_agrees:
                    edge_gain += 0.08
                if flow_confirms:
                    edge_gain += 0.06
                raw_anchor = abs(blended_ret) if (blended_ret * direction) > 0 else 0.0
                predicted_mag = _clip(
                    0.35 * raw_anchor + 0.65 * dyn_vol * edge_gain if raw_anchor > 0 else dyn_vol * edge_gain,
                    dyn_vol * 0.36,
                    dyn_vol * 1.85,
                )
                predicted_log_return = direction * predicted_mag

        if not math.isfinite(predicted_log_return) or not math.isfinite(dyn_vol):
            raise ValueError("NON_FINITE_OUTPUT")

        return {
            "predictedLogReturn": float(predicted_log_return),
            "volatilityEstimate": float(dyn_vol),
            "calibrationVersion": self.calibration_version,
            "reasonCodes": list(dict.fromkeys(reason_codes)),
            "summaryExtras": {
                "rawRidgeReturn": round(raw_ridge, 6),
                "gbdtZScore": round(raw_gbdt_z, 4),
                "barrierDiffScore": round(raw_bar_diff, 4),
                "modelsAgreeCount": int(agree_count),
                "pLongWin": round(p_long, 4),
                "pShortWin": round(p_short, 4),
                "barrierEvR": round(selected_ev, 4),
                "compositeSignal": round(combined_dir, 4),
                "signalConfidence": round(signal_confidence, 4),
                "winProbabilityEstimate": round(win_prob, 4),
            },
        }
