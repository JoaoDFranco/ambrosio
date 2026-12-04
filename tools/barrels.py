#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Deterministic public API barrel generator for Ambrosio workspace packages.

Invoked as ``python3 tools/barrels.py --root . [--check]`` (stdlib only, Python >=3.11).
Tests: ``python3 -m unittest discover -s tools -p "test_*.py"``.

Run after changing a package's public exports; ``--check`` fails when a barrel is out of date.
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import sys
import tempfile
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

ADAPTER_SUBPATHS = frozenset(
    {
        "postgres",
        "tickets",
        "github",
        "harnesses",
        "git",
        "slack",
        "signals",
        "models",
        "local-models",
        "eval",
        "secrets",
        "system",
        "fs",
        "docker",
        "sql",
        "sidecar",
        "skill-gate",
    }
)

BROWSER_SAFE_PACKAGES = frozenset({"kernel", "schemas"})

EXPORT_FUNC = re.compile(
    r"^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[\(<]",
    re.MULTILINE,
)
EXPORT_CONST_BINDING = re.compile(
    r"^export\s+(?:declare\s+)?(?:const|let|var)\s+",
    re.MULTILINE,
)
EXPORT_DESTRUCT = re.compile(
    r"^export\s+(?:declare\s+)?(?:const|let|var)\s+\{([^}]+)\}",
    re.MULTILINE,
)
EXPORT_CLASS = re.compile(
    r"^export\s+(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
EXPORT_TYPE_KW = re.compile(
    r"^export\s+type\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
EXPORT_INTERFACE = re.compile(
    r"^export\s+interface\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
EXPORT_TYPE_BLOCK_FROM = re.compile(
    r"^export\s+type\s*\{([^}]*)\}\s*from\s+(['\"])([^'\"]+)\2",
    re.MULTILINE,
)
EXPORT_NAMED_BLOCK_FROM = re.compile(
    r"^export\s+(?!type\s*\{)(?:type\s+)?\{([^}]*)\}\s*from\s+(['\"])([^'\"]+)\2",
    re.MULTILINE,
)
EXPORT_TYPE_BLOCK_LOCAL = re.compile(
    r"^export\s+type\s*\{([^}]*)\}\s*;",
    re.MULTILINE,
)
EXPORT_NAMED_BLOCK_LOCAL = re.compile(
    r"^export\s+(?!type\s*\{)(?:type\s+)?\{([^}]*)\}\s*;",
    re.MULTILINE,
)
EXPORT_LINE = re.compile(r"^export\s+", re.MULTILINE)
EXPORT_RECOGNIZED = re.compile(
    r"^export\s+(?:"
    r"(?:async\s+)?function\s+|"
    r"(?:declare\s+)?(?:const|let|var)\s+|"
    r"(?:declare\s+)?(?:abstract\s+)?class\s+|"
    r"type\s+[A-Za-z_$]|"
    r"interface\s+|"
    r"type\s*\{|"
    r"\{"
    r")",
    re.MULTILINE,
)
NODE_IMPORT = re.compile(r"""(?:from|import)\s+(['"])node:[^'"]+\1""")


@dataclass(frozen=True)
class ExportSymbol:
    name: str
    kind: str  # "value" | "type"


@dataclass
class RunResult:
    ok: bool
    errors: list[str] = field(default_factory=list)
    written: list[Path] = field(default_factory=list)


@dataclass(frozen=True)
class BarrelTarget:
    package_dir: Path
    package_name: str
    export_key: str
    barrel_path: Path
    kind: str  # root | testing | adapter


def strip_comments(source: str) -> str:
    """Drop comments; mask template and regex literals so their bodies never scan as code.

    Quoted strings stay verbatim (``from 'spec'`` needs them); templates become an empty
    template and regex literals become ``0``.
    """
    out: list[str] = []
    i = 0
    n = len(source)
    prev = ""
    while i < n:
        ch = source[i]
        if ch in "'\"`":
            end = _skip_literal(source, i, prev)
            if end is None:  # pragma: no cover - quote chars always yield a literal
                raise ValueError("unclosed string literal")
            out.append("``" if ch == "`" else source[i:end])
            i = end
            prev = "a"
            continue
        if ch == "/" and not source.startswith(("//", "/*"), i):
            try:
                end = _skip_literal(source, i, prev)
            except ValueError:
                end = None
            if end is not None:
                out.append("0")
                i = end
                prev = "a"
                continue
        if source.startswith("//", i):
            while i < n and source[i] != "\n":
                i += 1
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            if end == -1:
                raise ValueError("unclosed block comment")
            i = end + 2
            continue
        out.append(ch)
        if not ch.isspace():
            prev = ch
        i += 1
    return "".join(out)


def is_contracted_export_key(export_key: str) -> bool:
    if export_key in (".", "./testing"):
        return True
    if export_key.startswith("./"):
        return export_key[2:] in ADAPTER_SUBPATHS
    return False


def subpath_dir_exclusions(exports: dict[str, object]) -> frozenset[str]:
    excluded: set[str] = set()
    for key, target in exports.items():
        if key == "." or not isinstance(target, str) or not target.startswith("./"):
            continue
        rel = PurePosixPath(target.lstrip("./"))
        if len(rel.parts) >= 2 and rel.parts[0] == "src":
            excluded.add(rel.parts[1])
    return frozenset(excluded)


BINDING_IDENT = re.compile(r"[A-Za-z_$][\w$]*")
_OPENERS = {"(": ")", "[": "]", "{": "}"}


_REGEX_PREV = frozenset("=(,:[!&|?{};+-*%<>~^")
_CONTINUE_END = frozenset("=,+-*/%&|^?:.<(")
_CONTINUE_START = frozenset(",.?:+-*/=&|)]}<>%^")


def _skip_literal(text: str, i: int, prev: str) -> int | None:
    """Index after the string/template/regex literal starting at ``i``, else None."""
    n = len(text)
    ch = text[i]
    if ch in "'\"":
        j = i + 1
        while j < n and text[j] != ch:
            if text[j] == "\\":
                j += 1
            elif text[j] == "\n":
                raise ValueError("unclosed string literal")
            j += 1
        if j >= n:
            raise ValueError("unclosed string literal")
        return j + 1
    if ch == "`":
        j = i + 1
        while j < n:
            c = text[j]
            if c == "\\":
                j += 2
                continue
            if c == "`":
                return j + 1
            if c == "$" and text.startswith("${", j):
                j = _skip_braced(text, j + 2)
                continue
            j += 1
        raise ValueError("unclosed template literal")
    if ch == "/" and (prev == "" or prev in _REGEX_PREV):
        j = i + 1
        in_class = False
        while j < n:
            c = text[j]
            if c == "\n":
                break
            if c == "\\":
                j += 2
                continue
            if c == "[":
                in_class = True
            elif c == "]":
                in_class = False
            elif c == "/" and not in_class:
                return j + 1
            j += 1
        raise ValueError("unclosed regex literal")
    return None


def _skip_braced(text: str, i: int) -> int:
    """Index after the ``}`` closing a ``${`` whose body starts at ``i``."""
    depth = 1
    prev = ""
    n = len(text)
    while i < n:
        end = _skip_literal(text, i, prev)
        if end is not None:
            i = end
            prev = "a"
            continue
        ch = text[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        if not ch.isspace():
            prev = ch
        i += 1
    raise ValueError("unclosed template literal")


def _generic_closes(text: str, i: int) -> bool:
    """True when the ``<`` at ``i`` has a matching ``>`` before ``;``/newline/stray ``=``."""
    depth = 0
    n = len(text)
    j = i
    while j < n:
        c = text[j]
        if c == "<":
            depth += 1
        elif c == ">":
            if text[j - 1] != "=":
                depth -= 1
                if depth == 0:
                    return True
        elif c in ";\n":
            return False
        elif c == "=" and not text.startswith("=>", j):
            return False
        j += 1
    return False


def scan_declarators(text: str, start: int) -> list[str]:
    """Split declarators from ``start`` through the terminating ``;`` (or ASI newline).

    Top-level commas only; strings, templates and regex literals are skipped.
    """
    parts: list[str] = []
    depth = 0
    angle = 0
    init_angle = 0
    in_init = False
    prev = ""
    seg = start
    i = start
    n = len(text)
    while i < n:
        end = _skip_literal(text, i, prev)
        if end is not None:
            i = end
            prev = "a"
            continue
        ch = text[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == ";" and depth <= 0:
            break
        elif ch == "\n" and depth == 0 and angle == 0 and prev and prev not in _CONTINUE_END:
            j = i + 1
            while j < n and text[j].isspace():
                j += 1
            if j >= n or text[j] not in _CONTINUE_START:
                break
        elif ch == "<" and not in_init and depth == 0:
            angle += 1
        elif ch == ">" and not in_init and depth == 0 and angle > 0:
            if text[i - 1] != "=":
                angle -= 1
        elif (
            ch == "<"
            and in_init
            and depth == 0
            and i > start
            and (text[i - 1].isalnum() or text[i - 1] in "_$>" or prev == "=")
            and (init_angle > 0 or _generic_closes(text, i))
        ):
            init_angle += 1
        elif ch == ">" and in_init and depth == 0 and init_angle > 0:
            if text[i - 1] != "=":
                init_angle -= 1
        elif ch == "=" and depth == 0 and angle == 0 and not in_init:
            if i + 1 < n and text[i + 1] == ">":
                prev = ">"
                i += 2
                continue
            in_init = True
        elif ch == "," and depth == 0 and angle == 0 and init_angle == 0:
            parts.append(text[seg:i])
            seg = i + 1
            in_init = False
        if not ch.isspace():
            prev = ch
        i += 1
    parts.append(text[seg:i])
    return parts


def parse_binding_names(parts: list[str]) -> list[str]:
    """Identifier of each declarator; raises ValueError on invalid bindings."""
    names: list[str] = []
    for segment in parts:
        token = segment.strip()
        if not token:
            continue
        match = BINDING_IDENT.match(token)
        if match is None:
            raise ValueError(f"invalid binding: {token!r}")
        tail = token[match.end() :].lstrip()
        if tail and tail[0] not in ":=!":
            raise ValueError(f"invalid binding: {token!r}")
        names.append(match.group(0))
    if not names:
        raise ValueError("invalid binding: empty declaration")
    return names


def parse_export_clause(clause: str) -> list[tuple[str, str]]:
    parts = [p.strip() for p in clause.split(",") if p.strip()]
    symbols: list[tuple[str, str]] = []
    for part in parts:
        kind = "value"
        token = part
        if token.startswith("type "):
            kind = "type"
            token = token[5:].strip()
        if " as " in token:
            _, exported = token.split(" as ", 1)
            token = exported.strip()
        if token == "default":
            raise ValueError(f"export clause cannot export default: {part!r}")
        if token:
            symbols.append((token, kind))
    return symbols


def parse_ts_exports(source: str) -> tuple[list[ExportSymbol], list[str]]:
    try:
        cleaned = strip_comments(source)
    except ValueError as exc:
        return [], [str(exc)]
    found: dict[str, str] = {}
    errors: list[str] = []
    covered: set[int] = set()

    def clause(text: str) -> list[tuple[str, str]]:
        try:
            return parse_export_clause(text)
        except ValueError as exc:
            errors.append(str(exc))
            return []

    def destruct(text: str) -> list[str]:
        names: list[str] = []
        for item in text.split(","):
            token = item.strip()
            if not token:
                continue
            if BINDING_IDENT.fullmatch(token) is None:
                errors.append(f"unsupported destructuring export: {token!r}")
                continue
            names.append(token)
        return names

    def add(name: str, kind: str) -> None:
        if kind == "value" or found.get(name) != "value":
            found[name] = kind

    for pattern, kind in (
        (EXPORT_TYPE_KW, "type"),
        (EXPORT_INTERFACE, "type"),
        (EXPORT_FUNC, "value"),
        (EXPORT_CLASS, "value"),
    ):
        for match in pattern.finditer(cleaned):
            add(match.group(1), kind)
            covered.add(match.start())

    for match in EXPORT_DESTRUCT.finditer(cleaned):
        for name in destruct(match.group(1)):
            add(name, "value")
        covered.add(match.start())
        try:
            rest = scan_declarators(cleaned, match.end())[1:]
            names = parse_binding_names(rest) if any(p.strip() for p in rest) else []
        except ValueError as exc:
            errors.append(str(exc))
            continue
        for name in names:
            add(name, "value")

    for match in EXPORT_CONST_BINDING.finditer(cleaned):
        if cleaned[match.end() : match.end() + 1] == "{":
            continue
        try:
            names = parse_binding_names(scan_declarators(cleaned, match.end()))
        except ValueError as exc:
            errors.append(str(exc))
            covered.add(match.start())
            continue
        for name in names:
            add(name, "value")
        covered.add(match.start())

    for pattern in (EXPORT_TYPE_BLOCK_FROM, EXPORT_TYPE_BLOCK_LOCAL):
        for match in pattern.finditer(cleaned):
            for name, _kind in clause(match.group(1)):
                add(name, "type")
            covered.add(match.start())

    for pattern in (EXPORT_NAMED_BLOCK_FROM, EXPORT_NAMED_BLOCK_LOCAL):
        for match in pattern.finditer(cleaned):
            for name, kind in clause(match.group(1)):
                add(name, kind)
            covered.add(match.start())

    for match in EXPORT_LINE.finditer(cleaned):
        line_start = cleaned.rfind("\n", 0, match.start()) + 1
        line_end = cleaned.find("\n", match.start())
        if line_end == -1:
            line_end = len(cleaned)
        line = cleaned[line_start:line_end].strip()
        if not EXPORT_RECOGNIZED.match(line):
            errors.append(f"unrecognized export: {line!r}")
        elif match.start() not in covered:
            errors.append(f"export contributes no symbol: {line!r}")

    symbols = [ExportSymbol(name, kind) for name, kind in sorted(found.items())]
    return symbols, errors


def is_test_file(path: Path) -> bool:
    stem = path.name
    return stem.endswith(".test.ts") or stem.endswith(".test.tsx")


def is_fixture_path(rel: PurePosixPath) -> bool:
    parts = rel.parts
    return "fixtures" in parts or "golden" in parts


def relative_specifier(barrel_path: Path, module_path: Path) -> str:
    barrel_dir = barrel_path.parent
    rel = module_path.relative_to(barrel_dir).with_suffix("")
    return "./" + rel.as_posix()


def classify_export(export_key: str) -> str:
    if export_key == "./testing":
        return "testing"
    if export_key.startswith("./") and export_key[2:] in ADAPTER_SUBPATHS:
        return "adapter"
    return "root"


def discover_targets(root: Path) -> list[BarrelTarget]:
    packages_dir = root / "packages"
    if not packages_dir.is_dir():
        return []
    targets: list[BarrelTarget] = []
    for pkg_json in sorted(packages_dir.glob("*/package.json")):
        pkg_dir = pkg_json.parent
        data = json.loads(pkg_json.read_text(encoding="utf-8"))
        exports = data.get("exports")
        if not isinstance(exports, dict):
            continue
        package_name = str(data.get("name", pkg_dir.name))
        for export_key, target in sorted(exports.items()):
            if not isinstance(target, str) or not target.startswith("./"):
                continue
            if not is_contracted_export_key(export_key):
                continue
            barrel_path = (pkg_dir / target).resolve()
            try:
                barrel_path.relative_to(pkg_dir.resolve())
            except ValueError:
                continue
            kind = classify_export(export_key)
            targets.append(
                BarrelTarget(
                    package_dir=pkg_dir,
                    package_name=package_name,
                    export_key=export_key,
                    barrel_path=barrel_path,
                    kind=kind,
                )
            )
    return targets


def scan_sources(
    target: BarrelTarget,
    *,
    subpath_exclusions: frozenset[str],
    apply_excludes: bool = True,
) -> list[Path]:
    src_root = target.package_dir / "src"
    if not src_root.is_dir():
        return []
    pkg_resolved = target.package_dir.resolve()
    files: list[Path] = []
    excludes = (
        load_barrel_excludes(target.package_dir / "package.json") if apply_excludes else []
    )
    for path in sorted(src_root.rglob("*.ts")):
        if path.suffix != ".ts":
            continue
        pkg_rel = path.relative_to(target.package_dir).as_posix()
        if any(fnmatch.fnmatchcase(pkg_rel, pattern) for pattern in excludes):
            continue
        try:
            path.resolve().relative_to(pkg_resolved)
        except ValueError:
            continue
        if is_test_file(path):
            continue
        if path.resolve() == target.barrel_path.resolve():
            continue
        rel = PurePosixPath(path.relative_to(src_root).as_posix())
        if is_fixture_path(rel):
            continue
        if target.kind == "root":
            if "testing" in rel.parts:
                continue
            first = rel.parts[0] if rel.parts else ""
            if first in subpath_exclusions:
                continue
            if target.package_dir.name == "adapters" and first in ADAPTER_SUBPATHS:
                continue
        elif target.kind == "testing":
            if "testing" not in rel.parts:
                continue
            try:
                path.resolve().relative_to(target.barrel_path.parent.resolve())
            except ValueError:
                continue
        elif target.kind == "adapter":
            if "testing" in rel.parts:
                continue
            sub = target.export_key[2:]
            if rel.parts:
                if rel.parts[0] != sub:
                    continue
            else:
                continue
        files.append(path)
    return files


def load_barrel_excludes(pkg_json: Path) -> list[str]:
    """Glob patterns (relative to the package) for sources that stay out of generated barrels."""
    if not pkg_json.is_file():
        return []
    data = json.loads(pkg_json.read_text(encoding="utf-8"))
    ambrosio = data.get("ambrosio")
    if not isinstance(ambrosio, dict):
        return []
    excludes = ambrosio.get("barrelExclude")
    if not isinstance(excludes, list):
        return []
    return [
        item[2:] if item.startswith("./") else item
        for item in excludes
        if isinstance(item, str) and item.strip("/ .") != ""
    ]


def load_barrel_owners(pkg_json: Path) -> dict[str, str]:
    data = json.loads(pkg_json.read_text(encoding="utf-8"))
    ambrosio = data.get("ambrosio")
    if not isinstance(ambrosio, dict):
        return {}
    owners = ambrosio.get("barrelOwners")
    if not isinstance(owners, dict):
        return {}
    out: dict[str, str] = {}
    for name, mod in owners.items():
        if isinstance(name, str) and isinstance(mod, str):
            out[name] = mod
    return out


def normalize_owner_spec(owner: str) -> str:
    spec = owner if owner.startswith("./") else "./" + owner.lstrip("./")
    if spec.endswith(".ts"):
        spec = spec[:-3]
    return spec


def owner_barrel_spec(owner: str, barrel_path: Path, package_dir: Path) -> str:
    spec = owner.strip()
    if not spec.startswith("./"):
        spec = "./" + spec.lstrip("./")
    owner_path = (package_dir / spec.lstrip("./")).resolve()
    try:
        owner_path.relative_to(package_dir.resolve())
    except ValueError:
        return normalize_owner_spec(owner)
    if owner_path.suffix != ".ts":
        owner_path = owner_path.with_suffix(".ts")
    try:
        return relative_specifier(barrel_path, owner_path)
    except ValueError:
        # Owner lies outside the barrel directory: keep the raw spec so the caller
        # reports "not among" instead of crashing.
        return normalize_owner_spec(owner)


def module_has_node_import(source: str) -> bool:
    return NODE_IMPORT.search(source) is not None


def load_exports_map(pkg_json: Path) -> dict[str, object]:
    data = json.loads(pkg_json.read_text(encoding="utf-8"))
    exports = data.get("exports")
    if isinstance(exports, dict):
        return exports
    return {}


def collect_exports(
    target: BarrelTarget,
    owners: dict[str, str],
    exports_map: dict[str, object],
) -> tuple[dict[str, list[ExportSymbol]], list[str]]:
    errors: list[str] = []
    by_module: dict[str, list[ExportSymbol]] = {}
    name_sources: dict[str, list[tuple[str, Path]]] = defaultdict(list)
    subpath_exclusions = subpath_dir_exclusions(exports_map)

    for module_path in scan_sources(target, subpath_exclusions=subpath_exclusions):
        source = module_path.read_text(encoding="utf-8")
        if (
            target.kind == "root"
            and target.package_dir.name in BROWSER_SAFE_PACKAGES
            and module_has_node_import(source)
        ):
            rel_mod = module_path.relative_to(target.package_dir)
            errors.append(
                f"{target.package_name}: browser-safe barrel cannot include "
                f"{rel_mod.as_posix()} (node: built-in import)"
            )
        symbols, parse_errors = parse_ts_exports(source)
        for err in parse_errors:
            rel_mod = module_path.relative_to(target.package_dir)
            errors.append(f"{target.package_name}: {rel_mod.as_posix()}: {err}")
        if not symbols:
            continue
        spec = relative_specifier(target.barrel_path, module_path)
        by_module[spec] = symbols
        for sym in symbols:
            name_sources[sym.name].append((spec, module_path))

    collisions: dict[str, list[str]] = {}
    for name, sources in name_sources.items():
        specs = sorted({spec for spec, _ in sources})
        if len(specs) > 1:
            collisions[name] = specs

    if collisions:
        for name, specs in sorted(collisions.items()):
            owner = owners.get(name)
            if owner:
                owner_spec = owner_barrel_spec(
                    owner, target.barrel_path, target.package_dir
                )
                if owner_spec not in specs:
                    errors.append(
                        f"{target.package_name}: barrelOwners[{name!r}] points to "
                        f"{owner!r}, not among {specs}"
                    )
                continue
            errors.append(
                f"{target.package_name}: export name collision for {name!r}: "
                + ", ".join(specs)
            )

    if errors:
        return {}, errors

    filtered: dict[str, list[ExportSymbol]] = {}
    for spec, symbols in sorted(by_module.items()):
        kept: list[ExportSymbol] = []
        for sym in symbols:
            sources = name_sources[sym.name]
            specs = {s for s, _ in sources}
            if len(specs) > 1:
                owner = owners.get(sym.name)
                if owner and spec != owner_barrel_spec(
                    owner, target.barrel_path, target.package_dir
                ):
                    continue
            kept.append(sym)
        if kept:
            filtered[spec] = kept
    return filtered, errors


def render_barrel(package_name: str, exports_by_module: dict[str, list[ExportSymbol]]) -> str:
    lines = [
        "// SPDX-License-Identifier: Apache-2.0",
        f"// Generated by tools/barrels.py for {package_name}.",
        "// Public API barrel; do not edit.",
        "",
    ]
    if not exports_by_module:
        lines.append("export {};")
        lines.append("")
        return "\n".join(lines)

    for spec in sorted(exports_by_module):
        symbols = exports_by_module[spec]
        values = sorted(s.name for s in symbols if s.kind == "value")
        types = sorted(s.name for s in symbols if s.kind == "type")
        if values:
            joined = ", ".join(values)
            lines.append(f"export {{ {joined} }} from '{spec}';")
        if types:
            joined = ", ".join(types)
            lines.append(f"export type {{ {joined} }} from '{spec}';")
    lines.append("")
    return "\n".join(lines)


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.replace(tmp_path, path)
    except OSError:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def generate_all(root: Path) -> tuple[dict[Path, str], list[str]]:
    pending: dict[Path, str] = {}
    errors: list[str] = []
    for target in discover_targets(root):
        pkg_json = target.package_dir / "package.json"
        owners = load_barrel_owners(pkg_json)
        exports_map = load_exports_map(pkg_json)
        exports_by_module, target_errors = collect_exports(target, owners, exports_map)
        if target_errors:
            errors.extend(target_errors)
            continue
        pending[target.barrel_path] = render_barrel(target.package_name, exports_by_module)
    if errors:
        return {}, errors
    return pending, errors


GENERATED_HEADER = "// Generated by tools/barrels.py for "


def scope_exports_anything(target: BarrelTarget) -> bool:
    """True when a non-test module in the barrel's scope has an export, ignoring barrelExclude."""
    exports_map = load_exports_map(target.package_dir / "package.json")
    for module_path in scan_sources(
        target,
        subpath_exclusions=subpath_dir_exclusions(exports_map),
        apply_excludes=False,
    ):
        if EXPORT_LINE.search(module_path.read_text(encoding="utf-8")):
            return True
    return False


def structural_errors(root: Path, pending: dict[Path, str]) -> list[str]:
    """Problems between the ``exports`` maps and the barrels on disk (check mode only)."""
    errors: list[str] = []
    targets = {target.barrel_path: target for target in discover_targets(root)}
    for path in sorted(pending):
        target = targets.get(path)
        if target is None:
            continue
        generated_empty = pending[path].rstrip("\n").endswith("export {};")
        existing_empty = (
            path.is_file()
            and "export {};" in path.read_text(encoding="utf-8")
            and " from '" not in path.read_text(encoding="utf-8")
        )
        if (generated_empty or existing_empty) and scope_exports_anything(target):
            errors.append(f"empty barrel {path.relative_to(root)}: package exports modules")

    pending_paths = {path.resolve() for path in pending}
    packages_dir = root / "packages"
    for pkg_json in sorted(packages_dir.glob("*/package.json")):
        pkg_dir = pkg_json.parent
        exports = load_exports_map(pkg_json)
        for export_key, target in sorted(exports.items()):
            if not isinstance(target, str) or not target.startswith("./"):
                continue
            if is_contracted_export_key(export_key):
                continue
            if not (pkg_dir / target).is_file():
                errors.append(
                    f"{pkg_json.relative_to(root)}: exports entry {export_key!r} has no barrel {target}"
                )
        candidates = [pkg_dir / "src" / "index.ts", pkg_dir / "src" / "testing" / "index.ts"]
        candidates += [pkg_dir / "src" / sub / "index.ts" for sub in sorted(ADAPTER_SUBPATHS)]
        for candidate in candidates:
            if not candidate.is_file() or candidate.resolve() in pending_paths:
                continue
            head = candidate.read_text(encoding="utf-8").splitlines()[:3]
            if any(line.startswith(GENERATED_HEADER) for line in head):
                errors.append(
                    f"{candidate.relative_to(root)}: generated barrel has no exports entry"
                )
    return errors


def run(root: Path, *, check: bool = False) -> RunResult:
    root = root.resolve()
    pending, errors = generate_all(root)
    if errors:
        return RunResult(ok=False, errors=errors)
    if check:
        errors = structural_errors(root, pending)
        if errors:
            return RunResult(ok=False, errors=errors)

    written: list[Path] = []
    for path in sorted(pending):
        content = pending[path]
        if check:
            if not path.is_file():
                return RunResult(
                    ok=False,
                    errors=[f"missing generated barrel {path.relative_to(root)}"],
                )
            existing = path.read_text(encoding="utf-8")
            if existing != content:
                return RunResult(
                    ok=False,
                    errors=[f"barrel drift {path.relative_to(root)}"],
                )
        else:
            atomic_write_text(path, content)
            written.append(path)
    return RunResult(ok=True, written=written)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=Path("."),
        help="Ambrosio repository root (default: .)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify barrels match generator output without writing",
    )
    args = parser.parse_args(argv)
    result = run(args.root, check=args.check)
    for err in result.errors:
        print(err, file=sys.stderr)
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
