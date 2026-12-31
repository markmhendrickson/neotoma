"""A read the server could not complete stays an error in the Python client."""

from __future__ import annotations

import httpx
import pytest

from neotoma_client import NeotomaClientError
from neotoma_client.client import HttpTransport

UNAVAILABLE = {
    "error_code": "READ_UNAVAILABLE",
    "message": "The read could not be completed; the answer is unknown. Retry shortly.",
    "details": {"retry_after_seconds": 3},
}


def _transport() -> HttpTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json=UNAVAILABLE, headers={"Retry-After": "3"})

    client = httpx.Client(base_url="http://localhost:9999", transport=httpx.MockTransport(handler))
    return HttpTransport(base_url="http://localhost:9999", token="test-token", client=client)


@pytest.mark.parametrize(
    "call",
    [
        lambda t: t.retrieve_entities({"entity_type": "note"}),
        lambda t: t.retrieve_entity_snapshot(entity_id="ent_probe"),
        lambda t: t.list_observations({"entity_id": "ent_probe"}),
        lambda t: t.retrieve_related_entities({"entity_id": "ent_probe"}),
    ],
)
def test_unavailable_read_raises_with_status_and_body(call):
    transport = _transport()
    with pytest.raises(NeotomaClientError) as caught:
        call(transport)
    assert caught.value.status == 503
    assert caught.value.body["error_code"] == "READ_UNAVAILABLE"
    assert caught.value.body["details"]["retry_after_seconds"] == 3
