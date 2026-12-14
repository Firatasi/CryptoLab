package com.crypto.simulationservice.application.service;

import com.crypto.financecore.finance.Decimal;
import com.crypto.financecore.finance.Finance;
import com.crypto.financecore.finance.MaintenanceTier;
import com.crypto.financecore.finance.PositionSide;
import com.crypto.simulationservice.application.service.SimulationMarketCatalog.HistoricalCandle;
import com.crypto.simulationservice.application.service.SimulationMarketCatalog.HistoricalCandleProvider;
import com.crypto.simulationservice.domain.exception.BusinessException;
import com.crypto.simulationservice.domain.service.RiskDecision;
import com.crypto.simulationservice.domain.service.replay.BarAmbiguity;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;

@Service
public class SimulationReportingService {

    public static final List<MaintenanceTier> DEFAULT_MAINTENANCE_TIERS = List.of(
            new MaintenanceTier(
                    BigDecimal.ZERO,
                    new BigDecimal("100000000"),
                    new BigDecimal("0.005"),
                    BigDecimal.ZERO
            )
    );
    public static final BigDecimal DEFAULT_LIQUIDATION_FEE_RATE = new BigDecimal("0.005");

    public enum AutoExitReason {
        LIQUIDATED, STOP_LOSS, TAKE_PROFIT
    }

    public record PositionExitEvent(
            UUID sessionId,
            UUID positionId,
            UUID instrumentId,
            String symbol,
            String side,
            AutoExitReason reason,
            BigDecimal markPrice,
            BigDecimal closingFee,
            BigDecimal insurance,
            BigDecimal realizedPnl,
            Instant closedAt
    ) {}

    public record LiquidatedPositionEvent(
            UUID sessionId,
            UUID positionId,
            UUID instrumentId,
            String symbol,
            String side,
            BigDecimal markPrice,
            BigDecimal liquidationFee,
            BigDecimal insurance,
            Instant closedAt
    ) {}

    private record SettlementOutcome(BigDecimal closingFee, BigDecimal insurance, BigDecimal realizedPnl) {}

    public record ManualCloseResult(
            UUID positionId,
            UUID sessionId,
            UUID instrumentId,
            String symbol,
            String side,
            boolean partial,
            BigDecimal closedQuantity,
            BigDecimal remainingQuantity,
            BigDecimal exitPrice,
            BigDecimal grossPnl,
            BigDecimal openFee,
            BigDecimal closingFee,
            BigDecimal funding,
            BigDecimal realizedNetPnl,
            BigDecimal insurance,
            Instant closedAt,
            String exitReason
    ) {}

    public record ClosedTradeItem(
            String id,
            UUID positionId,
            UUID sessionId,
            UUID instrumentId,
            String symbol,
            String side,
            String status,
            BigDecimal quantity,
            BigDecimal entryPrice,
            BigDecimal closePrice,
            Integer horizonSeconds,
            String expiryPolicy,
            Instant deadlineAt,
            Instant openedAt,
            Instant closedAt,
            String exitReason,
            boolean earlyClosed,
            BigDecimal realizedPnl,
            BigDecimal openFee,
            BigDecimal closeFee,
            BigDecimal totalFees,
            BigDecimal signedFunding,
            BigDecimal liquidationFees,
            BigDecimal netRealizedPnl
    ) {}

    public record SessionSnapshot(
            UUID sessionId,
            UUID ownerId,
            String mode,
            String currency,
            long engineSequence,
            String equity,
            String unrealizedPnl,
            Instant asOf
    ) {}

    public record TradeSnapshot(
            UUID positionId,
            UUID sessionId,
            UUID instrumentId,
            String symbol,
            String side,
            String status,
            Instant openedAt,
            Instant closedAt,
            String realizedPnl,
            String totalFees,
            String signedFunding,
            String liquidationFees,
            String insuranceAdjustment
    ) {}

    public record ReportingSnapshot(
            UUID ownerId,
            List<SessionSnapshot> sessions,
            List<UUID> deletedSessionIds,
            List<TradeSnapshot> trades
    ) {}

    private record OpenPositionRow(
            UUID positionId,
            UUID sessionId,
            UUID instrumentId,
            String side,
            BigDecimal q,
            BigDecimal entryPrice,
            BigDecimal margin,
            BigDecimal stopLoss,
            BigDecimal takeProfit,
            UUID ruleProfileId,
            BigDecimal openFee,
            BigDecimal settledFunding,
            Instant openedAt,
            Instant deadlineAt,
            String expiryPolicy,
            long version
    ) {}

    private record PlannedExit(
            RiskDecision.Action action,
            BigDecimal exitPrice,
            Instant exitTime
    ) {}

    private record SessionRow(
            UUID sessionId,
            UUID ownerId,
            String mode,
            BigDecimal initialDeposit,
            long engineSequence,
            boolean deleted,
            BigDecimal availableBalance,
            BigDecimal reservedBalance
    ) {}

    private final JdbcTemplate jdbc;
    private final SimulationMarketCatalog catalog;
    private final Clock clock;
    private final boolean historicalCatchUpEnabled;
    private volatile boolean tablesEnsured = false;

    public SimulationReportingService(JdbcTemplate jdbc, SimulationMarketCatalog catalog, Clock clock) {
        this(jdbc, catalog, clock, true);
    }

    @Autowired
    public SimulationReportingService(
            JdbcTemplate jdbc,
            SimulationMarketCatalog catalog,
            Clock clock,
            @Value("${simulation.liquidation.enabled:true}") boolean historicalCatchUpEnabled
    ) {
        this.jdbc = jdbc;
        this.catalog = catalog;
        this.clock = clock;
        this.historicalCatchUpEnabled = historicalCatchUpEnabled;
    }

    public void ensureTables() {
        if (tablesEnsured) {
            return;
        }
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS session_metadata (
                    session_id uuid PRIMARY KEY REFERENCES simulation_sessions(id),
                    name text NOT NULL DEFAULT '',
                    deleted boolean NOT NULL DEFAULT false,
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
                """);
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS position_trade_outcomes (
                    position_id uuid PRIMARY KEY REFERENCES positions(id),
                    close_price numeric(38,18),
                    open_fee numeric(38,18) NOT NULL DEFAULT 0,
                    close_fee numeric(38,18) NOT NULL DEFAULT 0,
                    gross_pnl numeric(38,18) NOT NULL DEFAULT 0,
                    funding numeric(38,18) NOT NULL DEFAULT 0,
                    liquidation_fee numeric(38,18) NOT NULL DEFAULT 0,
                    insurance numeric(38,18) NOT NULL DEFAULT 0,
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
                """);
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS position_monitor_state (
                    position_id uuid PRIMARY KEY REFERENCES positions(id),
                    last_evaluated_at timestamptz NOT NULL,
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
                """);
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS position_exit_reasons (
                    position_id uuid PRIMARY KEY REFERENCES positions(id),
                    exit_reason text NOT NULL DEFAULT 'CLOSED',
                    closed_q numeric(38,18),
                    updated_at timestamptz NOT NULL DEFAULT now()
                )
                """);
        jdbc.execute("""
                CREATE TABLE IF NOT EXISTS position_partial_closes (
                    id uuid PRIMARY KEY,
                    session_id uuid NOT NULL REFERENCES simulation_sessions(id),
                    position_id uuid NOT NULL REFERENCES positions(id),
                    instrument_id uuid NOT NULL,
                    symbol text NOT NULL,
                    side text NOT NULL,
                    close_q numeric(38,18) NOT NULL,
                    entry_price numeric(38,18) NOT NULL,
                    close_price numeric(38,18) NOT NULL,
                    open_fee numeric(38,18) NOT NULL DEFAULT 0,
                    close_fee numeric(38,18) NOT NULL DEFAULT 0,
                    gross_pnl numeric(38,18) NOT NULL DEFAULT 0,
                    funding numeric(38,18) NOT NULL DEFAULT 0,
                    net_pnl numeric(38,18) NOT NULL DEFAULT 0,
                    exit_reason text NOT NULL DEFAULT 'PARTIAL_CLOSE',
                    closed_at timestamptz NOT NULL DEFAULT now()
                )
                """);
        catalog.ensureSymbolTable();
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            tablesEnsured = true;
        }
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public int closeOpenPositions(UUID sessionId, UUID instrumentIdFilter, UUID positionIdFilter, Instant now) {
        ensureTables();
        List<OpenPositionRow> openPositions = fetchOpenPositions(null, sessionId, instrumentIdFilter, positionIdFilter, true);

        int closedCount = 0;
        for (OpenPositionRow pos : openPositions) {
            BigDecimal markPrice = catalog.fetchLiveMarkPrice(pos.instrumentId(), pos.entryPrice());
            BigDecimal feeRate = SimulationMarketCatalog.resolveTakerFeeRate(pos.ruleProfileId(), "MARKET");
            String reason = positionIdFilter != null ? "MANUAL_CLOSE" : "CLOSE_ALL";
            if (settlePosition(pos, false, markPrice, feeRate, now, reason) != null) {
                closedCount++;
            }
        }
        return closedCount;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public ManualCloseResult closePositionWithDetails(
            UUID sessionId,
            UUID positionId,
            @Nullable Long expectedVersion,
            @Nullable BigDecimal requestedCloseQty,
            Instant now
    ) {
        ensureTables();
        var stateRows = jdbc.query("""
                SELECT state, version
                FROM positions
                WHERE id = ? AND session_id = ?
                FOR UPDATE
                """,
                (rs, n) -> Map.<String, Object>of(
                        "state", rs.getString("state"),
                        "version", rs.getLong("version")
                ),
                positionId, sessionId);
        if (stateRows.isEmpty()) {
            throw new BusinessException(BusinessException.Code.NOT_FOUND);
        }
        String currentState = String.valueOf(stateRows.getFirst().get("state"));
        long currentVersion = ((Number) stateRows.getFirst().get("version")).longValue();
        if ((!"OPEN".equals(currentState) && !"LIQUIDATING".equals(currentState))
                || (expectedVersion != null && expectedVersion.longValue() != currentVersion)) {
            throw new BusinessException(BusinessException.Code.VERSION_CONFLICT);
        }

        List<OpenPositionRow> lockedList = fetchOpenPositions(null, sessionId, null, positionId, true);
        if (lockedList.isEmpty()) {
            throw new BusinessException(BusinessException.Code.VERSION_CONFLICT);
        }
        OpenPositionRow pos = lockedList.getFirst();
        if (requestedCloseQty != null) {
            if (requestedCloseQty.signum() <= 0 || requestedCloseQty.compareTo(pos.q()) > 0) {
                throw new IllegalArgumentException("INVALID_CLOSE_QUANTITY");
            }
        }

        BigDecimal effectiveCloseQty = (requestedCloseQty == null || requestedCloseQty.compareTo(pos.q()) == 0)
                ? pos.q()
                : requestedCloseQty;
        BigDecimal markPrice = catalog.fetchLiveMarkPrice(pos.instrumentId(), pos.entryPrice());
        BigDecimal feeRate = SimulationMarketCatalog.resolveTakerFeeRate(pos.ruleProfileId(), "MARKET");
        BigDecimal margin = pos.margin() != null ? pos.margin() : BigDecimal.ZERO;

        Finance.Closing closing = Finance.close(
                PositionSide.valueOf(pos.side()),
                pos.q(),
                effectiveCloseQty,
                pos.entryPrice(),
                markPrice,
                margin,
                feeRate
        );
        if (closing.forceFullClose()) {
            effectiveCloseQty = pos.q();
            closing = Finance.close(
                    PositionSide.valueOf(pos.side()),
                    pos.q(),
                    pos.q(),
                    pos.entryPrice(),
                    markPrice,
                    margin,
                    feeRate
            );
        }

        boolean partial = effectiveCloseQty.compareTo(pos.q()) < 0;
        String symbol = catalog.resolveSymbol(pos.instrumentId());
        BigDecimal totalOpenFee = pos.openFee() != null ? Decimal.cash(pos.openFee()) : BigDecimal.ZERO;
        BigDecimal priorPartialOpenFee = sumPartialDecimal(pos.positionId(), "open_fee");
        BigDecimal priorPartialFunding = sumPartialDecimal(pos.positionId(), "funding");
        BigDecimal remainingOpenFee = totalOpenFee.subtract(priorPartialOpenFee).max(BigDecimal.ZERO);
        BigDecimal totalSettledFunding = pos.settledFunding() != null ? Decimal.cash(pos.settledFunding()) : BigDecimal.ZERO;
        BigDecimal remainingFunding = totalSettledFunding.subtract(priorPartialFunding);

        if (!partial) {
            SettlementOutcome outcome = settlePosition(pos, false, markPrice, feeRate, now, "MANUAL_CLOSE");
            if (outcome == null) {
                throw new BusinessException(BusinessException.Code.VERSION_CONFLICT);
            }
            BigDecimal sliceGross = Decimal.cash(closing.realized());
            BigDecimal sliceCloseFee = Decimal.cash(closing.fee());
            BigDecimal sliceNet = sliceGross.add(remainingFunding).subtract(remainingOpenFee).subtract(sliceCloseFee);
            return new ManualCloseResult(
                    pos.positionId(),
                    pos.sessionId(),
                    pos.instrumentId(),
                    symbol,
                    pos.side(),
                    false,
                    pos.q(),
                    BigDecimal.ZERO,
                    markPrice,
                    sliceGross,
                    remainingOpenFee,
                    sliceCloseFee,
                    remainingFunding,
                    Decimal.cash(sliceNet),
                    Decimal.cash(closing.insurance()),
                    now,
                    "MANUAL_CLOSE"
            );
        }

        // Kısmi kapanış: kalan miktar & teminatı güncelle, cüzdana nakdi aktar ve parçalı kapanış kaydını yaz
        BigDecimal remainQ = pos.q().subtract(effectiveCloseQty);
        BigDecimal remainMargin = margin.subtract(closing.released()).max(BigDecimal.ZERO);
        BigDecimal sliceRatio = effectiveCloseQty.divide(pos.q(), Decimal.MC);
        BigDecimal sliceOpenFee = Decimal.cash(remainingOpenFee.multiply(sliceRatio, Decimal.MC));
        BigDecimal sliceFunding = Decimal.cash(remainingFunding.multiply(sliceRatio, Decimal.MC));
        BigDecimal sliceGross = Decimal.cash(closing.realized());
        BigDecimal sliceCloseFee = Decimal.cash(closing.fee());
        BigDecimal sliceNet = Decimal.cash(sliceGross.add(sliceFunding).subtract(sliceOpenFee).subtract(sliceCloseFee));
        BigDecimal payout = Decimal.cash(closing.returnedCash());

        int upd = jdbc.update("""
                UPDATE positions
                SET q = ?, initial_margin_remaining = ?, version = version + 1
                WHERE id = ? AND state IN ('OPEN', 'LIQUIDATING')
                """, remainQ, remainMargin, pos.positionId());
        if (upd == 0) {
            throw new BusinessException(BusinessException.Code.VERSION_CONFLICT);
        }

        if (payout.signum() > 0) {
            jdbc.update("""
                    UPDATE wallet_accounts
                    SET balance = balance + ?
                    WHERE session_id = ? AND kind = 'AVAILABLE'
                    """, payout, pos.sessionId());
        }
        jdbc.update("""
                UPDATE simulation_sessions
                SET engine_sequence = engine_sequence + 1
                WHERE id = ?
                """, pos.sessionId());

        jdbc.update("""
                INSERT INTO position_partial_closes(
                    id, session_id, position_id, instrument_id, symbol, side,
                    close_q, entry_price, close_price, open_fee, close_fee,
                    gross_pnl, funding, net_pnl, exit_reason, closed_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PARTIAL_CLOSE', ?)
                """,
                UUID.randomUUID(),
                pos.sessionId(),
                pos.positionId(),
                pos.instrumentId(),
                symbol,
                pos.side(),
                effectiveCloseQty,
                pos.entryPrice(),
                markPrice,
                sliceOpenFee,
                sliceCloseFee,
                sliceGross,
                sliceFunding,
                sliceNet,
                Timestamp.from(now));

        jdbc.update("""
                INSERT INTO position_trade_outcomes(
                    position_id, close_price, open_fee, close_fee, gross_pnl,
                    funding, liquidation_fee, insurance, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
                ON CONFLICT (position_id) DO UPDATE SET
                    close_price = EXCLUDED.close_price,
                    open_fee = GREATEST(position_trade_outcomes.open_fee, EXCLUDED.open_fee),
                    close_fee = position_trade_outcomes.close_fee + ?,
                    gross_pnl = position_trade_outcomes.gross_pnl + ?,
                    funding = EXCLUDED.funding,
                    updated_at = EXCLUDED.updated_at
                """,
                pos.positionId(),
                markPrice,
                totalOpenFee,
                sliceCloseFee,
                sliceGross,
                totalSettledFunding,
                Timestamp.from(now),
                sliceCloseFee,
                sliceGross);

        return new ManualCloseResult(
                pos.positionId(),
                pos.sessionId(),
                pos.instrumentId(),
                symbol,
                pos.side(),
                true,
                effectiveCloseQty,
                remainQ,
                markPrice,
                sliceGross,
                sliceOpenFee,
                sliceCloseFee,
                sliceFunding,
                sliceNet,
                BigDecimal.ZERO,
                now,
                "PARTIAL_CLOSE"
        );
    }

    private BigDecimal sumPartialDecimal(UUID positionId, String column) {
        String sql = "SELECT COALESCE(SUM(" + column + "), 0) FROM position_partial_closes WHERE position_id = ?";
        BigDecimal sum = jdbc.queryForObject(sql, BigDecimal.class, positionId);
        return sum != null ? Decimal.cash(sum) : BigDecimal.ZERO;
    }

    public List<ClosedTradeItem> listClosedTrades(UUID ownerId, UUID sessionId, int limit) {
        ensureTables();
        int safeLimit = Math.max(1, Math.min(200, limit));
        List<ClosedTradeItem> out = new ArrayList<>();

        // 1) Tam kapanmış veya likit olmuş pozisyonlar (kısmi kapanışları düşülmüş kalan kapanış dilimi)
        jdbc.query("""
                SELECT
                    p.id,
                    p.session_id,
                    p.instrument_id,
                    p.side,
                    p.state,
                    p.q,
                    p.entry_price,
                    p.horizon_seconds,
                    p.expiry_policy,
                    p.deadline_at,
                    p.opened_at,
                    p.closed_at,
                    o.close_price,
                    COALESCE(o.open_fee, 0) AS total_open_fee,
                    COALESCE(o.close_fee, 0) AS total_close_fee,
                    COALESCE(o.gross_pnl, 0) AS total_gross_pnl,
                    COALESCE(o.funding, 0) AS total_funding,
                    COALESCE(o.liquidation_fee, 0) AS liquidation_fee,
                    COALESCE((SELECT SUM(pc.open_fee) FROM position_partial_closes pc WHERE pc.position_id = p.id), 0) AS part_open_fee,
                    COALESCE((SELECT SUM(pc.close_fee) FROM position_partial_closes pc WHERE pc.position_id = p.id), 0) AS part_close_fee,
                    COALESCE((SELECT SUM(pc.gross_pnl) FROM position_partial_closes pc WHERE pc.position_id = p.id), 0) AS part_gross_pnl,
                    COALESCE((SELECT SUM(pc.funding) FROM position_partial_closes pc WHERE pc.position_id = p.id), 0) AS part_funding,
                    er.exit_reason
                FROM positions p
                JOIN simulation_sessions s ON s.id = p.session_id
                LEFT JOIN position_trade_outcomes o ON o.position_id = p.id
                LEFT JOIN position_exit_reasons er ON er.position_id = p.id
                WHERE p.session_id = ?
                  AND s.owner_id = ?
                  AND p.state IN ('CLOSED', 'LIQUIDATED')
                ORDER BY COALESCE(p.closed_at, p.opened_at) DESC, p.id DESC
                LIMIT ?
                """,
                rs -> {
                    UUID posId = rs.getObject("id", UUID.class);
                    UUID instId = rs.getObject("instrument_id", UUID.class);
                    String status = rs.getString("state");
                    Instant openedAt = rs.getTimestamp("opened_at").toInstant();
                    Timestamp closedTs = rs.getTimestamp("closed_at");
                    Instant closedAt = closedTs != null ? closedTs.toInstant() : openedAt;
                    Timestamp dlTs = rs.getTimestamp("deadline_at");
                    Instant deadlineAt = dlTs != null ? dlTs.toInstant() : null;
                    BigDecimal gross = rs.getBigDecimal("total_gross_pnl").subtract(rs.getBigDecimal("part_gross_pnl"));
                    BigDecimal openFee = rs.getBigDecimal("total_open_fee").subtract(rs.getBigDecimal("part_open_fee")).max(BigDecimal.ZERO);
                    BigDecimal closeFee = rs.getBigDecimal("total_close_fee").subtract(rs.getBigDecimal("part_close_fee")).max(BigDecimal.ZERO);
                    BigDecimal totalFees = openFee.add(closeFee);
                    BigDecimal funding = rs.getBigDecimal("total_funding").subtract(rs.getBigDecimal("part_funding"));
                    BigDecimal liqFee = rs.getBigDecimal("liquidation_fee");
                    BigDecimal net = gross.subtract(totalFees).add(funding).subtract(liqFee);
                    String exitReason = rs.getString("exit_reason");
                    if (exitReason == null || exitReason.isBlank()) {
                        exitReason = "LIQUIDATED".equals(status) ? "LIQUIDATED" : "MANUAL_CLOSE";
                    }
                    boolean earlyClosed = deadlineAt != null
                            && closedAt.isBefore(deadlineAt)
                            && ("MANUAL_CLOSE".equals(exitReason) || "CLOSE_ALL".equals(exitReason));

                    out.add(new ClosedTradeItem(
                            posId.toString(),
                            posId,
                            rs.getObject("session_id", UUID.class),
                            instId,
                            catalog.resolveSymbol(instId),
                            rs.getString("side"),
                            status,
                            rs.getBigDecimal("q"),
                            rs.getBigDecimal("entry_price"),
                            rs.getBigDecimal("close_price"),
                            (Integer) rs.getObject("horizon_seconds"),
                            rs.getString("expiry_policy"),
                            deadlineAt,
                            openedAt,
                            closedAt,
                            exitReason,
                            earlyClosed,
                            Decimal.cash(gross),
                            Decimal.cash(openFee),
                            Decimal.cash(closeFee),
                            Decimal.cash(totalFees),
                            Decimal.cash(funding),
                            Decimal.cash(liqFee),
                            Decimal.cash(net)
                    ));
                },
                sessionId, ownerId, safeLimit);

        // 2) Kısmi kapanış kayıtları
        jdbc.query("""
                SELECT
                    pc.id,
                    pc.position_id,
                    pc.session_id,
                    pc.instrument_id,
                    pc.symbol,
                    pc.side,
                    pc.close_q,
                    pc.entry_price,
                    pc.close_price,
                    pc.open_fee,
                    pc.close_fee,
                    pc.gross_pnl,
                    pc.funding,
                    pc.net_pnl,
                    pc.exit_reason,
                    pc.closed_at,
                    p.horizon_seconds,
                    p.expiry_policy,
                    p.deadline_at,
                    p.opened_at
                FROM position_partial_closes pc
                JOIN positions p ON p.id = pc.position_id
                JOIN simulation_sessions s ON s.id = pc.session_id
                WHERE pc.session_id = ?
                  AND s.owner_id = ?
                ORDER BY pc.closed_at DESC, pc.id DESC
                LIMIT ?
                """,
                rs -> {
                    Timestamp dlTs = rs.getTimestamp("deadline_at");
                    Instant deadlineAt = dlTs != null ? dlTs.toInstant() : null;
                    Instant closedAt = rs.getTimestamp("closed_at").toInstant();
                    Instant openedAt = rs.getTimestamp("opened_at").toInstant();
                    BigDecimal openFee = rs.getBigDecimal("open_fee");
                    BigDecimal closeFee = rs.getBigDecimal("close_fee");
                    BigDecimal totalFees = openFee.add(closeFee);
                    boolean earlyClosed = deadlineAt != null && closedAt.isBefore(deadlineAt);

                    out.add(new ClosedTradeItem(
                            "partial-" + rs.getObject("id", UUID.class),
                            rs.getObject("position_id", UUID.class),
                            rs.getObject("session_id", UUID.class),
                            rs.getObject("instrument_id", UUID.class),
                            rs.getString("symbol"),
                            rs.getString("side"),
                            "PARTIAL_CLOSED",
                            rs.getBigDecimal("close_q"),
                            rs.getBigDecimal("entry_price"),
                            rs.getBigDecimal("close_price"),
                            (Integer) rs.getObject("horizon_seconds"),
                            rs.getString("expiry_policy"),
                            deadlineAt,
                            openedAt,
                            closedAt,
                            rs.getString("exit_reason"),
                            earlyClosed,
                            Decimal.cash(rs.getBigDecimal("gross_pnl")),
                            Decimal.cash(openFee),
                            Decimal.cash(closeFee),
                            Decimal.cash(totalFees),
                            Decimal.cash(rs.getBigDecimal("funding")),
                            BigDecimal.ZERO,
                            Decimal.cash(rs.getBigDecimal("net_pnl"))
                    ));
                },
                sessionId, ownerId, safeLimit);

        out.sort((a, b) -> {
            Instant ca = a.closedAt() != null ? a.closedAt() : a.openedAt();
            Instant cb = b.closedAt() != null ? b.closedAt() : b.openedAt();
            int cmp = cb.compareTo(ca);
            return cmp != 0 ? cmp : b.id().compareTo(a.id());
        });
        return out.size() > safeLimit ? new ArrayList<>(out.subList(0, safeLimit)) : out;
    }

    @Transactional
    public List<LiquidatedPositionEvent> liquidateBreachedPositions(
            UUID ownerId,
            UUID sessionIdFilter,
            Instant now
    ) {
        return liquidateBreachedPositions(ownerId, sessionIdFilter, catalog::fetchLiveMarkPriceIfAvailable, now);
    }

    @Transactional
    public List<LiquidatedPositionEvent> liquidateBreachedPositions(
            UUID ownerId,
            UUID sessionIdFilter,
            Function<UUID, Optional<BigDecimal>> markPriceLookup,
            Instant now
    ) {
        return processAutomaticExits(ownerId, sessionIdFilter, markPriceLookup, now).stream()
                .filter(ev -> ev.reason() == AutoExitReason.LIQUIDATED)
                .map(ev -> new LiquidatedPositionEvent(
                        ev.sessionId(),
                        ev.positionId(),
                        ev.instrumentId(),
                        ev.symbol(),
                        ev.side(),
                        ev.markPrice(),
                        ev.closingFee(),
                        ev.insurance(),
                        ev.closedAt()
                ))
                .toList();
    }

    @Transactional
    public List<PositionExitEvent> processAutomaticExits(
            UUID ownerId,
            UUID sessionIdFilter,
            Instant now
    ) {
        return processAutomaticExits(
                ownerId,
                sessionIdFilter,
                catalog::fetchLiveMarkPriceIfAvailable,
                historicalCatchUpEnabled ? catalog::fetchHistoricalCandles : null,
                now
        );
    }

    @Transactional
    public List<PositionExitEvent> processAutomaticExits(
            UUID ownerId,
            UUID sessionIdFilter,
            Function<UUID, Optional<BigDecimal>> markPriceLookup,
            Instant now
    ) {
        return processAutomaticExits(ownerId, sessionIdFilter, markPriceLookup, null, now);
    }

    @Transactional
    public List<PositionExitEvent> processAutomaticExits(
            UUID ownerId,
            UUID sessionIdFilter,
            Function<UUID, Optional<BigDecimal>> markPriceLookup,
            @Nullable HistoricalCandleProvider historicalCandleProvider,
            Instant now
    ) {
        ensureTables();
        List<OpenPositionRow> candidates = fetchOpenPositions(ownerId, sessionIdFilter, null, null, false);
        if (candidates.isEmpty()) {
            return List.of();
        }

        Map<UUID, Instant> lastEvaluatedByPos = loadLastEvaluatedMap(candidates);
        Map<String, Instant> earliestSymbolCatchUpFrom = new HashMap<>();
        if (historicalCandleProvider != null) {
            for (OpenPositionRow candidate : candidates) {
                Instant cursorFrom = resolveEvaluationStart(candidate, lastEvaluatedByPos.get(candidate.positionId()), now);
                if (needsHistoricalCatchUp(candidate, cursorFrom, now)) {
                    Optional<String> symOpt = catalog.resolveKnownSymbol(candidate.instrumentId());
                    if (symOpt.isPresent()) {
                        String sym = symOpt.get();
                        earliestSymbolCatchUpFrom.merge(sym, cursorFrom, (a, b) -> a.isBefore(b) ? a : b);
                    }
                }
            }
        }

        Map<String, List<HistoricalCandle>> candlesBySymbol = new HashMap<>();
        for (Map.Entry<String, Instant> entry : earliestSymbolCatchUpFrom.entrySet()) {
            List<HistoricalCandle> bars = historicalCandleProvider.fetchCandles(
                    entry.getKey(), null, entry.getValue(), now
            );
            candlesBySymbol.put(entry.getKey(), bars != null ? bars : List.of());
        }

        Map<UUID, Optional<BigDecimal>> resolvedMarks = new HashMap<>();
        List<PositionExitEvent> exitEvents = new ArrayList<>();

        for (OpenPositionRow candidate : candidates) {
            if (candidate.q() == null || candidate.q().signum() <= 0
                    || candidate.entryPrice() == null || candidate.entryPrice().signum() <= 0) {
                continue;
            }
            Instant cursorFrom = resolveEvaluationStart(candidate, lastEvaluatedByPos.get(candidate.positionId()), now);
            Optional<String> knownSymbolOpt = catalog.resolveKnownSymbol(candidate.instrumentId());
            List<HistoricalCandle> symbolBars = knownSymbolOpt
                    .map(sym -> candlesBySymbol.getOrDefault(sym, List.of()))
                    .orElse(List.of());

            PlannedExit planned = evaluateCandidateExit(
                    candidate, cursorFrom, symbolBars, markPriceLookup, resolvedMarks, now
            );
            if (planned == null) {
                if (symbolBars.isEmpty()) {
                    maybeTightenProfitLockStopLoss(
                            candidate,
                            resolvedMarks.getOrDefault(candidate.instrumentId(), Optional.empty()).orElse(null)
                    );
                }
                advanceMonitorStateIfObserved(
                        candidate.positionId(),
                        symbolBars,
                        resolvedMarks.getOrDefault(candidate.instrumentId(), Optional.empty()).isPresent(),
                        now
                );
                continue;
            }

            List<OpenPositionRow> lockedList = fetchOpenPositions(
                    ownerId,
                    candidate.sessionId(),
                    null,
                    candidate.positionId(),
                    true
            );
            if (lockedList.isEmpty()) {
                continue;
            }
            OpenPositionRow locked = lockedList.getFirst();
            Instant lockedCursor = resolveEvaluationStart(locked, lastEvaluatedByPos.get(locked.positionId()), now);
            PlannedExit lockedPlanned = evaluateCandidateExit(
                    locked, lockedCursor, symbolBars, markPriceLookup, resolvedMarks, now
            );
            if (lockedPlanned == null) {
                advanceMonitorStateIfObserved(
                        locked.positionId(),
                        symbolBars,
                        resolvedMarks.getOrDefault(locked.instrumentId(), Optional.empty()).isPresent(),
                        now
                );
                continue;
            }

            boolean liquidated = lockedPlanned.action() == RiskDecision.Action.LIQUIDATE;
            BigDecimal feeRate = liquidated
                    ? DEFAULT_LIQUIDATION_FEE_RATE
                    : SimulationMarketCatalog.resolveTakerFeeRate(locked.ruleProfileId(), "MARKET");
            String exitReason = liquidated
                    ? "LIQUIDATED"
                    : (lockedPlanned.action() == RiskDecision.Action.STOP_LOSS
                            ? "STOP_LOSS"
                            : (locked.deadlineAt() != null && !lockedPlanned.exitTime().isBefore(locked.deadlineAt()) && "CLOSE_AT_DEADLINE".equals(locked.expiryPolicy())
                                    ? "DEADLINE_TAKE_PROFIT"
                                    : "TAKE_PROFIT"));

            SettlementOutcome outcome = settlePosition(
                    locked, liquidated, lockedPlanned.exitPrice(), feeRate, lockedPlanned.exitTime(), exitReason
            );
            if (outcome == null) {
                continue;
            }

            upsertMonitorState(locked.positionId(), lockedPlanned.exitTime());

            String cmdType = liquidated ? "LIQUIDATE_POSITION" : "CLOSE_POSITION";
            String cmdReason = liquidated ? "AUTO_LIQUIDATION" : lockedPlanned.action().name();
            UUID commandId = UUID.randomUUID();
            jdbc.update("""
                    INSERT INTO commands(id, session_id, type, payload, status, reason, created_at, updated_at)
                    VALUES (?, ?, ?, '{}'::jsonb, 'FILLED', ?, ?, ?)
                    """, commandId, locked.sessionId(), cmdType, cmdReason,
                    Timestamp.from(lockedPlanned.exitTime()), Timestamp.from(lockedPlanned.exitTime()));

            AutoExitReason reason = liquidated
                    ? AutoExitReason.LIQUIDATED
                    : (lockedPlanned.action() == RiskDecision.Action.STOP_LOSS
                            ? AutoExitReason.STOP_LOSS
                            : AutoExitReason.TAKE_PROFIT);

            exitEvents.add(new PositionExitEvent(
                    locked.sessionId(),
                    locked.positionId(),
                    locked.instrumentId(),
                    catalog.resolveSymbol(locked.instrumentId()),
                    locked.side(),
                    reason,
                    lockedPlanned.exitPrice(),
                    outcome.closingFee(),
                    outcome.insurance(),
                    outcome.realizedPnl(),
                    lockedPlanned.exitTime()
            ));
        }

        return exitEvents;
    }

    private static Instant resolveEvaluationStart(OpenPositionRow pos, @Nullable Instant lastEvaluatedAt, Instant now) {
        Instant openedAt = pos.openedAt() != null ? pos.openedAt() : now;
        if (lastEvaluatedAt != null && lastEvaluatedAt.isAfter(openedAt)) {
            return lastEvaluatedAt;
        }
        return openedAt;
    }

    private static boolean needsHistoricalCatchUp(OpenPositionRow pos, Instant cursorFrom, Instant now) {
        if (!now.isAfter(cursorFrom)) {
            return false;
        }
        long offlineGapSeconds = Duration.between(cursorFrom, now).getSeconds();
        if (offlineGapSeconds > 90L) {
            return true;
        }
        Instant openedAt = pos.openedAt() != null ? pos.openedAt() : now;
        return pos.deadlineAt() != null
                && !now.isBefore(pos.deadlineAt())
                && Duration.between(openedAt, now).getSeconds() > 30L
                && !cursorFrom.isAfter(pos.deadlineAt());
    }

    private PlannedExit evaluateCandidateExit(
            OpenPositionRow pos,
            Instant cursorFrom,
            List<HistoricalCandle> symbolBars,
            Function<UUID, Optional<BigDecimal>> markPriceLookup,
            Map<UUID, Optional<BigDecimal>> resolvedMarks,
            Instant now
    ) {
        if (symbolBars != null && !symbolBars.isEmpty()) {
            PlannedExit historicalHit = evaluateHistoricalBars(pos, symbolBars, cursorFrom);
            if (historicalHit != null) {
                return historicalHit;
            }
        }

        Optional<BigDecimal> markOpt = resolvedMarks.computeIfAbsent(pos.instrumentId(), markPriceLookup);
        if (markOpt.isEmpty() || markOpt.get().signum() <= 0) {
            return null;
        }
        BigDecimal markPrice = markOpt.get();
        BigDecimal margin = pos.margin() != null ? pos.margin() : BigDecimal.ZERO;
        RiskDecision.Action action = RiskDecision.onMark(
                PositionSide.valueOf(pos.side()),
                pos.q(),
                pos.entryPrice(),
                markPrice,
                margin,
                pos.stopLoss(),
                pos.takeProfit(),
                DEFAULT_MAINTENANCE_TIERS
        );
        if (action == RiskDecision.Action.NONE
                && shouldTakeProfitAtDeadline(pos, markPrice, now)) {
            action = RiskDecision.Action.TAKE_PROFIT;
        }
        return action == RiskDecision.Action.NONE ? null : new PlannedExit(action, markPrice, now);
    }

    /**
     * Kâra geçmiş ve hem SL hem TP tanımlı açık pozisyonlarda:
     * - TP yolunun %55'ine ulaşıldığında stop_loss'u giriş + gidiş-dönüş komisyon maliyetinin üzerine (net kârlı başabaş),
     * - TP yolunun %78'ine ulaşıldığında TP mesafesinin %40'ını kilitleyen trailing stop seviyesine taşır.
     */
    private void maybeTightenProfitLockStopLoss(OpenPositionRow pos, @Nullable BigDecimal markPrice) {
        if (markPrice == null || markPrice.signum() <= 0
                || pos.entryPrice() == null || pos.entryPrice().signum() <= 0
                || pos.stopLoss() == null || pos.stopLoss().signum() <= 0
                || pos.takeProfit() == null || pos.takeProfit().signum() <= 0) {
            return;
        }
        boolean isLong = "LONG".equals(pos.side());
        BigDecimal entry = pos.entryPrice();
        BigDecimal tp = pos.takeProfit();
        BigDecimal currentSl = pos.stopLoss();

        BigDecimal targetDist = isLong ? tp.subtract(entry) : entry.subtract(tp);
        if (targetDist.signum() <= 0) {
            return;
        }
        BigDecimal favorableMove = isLong ? markPrice.subtract(entry) : entry.subtract(markPrice);
        if (favorableMove.signum() <= 0) {
            return;
        }

        BigDecimal progress = favorableMove.divide(targetDist, Decimal.MC);
        if (progress.compareTo(new BigDecimal("0.55")) < 0) {
            return;
        }

        BigDecimal closeFeeRate = SimulationMarketCatalog.resolveTakerFeeRate(pos.ruleProfileId(), "MARKET");
        BigDecimal notional = pos.q().multiply(entry, Decimal.MC);
        BigDecimal actualOpenRate = (pos.openFee() != null && pos.openFee().signum() > 0 && notional.signum() > 0)
                ? pos.openFee().divide(notional, Decimal.MC)
                : closeFeeRate;
        BigDecimal beOffsetRate = actualOpenRate.add(closeFeeRate).add(new BigDecimal("0.0003"))
                .max(new BigDecimal("0.0010"));

        BigDecimal breakEvenSl = isLong
                ? entry.multiply(BigDecimal.ONE.add(beOffsetRate))
                : entry.multiply(BigDecimal.ONE.subtract(beOffsetRate));

        BigDecimal candidateSl = breakEvenSl;
        if (progress.compareTo(new BigDecimal("0.78")) >= 0) {
            BigDecimal lockDist = targetDist.multiply(new BigDecimal("0.40"), Decimal.MC);
            BigDecimal trailSl = isLong ? entry.add(lockDist) : entry.subtract(lockDist);
            boolean trailStrictlyBetter = isLong
                    ? trailSl.compareTo(breakEvenSl) > 0
                    : trailSl.compareTo(breakEvenSl) < 0;
            if (trailStrictlyBetter) {
                candidateSl = trailSl;
            }
        }

        int scale = Math.min(8, Math.max(4, Math.max(entry.scale(), currentSl.scale())));
        BigDecimal roundedSl = candidateSl.setScale(scale, RoundingMode.HALF_UP);
        boolean improvesAndSafe = isLong
                ? (roundedSl.compareTo(currentSl) > 0
                        && roundedSl.compareTo(markPrice) < 0
                        && roundedSl.compareTo(tp) < 0)
                : (roundedSl.compareTo(currentSl) < 0
                        && roundedSl.compareTo(markPrice) > 0
                        && roundedSl.compareTo(tp) > 0);
        if (!improvesAndSafe) {
            return;
        }

        jdbc.update("""
                UPDATE positions
                SET stop_loss = ?, version = version + 1
                WHERE id = ? AND state IN ('OPEN', 'LIQUIDATING')
                  AND (
                        (side = 'LONG' AND stop_loss IS NOT NULL AND stop_loss < ?)
                     OR (side = 'SHORT' AND stop_loss IS NOT NULL AND stop_loss > ?)
                  )
                """, roundedSl, pos.positionId(), roundedSl, roundedSl);
    }

    private static PlannedExit evaluateHistoricalBars(
            OpenPositionRow pos,
            List<HistoricalCandle> bars,
            Instant cursorFrom
    ) {
        PositionSide side = PositionSide.valueOf(pos.side());
        boolean isLong = side == PositionSide.LONG;
        BigDecimal margin = pos.margin() != null ? pos.margin() : BigDecimal.ZERO;
        BigDecimal validStop = pos.stopLoss() != null && pos.stopLoss().signum() > 0 ? pos.stopLoss() : null;
        BigDecimal validTarget = pos.takeProfit() != null && pos.takeProfit().signum() > 0 ? pos.takeProfit() : null;
        Instant openedAt = pos.openedAt() != null ? pos.openedAt() : cursorFrom;

        for (HistoricalCandle bar : bars) {
            if (!bar.closed() || !bar.closeTime().isAfter(cursorFrom)) {
                continue;
            }
            if (bar.openTime().isBefore(openedAt)) {
                // Giriş mumunun pozisyon açılmadan önceki saniyelerindeki fitili taramayız; yalnızca mum kapanışını kontrol ederiz.
                RiskDecision.Action closeAction = RiskDecision.onMark(
                        side, pos.q(), pos.entryPrice(), bar.close(), margin, validStop, validTarget, DEFAULT_MAINTENANCE_TIERS
                );
                if (closeAction != RiskDecision.Action.NONE) {
                    return new PlannedExit(closeAction, bar.close(), bar.closeTime());
                }
                if (shouldTakeProfitAtDeadline(pos, bar.close(), bar.closeTime())) {
                    return new PlannedExit(RiskDecision.Action.TAKE_PROFIT, bar.close(), bar.closeTime());
                }
                continue;
            }

            BigDecimal adverse = isLong ? bar.low() : bar.high();
            if (Finance.liquidates(side, pos.q(), pos.entryPrice(), adverse, margin, DEFAULT_MAINTENANCE_TIERS)) {
                BigDecimal liqPrice = Finance.liquidation(
                        side, pos.q(), pos.entryPrice(), margin, DEFAULT_MAINTENANCE_TIERS
                ).orElse(adverse);
                BigDecimal exitPrice = isLong
                        ? (bar.open().compareTo(liqPrice) < 0 ? bar.open() : liqPrice)
                        : (bar.open().compareTo(liqPrice) > 0 ? bar.open() : liqPrice);
                exitPrice = exitPrice.max(bar.low()).min(bar.high());
                return new PlannedExit(RiskDecision.Action.LIQUIDATE, exitPrice, bar.closeTime());
            }

            BarAmbiguity.Trigger trigger = BarAmbiguity.bracket(side, bar.low(), bar.high(), validStop, validTarget);
            if ("STOP_LOSS".equals(trigger.reason()) && validStop != null) {
                BigDecimal fillPrice = isLong
                        ? (bar.open().compareTo(validStop) <= 0 ? bar.open() : validStop)
                        : (bar.open().compareTo(validStop) >= 0 ? bar.open() : validStop);
                fillPrice = fillPrice.max(bar.low()).min(bar.high());
                return new PlannedExit(RiskDecision.Action.STOP_LOSS, fillPrice, bar.closeTime());
            }
            if ("TAKE_PROFIT".equals(trigger.reason()) && validTarget != null) {
                BigDecimal fillPrice = isLong
                        ? (bar.open().compareTo(validTarget) >= 0 ? bar.open() : validTarget)
                        : (bar.open().compareTo(validTarget) <= 0 ? bar.open() : validTarget);
                fillPrice = fillPrice.max(bar.low()).min(bar.high());
                return new PlannedExit(RiskDecision.Action.TAKE_PROFIT, fillPrice, bar.closeTime());
            }

            if (shouldTakeProfitAtDeadline(pos, bar.close(), bar.closeTime())) {
                return new PlannedExit(RiskDecision.Action.TAKE_PROFIT, bar.close(), bar.closeTime());
            }
        }
        return null;
    }

    private Map<UUID, Instant> loadLastEvaluatedMap(List<OpenPositionRow> candidates) {
        Map<UUID, Instant> map = new HashMap<>();
        if (candidates.isEmpty()) {
            return map;
        }
        List<String> placeholders = new ArrayList<>(candidates.size());
        List<Object> params = new ArrayList<>(candidates.size());
        for (OpenPositionRow c : candidates) {
            placeholders.add("?");
            params.add(c.positionId());
        }
        String sql = "SELECT position_id, last_evaluated_at FROM position_monitor_state WHERE position_id IN ("
                + String.join(",", placeholders) + ")";
        jdbc.query(sql, rs -> {
            UUID pid = rs.getObject("position_id", UUID.class);
            Timestamp ts = rs.getTimestamp("last_evaluated_at");
            if (pid != null && ts != null) {
                map.put(pid, ts.toInstant());
            }
        }, params.toArray());
        return map;
    }

    private void advanceMonitorStateIfObserved(
            UUID positionId,
            List<HistoricalCandle> symbolBars,
            boolean liveMarkObserved,
            Instant now
    ) {
        Instant observedAt = null;
        if (liveMarkObserved) {
            observedAt = now;
        } else if (symbolBars != null && !symbolBars.isEmpty()) {
            for (int i = symbolBars.size() - 1; i >= 0; i--) {
                if (symbolBars.get(i).closed()) {
                    observedAt = symbolBars.get(i).closeTime();
                    break;
                }
            }
        }
        if (observedAt != null) {
            upsertMonitorState(positionId, observedAt);
        }
    }

    private void upsertMonitorState(UUID positionId, Instant observedAt) {
        if (positionId == null || observedAt == null) {
            return;
        }
        jdbc.update("""
                INSERT INTO position_monitor_state(position_id, last_evaluated_at, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT (position_id) DO UPDATE SET
                    last_evaluated_at = EXCLUDED.last_evaluated_at,
                    updated_at = EXCLUDED.updated_at
                """, positionId, Timestamp.from(observedAt), Timestamp.from(observedAt));
    }

    private List<OpenPositionRow> fetchOpenPositions(
            UUID ownerId,
            UUID sessionIdFilter,
            UUID instrumentIdFilter,
            UUID positionIdFilter,
            boolean forUpdate
    ) {
        var sql = new StringBuilder("""
                SELECT
                    p.id,
                    p.session_id,
                    p.instrument_id,
                    p.side,
                    p.q,
                    p.entry_price,
                    p.initial_margin_remaining,
                    p.stop_loss,
                    p.take_profit,
                    p.opened_at,
                    p.deadline_at,
                    p.expiry_policy,
                    p.version,
                    s.rule_profile_id,
                    COALESCE((
                        SELECT (ep.canonical_json->>'openFeeEstimate')::numeric
                        FROM orders ord
                        JOIN commands cmd ON cmd.id = ord.command_id
                        JOIN execution_plans ep
                          ON cmd.type = 'SUBMIT'
                         AND cmd.payload->>'planId' IS NOT NULL
                         AND ep.plan_id = (cmd.payload->>'planId')::uuid
                         AND ep.revision = COALESCE(NULLIF(cmd.payload->>'revision', '')::int, 1)
                        WHERE ord.position_id = p.id
                        ORDER BY ord.created_at ASC
                        LIMIT 1
                    ), 0) AS open_fee,
                    COALESCE((
                        SELECT SUM(fs.amount)
                        FROM funding_settlements fs
                        WHERE fs.position_id = p.id
                    ), 0) AS settled_funding
                FROM positions p
                JOIN simulation_sessions s ON s.id = p.session_id
                WHERE p.state IN ('OPEN', 'LIQUIDATING')
                """);
        List<Object> params = new ArrayList<>();
        if (ownerId != null) {
            sql.append(" AND s.owner_id = ?");
            params.add(ownerId);
        }
        if (sessionIdFilter != null) {
            sql.append(" AND p.session_id = ?");
            params.add(sessionIdFilter);
        }
        if (instrumentIdFilter != null) {
            sql.append(" AND p.instrument_id = ?");
            params.add(instrumentIdFilter);
        }
        if (positionIdFilter != null) {
            sql.append(" AND p.id = ?");
            params.add(positionIdFilter);
        }
        if (forUpdate) {
            sql.append(" FOR UPDATE OF p");
        }

        return jdbc.query(
                sql.toString(),
                (rs, n) -> new OpenPositionRow(
                        rs.getObject("id", UUID.class),
                        rs.getObject("session_id", UUID.class),
                        rs.getObject("instrument_id", UUID.class),
                        rs.getString("side"),
                        rs.getBigDecimal("q"),
                        rs.getBigDecimal("entry_price"),
                        rs.getBigDecimal("initial_margin_remaining"),
                        rs.getBigDecimal("stop_loss"),
                        rs.getBigDecimal("take_profit"),
                        rs.getObject("rule_profile_id", UUID.class),
                        rs.getBigDecimal("open_fee"),
                        rs.getBigDecimal("settled_funding"),
                        rs.getTimestamp("opened_at") != null ? rs.getTimestamp("opened_at").toInstant() : null,
                        rs.getTimestamp("deadline_at") != null ? rs.getTimestamp("deadline_at").toInstant() : null,
                        rs.getString("expiry_policy"),
                        rs.getLong("version")
                ),
                params.toArray()
        );
    }

    /**
     * Vade süresi dolmuş ve komisyonlar sonrası net kârda olan CLOSE_AT_DEADLINE pozisyonlarını
     * otomatik olarak kârla kapatıp kazancı kilitler; zarardaki pozisyonları zorla kapatmaz.
     */
    private static boolean shouldTakeProfitAtDeadline(
            OpenPositionRow pos,
            BigDecimal markPrice,
            Instant now
    ) {
        if (!"CLOSE_AT_DEADLINE".equals(pos.expiryPolicy())
                || pos.deadlineAt() == null
                || now.isBefore(pos.deadlineAt())) {
            return false;
        }
        BigDecimal margin = pos.margin() != null ? pos.margin() : BigDecimal.ZERO;
        BigDecimal feeRate = SimulationMarketCatalog.resolveTakerFeeRate(pos.ruleProfileId(), "MARKET");
        Finance.Closing closing = Finance.close(
                PositionSide.valueOf(pos.side()),
                pos.q(),
                pos.q(),
                pos.entryPrice(),
                markPrice,
                margin,
                feeRate
        );
        BigDecimal grossPnl = Decimal.cash(closing.realized());
        BigDecimal closingFee = Decimal.cash(closing.fee());
        BigDecimal openFee = pos.openFee() != null ? Decimal.cash(pos.openFee()) : BigDecimal.ZERO;
        BigDecimal settledFunding = pos.settledFunding() != null ? Decimal.cash(pos.settledFunding()) : BigDecimal.ZERO;
        BigDecimal netPnl = grossPnl.add(settledFunding).subtract(openFee).subtract(closingFee);
        return netPnl.compareTo(BigDecimal.ZERO) > 0;
    }

    private SettlementOutcome settlePosition(
            OpenPositionRow pos,
            boolean liquidated,
            BigDecimal exitPrice,
            BigDecimal feeRate,
            Instant now
    ) {
        return settlePosition(pos, liquidated, exitPrice, feeRate, now, liquidated ? "LIQUIDATED" : "CLOSED");
    }

    private SettlementOutcome settlePosition(
            OpenPositionRow pos,
            boolean liquidated,
            BigDecimal exitPrice,
            BigDecimal feeRate,
            Instant now,
            String exitReason
    ) {
        String nextState = liquidated ? "LIQUIDATED" : "CLOSED";
        int updated = jdbc.update("""
                UPDATE positions
                SET state = ?, close_requested = true, closed_at = ?, version = version + 1
                WHERE id = ? AND state IN ('OPEN', 'LIQUIDATING')
                """, nextState, Timestamp.from(now), pos.positionId());
        if (updated == 0) {
            return null;
        }

        BigDecimal margin = pos.margin() != null ? pos.margin() : BigDecimal.ZERO;
        Finance.Closing closing = Finance.close(
                PositionSide.valueOf(pos.side()),
                pos.q(),
                pos.q(),
                pos.entryPrice(),
                exitPrice,
                margin,
                feeRate
        );
        BigDecimal grossPnl = Decimal.cash(closing.realized());
        BigDecimal closingFee = Decimal.cash(closing.fee());
        BigDecimal payout = Decimal.cash(closing.returnedCash());
        BigDecimal insurance = Decimal.cash(closing.insurance());

        if (payout.signum() > 0) {
            jdbc.update("""
                    UPDATE wallet_accounts
                    SET balance = balance + ?
                    WHERE session_id = ? AND kind = 'AVAILABLE'
                    """, payout, pos.sessionId());
        }

        jdbc.update("""
                UPDATE simulation_sessions
                SET engine_sequence = engine_sequence + 1
                WHERE id = ?
                """, pos.sessionId());

        BigDecimal openFee = pos.openFee() != null ? Decimal.cash(pos.openFee()) : BigDecimal.ZERO;
        BigDecimal settledFunding = pos.settledFunding() != null ? Decimal.cash(pos.settledFunding()) : BigDecimal.ZERO;
        BigDecimal closeFeeCol = liquidated ? BigDecimal.ZERO : closingFee;
        BigDecimal liqFeeCol = liquidated ? closingFee : BigDecimal.ZERO;

        jdbc.update("""
                INSERT INTO position_trade_outcomes(
                    position_id, close_price, open_fee, close_fee, gross_pnl,
                    funding, liquidation_fee, insurance, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (position_id) DO UPDATE SET
                    close_price = EXCLUDED.close_price,
                    open_fee = GREATEST(position_trade_outcomes.open_fee, EXCLUDED.open_fee),
                    close_fee = position_trade_outcomes.close_fee + ?,
                    gross_pnl = position_trade_outcomes.gross_pnl + ?,
                    funding = EXCLUDED.funding,
                    liquidation_fee = position_trade_outcomes.liquidation_fee + ?,
                    insurance = position_trade_outcomes.insurance + ?,
                    updated_at = EXCLUDED.updated_at
                """,
                pos.positionId(),
                exitPrice,
                openFee,
                closeFeeCol,
                grossPnl,
                settledFunding,
                liqFeeCol,
                insurance,
                Timestamp.from(now),
                closeFeeCol,
                grossPnl,
                liqFeeCol,
                insurance
        );

        jdbc.update("""
                INSERT INTO position_exit_reasons(position_id, exit_reason, closed_q, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (position_id) DO UPDATE SET
                    exit_reason = EXCLUDED.exit_reason,
                    closed_q = EXCLUDED.closed_q,
                    updated_at = EXCLUDED.updated_at
                """,
                pos.positionId(),
                exitReason != null && !exitReason.isBlank() ? exitReason : nextState,
                pos.q(),
                Timestamp.from(now)
        );

        BigDecimal netPnl = grossPnl.add(settledFunding).subtract(openFee).subtract(closingFee);
        return new SettlementOutcome(closingFee, insurance, Decimal.cash(netPnl));
    }

    @Transactional
    public ReportingSnapshot snapshotForOwner(UUID ownerId, UUID sessionIdFilter) {
        ensureTables();
        HistoricalCandleProvider catchUpProvider = historicalCatchUpEnabled ? catalog::fetchHistoricalCandles : null;
        processAutomaticExits(ownerId, sessionIdFilter, catalog::fetchLiveMarkPriceIfAvailable, catchUpProvider, clock.instant());
        var sql = new StringBuilder("""
                SELECT
                    s.id,
                    s.owner_id,
                    s.mode,
                    s.initial_deposit,
                    s.engine_sequence,
                    COALESCE(m.deleted, false) AS is_deleted,
                    COALESCE((
                        SELECT w.balance
                        FROM wallet_accounts w
                        WHERE w.session_id = s.id AND w.kind = 'AVAILABLE'
                        LIMIT 1
                    ), s.initial_deposit) AS available_balance,
                    COALESCE((
                        SELECT SUM(o.reserved_amount)
                        FROM orders o
                        WHERE o.session_id = s.id AND o.status = 'NEW' AND o.reserved_amount > 0
                    ), 0) AS reserved_balance
                FROM simulation_sessions s
                LEFT JOIN session_metadata m ON m.session_id = s.id
                WHERE s.owner_id = ?
                """);
        List<Object> params = new ArrayList<>();
        params.add(ownerId);
        if (sessionIdFilter != null) {
            sql.append(" AND s.id = ?");
            params.add(sessionIdFilter);
        } else {
            sql.append(" ORDER BY s.created_at DESC");
        }

        List<SessionRow> rows = jdbc.query(
                sql.toString(),
                (rs, n) -> new SessionRow(
                        rs.getObject("id", UUID.class),
                        rs.getObject("owner_id", UUID.class),
                        rs.getString("mode"),
                        rs.getBigDecimal("initial_deposit"),
                        rs.getLong("engine_sequence"),
                        rs.getBoolean("is_deleted"),
                        rs.getBigDecimal("available_balance"),
                        rs.getBigDecimal("reserved_balance")
                ),
                params.toArray()
        );

        if (sessionIdFilter != null && (rows.isEmpty() || !"LIVE_PAPER".equals(rows.getFirst().mode()))) {
            throw new BusinessException(BusinessException.Code.NOT_FOUND);
        }

        Instant now = clock.instant();
        List<SessionSnapshot> sessions = new ArrayList<>();
        List<UUID> deletedSessionIds = new ArrayList<>();
        Map<UUID, SessionRow> activeById = new HashMap<>();

        for (SessionRow row : rows) {
            if (!"LIVE_PAPER".equals(row.mode())) {
                continue;
            }
            if (row.deleted()) {
                deletedSessionIds.add(row.sessionId());
                continue;
            }
            activeById.put(row.sessionId(), row);
        }

        if (activeById.isEmpty()) {
            return new ReportingSnapshot(ownerId, List.of(), deletedSessionIds, List.of());
        }

        Map<UUID, BigDecimal> isolatedBySession = new HashMap<>();
        Map<UUID, BigDecimal> unrealizedBySession = new HashMap<>();
        List<TradeSnapshot> trades = new ArrayList<>();

        for (SessionRow session : activeById.values()) {
            isolatedBySession.put(session.sessionId(), BigDecimal.ZERO);
            unrealizedBySession.put(session.sessionId(), BigDecimal.ZERO);
        }

        for (UUID sid : activeById.keySet()) {
            jdbc.query("""
                    SELECT
                        p.id,
                        p.session_id,
                        p.instrument_id,
                        p.side,
                        p.q,
                        p.entry_price,
                        p.initial_margin_remaining,
                        p.state,
                        p.opened_at,
                        p.closed_at,
                        o.position_id IS NOT NULL AS has_outcome,
                        o.open_fee,
                        o.close_fee,
                        o.gross_pnl,
                        o.funding AS outcome_funding,
                        o.liquidation_fee,
                        o.insurance,
                        COALESCE((
                            SELECT (ep.canonical_json->>'openFeeEstimate')::numeric
                            FROM orders ord
                            JOIN commands cmd ON cmd.id = ord.command_id
                            JOIN execution_plans ep
                              ON cmd.type = 'SUBMIT'
                             AND cmd.payload->>'planId' IS NOT NULL
                             AND ep.plan_id = (cmd.payload->>'planId')::uuid
                             AND ep.revision = COALESCE(NULLIF(cmd.payload->>'revision', '')::int, 1)
                            WHERE ord.position_id = p.id
                            ORDER BY ord.created_at ASC
                            LIMIT 1
                        ), 0) AS plan_open_fee,
                        COALESCE((
                            SELECT SUM(fs.amount)
                            FROM funding_settlements fs
                            WHERE fs.position_id = p.id
                        ), 0) AS settled_funding
                    FROM positions p
                    LEFT JOIN position_trade_outcomes o ON o.position_id = p.id
                    WHERE p.session_id = ?
                    ORDER BY p.opened_at DESC, p.id DESC
                    """,
                    rs -> {
                        UUID posId = rs.getObject("id", UUID.class);
                        UUID rowSessionId = rs.getObject("session_id", UUID.class);
                        UUID instrumentId = rs.getObject("instrument_id", UUID.class);
                        String side = rs.getString("side");
                        BigDecimal q = rs.getBigDecimal("q");
                        BigDecimal entry = rs.getBigDecimal("entry_price");
                        BigDecimal margin = rs.getBigDecimal("initial_margin_remaining");
                        String state = rs.getString("state");
                        Instant openedAt = rs.getTimestamp("opened_at").toInstant();
                        Timestamp closedTs = rs.getTimestamp("closed_at");
                        Instant closedAt = closedTs != null ? closedTs.toInstant() : null;
                        boolean hasOutcome = rs.getBoolean("has_outcome");
                        BigDecimal openFee = hasOutcome ? rs.getBigDecimal("open_fee") : rs.getBigDecimal("plan_open_fee");
                        BigDecimal closeFee = hasOutcome ? rs.getBigDecimal("close_fee") : BigDecimal.ZERO;
                        BigDecimal totalFees = (openFee != null ? openFee : BigDecimal.ZERO)
                                .add(closeFee != null ? closeFee : BigDecimal.ZERO);
                        BigDecimal gross = hasOutcome && rs.getBigDecimal("gross_pnl") != null
                                ? rs.getBigDecimal("gross_pnl")
                                : BigDecimal.ZERO;
                        BigDecimal funding = hasOutcome && rs.getBigDecimal("outcome_funding") != null
                                ? rs.getBigDecimal("outcome_funding")
                                : rs.getBigDecimal("settled_funding");
                        BigDecimal liqFee = hasOutcome && rs.getBigDecimal("liquidation_fee") != null
                                ? rs.getBigDecimal("liquidation_fee")
                                : BigDecimal.ZERO;
                        BigDecimal insurance = hasOutcome && rs.getBigDecimal("insurance") != null
                                ? rs.getBigDecimal("insurance")
                                : BigDecimal.ZERO;

                        if ("OPEN".equals(state) || "LIQUIDATING".equals(state)) {
                            BigDecimal mark = catalog.fetchLiveMarkPrice(instrumentId, entry);
                            BigDecimal diff = "LONG".equals(side)
                                    ? mark.subtract(entry)
                                    : entry.subtract(mark);
                            BigDecimal unreal = diff.multiply(q);
                            isolatedBySession.merge(rowSessionId, margin != null ? margin : BigDecimal.ZERO, BigDecimal::add);
                            unrealizedBySession.merge(rowSessionId, unreal, BigDecimal::add);
                            closedAt = null;
                        }

                        trades.add(new TradeSnapshot(
                                posId,
                                rowSessionId,
                                instrumentId,
                                catalog.resolveSymbol(instrumentId),
                                side,
                                state,
                                openedAt,
                                closedAt,
                                Decimal.wire(gross != null ? gross : BigDecimal.ZERO),
                                Decimal.wire(totalFees),
                                Decimal.wire(funding != null ? funding : BigDecimal.ZERO),
                                Decimal.wire(liqFee),
                                Decimal.wire(insurance)
                        ));
                    },
                    sid
            );
        }

        for (SessionRow row : rows) {
            if (!activeById.containsKey(row.sessionId())) {
                continue;
            }
            BigDecimal isolated = isolatedBySession.getOrDefault(row.sessionId(), BigDecimal.ZERO);
            BigDecimal unreal = unrealizedBySession.getOrDefault(row.sessionId(), BigDecimal.ZERO);
            BigDecimal available = row.availableBalance() != null ? row.availableBalance() : row.initialDeposit();
            BigDecimal rawReserved = row.reservedBalance();
            BigDecimal reserved = rawReserved != null && rawReserved.signum() > 0 ? rawReserved : BigDecimal.ZERO;
            BigDecimal equity = available.add(isolated).add(reserved).add(unreal);
            sessions.add(new SessionSnapshot(
                    row.sessionId(),
                    row.ownerId(),
                    "LIVE_PAPER",
                    "USDT",
                    Math.max(1L, row.engineSequence()),
                    Decimal.wire(equity),
                    Decimal.wire(unreal),
                    now
            ));
        }

        return new ReportingSnapshot(ownerId, sessions, deletedSessionIds, trades);
    }
}
