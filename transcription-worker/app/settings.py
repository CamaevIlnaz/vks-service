import re
from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_MODEL_NAME = re.compile(r"[A-Za-z0-9_]+")


class Settings(BaseSettings):
    """Настройки worker. Локальный Docker и VDS отличаются только окружением."""

    model_config = SettingsConfigDict(extra="ignore")

    gigaam_model: str = "v4_rnnt"
    gigaam_device: str = "cpu"
    gigaam_cpu_threads: int = Field(default=2, ge=1, le=64)
    gigaam_fr_batch_size: int = Field(default=1, ge=1, le=32)
    gigaam_download_root: str = ""
    gigaam_max_duration_seconds: int = Field(default=6 * 60 * 60, ge=60)
    recordings_dir: str = "storage/recordings"
    transcription_worker_token: str = ""
    transcription_host: str = "0.0.0.0"
    transcription_port: int = Field(default=8090, ge=1, le=65535)
    ffmpeg_timeout_seconds: int = Field(default=60 * 60, ge=30)
    ffmpeg_bin: str = "ffmpeg"

    @field_validator("gigaam_model")
    @classmethod
    def model_name(cls, value: str) -> str:
        name = value.strip()

        if not _MODEL_NAME.fullmatch(name):
            raise ValueError("GIGAAM_MODEL должен быть именем модели, без пути")

        return name

    @field_validator("gigaam_device")
    @classmethod
    def device_name(cls, value: str) -> str:
        name = value.strip().lower()

        if name != "cpu" and name != "cuda" and not name.startswith("cuda:"):
            raise ValueError("GIGAAM_DEVICE должен быть cpu или cuda")

        return name

    @field_validator("ffmpeg_bin")
    @classmethod
    def ffmpeg_name(cls, value: str) -> str:
        name = value.strip()

        if not name or any(char in name for char in "\x00/\\"):
            raise ValueError("FFMPEG_BIN должен быть именем программы")

        return name

    def recordings_root(self) -> Path:
        return Path(self.recordings_dir).expanduser().resolve()

    def download_root(self) -> str:
        raw = self.gigaam_download_root.strip()

        if raw:
            return str(Path(raw).expanduser().resolve())

        return str(Path.home() / ".cache" / "gigaam")
