# Unified Single-Container Dockerfile for CryptoLab (Docker Desktop One-Click Runtime)
# Includes: Frontend (Nginx :5173), API Gateway (:8080), 7 Backend Spring Boot services,
# AI Model Serving (:8091), AI Training API (:8092), PostgreSQL 17, and Redis.

FROM maven:3.9-eclipse-temurin-21 AS java-builder
WORKDIR /build
ENV MAVEN_OPTS="-Djava.net.preferIPv4Stack=true"

COPY backend ./backend
RUN --mount=type=cache,id=cryptolab-m2,target=/root/.m2 \
    mvn -B -T 2 -Djava.net.preferIPv4Stack=true -Dmaven.artifact.threads=3 -Dmaven.wagon.http.retryHandler.count=5 -f backend/pom.xml package -DskipTests && \
    mkdir -p /build/jars && \
    cp backend/discovery-server/target/discovery-server-0.0.1-SNAPSHOT.jar /build/jars/discovery-server.jar && \
    cp backend/identity-service/target/identity-service-0.0.1-SNAPSHOT.jar /build/jars/identity-service.jar && \
    cp backend/market-data-service/target/market-data-service-0.0.1-SNAPSHOT.jar /build/jars/market-data-service.jar && \
    cp backend/simulation-service/target/simulation-service-0.0.1-SNAPSHOT.jar /build/jars/simulation-service.jar && \
    cp backend/strategy-service/target/strategy-service-0.0.1-SNAPSHOT.jar /build/jars/strategy-service.jar && \
    cp backend/reporting-service/target/reporting-service-0.0.1-SNAPSHOT.jar /build/jars/reporting-service.jar && \
    cp backend/account-service/target/account-service-0.0.1-SNAPSHOT.jar /build/jars/account-service.jar && \
    cp backend/api-gateway/target/api-gateway-0.0.1-SNAPSHOT.jar /build/jars/api-gateway.jar

FROM node:20-alpine AS frontend-builder
WORKDIR /frontend

COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,id=cryptolab-npm,target=/root/.npm \
    npm ci

COPY frontend ./
RUN npm run build

FROM eclipse-temurin:21-jre AS jre-base

FROM python:3.12-slim AS runtime

COPY --from=jre-base /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH="${JAVA_HOME}/bin:${PATH}"

RUN apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=5 update && \
    apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=5 install -y --no-install-recommends \
      postgresql \
      postgresql-client \
      redis-server \
      nginx \
      procps \
      curl \
      openssl \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    rm -f /etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf

RUN useradd -m -u 10001 -s /bin/bash cryptolab

WORKDIR /app

COPY ai/requirements-training.lock.txt /app/ai/requirements-training.lock.txt
RUN --mount=type=cache,id=cryptolab-pip,target=/root/.cache/pip \
    python -m venv /app/.venv && \
    /app/.venv/bin/pip install --retries 10 --timeout 60 -r /app/ai/requirements-training.lock.txt

COPY --from=java-builder /build/jars /app/jars
COPY --from=frontend-builder /frontend/dist /app/frontend/dist
COPY ai/app /app/ai/app
COPY ai/artifacts /app/ai/artifacts
COPY ai/configs /app/ai/configs
COPY deploy/neon/init_schemas.sql /app/deploy/neon/init_schemas.sql
COPY deploy/docker/nginx.conf /etc/nginx/conf.d/cryptolab.conf
COPY deploy/docker/docker-entrypoint.sh /app/docker-entrypoint.sh

RUN mkdir -p /app/logs /data/cryptolab && \
    sed -i 's/\r$//' /app/docker-entrypoint.sh && \
    chmod +x /app/docker-entrypoint.sh && \
    chown -R cryptolab:cryptolab /app/ai /app/logs

EXPOSE 5173 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=150s --retries=5 \
  CMD curl -fsS http://127.0.0.1:5173/ >/dev/null && curl -fsS http://127.0.0.1:8080/actuator/health >/dev/null

CMD ["/app/docker-entrypoint.sh"]
