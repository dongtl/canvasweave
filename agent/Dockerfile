FROM python:3.11-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
WORKDIR /app
LABEL org.opencontainers.image.title="CanvasWeave Agent" org.opencontainers.image.licenses="LicenseRef-CanvasWeave-Noncommercial-1.0"
COPY LICENSE COMMERCIAL_LICENSE.md ./
COPY requirements.lock ./requirements.lock
RUN pip install --no-cache-dir -r requirements.lock
COPY agent ./agent
RUN useradd --create-home --uid 10001 agent && mkdir /app/data && chown agent:agent /app/data
USER agent
ENV AGENT_FONT_PATH=/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
ENV LOG_DIR=/app/data/logs
EXPOSE 8001
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8001/ready',timeout=4)"
CMD ["uvicorn", "agent.main:app", "--host", "0.0.0.0", "--port", "8001", "--workers", "1"]
