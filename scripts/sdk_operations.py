"""The calls every SDK generates, read from openapi.json, and what the contract
does not say about them. One list for all SDKs, so none can lack a call."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Calls each SDK writes by hand: they stream, send files or carry a key.
HAND_WRITTEN = {"fork", "createRun", "sync", "attachSessionPty", "mintSessionPtyTicket"}
# Calls each SDK wraps by hand, in a VM handle or decoded output. In Python and
# TypeScript only the handles of listVms are: see `_vm_list` in the templates.
WRAPPED = {"getRun", "getVm", "listVms", "patchVm"}

CONTROL_PLANE = {"listEvents", "listOrgRuns", "listPools", "listRegions", "listVms", "whoami"}
CONTROL_PLANE_TAGS = {"API keys"}
QUERY_IN_CURSOR = {"listEvents"}  # the next page takes its cursor and `limit`, no filters
COMMA_SEPARATED = {"listOrgRuns": {"vms", "actions", "status"}}

# Names that differ from the contract's.
METHODS = {
    "deleteVm": "delete",
    "getVmMetrics": "getMetrics",
    "getVmPolicies": "getPolicies",
    "listOrgRuns": "listRuns",
    "patchSession": "updateSession",
    "putVmPolicies": "setPolicies",
    "restartVm": "restart",
}
ARGUMENTS = {"sid": "session_id", "vms": "vm_ids"}


@dataclass(frozen=True)
class Operation:
    id: str
    name: str  # the method's name, in camelCase
    http: str
    path: str
    on_vm: bool
    control: bool
    description: str
    path_arguments: list[str]  # without the VM's own id
    query: list[dict]
    body: str | None  # schema names
    answer: str | None
    rows: str | None  # the field that holds a page's rows


def require(condition: object, problem: str) -> None:
    if not condition:
        raise ValueError(f"openapi.json has a shape the SDKs cannot generate: {problem}")


def resolve(contract: dict, node: dict) -> dict:
    """The node with its `$ref` followed. What it says itself wins."""
    while "$ref" in node:
        *_, kind, name = node["$ref"].split("/")
        node = {**contract["components"][kind][name], **{k: v for k, v in node.items() if k != "$ref"}}
    return node


def schema_name(content: dict) -> str:
    return content["application/json"]["schema"]["$ref"].rsplit("/", 1)[1]


def operations(contract: dict) -> list[Operation]:
    found = []
    for path, item in contract["paths"].items():
        for http, operation in item.items():
            if http == "parameters" or operation["operationId"] in HAND_WRITTEN:
                continue
            op_id = operation["operationId"]
            declared = item.get("parameters", []) + operation.get("parameters", [])
            # Only a pool's workers send an incarnation: that protocol is not the SDKs'.
            if {"$ref": "#/components/parameters/WorkerIncarnation"} in declared:
                continue
            parameters = [resolve(contract, parameter) for parameter in declared]
            require(all(p["in"] in ("path", "query") for p in parameters), f"{op_id} takes a header")
            success = next(response for code, response in operation["responses"].items() if code.startswith("2"))
            answer = schema_name(success["content"]) if "content" in success else None
            fields = contract["components"]["schemas"][answer].get("properties", {}) if answer else {}
            rows = next(iter(fields.keys() - {"next_cursor"})) if "next_cursor" in fields else None
            found.append(
                Operation(
                    id=op_id,
                    name=METHODS.get(op_id, op_id),
                    http=http.upper(),
                    path=path,
                    on_vm=path.startswith("/v1/vms/{id}"),
                    control=op_id in CONTROL_PLANE or bool(CONTROL_PLANE_TAGS & set(operation["tags"])),
                    description=operation["description"],
                    path_arguments=[name for name in re.findall(r"\{(\w+)\}", path) if name != "id"],
                    query=[parameter for parameter in parameters if parameter["in"] == "query"],
                    body=schema_name(operation["requestBody"]["content"]) if "requestBody" in operation else None,
                    answer=answer,
                    rows=rows,
                )
            )
    return found
