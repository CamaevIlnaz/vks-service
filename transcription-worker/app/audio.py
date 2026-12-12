import os
import subprocess
import wave
from pathlib import Path


class AudioDecodeError(Exception):
    def __init__(self, message: str, detail: str = "") -> None:
        super().__init__(message)
        self.detail = detail


class AudioTooLong(Exception):
    pass


def convert_ogg_to_wav(
    ffmpeg: str,
    source: Path,
    destination: Path,
    timeout_seconds: int,
) -> None:
    """OGG/Opus → WAV 16 kHz mono. Аргументы передаются списком, без shell."""

    command = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        os.fspath(source),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        os.fspath(destination),
    ]

    try:
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired as error:
        raise AudioDecodeError("Превышено время конвертации аудио") from error
    except FileNotFoundError as error:
        raise AudioDecodeError("ffmpeg не найден") from error

    detail = completed.stderr.decode("utf-8", errors="replace")[-400:].strip()

    if completed.returncode != 0 or not destination.is_file():
        raise AudioDecodeError("Не удалось декодировать аудио", detail)


def wav_stats(path: Path) -> tuple[int, float]:
    """Число кадров и длительность. Файл должен уже быть 16 kHz mono."""

    try:
        with wave.open(os.fspath(path), "rb") as handle:
            channels = handle.getnchannels()
            rate = handle.getframerate()
            frames = handle.getnframes()
    except (wave.Error, EOFError, OSError) as error:
        raise AudioDecodeError("Не удалось прочитать WAV") from error

    if channels != 1 or rate != 16000 or frames < 0:
        raise AudioDecodeError("Не удалось привести аудио к 16 кГц mono")

    return frames, frames / rate
