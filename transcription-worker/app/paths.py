import re
from pathlib import Path

# Тот же шаблон, что у NestJS: {recordingId}/audio/{sessionId}-{trackId}.ogg
_AUDIO_KEY = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"/audio/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"-[A-Za-z0-9_]{1,64}\.ogg",
    re.IGNORECASE,
)


class PathRejected(Exception):
    """Путь не является ключом аудиодорожки внутри каталога записей."""


class AudioNotFound(Exception):
    """Ключ допустим, но файла нет."""


def resolve_recording_audio(root: Path, raw: str) -> Path:
    """Возвращает файл только если ключ относительный и лежит внутри root.

    Абсолютные пути и `..` отклоняются до обращения к диску.
    `resolve` повторяет проверку после разыменования symlink.
    """

    if not isinstance(raw, str) or raw != raw.strip() or not raw or len(raw) > 512:
        raise PathRejected("Недопустимый путь")

    if any(char in raw for char in "\x00\\\n\r"):
        raise PathRejected("Недопустимый путь")

    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise PathRejected("Недопустимый путь")

    parts = raw.split("/")

    if any(part in {"", ".", ".."} for part in parts):
        raise PathRejected("Недопустимый путь")

    if _AUDIO_KEY.fullmatch(raw) is None:
        raise PathRejected("Недопустимый путь")

    root_real = root.resolve()
    candidate = root_real.joinpath(*parts)

    if not _is_inside(root_real, candidate):
        raise PathRejected("Недопустимый путь")

    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as error:
        raise AudioNotFound("Аудиофайл не найден") from error
    except OSError as error:
        raise PathRejected("Недопустимый путь") from error

    if not _is_inside(root_real, resolved):
        raise PathRejected("Недопустимый путь")

    if not resolved.is_file():
        raise PathRejected("Недопустимый путь")

    return resolved


def _is_inside(root: Path, child: Path) -> bool:
    try:
        child.relative_to(root)
    except ValueError:
        return False

    return child != root
