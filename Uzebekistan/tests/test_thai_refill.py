import concurrent.futures
from contextlib import closing, redirect_stdout, redirect_stderr
from dataclasses import replace
import io
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import refill_thai_addresses as refill
import thai_address_store as store
import thai_generator_v18 as generator


class ThaiRefillTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="thai-refill-tests-")
        cls.root = Path(cls.temp.name)
        cls.base = cls.root / "base.sqlite3"
        cls.initial = refill.refill_store(cls.base, target=2, progress=lambda text: None)
        cls.context = generator._default_generation_context()
        cls.bangkok = [loc for loc in cls.context.location_catalog.locations if loc.province_code == "10"]
        cls.scoped = replace(cls.context, location_codes=tuple(sorted(loc.subdistrict_code for loc in cls.bangkok)))
        cls.batches = [generator.generate_records(cls.bangkok, total=4, seed=7100 + n,
                      name_corpus=cls.context.name_corpus, village_catalog=cls.context.village_catalog,
                      location_catalog=cls.context.location_catalog) for n in range(4)]

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(self.folder.cleanup)
        self.db = Path(self.folder.name) / "addresses.sqlite3"
        with closing(sqlite3.connect(self.base)) as source, closing(sqlite3.connect(self.db)) as destination:
            source.backup(destination)

    def scalar(self, query):
        with closing(sqlite3.connect(self.db)) as connection:
            return connection.execute(query).fetchone()[0]

    def run_refill(self, **kwargs):
        return refill.refill_store(self.db, target=2, progress=lambda text: None, **kwargs)

    def test_new_database_fills_all_77_provinces_exactly(self):
        self.assertEqual(self.initial["provinces"], 77)
        self.assertEqual(self.initial["inserted"], 154)
        self.assertEqual(set(self.initial["before"].values()), {0})
        self.assertEqual(set(self.initial["after"].values()), {2})
        self.assertEqual(self.scalar("SELECT count(*) FROM province_aliases WHERE alias='bangkok'"), 1)

    def test_complete_store_is_noop_without_generating_or_writing(self):
        with patch.object(refill.generator, "generate_records", side_effect=AssertionError("must not generate")):
            result = self.run_refill()
        self.assertEqual(result["inserted"], 0)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses"), 154)
        self.assertEqual(self.scalar("SELECT count(*) FROM batches"), 77)

    def test_only_deficits_are_filled_and_existing_rows_remain_identical(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code='10'")
            connection.execute("DELETE FROM addresses WHERE id=(SELECT min(id) FROM addresses WHERE province_code='11')")
            connection.commit()
            existing = connection.execute("SELECT * FROM addresses ORDER BY id").fetchall()
        with patch.object(refill.generator, "generate_records", wraps=generator.generate_records) as generate:
            result = self.run_refill()
        self.assertEqual(result["inserted"], 3)
        self.assertEqual(sorted(call.kwargs["total"] for call in generate.call_args_list), [1, 2])
        self.assertEqual(set(result["after"].values()), {2})
        with closing(sqlite3.connect(self.db)) as connection:
            for row in existing:
                self.assertEqual(connection.execute("SELECT * FROM addresses WHERE id=?", (row[0],)).fetchone(), row)
        self.assertEqual(self.scalar("SELECT count(*) FROM receipts"), 0)

    def test_province_above_target_is_preserved(self):
        records, seed = self.batches[0]
        store.save_records(records, self.db, seed=seed, context=self.scoped)
        result = self.run_refill()
        self.assertEqual(result["after"]["10"], 6)
        self.assertEqual(result["inserted"], 0)

    def test_concurrent_distinct_batches_obey_transactional_cap(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code='10'")
            connection.commit()
        def save(batch):
            records, seed = batch
            return store.save_records(records, self.db, seed=seed, context=self.scoped, target_per_province=3)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(save, self.batches))
        self.assertEqual(sum(result["inserted"] for result in results), 3)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='10'"), 3)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='11'"), 2)

    def test_insert_failure_rolls_back_batch_and_retry_finishes(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code='10'")
            connection.execute("CREATE TRIGGER refill_fail BEFORE INSERT ON addresses BEGIN SELECT RAISE(ABORT,'injected'); END")
            connection.commit()
        with self.assertRaises(generator.GenerationError):
            self.run_refill()
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='10'"), 0)
        self.assertEqual(self.scalar("SELECT count(*) FROM batches"), 77)
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DROP TRIGGER refill_fail")
            connection.commit()
        self.assertEqual(self.run_refill()["inserted"], 2)

    def test_interruption_keeps_committed_province_and_rerun_finishes(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code IN ('10','11')")
            connection.commit()
        def interrupt_after_commit(text):
            if text.startswith("  Da them"):
                raise KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            refill.refill_store(self.db, target=2, progress=interrupt_after_commit)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='10'"), 2)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses WHERE province_code='11'"), 0)
        self.assertEqual(self.run_refill()["inserted"], 2)

    def test_ongoing_consumption_requires_another_pass(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code IN ('10','96')")
            connection.commit()
        consumed = False
        def consume_earlier_province(text):
            nonlocal consumed
            if not consumed and text.startswith("[77/77]"):
                with closing(sqlite3.connect(self.db)) as connection:
                    connection.execute("DELETE FROM addresses WHERE id=(SELECT min(id) FROM addresses WHERE province_code='10')")
                    connection.commit()
                consumed = True
        result = refill.refill_store(self.db, target=2, progress=consume_earlier_province)
        self.assertTrue(consumed)
        self.assertEqual(result["passes"], 2)
        self.assertEqual(set(result["after"].values()), {2})

    def test_does_not_report_success_when_consumers_keep_emptying(self):
        with closing(sqlite3.connect(self.db)) as connection:
            connection.execute("DELETE FROM addresses WHERE province_code='10'")
            connection.commit()
        def consume(text):
            if text.startswith("  Da them"):
                with closing(sqlite3.connect(self.db)) as connection:
                    connection.execute("DELETE FROM addresses WHERE province_code='10'")
                    connection.commit()
        with self.assertRaisesRegex(generator.GenerationError, "Sau 2 luot"):
            refill.refill_store(self.db, target=2, max_passes=2, progress=consume)

    def test_wrong_schema_rejected_without_modification(self):
        bad = Path(self.folder.name) / "unrelated.sqlite3"
        with closing(sqlite3.connect(bad)) as connection:
            connection.execute("CREATE TABLE unrelated(x)")
            connection.commit()
        with self.assertRaisesRegex(generator.GenerationError, "schema"):
            refill.refill_store(bad, target=2, progress=lambda text: None)
        with closing(sqlite3.connect(bad)) as connection:
            self.assertEqual(connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(), [("unrelated",)])

    def test_invalid_target_rejected_before_writing(self):
        for value in (0, -1, True, 1.5, "1500"):
            with self.subTest(value=value), self.assertRaises(generator.GenerationError):
                refill.refill_store(self.db, target=value, progress=lambda text: None)
            records, seed = self.batches[0]
            with self.subTest(store_value=value), self.assertRaises(generator.GenerationError):
                store.save_records(records, self.db, seed=seed, context=self.scoped, target_per_province=value)
        self.assertEqual(self.scalar("SELECT count(*) FROM addresses"), 154)

    def test_cli_reports_failure_and_success_exit_codes(self):
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(refill.main(["--database", str(self.db), "--target", "2"]), 0)
            with patch.object(refill, "refill_store", side_effect=sqlite3.OperationalError("locked")):
                self.assertEqual(refill.main(["--database", str(self.db)]), 1)

class ThaiRefillLauncherTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="thai-bat-tests-")
        self.addCleanup(self.folder.cleanup)

    @unittest.skipUnless(os.name == "nt", "Windows batch launcher")
    def test_batch_launcher_works_from_other_directory_and_keeps_exit_status(self):
        project = Path(self.folder.name) / "thu muc co dau - dữ liệu"
        project.mkdir()
        launcher = project / "Bo_sung_moi_tinh_1500_bo.bat"
        shutil.copyfile(ROOT / launcher.name, launcher)
        script = project / "refill_thai_addresses.py"
        for status in (0, 7):
            script.write_text(
                "import pathlib, sys\n"
                "root = pathlib.Path(__file__).resolve().parent\n"
                "assert pathlib.Path.cwd().samefile(root), (pathlib.Path.cwd(), root)\n"
                "assert sys.argv[1::2] == ['--database', '--target']\n"
                "assert pathlib.Path(sys.argv[2]).resolve() == root / 'thai_addresses.sqlite3'\n"
                "assert sys.argv[4] == '1500'\n"
                f"print('LAUNCHER_TEST_{status}')\nraise SystemExit({status})\n", encoding="utf8")
            result = subprocess.run([os.environ["COMSPEC"], "/d", "/c", str(launcher), "--no-pause"],
                                    cwd=ROOT.parent, capture_output=True, timeout=30)
            with self.subTest(status=status):
                self.assertEqual(result.returncode, status, result.stdout + result.stderr)
                self.assertIn(f"LAUNCHER_TEST_{status}".encode(), result.stdout)


if __name__ == "__main__":
    unittest.main()
