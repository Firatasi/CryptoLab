package com.crypto.marketdataservice.infrastructure.client;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyEmitter;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;

class BinanceFuturesStreamHubTest {

    private final ObjectMapper objectMapper = new ObjectMapper();

    @Test
    void aggTradeAndBookTickerProduceFreshQuoteAndCoalescedSseSequence() throws IOException {
        BinanceFuturesStreamHub hub = BinanceFuturesStreamHub.disabled(objectMapper);
        try {
            hub.seedQuote("BTCUSDT", Map.of(
                    "instrumentId", "BTCUSDT",
                    "symbol", "BTCUSDT",
                    "lastPrice", "90000.00",
                    "markPrice", "90001.00",
                    "bid", "89999.50",
                    "ask", "90000.50",
                    "quality", "FRESH"
            ));

            RecordingSseEmitter emitter = new RecordingSseEmitter();
            AtomicBoolean released = new AtomicBoolean(false);
            hub.subscribe("BTCUSDT", emitter, () -> hub.latestLiveQuote("BTCUSDT", 5_000L), () -> released.set(true));

            hub.handleSymbolStreamFrame("BTCUSDT", """
                    {"stream":"btcusdt@bookTicker","data":{"s":"BTCUSDT","b":"90123.10","a":"90123.30","E":1794615000000}}
                    """);
            hub.handleSymbolStreamFrame("BTCUSDT", """
                    {"stream":"btcusdt@aggTrade","data":{"s":"BTCUSDT","p":"90123.25","E":1794615000100}}
                    """);
            hub.flushSubscriptions();

            Map<String, Object> freshQuote = hub.latestLiveQuote("BTCUSDT", 5_000L);
            assertThat(freshQuote).isNotNull();
            assertThat(freshQuote.get("lastPrice")).isEqualTo("90123.25");
            assertThat(freshQuote.get("bid")).isEqualTo("90123.10");
            assertThat(freshQuote.get("ask")).isEqualTo("90123.30");
            assertThat(freshQuote.get("quality")).isEqualTo("FRESH");

            assertThat(emitter.sentPayloads).hasSizeGreaterThanOrEqualTo(2);
            String firstFrame = String.join("", emitter.sentPayloads.get(0));
            String secondFrame = String.join("", emitter.sentPayloads.get(1));
            assertThat(firstFrame).contains("event:price.tick").contains(":1\n");
            assertThat(secondFrame).contains("event:price.tick").contains(":2\n").contains("90123.25");

            hub.shutdown();
            assertThat(released.get()).isTrue();
        } finally {
            hub.shutdown();
        }
    }

    @Test
    void marketStreamOverlayUpdatesWatchlistTickersWithoutDroppingBaseMetadata() {
        BinanceFuturesStreamHub hub = BinanceFuturesStreamHub.disabled(objectMapper);
        try {
            hub.handleMarketStreamFrame("""
                    {"stream":"!ticker@arr","data":[{"s":"ETHUSDT","c":"3150.40","p":"50.40","P":"1.62","h":"3200.00","l":"3090.00","v":"125000","q":"390000000","n":950000}]}
                    """);

            List<Map<String, Object>> base = List.of(
                    Map.of("symbol", "ETHUSDT", "lastPrice", "3100.00", "priceChangePercent", "0.10"),
                    Map.of("symbol", "SOLUSDT", "lastPrice", "210.00", "priceChangePercent", "1.00")
            );

            List<Map<String, Object>> overlaid = hub.overlayTickers(base);
            assertThat(overlaid).hasSize(2);
            assertThat(overlaid.get(0).get("lastPrice")).isEqualTo("3150.40");
            assertThat(overlaid.get(0).get("priceChangePercent")).isEqualTo("1.62");
            assertThat(overlaid.get(0).get("quoteVolume")).isEqualTo("390000000");
            assertThat(overlaid.get(1).get("lastPrice")).isEqualTo("210.00");
        } finally {
            hub.shutdown();
        }
    }

    @Test
    void bookTickerDoesNotOverwriteMarkPriceOrRest24hMetadata() {
        BinanceFuturesStreamHub hub = BinanceFuturesStreamHub.disabled(objectMapper);
        try {
            hub.seedQuote("BTCUSDT", Map.ofEntries(
                    Map.entry("instrumentId", "BTCUSDT"),
                    Map.entry("symbol", "BTCUSDT"),
                    Map.entry("lastPrice", "47069.00"),
                    Map.entry("markPrice", "47075.50"),
                    Map.entry("indexPrice", "47099.25"),
                    Map.entry("bid", "47068.90"),
                    Map.entry("ask", "47069.00"),
                    Map.entry("fundingRate", "0.00002503"),
                    Map.entry("priceChange", "-842.80"),
                    Map.entry("priceChangePercent", "-1.759"),
                    Map.entry("high24h", "48166.20"),
                    Map.entry("low24h", "46560.50"),
                    Map.entry("volume24h", "181231.623"),
                    Map.entry("quoteVolume24h", "8574072718.61"),
                    Map.entry("quality", "FRESH")
            ));

            assertThat(hub.hasQuoteMetadata("BTCUSDT")).isTrue();

            hub.handleSymbolStreamFrame("BTCUSDT", """
                    {"stream":"btcusdt@bookTicker","data":{"s":"BTCUSDT","b":"47063.50","a":"47063.60","E":1797262675000}}
                    """);

            Map<String, Object> q = hub.latestLiveQuote("BTCUSDT", 5_000L);
            assertThat(q).isNotNull();
            assertThat(q.get("bid")).isEqualTo("47063.50");
            assertThat(q.get("ask")).isEqualTo("47063.60");
            assertThat(q.get("lastPrice")).isEqualTo("47069.00");
            assertThat(q.get("markPrice")).isEqualTo("47075.50");
            assertThat(q.get("indexPrice")).isEqualTo("47099.25");
            assertThat(q.get("priceChangePercent")).isEqualTo("-1.759");
            assertThat(q.get("quoteVolume24h")).isEqualTo("8574072718.61");

            List<Map<String, Object>> base = List.of(
                    Map.of(
                            "symbol", "BTCUSDT",
                            "lastPrice", "47068.00",
                            "priceChangePercent", "-1.759",
                            "quoteVolume", "8574072718.61"
                    )
            );
            hub.handleSymbolStreamFrame("BTCUSDT", """
                    {"stream":"btcusdt@trade","data":{"e":"trade","s":"BTCUSDT","p":"47106.50","E":1797264738493}}
                    """);
            hub.refreshFromRest("BTCUSDT", Map.ofEntries(
                    Map.entry("lastPrice", "47090.00"),
                    Map.entry("markPrice", "47112.20"),
                    Map.entry("indexPrice", "47135.00"),
                    Map.entry("fundingRate", "0.00003100"),
                    Map.entry("priceChange", "-700.00"),
                    Map.entry("priceChangePercent", "-1.45"),
                    Map.entry("high24h", "48200.00"),
                    Map.entry("low24h", "46500.00"),
                    Map.entry("volume24h", "190000.0"),
                    Map.entry("quoteVolume24h", "8900000000.00")
            ));

            Map<String, Object> refreshed = hub.latestLiveQuote("BTCUSDT", 5_000L);
            assertThat(refreshed).isNotNull();
            assertThat(refreshed.get("lastPrice")).isEqualTo("47106.50");
            assertThat(refreshed.get("markPrice")).isEqualTo("47112.20");
            assertThat(refreshed.get("priceChangePercent")).isEqualTo("-1.45");

            List<Map<String, Object>> overlaid = hub.overlayTickers(base);
            assertThat(overlaid.get(0).get("lastPrice")).isEqualTo("47106.50");
            assertThat(overlaid.get(0).get("markPrice")).isEqualTo("47112.20");
            assertThat(overlaid.get(0).get("priceChangePercent")).isEqualTo("-1.759");
            assertThat(overlaid.get(0).get("quoteVolume")).isEqualTo("8574072718.61");
        } finally {
            hub.shutdown();
        }
    }

    private static final class RecordingSseEmitter extends SseEmitter {
        final List<List<String>> sentPayloads = new ArrayList<>();

        RecordingSseEmitter() {
            super(120_000L);
        }

        @Override
        public synchronized void send(SseEventBuilder builder) {
            Set<ResponseBodyEmitter.DataWithMediaType> parts = builder.build();
            List<String> chunks = new ArrayList<>(parts.size());
            for (ResponseBodyEmitter.DataWithMediaType part : parts) {
                chunks.add(String.valueOf(part.getData()));
            }
            sentPayloads.add(chunks);
        }
    }
}
