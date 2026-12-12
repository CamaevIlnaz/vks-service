import math
from typing import Any

_MAX_MS = 24 * 60 * 60 * 1000


def map_segments(result: object) -> list[dict[str, Any]]:
    """Берёт сегменты e2e. Время модели в секундах переводится в миллисекунды."""

    mapped: list[dict[str, Any]] = []

    for segment in _segment_list(result):
        text = _text(_get(segment, "text"))

        if not text:
            continue

        start = _to_ms(_get(segment, "start"))
        end = _to_ms(_get(segment, "end"))

        if start is None or end is None:
            continue

        if end < start:
            end = start

        words = _map_words(_get(segment, "words"))
        mapped.append(
            {
                "startTime": start,
                "endTime": end,
                "text": text,
                "words": words,
            }
        )

    return mapped


def _segment_list(result: object) -> list[object]:
    head: object = result

    if isinstance(result, dict):
        head = result.get("e2e", result.get("raw"))

    if head is None:
        return []

    segments = _get(head, "segments")

    if segments is None and isinstance(head, list):
        segments = head

    if not isinstance(segments, list):
        return []

    return segments


def _map_words(raw: object) -> list[dict[str, Any]] | None:
    if raw is None:
        return None

    if not isinstance(raw, list):
        return None

    words: list[dict[str, Any]] = []

    for item in raw:
        text = _text(_get(item, "text"))
        start = _to_ms(_get(item, "start"))
        end = _to_ms(_get(item, "end"))

        if not text or start is None or end is None:
            continue

        if end < start:
            end = start

        words.append({"text": text, "startTime": start, "endTime": end})

        if len(words) >= 4000:
            break

    return words


def _get(item: object, name: str) -> object:
    if isinstance(item, dict):
        return item.get(name)

    return getattr(item, name, None)


def _text(value: object) -> str:
    if not isinstance(value, str):
        return ""

    return " ".join(value.replace("\x00", " ").split())


def _to_ms(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None

    number = float(value)

    if not math.isfinite(number):
        return None

    millis = int(round(number * 1000))

    if millis < 0 or millis > _MAX_MS:
        return None

    return millis
