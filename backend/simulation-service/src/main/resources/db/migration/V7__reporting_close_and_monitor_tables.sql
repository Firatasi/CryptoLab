-- Otomatik cikis izleme durumu, pozisyon kapanis nedeni ve kismi kapanis dilimleri

CREATE TABLE IF NOT EXISTS position_monitor_state (
    position_id uuid PRIMARY KEY REFERENCES positions(id),
    last_evaluated_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS position_exit_reasons (
    position_id uuid PRIMARY KEY REFERENCES positions(id),
    exit_reason text NOT NULL DEFAULT 'CLOSED',
    closed_q numeric(38,18),
    updated_at timestamptz NOT NULL DEFAULT now()
);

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
);

CREATE INDEX IF NOT EXISTS idx_position_partial_closes_session_time
    ON position_partial_closes(session_id, closed_at DESC);

CREATE INDEX IF NOT EXISTS idx_position_partial_closes_position
    ON position_partial_closes(position_id);

CREATE TABLE IF NOT EXISTS instrument_symbol_cache (
    instrument_id uuid PRIMARY KEY,
    symbol text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
