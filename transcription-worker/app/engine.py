import logging
import tempfile
import time
from pathlib import Path

from .audio import (
    AudioDecodeError,
    AudioTooLong,
    convert_ogg_to_wav,
    wav_stats,
)
from .runtime import configure_threads
from .segments import map_segments
from .settings import Settings

logger = logging.getLogger(__name__)


class GigaAmEngine:
    """Модель загружается один раз. Распознавание идёт в inference_mode."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._model = None

    def load(self) -> None:
        import torch

        configure_threads(self._settings.gigaam_cpu_threads)
        torch.set_num_threads(self._settings.gigaam_cpu_threads)

        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:
            logger.info("Число interop-потоков PyTorch уже задано")

        import gigaam

        started = time.perf_counter()
        self._model = gigaam.load_model(
            self._settings.gigaam_model,
            device=self._settings.gigaam_device,
            download_root=self._settings.download_root(),
            fp16_encoder=self._settings.gigaam_device.startswith("cuda"),
            use_flash=False,
        )
        logger.info(
            "Модель %s загружена на %s за %.1f с, потоков CPU: %s",
            self._settings.gigaam_model,
            self._settings.gigaam_device,
            time.perf_counter() - started,
            self._settings.gigaam_cpu_threads,
        )

    def transcribe(self, audio_path: Path) -> dict:
        if self._model is None:
            raise RuntimeError("Модель не загружена")

        started = time.perf_counter()
        temp = Path(tempfile.mkstemp(prefix="gigaam-", suffix=".wav")[1])

        try:
            convert_ogg_to_wav(
                self._settings.ffmpeg_bin,
                audio_path,
                temp,
                self._settings.ffmpeg_timeout_seconds,
            )
            frames, duration = wav_stats(temp)
            duration_ms = int(round(duration * 1000))

            if frames == 0:
                logger.info("Пустой файл %s", audio_path.name)
                return _payload([], duration_ms, _elapsed_ms(started))

            if duration > self._settings.gigaam_max_duration_seconds:
                raise AudioTooLong("Аудиодорожка длиннее допустимого предела")

            import torch

            with torch.inference_mode():
                result = self._model.transcribe_longform(
                    str(temp),
                    word_timestamps=True,
                    fr_batch_size=self._settings.gigaam_fr_batch_size,
                    fr_num_workers=0,
                )

            segments = map_segments(result)
            elapsed = _elapsed_ms(started)
            logger.info(
                "Файл %s: сегментов %s, длительность %s мс, обработка %s мс",
                audio_path.name,
                len(segments),
                duration_ms,
                elapsed,
            )
            return _payload(segments, duration_ms, elapsed)
        finally:
            temp.unlink(missing_ok=True)


def _payload(segments: list, duration_ms: int, processing_ms: int) -> dict:
    return {
        "segments": segments,
        "durationMs": duration_ms,
        "processingMs": processing_ms,
        "speech": bool(segments),
    }


def _elapsed_ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)
