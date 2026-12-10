from contextlib import asynccontextmanager


def endpoint_mock(discover):
    @asynccontextmanager
    async def endpoint(*args, **kwargs):
        yield await discover(*args, **kwargs)
    return endpoint
