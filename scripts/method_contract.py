"""The generated calls as Python and TypeScript methods. Both languages already
generate their types from openapi.json, so these only name them."""

from __future__ import annotations

import json
import re
import textwrap
from collections.abc import Callable

from sdk_operations import ARGUMENTS, COMMA_SEPARATED, QUERY_IN_CURSOR, WRAPPED, Operation, require, resolve

# Bodies passed as one object in the API's own field names, not as named arguments.
PYTHON_REQUEST_BODIES = {"createPool": "request", "updatePool": "request", "putVmPolicies": "doc"}
TYPESCRIPT_NAMED_BODIES = {"createMount": "request", "patchSession": "update", "retirePoolWorker": "options"}
PYTHON_TYPES = {"string": "str", "integer": "int", "number": "float", "boolean": "bool"}


def snake(name: str) -> str:
    return re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name).lower()


def camel(name: str) -> str:
    return re.sub(r"_(\w)", lambda m: m[1].upper(), name)


def rows_method(op: Operation) -> str:
    """`allRuns` for a `runs` page."""
    return "all" + camel("_" + op.rows)


def wrapped(text: str, width: int) -> list[str]:
    return [line for part in text.strip().split("\n") for line in textwrap.wrap(part, width) or [""]]


def path_expression(op: Operation, interpolation: str, own_id: str, name: Callable[[str], str]) -> str:
    return re.sub(
        r"\{(\w+)\}",
        lambda m: interpolation % (own_id if m[1] == "id" else name(ARGUMENTS.get(m[1], m[1]))),
        op.path,
    )


class PythonMethods:
    def __init__(self, contract: dict) -> None:
        self.contract = contract

    def type(self, schema: dict) -> str:
        branches = [branch for branch in schema.get("anyOf", schema.get("oneOf", [])) if branch != {"type": "null"}]
        if branches:
            require(len(branches) == 1, f"an argument can be more than one type: {branches}")
            return self.type(branches[0])
        name = schema.get("$ref", "").rsplit("/", 1)[-1]
        schema = resolve(self.contract, schema)
        if "properties" in schema or "oneOf" in schema:
            require(name, f"an argument with no name: {schema}")
            return f"{name} | dict[str, Any]"
        if "enum" in schema:
            return f"Literal{json.dumps(schema['enum'])}"
        kind = schema["type"] if isinstance(schema["type"], str) else schema["type"][0]
        if kind == "array":
            return f"Sequence[{self.type(schema['items'])}]"
        if kind == "object":
            return "dict[str, str]"
        return PYTHON_TYPES[kind]

    def method(self, op: Operation) -> dict:
        arguments = [f"{ARGUMENTS.get(name, name)}: str" for name in op.path_arguments]
        path = path_expression(op, "{_segment(%s)}", "self.id", str)
        call = [op.answer or "None", f'"{op.http}"', ("f" if "{" in path else "") + f'"{path}"']
        options = []
        if op.query:
            sent = []
            for parameter in op.query:
                wire, name = parameter["name"], ARGUMENTS.get(parameter["name"], parameter["name"])
                joined = wire in COMMA_SEPARATED.get(op.id, ())
                schema = resolve(self.contract, parameter["schema"])
                many = joined or schema["type"] == "array"
                # A filter takes any string, so a newer value needs no newer SDK.
                kind = "list[str]" if many else self.type({k: v for k, v in schema.items() if k != "enum"})
                options.append(f"{name}: {kind} | None = None")
                sent.append(f'"{wire}": ' + (f'",".join({name}) if {name} else None' if joined else name))
            call.append(f"query={{{', '.join(sent)}}}")
        if name := PYTHON_REQUEST_BODIES.get(op.id):
            # A PUT also takes the document as the API returned it.
            taken = f"{op.body} | {op.answer}" if op.http == "PUT" else op.body
            arguments.append(f"{name}: {taken} | dict[str, Any]")
            call.append(f"body={name}")
            if op.http == "PATCH":  # in a dict, None is a value to write
                call.append(f"keep_nulls=isinstance({name}, dict)")
        elif op.body:
            schema = self.contract["components"]["schemas"][op.body]
            required = schema.get("required", [])
            for field, declared in schema["properties"].items():
                kind = self.type(declared)
                options.append(f"{field}: {kind}" if field in required else f"{field}: {kind} | None = None")
            body = ", ".join(f'"{field}": {field}' for field in schema["properties"])
            call.append(f"body={{{body}}}")
        if op.control:
            call.append("control=True")
        signature = ", ".join(["self", *arguments, *(["*", *options] if options else [])])
        out = {
            "name": snake(op.name),
            "signature": signature,
            "returns": op.answer or "None",
            "doc": textwrap.indent("\n".join(wrapped(op.description, 100)), " " * 8).strip(),
            "call": f"self._call({', '.join(call)})",
        }
        if op.id == "listVms":
            out |= {"returns": "VmList", "call": f"self._vm_list({out['call']})"}
        if op.rows:
            schema = self.contract["components"]["schemas"][op.answer]["properties"][op.rows]
            passed = ", ".join(f"{option.split(':')[0]}={option.split(':')[0]}" for option in options)
            if op.id in QUERY_IN_CURSOR:
                passed += ", query_in_cursor=True"
            out["pages"] = {
                "name": snake(rows_method(op)),
                "item": "VM" if op.id == "listVms" else schema["items"]["$ref"].rsplit("/", 1)[1],
                "walk": f'_pages(self.{snake(op.name)}, "{op.rows}", {passed})',
            }
        return out


class TypeScriptMethods:
    def __init__(self, contract: dict) -> None:
        self.contract = contract

    def comment(self, text: str, indent: str) -> str:
        lines = wrapped(text, 100)
        if len(lines) == 1:
            return f"{indent}/** {lines[0]} */"
        return "\n".join([f"{indent}/**", *(f"{indent} * {line}".rstrip() for line in lines), f"{indent} */"])

    def method(self, op: Operation) -> dict:
        arguments = [f"{camel(ARGUMENTS.get(name, name))}: string" for name in op.path_arguments]
        call = [f'"{op.http}"', f"`{path_expression(op, '${segment(%s)}', 'this.id', camel)}`"]
        extra = []
        out: dict = {"name": op.name, "returns": f'Schemas["{op.answer}"]' if op.answer else "void"}
        out["answers"] = bool(op.answer)
        if op.query:
            out["options"] = f"{op.id[0].upper()}{op.id[1:]}Options"
            out["fields"] = []
            sent = []
            for parameter in op.query:
                wire, name = parameter["name"], camel(ARGUMENTS.get(parameter["name"], parameter["name"]))
                joined = wire in COMMA_SEPARATED.get(op.id, ())
                field = {"name": name, "type": "string[]" if joined else f'Query<"{op.id}">["{wire}"]'}
                if "description" in parameter:
                    field["doc"] = self.comment(parameter["description"], "  ")
                out["fields"].append(field)
                sent.append(f"{wire}: opts.{name}" + ('?.join(",") || undefined' if joined else ""))
            arguments.append(f"opts: {out['options']} = {{}}")
            extra.append(f"query: {{ {', '.join(sent)} }}")
        if op.body:
            schema = self.contract["components"]["schemas"][op.body]
            if name := TYPESCRIPT_NAMED_BODIES.get(op.id):
                body = f'Schemas["{op.body}"]'
                fields = [
                    f'    {camel(field)}{"" if field in schema.get("required", []) else "?"}: {body}["{field}"];\n'
                    for field in schema["properties"]
                ]
                arguments.append(f"{name}: {{\n{''.join(fields)}  }}")
                sent = ", ".join(f"{field}: {name}.{camel(field)}" for field in schema["properties"])
                extra.append(f"body: {{ {sent} }}")
            else:
                optional = "properties" in schema and not schema.get("required")
                name = "doc" if op.id == "putVmPolicies" else "request"
                default = " = {}" if optional and op.http == "POST" else ""
                taken = f'Schemas["{op.body}"] | {out["returns"]}' if op.http == "PUT" else f'Schemas["{op.body}"]'
                arguments.append(f"{name}: {taken}{default}")
                extra.append(f"body: {name}")
        if op.control:
            extra.append("control: true")
        if extra:
            call.append(f"{{ {', '.join(extra)} }}")
        out["signature"] = ", ".join(arguments)
        out["doc"] = self.comment(op.description, "  ")
        out["call"] = f"this._call({', '.join(call)})"
        if op.rows:
            item = self.contract["components"]["schemas"][op.answer]["properties"][op.rows]["items"]["$ref"]
            out["pages"] = {
                "name": rows_method(op),
                "list": op.name,
                "item": f'Schemas["{item.rsplit("/", 1)[1]}"]',
                "rows": op.rows,
                "query_in_cursor": op.id in QUERY_IN_CURSOR,
            }
        return out


def methods(contract: dict, op: Operation) -> dict:
    """The operation's method in each language, on the class it belongs to."""
    owner = "vm" if op.on_vm else "client"
    out = {}
    if op.id not in WRAPPED - {"listVms"}:  # `_vm_list` makes the handles
        out[f"x-python-{owner}"] = PythonMethods(contract).method(op)
    if op.id not in WRAPPED:
        out[f"x-typescript-{owner}"] = TypeScriptMethods(contract).method(op)
    return out
