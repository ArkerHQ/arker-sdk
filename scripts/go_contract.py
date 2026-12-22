"""Shape the contract for go/generated.go: the operations the Go client
generates, in the client's own names and types. OpenAPI Generator writes it out
with scripts/go-client.

A shape the client has no Go for yet is an error here, never a guess."""

from __future__ import annotations

import re
import textwrap

TAGS = {"API keys", "Filesystems", "Pools"}

# What the contract does not say.
CONTROL_PLANE_TAGS = {"API keys"}
CONTROL_PLANE = {"listPools"}
ABSENT_OK = {"deleteFilesystem", "deleteMount"}  # deleting what is gone succeeds
BODY_AS_ARGUMENTS = {"createMount": ["filesystem_id", "path"], "retirePoolWorker": ["revoke_all_pool_keys"]}
EMBEDS = {"CreatedApiKey": "ApiKey"}
OMITTED = {"ApiKey": {"role", "vm_id", "pool_id", "action"}}  # deprecated before Go had them
RENAMED = {
    "FilesystemCreateRequest": "CreateFilesystemRequest",
    "RetirePoolWorkerResponse": "RetiredPoolWorker",
    "Worker": "PoolWorker",
}
GO_TYPES = {
    "PoolResourcesAutoscaling": "AutoscalingUpdate",
    "PoolResourcesAutoscalingUpdate": "AutoscalingUpdate",
    "PoolResourcesOvercommitFactor": "map[string]float64",
}
GO_SCALARS = {"string", "integer", "boolean", "array"}
INITIALISMS = {
    "api": "API",
    "byoc": "BYOC",
    "id": "ID",
    "ids": "IDs",
    "mib": "MiB",
    "url": "URL",
    "vcpu": "VCPU",
    "vm": "VM",
}


def require(condition: object, problem: str) -> None:
    if not condition:
        raise ValueError(f"scripts/go_contract.py: {problem}")


def go_name(name: str) -> str:
    words = re.findall(r"[A-Z]?[a-z0-9]+", name)
    return "".join(INITIALISMS.get(word.lower(), word[0].upper() + word[1:]) for word in words)


def go_argument(name: str) -> str:
    first, *rest = name.split("_")
    return first + "".join(map(go_name, rest))


def go_type(schema: str) -> str:
    page = re.fullmatch(r"List(\w+)sResponse", schema)
    return RENAMED.get(schema) or go_name(page[1] + "List" if page else schema)


def comment(text: str, indent: str = "") -> str:
    lines = (
        textwrap.wrap(line, 77, break_long_words=False, break_on_hyphens=False) or [""] for line in text.split("\n")
    )
    return "\n".join(f"{indent}// {line}".rstrip() for wrapped in lines for line in wrapped)


class GoContract:
    def __init__(self, contract: dict) -> None:
        self.components = contract["components"]
        self.shaped: dict[str, dict] = {}

    def resolve(self, node: dict) -> dict:
        """The node with its `$ref` followed. What it says itself wins."""
        while "$ref" in node:
            *_, kind, name = node["$ref"].split("/")
            node = {**self.components[kind][name], **{k: v for k, v in node.items() if k != "$ref"}}
        return node

    def variants(self, schema: dict) -> list[dict]:
        """The objects a schema can be, or [] when it is not an object."""
        schema = self.resolve(schema)
        require("allOf" not in schema, "allOf is not supported")
        if "properties" in schema:
            return [schema]
        return [found for branch in schema.get("oneOf", []) for found in self.variants(branch)]

    def description(self, schema: dict) -> str:
        schema = self.resolve(schema)
        only = schema.get("enum", [])[0] if len(schema.get("enum", [])) == 1 else None
        text = schema.get("description", "")
        return f"`{only}`: {text}" if only and text else text

    def value(self, schema: dict) -> tuple[dict, bool]:
        """What a field holds when it is not null, and whether it can be null."""
        branches = [branch for branch in schema.get("anyOf", []) if branch != {"type": "null"}]
        if branches:
            require(len(branches) == 1, f"a field can be more than one type: {branches}")
            return self.value(branches[0])[0], True
        name = schema.get("$ref", "").rsplit("/", 1)[-1]
        if name in GO_TYPES:
            return {"type": "object", "x-type": GO_TYPES[name]}, False
        if self.variants(schema):
            return {"$ref": self.object(name)}, False
        schema = self.resolve(schema)
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        require(types[0] in GO_SCALARS and set(types[1:]) <= {"null"}, f"no Go type for {name or types}")
        out = {"type": types[0]}
        if types[0] == "array":
            out["items"] = self.value(schema["items"])[0]
        return out, "null" in types

    def object(self, schema: str, *, patch: bool = False, exported: bool = True) -> str:
        """Shape a named object and return a reference to it. A union becomes one
        struct with the fields of every variant."""
        name = go_type(schema)
        reference = f"#/components/schemas/{name}"
        if name in self.shaped:
            require(not patch, f"{name} is sent in a patch and elsewhere")
            return reference
        shaped = self.shaped[name] = {"type": "object", "x-type": name if exported else name[0].lower() + name[1:]}
        node = {"$ref": f"#/components/schemas/{schema}"}
        if description := self.resolve(node).get("description"):
            shaped["x-doc"] = comment(f"{name}: {description}")
        inherited = set()
        if embedded := EMBEDS.get(schema):
            self.object(embedded)
            shaped["x-embed"] = go_type(embedded)
            inherited = set(self.components["schemas"][embedded]["properties"])
        variants = self.variants(node)
        required = set.intersection(*(set(variant.get("required", [])) for variant in variants))
        shaped["properties"] = {
            field: self.field(
                field, [v["properties"][field] for v in variants if field in v["properties"]], field in required, patch
            )
            for field in dict.fromkeys(field for variant in variants for field in variant["properties"])
            if field not in inherited | OMITTED.get(schema, set())
        }
        shaped["required"] = sorted(required & shaped["properties"].keys())
        return reference

    def field(self, name: str, declared: list[dict], required: bool, patch: bool) -> dict:
        """One field, from its declaration in each variant that has it."""
        values = [self.value(schema) for schema in declared]
        out = dict(values[0][0])
        # A string, list or map says "absent" by being empty, except in a patch,
        # where empty is a value to write.
        empty_is_absent = out.get("type") in ("string", "array") or "x-type" in out
        if required:
            out["x-pointer"] = any(nullable for _, nullable in values)
        else:
            out["x-pointer"] = out.get("x-type") != "AutoscalingUpdate" and (patch or not empty_is_absent)
        nested = (out.get("$ref") or out.get("items", {}).get("$ref", "")).rsplit("/", 1)[-1]
        if patch and nested:
            optional = self.shaped[nested]["properties"].keys() - set(self.shaped[nested]["required"])
            require(not optional, f"a patch could not clear {optional} in {nested}")
        out["x-name"] = go_name(name)
        documented = dict.fromkeys(self.description(schema) for schema in declared)
        if text := "\n\n".join(filter(None, documented)):
            out["x-doc"] = comment(text, "\t")
        if "$ref" in out:
            out["allOf"] = [{"$ref": out.pop("$ref")}]
        return out

    def operation(self, path: str, method: str, declared: list[dict], operation: dict) -> dict:
        op_id = operation["operationId"]
        on_vm = path.startswith("/v1/vms/{id}")
        path_arguments = [name for name in re.findall(r"\{(\w+)\}", path) if name != "id"]
        out = {
            "operationId": op_id,
            "tags": ["go"],
            "x-name": go_name(op_id),
            "x-receiver": "v *VM" if on_vm else "c *Client",
            "x-client": "v.client" if on_vm else "c",
            "x-doc": comment(f"{go_name(op_id)} calls {method.upper()} {path}.\n\n{operation['description']}"),
            "x-path": re.sub(
                r"\{(\w+)\}", lambda m: f'" + segment({"v.ID" if m[1] == "id" else go_argument(m[1])}) + "', f'"{path}"'
            ).removesuffix(' + ""'),
            "x-args": [f"{go_argument(name)} string" for name in path_arguments],
            "responses": {"200": {"description": "Success"}},
            "parameters": [
                {
                    "name": parameter["name"],
                    "in": "query",
                    "schema": self.value(parameter["schema"])[0],
                    "x-name": go_name(parameter["name"]),
                    "x-doc": comment(parameter["description"], "\t"),
                }
                for parameter in map(self.resolve, declared)
                if parameter["in"] == "query"
            ],
        }
        for parameter in map(self.resolve, declared):
            scalar = self.value(parameter["schema"])[0]["type"] in ("string", "integer")
            require(scalar and parameter["in"] != "header", f"{op_id}: no Go for parameter {parameter['name']}")
        if on_vm or op_id in CONTROL_PLANE or CONTROL_PLANE_TAGS & set(operation["tags"]):
            out["x-base"] = "v.baseURL" if on_vm else "c.controlURL"
        if op_id in ABSENT_OK:
            out["x-absent-ok"] = True
        if "requestBody" in operation:
            body = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[1]
            as_arguments = op_id in BODY_AS_ARGUMENTS
            request = self.shaped[
                self.object(body, patch=method == "patch", exported=not as_arguments).rsplit("/", 1)[1]
            ]
            if as_arguments:
                require(set(BODY_AS_ARGUMENTS[op_id]) == request["properties"].keys(), f"{op_id}: its body changed")
                fields = [(name, request["properties"][name]) for name in BODY_AS_ARGUMENTS[op_id]]
                out["x-args"] += [
                    f"{go_argument(name)} {'bool' if field['type'] == 'boolean' else 'string'}"
                    for name, field in fields
                ]
                values = ", ".join(f"{field['x-name']}: {go_argument(name)}" for name, field in fields)
                out["x-body"] = f"{request['x-type']}{{{values}}}"
            else:
                out["x-args"].append(f"req {request['x-type']}")
                out["x-body"] = "req"
        success = next(response for code, response in operation["responses"].items() if code.startswith("2"))
        if "content" in success and op_id not in ABSENT_OK:
            answer = success["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[1]
            out["responses"]["200"]["content"] = {"application/json": {"schema": {"$ref": self.object(answer)}}}
        return out


def go_contract(contract: dict) -> dict:
    shape = GoContract(contract)
    paths: dict[str, dict] = {}
    for path, item in contract["paths"].items():
        for method, operation in item.items():
            if method == "parameters" or not TAGS & set(operation["tags"]):
                continue
            declared = item.get("parameters", []) + operation.get("parameters", [])
            # Only a pool's workers send an incarnation: that protocol is not the client's.
            if {"$ref": "#/components/parameters/WorkerIncarnation"} in declared:
                continue
            paths.setdefault(re.sub(r"[{}]", "", path), {})[method] = shape.operation(path, method, declared, operation)
    return {"openapi": "3.0.3", "info": contract["info"], "paths": paths, "components": {"schemas": shape.shaped}}
