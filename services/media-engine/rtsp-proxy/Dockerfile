FROM python:3.12-alpine

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt \
    && addgroup -g 10001 appuser \
    && adduser -D -u 10001 -G appuser appuser

COPY proxy.py /app/proxy.py
RUN chown -R 10001:10001 /app

USER 10001:10001
EXPOSE 8555

HEALTHCHECK --interval=10s --timeout=3s --retries=5 --start-period=5s \
  CMD python -c "import socket; s=socket.create_connection(('127.0.0.1', 8555), 2); s.close()" || exit 1

CMD ["python", "-u", "/app/proxy.py"]
