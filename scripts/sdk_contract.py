"""One document for OpenAPI Generator: each generated call, already in the
names and types of every SDK. The templates in scripts/sdk-templates print it."""

from __future__ import annotations

import re

from go_contract import GoContract
from method_contract import methods
from sdk_operations import operations


def sdk_contract(contract: dict) -> dict:
    go = GoContract(contract)
    go.object("RecoveryContext")  # no call returns one, but the client's Error holds it
    paths: dict[str, dict] = {}
    for op in operations(contract):
        generated = {"operationId": op.id, "tags": ["sdk"], "responses": {"200": {"description": "Success"}}}
        generated |= go.operation(op) | methods(contract, op)
        paths.setdefault(re.sub(r"[{}]", "", op.path), {})[op.http.lower()] = generated
    return {"openapi": "3.0.3", "info": contract["info"], "paths": paths, "components": {"schemas": go.shaped}}
