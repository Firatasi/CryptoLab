package com.crypto.simulationservice;

import com.crypto.simulationservice.application.service.CreateSession;
import com.crypto.simulationservice.application.service.SimulationMarketCatalog;
import com.crypto.simulationservice.application.service.SimulationReportingService;
import com.crypto.simulationservice.domain.exception.BusinessException;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest
@ActiveProfiles("test")
class ReportingSnapshotAndCloseTest {

    private static final UUID RULE_PROFILE = UUID.fromString("88888888-8888-4888-8888-888888888888");
    private static final UUID RISK_POLICY = UUID.fromString("99999999-9999-4999-8999-999999999999");
    private static final UUID BTC_ID = UUID.fromString("11111111-1111-4111-8111-111111111111");

    @Autowired
    CreateSession createSession;

    @Autowired
    SimulationReportingService reportingService;

    @Autowired
    SimulationMarketCatalog marketCatalog;

    @Autowired
    JdbcTemplate jdbc;

    @Test
    @Transactional
    void snapshotForOwnerIncludesEmptySessionRejectsForeignOwnerAndRecordsCloseOutcome() {
        UUID owner = UUID.randomUUID();
        UUID stranger = UUID.randomUUID();
        UUID sessionId = createSession.execute(owner, new BigDecimal("10000"), RULE_PROFILE, RISK_POLICY);

        var emptySnap = reportingService.snapshotForOwner(owner, sessionId);
        assertEquals(1, emptySnap.sessions().size());
        assertEquals(sessionId, emptySnap.sessions().getFirst().sessionId());
        assertTrue(emptySnap.trades().isEmpty());

        var ex = assertThrows(BusinessException.class,
                () -> reportingService.snapshotForOwner(stranger, sessionId));
        assertEquals(BusinessException.Code.NOT_FOUND, ex.code());

        UUID posId = UUID.randomUUID();
        Instant openedAt = Instant.now().minusSeconds(60);
        jdbc.update("""
                INSERT INTO positions(
                    id, session_id, instrument_id, side, q, entry_price,
                    original_margin, initial_margin_remaining, state, generation,
                    version, deadline_at, expiry_policy, horizon_seconds, close_requested, opened_at
                )
                VALUES (?, ?, ?, 'LONG', 0.1, 70000, 350, 350, 'OPEN', 1, 1, ?, 'CLOSE_AT_DEADLINE', 3600, false, ?)
                """, posId, sessionId, BTC_ID, Timestamp.from(openedAt.plusSeconds(3600)), Timestamp.from(openedAt));

        int closed = reportingService.closeOpenPositions(sessionId, null, posId, openedAt.plusSeconds(30));
        assertEquals(1, closed);

        var afterClose = reportingService.snapshotForOwner(owner, sessionId);
        assertEquals(1, afterClose.trades().size());
        var trade = afterClose.trades().getFirst();
        assertEquals(posId, trade.positionId());
        assertEquals("CLOSED", trade.status());
        assertEquals("BTCUSDT", trade.symbol());
        assertNotNull(trade.closedAt());
        assertTrue(new BigDecimal(trade.totalFees()).signum() > 0);
    }

    @Test
    @Transactional
    void earlyCloseBeforeOneDayHorizonAndPartialCloseRecordRealizedOutcomesSortedByClosedAt() {
        UUID owner = UUID.randomUUID();
        UUID sessionId = createSession.execute(owner, new BigDecimal("10000"), RULE_PROFILE, RISK_POLICY);

        UUID oneDayPosId = UUID.randomUUID();
        UUID quickPosId = UUID.randomUUID();
        Instant tOpenOld = Instant.now().minusSeconds(7200);
        Instant tOpenNew = tOpenOld.plusSeconds(1800);

        BigDecimal liveBtc = marketCatalog.fetchLiveMarkPrice(BTC_ID, new BigDecimal("70000"));
        BigDecimal longEntry = liveBtc.multiply(new BigDecimal("0.98"));
        BigDecimal shortEntry = liveBtc.multiply(new BigDecimal("1.02"));
        BigDecimal longMargin = longEntry.multiply(new BigDecimal("0.10")).multiply(new BigDecimal("0.10"));
        BigDecimal shortMargin = shortEntry.multiply(new BigDecimal("0.05")).multiply(new BigDecimal("0.10"));

        // 1 günlük vade (86400sn) ile açılmış eski pozisyon + daha sonra açılmış kısa pozisyon
        jdbc.update("""
                INSERT INTO positions(
                    id, session_id, instrument_id, side, q, entry_price,
                    original_margin, initial_margin_remaining, state, generation,
                    version, deadline_at, expiry_policy, horizon_seconds, close_requested, opened_at
                )
                VALUES (?, ?, ?, 'LONG', 0.10, ?, ?, ?, 'OPEN', 1, 1, ?, 'CLOSE_AT_DEADLINE', 86400, false, ?),
                       (?, ?, ?, 'SHORT', 0.05, ?, ?, ?, 'OPEN', 1, 1, ?, 'CLOSE_AT_DEADLINE', 900, false, ?)
                """,
                oneDayPosId, sessionId, BTC_ID, longEntry, longMargin, longMargin, Timestamp.from(tOpenOld.plusSeconds(86400)), Timestamp.from(tOpenOld),
                quickPosId, sessionId, BTC_ID, shortEntry, shortMargin, shortMargin, Timestamp.from(tOpenNew.plusSeconds(900)), Timestamp.from(tOpenNew));

        // Önce kısa pozisyonu kapat
        Instant quickCloseAt = tOpenNew.plusSeconds(300);
        var quickClose = reportingService.closePositionWithDetails(sessionId, quickPosId, 1L, null, quickCloseAt);
        assertFalse(quickClose.partial());
        assertEquals("MANUAL_CLOSE", quickClose.exitReason());

        // Sonra 1 günlük pozisyonda kısmi kapanış (0.04 BTC) yap; 0.06 BTC açık kalmalı
        Instant partialCloseAt = quickCloseAt.plusSeconds(120);
        var partialRes = reportingService.closePositionWithDetails(
                sessionId, oneDayPosId, 1L, new BigDecimal("0.04"), partialCloseAt
        );
        assertTrue(partialRes.partial());
        assertEquals(0, new BigDecimal("0.04").compareTo(partialRes.closedQuantity()));
        assertEquals(0, new BigDecimal("0.06").compareTo(partialRes.remainingQuantity()));

        // Eski sürümle tekrar kapatmaya çalışınca VERSION_CONFLICT fırlamalı (versiyon 2 oldu)
        var staleEx = assertThrows(BusinessException.class,
                () -> reportingService.closePositionWithDetails(sessionId, oneDayPosId, 1L, null, partialCloseAt.plusSeconds(10)));
        assertEquals(BusinessException.Code.VERSION_CONFLICT, staleEx.code());

        // 1 günlük pozisyonun kalan 0.06 BTC'sini vade dolmadan (early close) kapat
        Instant earlyFullCloseAt = partialCloseAt.plusSeconds(60);
        var fullRes = reportingService.closePositionWithDetails(sessionId, oneDayPosId, 2L, null, earlyFullCloseAt);
        assertFalse(fullRes.partial());
        assertEquals(0, new BigDecimal("0.06").compareTo(fullRes.closedQuantity()));

        // closed-trades listesi kapanış zamanına göre en güncelden eskiye sıralanmalı ve erken kapanışı işaretlemeli
        var closedList = reportingService.listClosedTrades(owner, sessionId, 20);
        assertEquals(3, closedList.size());
        assertEquals(oneDayPosId, closedList.get(0).positionId());
        assertEquals("CLOSED", closedList.get(0).status());
        assertTrue(closedList.get(0).earlyClosed());
        assertEquals(86400, closedList.get(0).horizonSeconds());
        assertEquals("PARTIAL_CLOSED", closedList.get(1).status());
        assertTrue(closedList.get(1).earlyClosed());
        assertEquals(quickPosId, closedList.get(2).positionId());
    }
}
