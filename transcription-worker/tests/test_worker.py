import asyncio
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.audio import convert_ogg_to_wav, wav_stats
from app.main import create_app
from app.paths import AudioNotFound, PathRejected, resolve_recording_audio
from app.segments import map_segments
from app.settings import Settings
from app.single_flight import SingleFlight

RECORDING = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"
KEY = f"{RECORDING}/audio/{SESSION}-TR_anna.ogg"


def _settings(root: Path, token: str = "secret") -> Settings:
    return Settings(
        recordings_dir=str(root),
        transcription_worker_token=token,
        gigaam_cpu_threads=1,
    )


def _write_audio(root: Path, key: str = KEY) -> Path:
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"OggSnot-a-real-opus")
    return path


class FakeEngine:
    def __init__(self) -> None:
        self.paths: list[Path] = []

    def transcribe(self, audio_path: Path) -> dict:
        self.paths.append(audio_path)
        return {
            "segments": [
                {
                    "startTime": 1200,
                    "endTime": 4500,
                    "text": "Давайте обсудим архитектуру",
                    "words": [
                        {"text": "Давайте", "startTime": 1200, "endTime": 1800},
                    ],
                }
            ],
            "durationMs": 4500,
            "processingMs": 20,
            "speech": True,
        }


def test_relative_key_is_accepted(tmp_path: Path) -> None:
    _write_audio(tmp_path)
    resolved = resolve_recording_audio(tmp_path, KEY)

    assert resolved == (tmp_path / KEY).resolve()
    assert resolved.is_file()


@pytest.mark.parametrize(
    "raw",
    [
        f"../{KEY}",
        f"{RECORDING}/audio/../../{SESSION}-TR_anna.ogg",
        "/etc/passwd",
        f"{RECORDING}.mp4",
        f"{RECORDING}/audio/{SESSION}-TR_anna.wav",
        f"{RECORDING}/audio/{SESSION}-../TR_anna.ogg",
        "\\\\server\\share\\file.ogg",
        KEY + "\x00.ogg",
        f"{RECORDING}/audio/{SESSION}-bad track.ogg",
    ],
)
def test_rejected_paths(tmp_path: Path, raw: str) -> None:
    _write_audio(tmp_path)
    outside = tmp_path.parent / "secret.ogg"
    outside.write_bytes(b"secret")

    with pytest.raises(PathRejected):
        resolve_recording_audio(tmp_path, raw)


def test_missing_file(tmp_path: Path) -> None:
    with pytest.raises(AudioNotFound):
        resolve_recording_audio(tmp_path, KEY)


def test_symlink_outside_is_rejected(tmp_path: Path) -> None:
    outside = tmp_path.parent / "outside.ogg"
    outside.write_bytes(b"OggSoutside")
    link = tmp_path / KEY
    link.parent.mkdir(parents=True, exist_ok=True)

    try:
        link.symlink_to(outside)
    except OSError:
        pytest.skip("symlink недоступен")

    with pytest.raises(PathRejected):
        resolve_recording_audio(tmp_path, KEY)


def test_map_segments_from_model_objects() -> None:
    result = {
        "e2e": SimpleNamespace(
            segments=[
                SimpleNamespace(
                    text="  Давайте   обсудим ",
                    start=1.2,
                    end=4.5,
                    words=[
                        SimpleNamespace(text="Давайте", start=1.2, end=1.8),
                        SimpleNamespace(text="обсудим", start=1.9, end=2.4),
                    ],
                ),
                SimpleNamespace(text="   ", start=5, end=6, words=None),
            ]
        )
    }

    assert map_segments(result) == [
        {
            "startTime": 1200,
            "endTime": 4500,
            "text": "Давайте обсудим",
            "words": [
                {"text": "Давайте", "startTime": 1200, "endTime": 1800},
                {"text": "обсудим", "startTime": 1900, "endTime": 2400},
            ],
        }
    ]


def test_map_segments_without_speech() -> None:
    assert map_segments({"e2e": SimpleNamespace(segments=[])}) == []
    assert map_segments({"e2e": SimpleNamespace(segments=None)}) == []


def test_map_segments_without_words() -> None:
    result = {
        "e2e": SimpleNamespace(
            segments=[SimpleNamespace(text="тишина нет", start=0, end=1, words=None)]
        )
    }

    assert map_segments(result)[0]["words"] is None


def test_api_transcribes_relative_key(tmp_path: Path) -> None:
    _write_audio(tmp_path)
    engine = FakeEngine()
    app = create_app(_settings(tmp_path), engine)

    with TestClient(app) as client:
        denied = client.post("/transcribe", json={"path": KEY})
        assert denied.status_code == 401

        response = client.post(
            "/transcribe",
            json={"path": KEY},
            headers={"Authorization": "Bearer secret"},
        )

    assert response.status_code == 200
    body = response.json()
    assert body["speech"] is True
    assert body["segments"][0]["text"] == "Давайте обсудим архитектуру"
    assert engine.paths == [(tmp_path / KEY).resolve()]


def test_api_rejects_escape_and_missing_file(tmp_path: Path) -> None:
    app = create_app(_settings(tmp_path), FakeEngine())

    with TestClient(app) as client:
        escape = client.post(
            "/transcribe",
            json={"path": "../secret.ogg"},
            headers={"Authorization": "Bearer secret"},
        )
        missing = client.post(
            "/transcribe",
            json={"path": KEY},
            headers={"Authorization": "Bearer secret"},
        )

    assert escape.status_code == 400
    assert missing.status_code == 404


def test_api_second_request_after_release(tmp_path: Path) -> None:
    _write_audio(tmp_path)
    app = create_app(_settings(tmp_path), FakeEngine())

    with TestClient(app) as client:
        first = client.post(
            "/transcribe",
            json={"path": KEY},
            headers={"Authorization": "Bearer secret"},
        )
        second = client.post(
            "/transcribe",
            json={"path": KEY},
            headers={"Authorization": "Bearer secret"},
        )

    assert first.status_code == 200
    assert second.status_code == 200


def test_single_flight_rejects_parallel_call() -> None:
    gate = SingleFlight()
    started = asyncio.Event()
    release = asyncio.Event()

    async def hold() -> None:
        assert await gate.try_acquire()
        started.set()
        await release.wait()
        await gate.release()

    async def scenario() -> None:
        task = asyncio.create_task(hold())
        await started.wait()
        assert await gate.try_acquire() is False
        release.set()
        await task
        assert await gate.try_acquire() is True
        await gate.release()

    asyncio.run(scenario())


def test_ffmpeg_converts_ogg_to_16k_mono(tmp_path: Path) -> None:
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg не установлен")

    source = tmp_path / "silence.ogg"
    destination = tmp_path / "silence.wav"
    created = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=mono",
            "-t",
            "0.3",
            "-c:a",
            "libopus",
            str(source),
        ],
        capture_output=True,
        check=False,
    )

    if created.returncode != 0:
        pytest.skip("ffmpeg не собрал тестовый OGG")

    convert_ogg_to_wav("ffmpeg", source, destination, 30)
    frames, duration = wav_stats(destination)

    assert frames > 0
    assert duration == pytest.approx(0.3, abs=0.05)

