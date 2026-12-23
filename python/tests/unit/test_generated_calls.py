"""What the generated calls share: how a request is built, and how a walk over every page behaves."""

from __future__ import annotations

import json

import httpx2 as httpx
import pytest

import arker.computer as sdk


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch) -> tuple[sdk.Arker, list[httpx.Request], list[httpx.Response]]:
    asked: list[httpx.Request] = []
    answers: list[httpx.Response] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        return answers.pop(0)

    monkeypatch.setattr(sdk, "_http_client", httpx.Client(transport=httpx.MockTransport(answer)))
    client = sdk.Arker(
        api_key="k",
        base_url="https://region.invalid/api",
        control_base_url="https://control.invalid/api",
        retry=False,
    )
    return client, asked, answers


def page(ids: str, cursor: str | None) -> httpx.Response:
    required = dict.fromkeys(
        ["owner_org_id", "created_at", "description", "public", "state", "network", "sessions", "resources"]
    )
    vms = [{**required, "vm_id": vm_id} for vm_id in ids]
    return httpx.Response(200, json={"vms": vms, "next_cursor": cursor})


def test_a_walk_asks_for_every_page_with_the_same_filters(api) -> None:
    client, asked, answers = api
    answers += [page("ab", "two"), page("c", None)]
    vms = list(client.all_vms(state="running"))
    assert [vm.id for vm in vms] == ["a", "b", "c"]
    assert all(isinstance(vm, sdk.VM) for vm in vms)
    assert [str(request.url.query, "ascii") for request in asked] == ["state=running", "cursor=two&state=running"]


def test_a_walk_asks_for_no_page_it_does_not_need(api) -> None:
    client, asked, answers = api
    answers.append(page("ab", "two"))
    assert next(client.all_vms()).id == "a"
    assert len(asked) == 1


def test_a_page_that_fails_ends_the_walk_with_its_error(api) -> None:
    client, _, answers = api
    answers += [page("a", "two"), httpx.Response(403, json={"error": {"code": "forbidden", "message": "no"}})]
    walk = client.all_vms()
    assert next(walk).id == "a"
    with pytest.raises(sdk.ArkerError, match="forbidden"):
        next(walk)


def test_a_list_is_sent_once_per_item_to_the_control_plane(api) -> None:
    client, asked, answers = api
    answers.append(httpx.Response(200, json={"events": [], "next_cursor": None}))
    client.list_events(states=["failed", "cancelled"], exit_code=1)
    assert str(asked[0].url) == "https://control.invalid/api/v1/events?states=failed&states=cancelled&exit_code=1"


def test_only_a_dict_update_can_clear_a_field(api) -> None:
    client, asked, answers = api
    for request in ({"name": None}, sdk.UpdatePoolRequest(name=None)):
        answers.append(httpx.Response(403, json={"error": {"code": "forbidden", "message": "no"}}))
        with pytest.raises(sdk.ArkerError):
            client.update_pool("p1", request)
    assert [json.loads(request.content) for request in asked] == [{"name": None}, {}]


def test_a_walk_over_events_sends_only_the_limit_with_a_cursor(api) -> None:
    client, asked, answers = api
    answers += [httpx.Response(200, json={"events": [], "next_cursor": cursor}) for cursor in ("two", "three", None)]
    assert list(client.all_events(states=["failed"], limit=1)) == []
    assert [str(request.url.query, "ascii") for request in asked] == [
        "states=failed&limit=1",
        "limit=1&cursor=two",
        "limit=1&cursor=three",
    ]
