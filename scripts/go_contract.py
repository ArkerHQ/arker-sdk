"""Shape the contract for go/generated.go: the operations the Go client
generates, in the client's own names and types. OpenAPI Generator writes it out
with scripts/go-client.

A shape the client has no Go for yet is an error here, never a guess."""

from __future__ import annotations

import re
import textwrap

# Operations the client writes by hand: they stream, send files or carry a key.
HAND_WRITTEN = {"fork", "createRun", "sync", "attachSessionPty", "mintSessionPtyTicket"}
# Generated as unexported methods, which the client wraps in a VM handle or decodes.
WRAPPED = {"getRun", "getVm", "listVms", "patchVm"}

# What the contract does not say.
CONTROL_PLANE = {"listEvents", "listOrgRuns", "listPools", "listRegions", "listVms", "whoami"}
CONTROL_PLANE_TAGS = {"API keys"}
QUERY_IN_CURSOR = {"listEvents"}  # the next page takes its cursor and `limit`, no filters
ABSENT_OK = {"deleteFilesystem", "deleteMount", "deleteSession", "deleteVm", "listSessions"}  # gone reads as done
NO_ANSWER = {"deleteFilesystem", "deleteMount", "deleteSession", "deleteVm", "patchSession"}
ANSWER_FIELD = {"cancelRun": "cancelled", "listRegions": "regions"}  # returned in place of its envelope
BODY_AS_ARGUMENTS = {"createMount": ["filesystem_id", "path"], "retirePoolWorker": ["revoke_all_pool_keys"]}
COMMA_SEPARATED = {"listOrgRuns": {"vms": "VMIDs", "actions": "Actions", "status": "Status"}}
EMBEDS = {"CreatedApiKey": "ApiKey"}
OMITTED = {"ApiKey": {"role", "vm_id", "pool_id", "action"}}  # deprecated before Go had them

# Go names that differ from the contract's.
METHODS = {
    "deleteVm": "Delete",
    "getVmMetrics": "GetMetrics",
    "getVmPolicies": "GetPolicies",
    "listOrgRuns": "ListRuns",
    "patchSession": "UpdateSession",
    "putVmPolicies": "SetPolicies",
    "restartVm": "Restart",
}
RENAMED = {
    "FilesystemCreateRequest": "CreateFilesystemRequest",
    "HealthResponse": "Health",
    "ListOrgRunsResponse": "OrgRunList",
    "ListVmsResponse": "VMPage",
    "OrgRunListRow": "OrgRunRow",
    "PatchSessionRequest": "UpdateSessionRequest",
    "RetirePoolWorkerResponse": "RetiredPoolWorker",
    "Run": "RunWire",
    "Vm": "VMInfo",
    "WhoamiResponse": "Whoami",
    "Worker": "PoolWorker",
}
UNEXPORTED = {"ListVmsResponse", "Run"}
# Types the client writes by hand.
GO_TYPES = {
    "PatchVmRequest": "UpdateRequest",
    "PolicyDoc": "PolicyDoc",
    "PolicyWriteRequest": "PolicyDoc",
    "PoolResourcesAutoscaling": "AutoscalingUpdate",
    "PoolResourcesAutoscalingUpdate": "AutoscalingUpdate",
    "PoolResourcesOvercommitFactor": "map[string]float64",
    "ResourcesAutoscaling": "AutoscalingUpdate",
    "VmPolicies": "PolicyDoc",
}
# Fields that keep a Go type the rule in `field` would not give them.
GO_FIELDS = {
    "GpuPlatformLimits": {"vram_mib": "*GPUResourceBand", "sms": "*GPUResourceBand"},
    "ListEventsResponse": {"next_cursor": "string"},
    "PlatformGpuLimits": {"vram_mib": "*GPUResourceBand", "sms": "*GPUResourceBand"},
    "Run": {"retry_count": "int"},
    "Session": {"session_idx": "int"},
    "UpdatePoolRequest": {"resources_overcommit_factor": "*map[string]float64"},
    "Vm": {
        "description": "string",
        "immutable": "bool",
        "network": "*VMNetwork",
        "pool_id": "*string",
        "resources": "*VMResources",
    },
}
INT64_SCHEMAS = {"PoolResources"}
INT64_FIELDS = re.compile("bytes|_ms$|_mb$|^since$|^until$")
GO_SCALARS = {"string", "integer", "number", "boolean", "array"}
INITIALISMS = {
    "api": "API",
    "byoc": "BYOC",
    "cpu": "CPU",
    "cwd": "CWD",
    "gpu": "GPU",
    "id": "ID",
    "ids": "IDs",
    "io": "IO",
    "mb": "MB",
    "mib": "MiB",
    "pty": "PTY",
    "sms": "SMs",
    "ssh": "SSH",
    "url": "URL",
    "vcpu": "VCPU",
    "vcpus": "VCPUs",
    "vm": "VM",
    "vms": "VMs",
    "vram": "VRAM",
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


def unexported(name: str) -> str:
    head = re.match(r"[A-Z]+(?=[A-Z][a-z]|$)|[A-Z]", name)[0]
    return head.lower() + name[len(head) :]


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
        union = schema.get("anyOf") or schema.get("oneOf") or []
        branches = [branch for branch in union if branch != {"type": "null"}]
        if branches:
            require(len(branches) == 1, f"a field can be more than one type: {branches}")
            return self.value(branches[0])[0], True
        name = schema.get("$ref", "").rsplit("/", 1)[-1]
        if name in GO_TYPES:
            return {"type": "object", "x-type": GO_TYPES[name]}, False
        if self.variants(schema):
            require(name, f"an object with no name: {schema}")
            return {"$ref": self.object(name)}, False
        schema = self.resolve(schema)
        if schema.get("type") == "object":
            values = schema["additionalProperties"]["type"]
            held = {"string": "string", "string null": "*string"}.get(
                values if isinstance(values, str) else " ".join(values)
            )
            return {"type": "object", "x-type": f"map[string]{held or 'any'}"}, False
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
        exported = exported and schema not in UNEXPORTED
        shaped = self.shaped[name] = {"type": "object", "x-type": name if exported else unexported(name)}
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
                schema,
                field,
                [v["properties"][field] for v in variants if field in v["properties"]],
                field in required,
                patch,
            )
            for field in dict.fromkeys(field for variant in variants for field in variant["properties"])
            if field not in inherited | OMITTED.get(schema, set())
        }
        shaped["required"] = sorted(required & shaped["properties"].keys())
        return reference

    def field(self, schema: str, name: str, declared: list[dict], required: bool, patch: bool) -> dict:
        """One field, from its declaration in each variant that has it."""
        values = [self.value(declaration) for declaration in declared]
        out = dict(values[0][0])
        if out.get("type") == "integer":
            out["x-type"] = "int64" if schema in INT64_SCHEMAS or INT64_FIELDS.search(name) else "int"
        # A string, list or map says "absent" by being empty, except in a patch,
        # where an empty string or list is a value to write.
        keyed = out.get("x-type", "").startswith(("map", "AutoscalingUpdate"))
        if required:
            out["x-pointer"] = not keyed and any(nullable for _, nullable in values)
        else:
            out["x-pointer"] = not keyed and (patch or out.get("type") not in ("string", "array"))
        if name in GO_FIELDS.get(schema, {}):
            out |= {"x-type": GO_FIELDS[schema][name], "x-pointer": False}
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

    def query(self, op_id: str, parameter: dict) -> dict:
        """One field of the options, and how it is written in the URL."""
        name = parameter["name"]
        held = self.value(parameter["schema"])[0]
        out = {"name": name, "in": "query", "schema": {"type": "string"}, "x-name": go_name(name)}
        if "description" in parameter:
            out["x-doc"] = comment(parameter["description"], "\t")
        if name in COMMA_SEPARATED.get(op_id, {}):
            return out | {"x-name": COMMA_SEPARATED[op_id][name], "x-type": "[]string", "x-write": "csv"}
        if name in ("limit", "offset"):  # zero is the default, so it needs no pointer
            return out | {"x-type": "int", "x-write": "num"}
        kind = held["x-type"] if held["type"] == "object" else held["type"]
        if kind == "array":
            require(held["items"] == {"type": "string"}, f"{op_id}: no Go for parameter {name}")
        written = {
            "string": ("string", "str"),
            "integer": ("*int", "numPtr"),
            "boolean": ("*bool", "boolPtr"),
            "array": ("[]string", "each"),
            "map[string]string": ("map[string]string", "fields"),
        }
        require(kind in written, f"{op_id}: no Go for parameter {name}")
        return out | dict(zip(("x-type", "x-write"), written[kind], strict=True))

    def body(self, op_id: str, method: str, operation: dict) -> tuple[list[str], str]:
        """The method's arguments for the request body, and the value it sends."""
        schema = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[1]
        if schema in GO_TYPES:
            return [f"req {GO_TYPES[schema]}"], "req"
        arguments = BODY_AS_ARGUMENTS.get(op_id)
        request = self.shaped[self.object(schema, patch=method == "patch", exported=not arguments).rsplit("/", 1)[1]]
        if not arguments:
            return [f"req {request['x-type']}"], "req"
        require(set(arguments) == request["properties"].keys(), f"{op_id}: its body changed")
        fields = {name: request["properties"][name] for name in arguments}
        values = ", ".join(f"{field['x-name']}: {go_argument(name)}" for name, field in fields.items())
        return [
            f"{go_argument(name)} {'bool' if field['type'] == 'boolean' else 'string'}"
            for name, field in fields.items()
        ], f"{request['x-type']}{{{values}}}"

    def answer(self, op_id: str, operation: dict) -> dict:
        """What the method returns, and the variable it decodes the answer into."""
        success = next(response for code, response in operation["responses"].items() if code.startswith("2"))
        if "content" not in success or op_id in NO_ANSWER:
            return {}
        schema = success["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[1]
        if field := ANSWER_FIELD.get(op_id):
            held, _ = self.value(self.components["schemas"][schema]["properties"][field])
            go = "bool" if held["type"] == "boolean" else "[]" + held["items"]["$ref"].rsplit("/", 1)[1]
            return {
                "x-returns": go,
                "x-out": f'struct {{ {go_name(field)} {go} `json:"{field}"` }}',
                "x-value": f"out.{go_name(field)}",
                "x-empty": "false" if go == "bool" else "nil",
            }
        go = GO_TYPES.get(schema) or self.shaped[self.object(schema).rsplit("/", 1)[1]]["x-type"]
        out = {"x-returns": f"*{go}", "x-out": go, "x-value": "&out", "x-empty": f"&{go}{{}}"}
        properties = self.components["schemas"][schema].get("properties", {})
        if "next_cursor" in properties and op_id not in WRAPPED:
            (rows,) = properties.keys() - {"next_cursor"}
            item = self.value(properties[rows])[0]["items"]["$ref"].rsplit("/", 1)[1]
            pointer = self.shaped[go_type(schema)]["properties"]["next_cursor"]["x-pointer"]
            out["x-pages"] = {
                "rows": go_name(rows),
                "item": self.shaped[item]["x-type"],
                "next": "valueOf(page.NextCursor)" if pointer else "page.NextCursor",
                "query_in_cursor": op_id in QUERY_IN_CURSOR,
            }
        return out

    def operation(self, path: str, method: str, declared: list[dict], operation: dict) -> dict:
        op_id = operation["operationId"]
        on_vm = path.startswith("/v1/vms/{id}")
        name = METHODS.get(op_id) or go_name(op_id)
        if op_id in WRAPPED:
            name = unexported(name)
        path_arguments = [argument for argument in re.findall(r"\{(\w+)\}", path) if argument != "id"]
        parameters = [parameter for parameter in map(self.resolve, declared) if parameter["in"] != "path"]
        require(all(parameter["in"] == "query" for parameter in parameters), f"{op_id}: a header has no Go")
        out = {
            "operationId": op_id,
            "tags": ["go"],
            "x-name": name,
            "x-options": f"{go_name(op_id)}Options",
            "x-receiver": "v *VM" if on_vm else "c *Client",
            "x-client": "v.client" if on_vm else "c",
            "x-self": "v" if on_vm else "c",
            "x-doc": comment(f"{name} calls {method.upper()} {path}.\n\n{operation['description']}"),
            "x-path": re.sub(
                r"\{(\w+)\}", lambda m: f'" + segment({"v.ID" if m[1] == "id" else go_argument(m[1])}) + "', f'"{path}"'
            ).removesuffix(' + ""'),
            "x-args": [f"{go_argument(argument)} string" for argument in path_arguments],
            "responses": {"200": {"description": "Success"}},
            "parameters": [self.query(op_id, parameter) for parameter in parameters],
            "x-absent-ok": op_id in ABSENT_OK,
        }
        if on_vm or op_id in CONTROL_PLANE or CONTROL_PLANE_TAGS & set(operation["tags"]):
            out["x-base"] = "v.baseURL" if on_vm else "c.controlURL"
        if "requestBody" in operation:
            arguments, out["x-body"] = self.body(op_id, method, operation)
            out["x-args"] += arguments
        return out | self.answer(op_id, operation)


def go_contract(contract: dict) -> dict:
    shape = GoContract(contract)
    paths: dict[str, dict] = {}
    for path, item in contract["paths"].items():
        for method, operation in item.items():
            if method == "parameters" or operation["operationId"] in HAND_WRITTEN:
                continue
            declared = item.get("parameters", []) + operation.get("parameters", [])
            # Only a pool's workers send an incarnation: that protocol is not the client's.
            if {"$ref": "#/components/parameters/WorkerIncarnation"} in declared:
                continue
            paths.setdefault(re.sub(r"[{}]", "", path), {})[method] = shape.operation(path, method, declared, operation)
    return {"openapi": "3.0.3", "info": contract["info"], "paths": paths, "components": {"schemas": shape.shaped}}
