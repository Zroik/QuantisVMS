FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1
ENV UV_COMPILE_BYTECODE=1
ENV PATH="/app/.venv/bin:$PATH"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgl1 \
    libglib2.0-0 \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 appuser \
    && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser

WORKDIR /app

RUN pip install --no-cache-dir uv==0.12.12

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --python 3.12 --no-install-project

COPY src/ ./src/
RUN mkdir -p /data/models \
    && chown -R 10001:10001 /app /data

USER 10001:10001
CMD ["python", "-m", "src.main"]
