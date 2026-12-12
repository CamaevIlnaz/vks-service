import asyncio
import hashlib
import hmac
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Protocol

from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .audio import AudioDecodeError, AudioTooLong
from .engine import GigaAmEngine
from .paths import AudioNotFound, PathRejected, resolve_recording_audio
from .runtime import configure_threads
from .settings import Settings
from .single_flight import SingleFlight

logger = logging.getLogger(__name__)


class Transcriber(Protocol):
    def transcribe(self, audio_path: Path) -> dict: ...


class TranscribeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=512)


class WordOut(BaseModel):
    text: str
    startTime: int
    endTime: int


class SegmentOut(BaseModel):
    startTime: int
    endTime: int
    text: str
    words: list[WordOut] | None = None


class TranscribeResponse(BaseModel):
    segments: list[SegmentOut]
    durationMs: int
    processingMs: int
    speech: bool


def create_app(
    settings: Settings | None = None,
    engine: Transcriber | None = None,
) -> FastAPI:
    resolved = settings or Settings()
    configure_threads(resolved.gigaam_cpu_threads)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        root = resolved.recordings_root()

        if engine is None and not root.is_dir():
            raise RuntimeError(f"Каталог записей не найден: {root}")

        if not resolved.transcription_worker_token:
            logger.warning(
                "TRANSCRIPTION_WORKER_TOKEN пуст: внутренний API без секрета. "
                "Порт должен быть доступен только локально."
            )

        app.state.settings = resolved
        app.state.gate = SingleFlight()
        app.state.engine = engine or GigaAmEngine(resolved)

        if engine is None:
            app.state.engine.load()

        logger.info(
            "Worker готов, модель %s, устройство %s, каталог %s",
            resolved.gigaam_model,
            resolved.gigaam_device,
            root,
        )
        yield

    app = FastAPI(
        title="Транскрипция записей",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.get("/health")
    async def health(request: Request) -> dict[str, str]:
        if getattr(request.app.state, "engine", None) is None:
            raise HTTPException(status_code=503, detail="Модель ещё не загружена")

        return {
            "status": "ok",
            "model": resolved.gigaam_model,
            "device": resolved.gigaam_device,
        }

    @app.post("/transcribe", response_model=TranscribeResponse)
    async def transcribe(
        body: TranscribeRequest,
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> dict:
        if not _authorized(authorization, resolved.transcription_worker_token):
            raise HTTPException(status_code=401, detail="Нет доступа")

        try:
            audio_path = resolve_recording_audio(
                resolved.recordings_root(),
                body.path,
            )
        except PathRejected as error:
            raise HTTPException(status_code=400, detail="Недопустимый путь") from error
        except AudioNotFound as error:
            raise HTTPException(status_code=404, detail="Аудиофайл не найден") from error

        gate: SingleFlight = request.app.state.gate

        if not await gate.try_acquire():
            raise HTTPException(
                status_code=429,
                detail="Распознавание уже выполняется",
            )

        try:
            return await asyncio.to_thread(request.app.state.engine.transcribe, audio_path)
        except AudioTooLong as error:
            raise HTTPException(status_code=413, detail=str(error)) from error
        except AudioDecodeError as error:
            logger.warning(
                "Не удалось декодировать %s: %s",
                audio_path.name,
                error.detail or error,
            )
            raise HTTPException(
                status_code=422,
                detail="Не удалось декодировать аудио",
            ) from error
        except Exception as error:
            logger.exception("Ошибка распознавания %s", audio_path.name)
            raise HTTPException(
                status_code=500,
                detail="Ошибка распознавания",
            ) from error
        finally:
            await gate.release()

    return app


def _authorized(header: str | None, expected: str) -> bool:
    if not expected:
        return True

    if not header or not header.startswith("Bearer "):
        return False

    provided = header.removeprefix("Bearer ").strip()
    return hmac.compare_digest(
        hashlib.sha256(provided.encode()).digest(),
        hashlib.sha256(expected.encode()).digest(),
    )


app = create_app()
