# SPDX-License-Identifier: Apache-2.0
"""Unit tests for tools/barrels.py."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import barrels


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class BarrelsTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tempdir.name)
        self.packages = self.root / "packages"
        self.packages.mkdir()

    def tearDown(self) -> None:
        self.tempdir.cleanup()

    def pkg(self, name: str, exports: dict[str, str], extra: dict | None = None) -> Path:
        pkg_dir = self.packages / name
        pkg_dir.mkdir(parents=True, exist_ok=True)
        manifest: dict = {
            "name": f"@ambrosio/{name}",
            "private": True,
            "type": "module",
            "exports": exports,
        }
        if extra:
            manifest.update(extra)
        write(pkg_dir / "package.json", json.dumps(manifest, indent=2) + "\n")
        return pkg_dir

    def run_gen(self, check: bool = False) -> barrels.RunResult:
        return barrels.run(self.root, check=check)

    def test_empty_package_header_and_export_block(self) -> None:
        self.pkg("empty", {".": "./src/index.ts"})
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        barrel = self.packages / "empty" / "src" / "index.ts"
        self.assertTrue(barrel.is_file())
        text = barrel.read_text(encoding="utf-8")
        self.assertEqual(
            text.splitlines()[0], "// SPDX-License-Identifier: Apache-2.0"
        )
        self.assertIn("tools/barrels.py", text)
        self.assertIn("@ambrosio/empty", text)
        self.assertIn("export {};", text)

    def test_nested_modules_sorted_named_exports(self) -> None:
        pkg = self.pkg("nested", {".": "./src/index.ts"})
        write(
            pkg / "src" / "nested" / "leaf.ts",
            "export function zebra(): void {}\nexport type Zebra = string;\n",
        )
        write(pkg / "src" / "root.ts", "export const alpha = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { alpha } from './root';", text)
        self.assertIn("export { zebra } from './nested/leaf';", text)
        self.assertIn("export type { Zebra } from './nested/leaf';", text)
        root_pos = text.index("./root")
        leaf_pos = text.index("./nested/leaf")
        self.assertLess(leaf_pos, root_pos)

    def test_type_only_export_block(self) -> None:
        pkg = self.pkg("types", {".": "./src/index.ts"})
        write(
            pkg / "src" / "models.ts",
            "export interface User { id: string }\nexport type UserId = string;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export type { User, UserId } from './models';", text)
        self.assertNotIn("export { User", text)

    def test_excludes_tests_and_testing_from_root(self) -> None:
        pkg = self.pkg("app-platform", {".": "./src/index.ts", "./testing": "./src/testing/index.ts"})
        write(pkg / "src" / "live.ts", "export const LIVE = true;\n")
        write(pkg / "src" / "live.test.ts", "export const LEAK = true;\n")
        write(pkg / "src" / "testing" / "fake.ts", "export const FAKE = true;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        root = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        testing = (pkg / "src" / "testing" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("LIVE", root)
        self.assertNotIn("LEAK", root)
        self.assertNotIn("FAKE", root)
        self.assertIn("FAKE", testing)
        self.assertNotIn("LIVE", testing)

    def test_adapter_subpath_barrel_excludes_sibling_subpaths(self) -> None:
        pkg = self.pkg(
            "adapters",
            {
                ".": "./src/index.ts",
                "./postgres": "./src/postgres/index.ts",
                "./github": "./src/github/index.ts",
                "./tickets": "./src/tickets/index.ts",
            },
        )
        write(pkg / "src" / "shared.ts", "export const SHARED = 1;\n")
        write(pkg / "src" / "postgres" / "db.ts", "export const PG = 1;\n")
        write(pkg / "src" / "github" / "client.ts", "export const GITHUB = 1;\n")
        write(pkg / "src" / "tickets" / "codec.ts", "export const CODEC = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        root = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        pg = (pkg / "src" / "postgres" / "index.ts").read_text(encoding="utf-8")
        github = (pkg / "src" / "github" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("SHARED", root)
        self.assertNotIn("PG", root)
        self.assertNotIn("GITHUB", root)
        self.assertNotIn("CODEC", root)
        self.assertIn("PG", pg)
        self.assertNotIn("GITHUB", pg)
        self.assertIn("GITHUB", github)
        tickets = (pkg / "src" / "tickets" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("CODEC", tickets)
        self.assertNotIn("GITHUB", tickets)

    def test_collision_reports_both_sources_and_writes_nothing(self) -> None:
        pkg = self.pkg("collide", {".": "./src/index.ts"})
        write(pkg / "src" / "a.ts", "export const Same = 1;\n")
        write(pkg / "src" / "b.ts", "export const Same = 2;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertGreaterEqual(len(result.errors), 1)
        joined = "\n".join(result.errors)
        self.assertIn("Same", joined)
        self.assertIn("./a", joined)
        self.assertIn("./b", joined)
        self.assertFalse((pkg / "src" / "index.ts").exists())

    def test_collision_resolved_by_barrel_owner_mapping(self) -> None:
        pkg = self.pkg(
            "owned",
            {".": "./src/index.ts"},
            extra={"ambrosio": {"barrelOwners": {"Same": "./src/a.ts"}}},
        )
        write(pkg / "src" / "a.ts", "export const Same = 1;\n")
        write(pkg / "src" / "b.ts", "export const Same = 2;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { Same } from './a';", text)
        self.assertNotIn("./b", text)

    def test_barrel_exclude_keeps_directories_out_of_barrels(self) -> None:
        pkg = self.pkg(
            "excl",
            {".": "./src/index.ts"},
            extra={"ambrosio": {"barrelExclude": ["./src/vendor/*"]}},
        )
        write(pkg / "src" / "public.ts", "export const PUBLIC = 1;\n")
        write(pkg / "src" / "vendor" / "hidden.ts", "export const HIDDEN = 1;\n")
        write(pkg / "src" / "vendorish.ts", "export const NEAR = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("PUBLIC", text)
        self.assertIn("NEAR", text)
        self.assertNotIn("HIDDEN", text)

    def test_idempotent_regeneration(self) -> None:
        pkg = self.pkg("idem", {".": "./src/index.ts"})
        write(pkg / "src" / "one.ts", "export const ONE = 1;\n")
        first = self.run_gen()
        self.assertTrue(first.ok, first.errors)
        path = pkg / "src" / "index.ts"
        before = path.read_bytes()
        second = self.run_gen()
        self.assertTrue(second.ok, second.errors)
        self.assertEqual(before, path.read_bytes())

    def test_check_mode_detects_drift(self) -> None:
        pkg = self.pkg("check", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export const X = 1;\n")
        gen = self.run_gen()
        self.assertTrue(gen.ok, gen.errors)
        path = pkg / "src" / "index.ts"
        path.write_text(path.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        drift = self.run_gen(check=True)
        self.assertFalse(drift.ok)

    def test_kernel_rejects_node_builtin_reach(self) -> None:
        pkg = self.pkg("kernel", {".": "./src/index.ts"})
        write(pkg / "src" / "pure.ts", "export const OK = 1;\n")
        write(pkg / "src" / "nodey.ts", "import fs from 'node:fs';\nexport const BAD = fs;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertTrue(any("node:" in err for err in result.errors))

    def test_schemas_rejects_node_builtin_reach(self) -> None:
        pkg = self.pkg("schemas", {".": "./src/index.ts"})
        write(pkg / "src" / "runtime.ts", "import 'node:crypto';\nexport const X = 1;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)

    def test_fixture_directory_excluded(self) -> None:
        pkg = self.pkg("fixtures", {".": "./src/index.ts"})
        write(pkg / "src" / "ok.ts", "export const OK = 1;\n")
        write(pkg / "src" / "fixtures" / "data.ts", "export const FIX = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("OK", text)
        self.assertNotIn("FIX", text)

    def test_non_contracted_subpath_barrel_not_generated(self) -> None:
        pkg = self.pkg(
            "schemas",
            {
                ".": "./src/index.ts",
                "./common": "./src/common/index.ts",
            },
        )
        write(pkg / "src" / "root.ts", "export const ROOT = 1;\n")
        write(pkg / "src" / "common" / "types.ts", "export type Common = string;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        root = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("ROOT", root)
        self.assertNotIn("Common", root)
        self.assertFalse((pkg / "src" / "common" / "index.ts").exists())

    def test_local_reexport_and_comma_const_exports(self) -> None:
        pkg = self.pkg("forms", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const one = 1, two = 2;\n"
            "export { one as renamed };\n"
            "export type { two as TwoAlias };\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { one, renamed, two } from './mod';", text)
        self.assertIn("export type { TwoAlias } from './mod';", text)

    def test_dot_relative_reexport_parsed(self) -> None:
        pkg = self.pkg("reexp", {".": "./src/index.ts"})
        write(pkg / "src" / "bridge.ts", "export { bridged } from './inner';\n")
        write(pkg / "src" / "inner.ts", "export const bridged = 1;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertTrue(any("bridged" in err for err in result.errors))

    def test_adapter_barrel_excludes_testing_helpers(self) -> None:
        pkg = self.pkg("adapters", {".": "./src/index.ts", "./postgres": "./src/postgres/index.ts"})
        write(pkg / "src" / "postgres" / "live.ts", "export const PG = 1;\n")
        write(pkg / "src" / "postgres" / "testing" / "fake.ts", "export const FAKE = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        pg = (pkg / "src" / "postgres" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("PG", pg)
        self.assertNotIn("FAKE", pg)

    def test_barrel_owner_resolves_under_adapter_subpath(self) -> None:
        pkg = self.pkg(
            "adapters",
            {
                ".": "./src/index.ts",
                "./postgres": "./src/postgres/index.ts",
            },
            extra={"ambrosio": {"barrelOwners": {"Same": "./src/postgres/a.ts"}}},
        )
        write(pkg / "src" / "postgres" / "a.ts", "export const Same = 1;\n")
        write(pkg / "src" / "postgres" / "b.ts", "export const Same = 2;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        pg = (pkg / "src" / "postgres" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { Same } from './a';", pg)
        self.assertNotIn("./b", pg)

    def test_annotated_const_exports_use_leading_identifier(self) -> None:
        pkg = self.pkg("annot", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const ttl: number = 5, map: Record<string, number> = {}, "
            "fn = (a: number, b: number) => a;\n"
            "export let late: Map<string, number>;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { fn, late, map, ttl } from './mod';", text)

    def test_invalid_binding_fails(self) -> None:
        pkg = self.pkg("badbind", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export const [a, b] = [1, 2];\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertFalse((pkg / "src" / "index.ts").exists())

    def test_package_specifier_reexport_parsed(self) -> None:
        pkg = self.pkg("pkgre", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export { z } from 'zod';\nexport type { ZodType } from \"zod\";\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { z } from './mod';", text)
        self.assertIn("export type { ZodType } from './mod';", text)

    def test_recognized_export_without_symbol_fails(self) -> None:
        pkg = self.pkg("nosym", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export { a }\n")
        result = self.run_gen()
        self.assertFalse(result.ok)

    def test_value_kind_kept_when_type_reexport_same_name(self) -> None:
        pkg = self.pkg("kindmerge", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const Thing = 1;\nexport type { Thing as Thing };\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { Thing } from './mod';", text)
        self.assertNotIn("export type { Thing }", text)

    def test_adapter_dir_skip_only_in_adapters_package(self) -> None:
        pkg = self.pkg("other", {".": "./src/index.ts"})
        write(pkg / "src" / "git" / "util.ts", "export const GITU = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("GITU", text)

    def test_double_slash_in_string_keeps_later_declarators(self) -> None:
        pkg = self.pkg("strslash", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const url = 'http://x.test', second = 2;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { second, url } from './mod';", text)

    def test_multiline_and_regex_declarators(self) -> None:
        pkg = self.pkg("multi", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const a = 1,\n  b = 2,\n  c = {\n    x: 1, y: 2,\n  },\n  d = 4;\n"
            "export const re = /a,b/, afterRe = `x,${'y,z'}`, e = 5;\n"
            "export const f = 1\nexport const g = 2\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { a, afterRe, b, c, d, e, f, g, re } from './mod';", text)

    def test_export_inside_template_is_ignored(self) -> None:
        pkg = self.pkg("tmpl", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const doc = `\nexport const leaked = 1;\nexport bogus\n`;\n"
            "export const real = 2;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { doc, real } from './mod';", text)
        self.assertNotIn("leaked", text)

    def test_regex_with_double_slash_is_not_comment(self) -> None:
        pkg = self.pkg("rxslash", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const re = /https?:\\/\\//, after = 1, rx2 = /[/]\\//, last = 2;\n"
            "export const tail = 3;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { after, last, re, rx2, tail } from './mod';", text)

    def test_regex_literal_double_slash_unescaped_class(self) -> None:
        pkg = self.pkg("rxcls", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export const re = /[//]/, z = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { re, z } from './mod';", text)

    def test_non_identifier_declarator_fails(self) -> None:
        pkg = self.pkg("nonid", {".": "./src/index.ts"})
        for body in ("export const a = 1, [b] = [2];\n", "export const a = 1,\n  {b} = o;\n"):
            write(pkg / "src" / "mod.ts", body)
            self.assertFalse(self.run_gen().ok, body)

    def test_unclosed_string_or_block_comment_fails(self) -> None:
        for name, body in (("unstr", "export const a = 'x;\n"), ("uncmt", "/* x\nexport const a = 1;\n")):
            pkg = self.pkg(name, {".": "./src/index.ts"})
            write(pkg / "src" / "mod.ts", body)
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertEqual(len(result.errors), 2)

    def test_destructure_plain_ok_rename_fails(self) -> None:
        pkg = self.pkg("destr", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export const { a, b } = obj;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { a, b } from './mod';", text)
        for body in ("export const { a: b } = obj;\n", "export const { a = 1 } = obj;\n", "export const { ...r } = obj;\n"):
            write(pkg / "src" / "mod.ts", body)
            self.assertFalse(self.run_gen().ok, body)

    def test_declarators_after_destructuring_and_generic_commas(self) -> None:
        pkg = self.pkg("declist", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const { a } = obj, b = 1;\n"
            "export const m = new Map<string, number>(), c = 2;\n"
            "export const d: Record<string, number> = {}, e = 3;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { a, b, c, d, e, m } from './mod';", text)

    def test_generic_arrow_const_initializers(self) -> None:
        pkg = self.pkg("genarrow", {".": "./src/index.ts"})
        write(
            pkg / "src" / "mod.ts",
            "export const pair = <A, B>(a: A, b: B) => [a, b] as const;\n"
            "export const one = <T,>(x: T) => x, two = <K extends string, V>(k: K, v: V) => v;\n"
            "export const last = 1;\n",
        )
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("export { last, one, pair, two } from './mod';", text)

    def test_barrel_owner_outside_barrel_dir_errors_cleanly(self) -> None:
        pkg = self.pkg(
            "ownout",
            {".": "./src/index.ts", "./testing": "./src/testing/index.ts"},
            extra={"ambrosio": {"barrelOwners": {"Same": "./src/a.ts"}}},
        )
        write(pkg / "src" / "testing" / "x.ts", "export const Same = 1;\n")
        write(pkg / "src" / "testing" / "y.ts", "export const Same = 2;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        joined = "\n".join(result.errors)
        self.assertIn("barrelOwners", joined)
        self.assertIn("Same", joined)

    def test_export_as_default_rejected(self) -> None:
        pkg = self.pkg("asdef", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "const foo = 1;\nexport { foo as default };\n")
        self.assertFalse(self.run_gen().ok)

    def test_testing_barrel_only_includes_files_under_its_directory(self) -> None:
        pkg = self.pkg("tscope", {".": "./src/index.ts", "./testing": "./src/testing/index.ts"})
        write(pkg / "src" / "testing" / "fake.ts", "export const FAKE = 1;\n")
        write(pkg / "src" / "other" / "testing" / "helper.ts", "export const HELP = 1;\n")
        result = self.run_gen()
        self.assertTrue(result.ok, result.errors)
        text = (pkg / "src" / "testing" / "index.ts").read_text(encoding="utf-8")
        self.assertIn("FAKE", text)
        self.assertNotIn("HELP", text)

    def test_check_fails_when_barrel_is_empty_but_package_exports_modules(self) -> None:
        pkg = self.pkg("hollow", {".": "./src/index.ts"})
        write(pkg / "src" / "mod.ts", "export const VALUE = 1;\n")
        write(
            pkg / "src" / "index.ts",
            "// SPDX-License-Identifier: Apache-2.0\n"
            "// Generated by tools/barrels.py for @ambrosio/hollow.\n"
            "// Public API barrel; do not edit.\n\nexport {};\n",
        )
        result = self.run_gen(check=True)
        self.assertFalse(result.ok)
        self.assertIn("empty barrel", "\n".join(result.errors))

    def test_check_fails_when_generator_emits_empty_barrel_for_exporting_package(self) -> None:
        pkg = self.pkg(
            "excluded",
            {".": "./src/index.ts"},
            extra={"ambrosio": {"barrelExclude": ["./src/*"]}},
        )
        write(pkg / "src" / "mod.ts", "export const VALUE = 1;\n")
        self.assertTrue(self.run_gen().ok)
        text = (pkg / "src" / "index.ts").read_text(encoding="utf-8")
        self.assertNotIn(" from '", text)
        result = self.run_gen(check=True)
        self.assertFalse(result.ok)
        self.assertIn("empty barrel", "\n".join(result.errors))

    def test_check_passes_for_empty_package_with_empty_barrel(self) -> None:
        self.pkg("bare", {".": "./src/index.ts"})
        self.assertTrue(self.run_gen().ok)
        self.assertTrue(self.run_gen(check=True).ok)

    def test_check_fails_when_generated_barrel_has_no_exports_entry(self) -> None:
        pkg = self.pkg("orphan", {"./testing": "./src/testing/index.ts"})
        write(pkg / "src" / "testing" / "fake.ts", "export const FAKE = 1;\n")
        write(
            pkg / "src" / "index.ts",
            "// SPDX-License-Identifier: Apache-2.0\n"
            "// Generated by tools/barrels.py for @ambrosio/orphan.\n"
            "// Public API barrel; do not edit.\n\nexport {};\n",
        )
        self.assertTrue(self.run_gen().ok)
        result = self.run_gen(check=True)
        self.assertFalse(result.ok)
        self.assertIn("no exports entry", "\n".join(result.errors))

    def test_check_fails_when_exports_entry_has_no_barrel(self) -> None:
        self.pkg("dangling", {".": "./src/index.ts", "./extra": "./src/extra/index.ts"})
        self.assertTrue(self.run_gen().ok)
        result = self.run_gen(check=True)
        self.assertFalse(result.ok)
        self.assertIn("has no barrel", "\n".join(result.errors))

    def test_kernel_barrel_rejects_module_with_node_builtin_import(self) -> None:
        pkg = self.pkg("kernel", {".": "./src/index.ts"})
        write(pkg / "src" / "clock.ts", "import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n")
        result = self.run_gen()
        self.assertFalse(result.ok)
        self.assertIn("node: built-in", "\n".join(result.errors))

    def test_schemas_barrel_rejects_module_with_node_builtin_import(self) -> None:
        pkg = self.pkg("schemas", {".": "./src/index.ts"})
        write(pkg / "src" / "ids.ts", "import { randomUUID } from 'node:crypto';\nexport const id = randomUUID;\n")
        self.assertFalse(self.run_gen().ok)


if __name__ == "__main__":
    unittest.main()
