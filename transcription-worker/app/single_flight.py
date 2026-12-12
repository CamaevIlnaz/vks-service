import asyncio


class SingleFlight:
    """Один вызов распознавания на процесс. Второй получает отказ, а не очередь."""

    def __init__(self) -> None:
        self._guard = asyncio.Lock()
        self._busy = False

    async def try_acquire(self) -> bool:
        async with self._guard:
            if self._busy:
                return False

            self._busy = True
            return True

    async def release(self) -> None:
        async with self._guard:
            self._busy = False
