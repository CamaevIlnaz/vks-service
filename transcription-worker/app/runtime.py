import os


def configure_threads(threads: int) -> None:
    """Один параметр задаёт потоки PyTorch и библиотек, которые он вызывает."""

    value = str(threads)

    for name in (
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "OPENBLAS_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
    ):
        os.environ[name] = value
