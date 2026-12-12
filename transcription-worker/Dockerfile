FROM python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/transcription

COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt \
    && pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir --no-deps \
        https://github.com/salute-developers/GigaAM/archive/323ca6982c2238f9a7dd728e769dce09e1bcb908.tar.gz \
    && pip install --no-cache-dir \
        "hydra-core==1.3.*" \
        "numpy==2.*" \
        "omegaconf==2.3.*" \
        "onnx==1.19.*" \
        "onnxruntime==1.23.*" \
        soundfile \
        sentencepiece \
        tqdm

COPY app ./app

RUN groupadd --system --gid 10001 transcription \
    && useradd --system --uid 10001 --gid transcription --home-dir /var/cache/gigaam --create-home transcription \
    && mkdir -p /var/cache/gigaam/models \
    && chown -R transcription:transcription /var/cache/gigaam

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/var/cache/gigaam \
    GIGAAM_DOWNLOAD_ROOT=/var/cache/gigaam/models \
    RECORDINGS_DIR=/recordings \
    GIGAAM_MODEL=v4_rnnt \
    GIGAAM_DEVICE=cpu \
    GIGAAM_CPU_THREADS=2 \
    GIGAAM_FR_BATCH_SIZE=1

USER transcription

EXPOSE 8090

CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1"]
