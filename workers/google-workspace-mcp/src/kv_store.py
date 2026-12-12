"""Workers KV as the persistent store of FastMCP's OAuth proxy.

The upstream wraps the store it gets for its ``disk`` backend in a Fernet
encryption wrapper keyed from the JWT signing key, so every value written
here is already encrypted. Expiry is enforced on read by the key-value base
class and, for cleanup, by KV's own TTL (KV accepts at least 60 seconds).
"""

from __future__ import annotations

from typing import Any, Optional, Protocol

from key_value.aio._utils.compound import compound_key
from key_value.aio._utils.managed_entry import ManagedEntry
from key_value.aio.errors import DeserializationError
from key_value.aio.stores.base import BaseStore

KV_MIN_TTL = 60
PREFIX = "oauth-proxy:"


class KV(Protocol):
    async def get(self, key: str) -> Optional[str]: ...
    async def put(self, key: str, value: str, ttl: Optional[int]) -> None: ...
    async def delete(self, key: str) -> None: ...


class JsKV:
    """Adapts a Workers KV binding (a JS object) to the KV protocol."""

    def __init__(self, binding: Any):
        self._binding = binding

    async def get(self, key: str) -> Optional[str]:
        value = await self._binding.get(key)
        return None if value is None else str(value)

    async def put(self, key: str, value: str, ttl: Optional[int]) -> None:
        if ttl is None:
            await self._binding.put(key, value)
            return
        import js
        from pyodide.ffi import to_js

        options = to_js({"expirationTtl": ttl}, dict_converter=js.Object.fromEntries)
        await self._binding.put(key, value, options)

    async def delete(self, key: str) -> None:
        await self._binding.delete(key)


class WorkersKVStore(BaseStore):
    def __init__(self, kv: KV, **kwargs: Any):
        self._kv = kv
        super().__init__(**kwargs)

    def _key(self, collection: str, key: str) -> str:
        return PREFIX + compound_key(collection=collection, key=key)

    async def _get_managed_entry(self, *, key: str, collection: str) -> ManagedEntry | None:
        raw = await self._kv.get(self._key(collection, key))
        if raw is None:
            return None
        try:
            return self._serialization_adapter.load_json(json_str=raw)
        except DeserializationError:
            return None

    async def _put_managed_entry(self, *, key: str, collection: str, managed_entry: ManagedEntry) -> None:
        raw = self._serialization_adapter.dump_json(entry=managed_entry, key=key, collection=collection)
        ttl = None if managed_entry.ttl is None else max(int(managed_entry.ttl) + 1, KV_MIN_TTL)
        await self._kv.put(self._key(collection, key), raw, ttl)

    async def _delete_managed_entry(self, *, key: str, collection: str) -> bool:
        storage_key = self._key(collection, key)
        existed = await self._kv.get(storage_key) is not None
        await self._kv.delete(storage_key)
        return existed
