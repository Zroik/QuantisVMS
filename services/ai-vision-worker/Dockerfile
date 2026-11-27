FROM python:3.12-slim

ARG TRT_KEEP_ARCH=sm89

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1
ENV UV_COMPILE_BYTECODE=0
ENV UV_PYTHON_PREFERENCE=only-system
ENV UV_CACHE_DIR=/tmp/uv-cache
ENV PATH="/app/.venv/bin:$PATH"

RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 appuser \
    && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin appuser \
    && mkdir -p /app /data/models \
    && chown -R 10001:10001 /app /data

WORKDIR /app

RUN pip install --no-cache-dir uv==0.12.12

COPY --chown=10001:10001 pyproject.toml uv.lock ./

USER 10001:10001

# triton (701 MB) only serves torch.compile, which nothing here uses; torch does not link it.
# Strip Windows cross-compile resources and non-target GPU arch builders from tensorrt_libs (~5.3 GB saved).
RUN uv sync --frozen --no-dev --no-cache --python 3.12 --no-install-project \
    && rm -rf /app/.venv/lib/python3.12/site-packages/triton \
    && rm -f /app/.venv/lib/python3.12/site-packages/tensorrt_libs/libnvinfer_builder_resource_win_*.so* \
    && find /app/.venv/lib/python3.12/site-packages/tensorrt_libs -maxdepth 1 -name 'libnvinfer_builder_resource_*.so*' ! -name "libnvinfer_builder_resource_${TRT_KEEP_ARCH}.so*" -delete

ENV LD_LIBRARY_PATH="/app/.venv/lib/python3.12/site-packages/tensorrt_libs:/app/.venv/lib/python3.12/site-packages/nvidia/cuda_runtime/lib:/app/.venv/lib/python3.12/site-packages/nvidia/cublas/lib:/app/.venv/lib/python3.12/site-packages/nvidia/cudnn/lib"

COPY --chown=10001:10001 src/ ./src/

CMD ["python", "-m", "src.main"]
