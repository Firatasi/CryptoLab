# CryptoLab

Binance USD-M Futures piyasa verileri üzerinde izole marjinli sanal vadeli işlem simülasyonu, kantitatif AI sinyal/tarama motoru ve deterministik tarihsel tekrar (replay) sunan çok servisli finansal araştırma platformu.

![Java](https://img.shields.io/badge/Java-21-007396?style=flat-square)
![Spring Boot](https://img.shields.io/badge/Spring%20Boot-4.1.1-6DB33F?style=flat-square)
![Spring Cloud](https://img.shields.io/badge/Spring%20Cloud-2025.1.2-6DB3F?style=flat-square)
![React](https://img.shields.io/badge/React-18-61DAFB?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square)
![Python](https://img.shields.io/badge/Python-3.12%20%C2%B7%20FastAPI-3776AB?style=flat-square)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)

> **Simülasyon ve Güvenlik Kapsamı:** CryptoLab yalnızca sanal USDT bakiyeleri ile araştırma/eğitim simülasyonu çalıştırır; gerçek borsalara emir göndermez ve gerçek cüzdan/yatırım işlemi içermez. Kontrat matematiği USDT uzlaşmalı lineer perpetual, izole marjin (`isolated margin`) ve tek yönlü (`one-way`) pozisyonlara göre modellenir.

---

## Öne Çıkan Özellikler

* **Canlı Piyasa & Çizim Terminali (`/`, `/market`):** Tüm **15 Binance Futures** zaman aralığı (`1m`..`1M`), yeşil-kırmızı hacimli mum grafikleri (`lightweight-charts`), çizgi/Fibonacci çizim araçları + serbest renk seçici, koyu/açık tema desteği ve SSE canlı fiyat akışı.
* **Sanal Oturumlar & Emir Motoru (`/sessions`, `/trade/:sessionId`):** 3 komisyon ve 3 risk politikası (`5x`–`50x`), sunucu tarafı SHA-256 imzalı `ExecutionPlan` önizlemesi, `Idempotency-Key` korumalı atomik emir gönderimi, aynı enstrümanda çoklu pozisyon, otomatik SL/TP/likidasyon ve erken/kısmi pozisyon kapatma.
* **Kantitatif AI Analiz & Tarama (`/analysis/:sessionId`, `/scan/:sessionId`):** 5 vade (`1m`, `15m`, `1h`, `1d`, `1w`) ve 3 risk seviyesinde (`LOW`, `MEDIUM`, `HIGH`) `quant-horizon-v4` tahminleri, maliyet/belirsizlik temelli `WAIT` koruması ve tek tıkla Emir Terminali aktarımı.
* **Çift Taraflı Defter, Geçmiş & Replay (`/history/:sessionId`, `/replay`, `/training/*`, `/admin`):** `Decimal` string hassasiyeti, HMAC imleçli kapanış geçmişi (`/sim/closed-trades`, `/account/me/trades`), deterministik replay (`RECORDED_TICKS`, `PAIRED_OHLC`, `TRADE_ONLY`), `TRAINER` model/veri seti yönetimi ve `ADMIN` iletişim paneli.

---

## Mimari ve Sistem Kuralları

```mermaid
flowchart LR
  UI["React UI / Nginx (5173)"] --> GW["API Gateway (8080)"]
  GW -. "Servis Keşfi" .-> EUR["Eureka Discovery (8761)"]
  GW --> ID["Identity (8081)"]
  GW --> MKT["Market Data (8082)"]
  GW --> SIM["Simulation (8083)"]
  GW --> STR["Strategy (8084)"]
  GW --> REP["Reporting (8085)"]
  GW --> ACC["Account (8086)"]
  MKT --> BIN["Binance USD-M API"]
  STR --> AI1["AI Serving (8091)"]
  STR --> AI2["AI Training (8092)"]
  AI1 --> MKT
  ID & MKT & SIM & STR & REP --> PG["PostgreSQL 17 (5 Şema)"]
```

### Servis ve Modül Haritası

| Modül | Port | Şema | Sorumluluk |
| --- | --- | --- | --- |
| [`backend/discovery-server`](backend/discovery-server) | `8761` | — | Netflix Eureka servis kayıt ve keşif sunucusu |
| [`backend/api-gateway`](backend/api-gateway) | `8080` | — | Tek dış HTTP/SSE geçidi, rota doğrulama ve rate limit |
| [`backend/identity-service`](backend/identity-service) | `8081` | `identity_db` | Kayıt, CAPTCHA, RSA-2048 JWT / JWKS, refresh token, admin uçları |
| [`backend/market-data-service`](backend/market-data-service) | `8082` | `market_db` | Binance USD-M katalog, kotasyon, mum verisi ve SSE canlı akışı |
| [`backend/simulation-service`](backend/simulation-service) | `8083` | `simulation_db` | Cüzdan oturumları, `ExecutionPlan`, atomik emir/pozisyon, ledger, SL/TP/likidasyon, replay |
| [`backend/strategy-service`](backend/strategy-service) | `8084` | `strategy_db` | Piyasa tarama, AI analiz orkestrasyonu ve proposal üretimi |
| [`backend/reporting-service`](backend/reporting-service) | `8085` | `reporting_db` | Hesap özeti ve işlem geçmişi projeksiyonları, HMAC imleçli sayfalandırma |
| [`backend/account-service`](backend/account-service) | `8086` | — | Kullanıcı hesap özeti ve işlem geçmişi sorgu uçları (`/api/v1/account/me/*`) |
| [`backend/finance-core`](backend/finance-core) | Lib | — | Saf Java `Decimal` marjin, ücret, funding ve likidasyon matematiği |
| [`ai`](ai) (`app.main:app` / `app.training_main:app`) | `8091` / `8092` | — | Özellik çıkarımı, `quant-horizon-v4` çıkarımı (`8091`) ve eğitim/veri seti API'si (`8092`) |
| [`frontend`](frontend) | `5173` | — | React 18 + TypeScript + Vite arayüzü |
| [`contracts`](contracts) | — | — | JSON Schema (`Draft 2020-12`) sözleşmeleri ve doğrulama betiği |

### Temel Tasarım ve Güvenlik Kuralları

* **Finansal Hassasiyet:** Para, miktar, teminat ve PnL değerleri ağ üzerinde `string` taşınır; tüm hesaplamalar [`backend/finance-core`](backend/finance-core) içinde yapılır.
* **Strict Emir Sözleşmesi:** `POST /api/v1/sim/orders` istemciden yalnız `{ planId, revision, planHash }` kabul eder ([`submit-order.schema.json`](contracts/http/submit-order.schema.json)).
* **Ağ ve Kimlik İzolasyonu:** `/internal/**` uçları Gateway'de dışa kapalıdır; AI iç API'leri `X-Service-Secret` ve `X-Deadline` ile korunur. Frontend'de JWT yalnız JS belleğinde tutulur, refresh cookie `HttpOnly` + `SameSite=Strict` + `Origin`/`X-CSRF: 1` ile doğrulanır.
* **Prod Korumaları:** `prod` profili zayıf secret, HTTP `WEB_ORIGIN` veya `COOKIE_SECURE=false` durumunda açılışı reddeder.

---

## Hızlı Başlangıç — Tek Konteyner Docker Desktop (Önerilen)

Tüm altyapıyı (PostgreSQL 17, Redis, Nginx, 8 Spring Boot ve 2 FastAPI AI servisini) tek komutla [`CryptoLab`](compose.yaml) konteynerinde ayağa kaldırır:

```powershell
docker compose up -d --build
```

* **Web Arayüzü:** `http://localhost:5173` *(hem `127.0.0.1` hem IPv6 `[::1]` dinlenir; açılış tamamlanana kadar `503` otomatik yenileme sayfası gösterilir)*
* **API Gateway Sağlık Kontrolü:** `http://localhost:8080/actuator/health`
* **Varsayılan Yerel Admin (`compose.yaml`):** `admin.com` / `cryptoadmin15`

Durdurmak için:

```powershell
docker compose down
```

---

## Yerel Geliştirme Ortamı (IntelliJ IDEA + VS Code)

**Gereksinimler:** Java 21, Maven 3.9+, PostgreSQL 17 (`5432`), Docker Desktop (`Kafka` + `Redis`), Python 3.12, Node.js 20+, OpenSSL.

### 1. Altyapı Hazırlığı

```powershell
# 1) PostgreSQL'de 5 şemayı oluştur (identity_db, market_db, simulation_db, strategy_db, reporting_db)
psql -h localhost -p 5432 -U postgres -d postgres -f deploy/neon/init_schemas.sql

# 2) Kafka (9092) ve Redis (6379) başlat
docker compose -f infra/compose.yaml --profile streaming up -d

# 3) Yerel JWT imzalama için RSA-2048 anahtar çifti üret
mkdir C:\cryptolab-keys -Force
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out C:\cryptolab-keys\private.pem
openssl pkey -in C:\cryptolab-keys\private.pem -pubout -out C:\cryptolab-keys\public.pem
```

### 2. Backend Servisleri (IntelliJ IDEA)

[`backend/pom.xml`](backend/pom.xml) dosyasını Maven projesi olarak açıp `mvn -B -f backend/pom.xml install -DskipTests` çalıştırdıktan sonra servisleri aşağıdaki sırayla başlatın:

| Sıra | Uygulama Sınıfı | Port | Profil | Temel Ortam Değişkenleri |
| --- | --- | --- | --- | --- |
| **1** | `DiscoveryServerApplication` | `8761` | — | — *(Önce ayakta olmalı)* |
| **2** | `IdentityServiceApplication` | `8081` | `dev` | `DB_URL=...currentSchema=identity_db`, `DB_USERNAME`, `DB_PASSWORD`, `JWT_PRIVATE_KEY_PATH`, `JWT_PUBLIC_KEY_PATH`, `REGISTRATION_HASH_KEY` (32+ bayt) |
| **3** | `MarketDataServiceApplication` | `8082` | — | `DB_URL=...currentSchema=market_db`, `DB_USERNAME`, `DB_PASSWORD` |
| **4** | `SimulationServiceApplication` | `8083` | — | `DB_URL=...currentSchema=simulation_db`, `DB_USERNAME`, `DB_PASSWORD` |
| **5** | `ReportingServiceApplication` | `8085` | — | `DB_URL=...currentSchema=reporting_db`, `DB_USERNAME`, `DB_PASSWORD` |
| **6** | `StrategyServiceApplication` | `8084` | `training-http` *(ops.)* | `DB_URL=...currentSchema=strategy_db`, `DB_USERNAME`, `DB_PASSWORD` *(eğitim API açık ise `TRAINING_BASE_URL=http://127.0.0.1:8092`, `TRAINING_SERVICE_SECRET`)* |
| **7** | `AccountServiceApplication` | `8086` | — | — *(Identity sonrası)* |
| **8** | `ApiGatewayApplication` | `8080` | — | `APP_WEB_ORIGIN=http://localhost:5173` *(En son başlatılır)* |

### 3. AI Servisleri ve Frontend (VS Code Terminalleri)

```powershell
# İlk kurulum (ai/)
cd ai
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-training.lock.txt

# Terminal 1: AI Model Serving (8091)
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8091

# Terminal 2: AI Training API (8092 - strategy'de training-http açıksa)
$env:TRAINING_SERVICE_SECRET = "<32-bayt-gizli-anahtar>"
.\.venv\Scripts\python.exe -m uvicorn app.training_main:app --host 127.0.0.1 --port 8092
```

```powershell
# Terminal 3: Frontend (5173)
cd frontend
npm install
Copy-Item .env.example .env.local
npm run dev
```

---

## Ücretsiz Bulut Dağıtımı (Vercel + Neon + Hugging Face Spaces)

Sistem mimarisi ve same-origin güvenlik kuralları korunarak ücretsiz katmanlarda dağıtım şablonları hazırdır:

| Katman | Platform | Dosyalar & Notlar |
| --- | --- | --- |
| **Frontend + Proxy** | **Vercel (Hobby)** | [`frontend/vercel.json`](frontend/vercel.json) (`/api/:path*` isteklerini HF Space'e same-origin proxy ile aktarır) |
| **Veritabanı** | **Neon (Free)** | [`deploy/neon/init_schemas.sql`](deploy/neon/init_schemas.sql) (5 şema; Flyway için `-pooler` olmayan **Direct** `DATABASE_URL` kullanılmalıdır) |
| **Backend + AI** | **HF Spaces (`CPU basic` 16 GB RAM)** | [`deploy/hf-space/Dockerfile`](deploy/hf-space/Dockerfile), [`deploy/hf-space/start-all.sh`](deploy/hf-space/start-all.sh), [`deploy/hf-space/prepare-hf-bundle.ps1`](deploy/hf-space/prepare-hf-bundle.ps1) (Public Space `:7860`; tüm sırlar Space Secrets'tan okunur) |

Zorunlu prod Space Secrets: `DATABASE_URL`, `WEB_ORIGIN` (`https://...vercel.app`), `ADMIN_BOOTSTRAP_PASSWORD` (14+ karakter), `REGISTRATION_HASH_KEY`, `MODEL_SERVICE_SECRET`, `TRAINING_SERVICE_SECRET`, `REPORTING_CURSOR_SECRET` (her biri 32+ karakter) ve oturum kalıcılığı için `JWT_PRIVATE_KEY_PEM` / `JWT_PUBLIC_KEY_PEM`.

---

## Test ve Doğrulama Komutları

```powershell
# 1. Sözleşme doğrulaması
python -m venv .contracts-venv
.\.contracts-venv\Scripts\python.exe -m pip install -r contracts/requirements.txt
.\.contracts-venv\Scripts\python.exe contracts/check_contracts.py

# 2. Backend (PostgreSQL 17 açıkken)
$env:DB_USERNAME = "postgres"; $env:DB_PASSWORD = "<sifren>"
$env:STRATEGY_TEST_DB_USERNAME = "postgres"; $env:STRATEGY_TEST_DB_PASSWORD = "<sifren>"
mvn -B -f backend/pom.xml clean verify

# 3. Frontend
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run test
npm --prefix frontend run build

# 4. AI
cd ai
.\.venv\Scripts\python.exe -m pytest -p no:cacheprovider -q
```

---

## İlgili Dokümanlar ve Lisans

* Teknik dokümanlar: [`backend/01-BACKEND.md`](backend/01-BACKEND.md), [`frontend/02-FRONTEND.md`](frontend/02-FRONTEND.md), [`contracts/README.md`](contracts/README.md), [`progress/MIMARI-NOTLAR.md`](progress/MIMARI-NOTLAR.md), [`docs/AUTOMATED_PR_REVIEW.md`](docs/AUTOMATED_PR_REVIEW.md)
* Lisans: [MIT Lisansı](LICENSE)
