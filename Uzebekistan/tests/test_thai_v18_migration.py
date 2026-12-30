import unittest
from contextlib import closing
from pathlib import Path
import tempfile
import sqlite3
import json
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import thai_generator_v17 as old
import thai_generator_v18 as new
from thai_address_store import save_records
from migrate_thai_v18 import promote,prepare

class MigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows,cls.seed=old.generate_records(total=77,seed=8181)
        cls.fresh,cls.newseed=new.generate_records(total=77,seed=8182)
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.live=self.root/"live.sqlite3"
        self.stage=self.root/"stage.sqlite3";self.backup=self.root/"backup.sqlite3"
        save_records(self.rows,self.live,seed=self.seed)
        save_records(self.fresh,self.stage,seed=self.newseed)
    def query(self,path,sql):
        with closing(sqlite3.connect(path)) as c:return c.execute(sql).fetchall()
    def receipt(self):
        with closing(sqlite3.connect(self.live)) as c:
            row=c.execute("SELECT record_id,block_sha256,provenance_json FROM addresses ORDER BY id LIMIT 1").fetchone()
            c.execute("INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",("request","profile","10","Thailand","Bangkok","TH","geo",*row,'{"stable":true}',"fixed"))
            c.execute("DELETE FROM addresses WHERE record_id=?",(row[0],))
            c.commit()
    def test_atomic_replacement_preserves_receipt_and_backup(self):
        self.receipt()
        before=self.query(self.live,"SELECT * FROM receipts")
        inventory=self.query(self.live,"SELECT province_code,count(*) FROM addresses GROUP BY province_code")
        result=promote(self.live,self.stage,self.backup)
        self.assertEqual(result["replaced"],76)
        self.assertEqual(before,self.query(self.live,"SELECT * FROM receipts"))
        self.assertEqual(inventory,self.query(self.live,"SELECT province_code,count(*) FROM addresses GROUP BY province_code"))
        self.assertEqual([("thai-synthetic-v18",)],self.query(self.live,"SELECT DISTINCT b.generator_version FROM addresses a JOIN batches b ON a.batch_id=b.batch_id"))
        self.assertEqual(before,self.query(self.backup,"SELECT * FROM receipts"))
        self.assertEqual([("thai-synthetic-v17",)],self.query(self.backup,"SELECT DISTINCT b.generator_version FROM addresses a JOIN batches b ON a.batch_id=b.batch_id"))
        result=promote(self.live,self.stage,self.root/"second-backup.sqlite3")
        self.assertEqual(result["replaced"],0)
    def test_failure_after_delete_rolls_back(self):
        before=self.query(self.live,"SELECT * FROM addresses ORDER BY id")
        with closing(sqlite3.connect(self.live)) as c:
            c.execute("CREATE TRIGGER fail_insert BEFORE INSERT ON addresses BEGIN SELECT RAISE(ABORT,'injected'); END")
            c.commit()
        with self.assertRaises(sqlite3.IntegrityError):promote(self.live,self.stage,self.backup)
        self.assertEqual(before,self.query(self.live,"SELECT * FROM addresses ORDER BY id"))
    def test_tampered_stage_rejected_before_live_write(self):
        before=self.query(self.live,"SELECT * FROM addresses ORDER BY id")
        with closing(sqlite3.connect(self.stage)) as c:
            c.execute("UPDATE addresses SET billing_text='invalid' WHERE id=1");c.commit()
        with self.assertRaises((ValueError,new.GenerationError)):promote(self.live,self.stage,self.backup)
        self.assertFalse(self.backup.exists())
        self.assertEqual(before,self.query(self.live,"SELECT * FROM addresses ORDER BY id"))
    def test_insufficient_stage_rolls_back(self):
        before=self.query(self.live,"SELECT * FROM addresses ORDER BY id")
        with closing(sqlite3.connect(self.stage)) as c:
            c.execute("DELETE FROM addresses WHERE id=1");c.commit()
        with self.assertRaisesRegex(ValueError,"insufficient"):promote(self.live,self.stage,self.backup)
        self.assertEqual(before,self.query(self.live,"SELECT * FROM addresses ORDER BY id"))
    def test_existing_v18_rows_are_preserved(self):
        existing,seed=new.generate_records(total=77,seed=8183)
        save_records(existing,self.live,seed=seed)
        before=self.query(self.live,"SELECT a.* FROM addresses a JOIN batches b ON b.batch_id=a.batch_id WHERE b.generator_version='thai-synthetic-v18' ORDER BY a.id")
        self.assertEqual(77,promote(self.live,self.stage,self.backup)["replaced"])
        after=dict((row[0],row) for row in self.query(self.live,"SELECT * FROM addresses"))
        self.assertTrue(all(after[row[0]]==row for row in before))
        self.assertEqual(154,len(after))

    def test_existing_backup_and_same_path_rejected(self):
        with self.assertRaises(ValueError):promote(self.live,self.live,self.backup)
        self.backup.write_text("keep")
        with self.assertRaises(ValueError):promote(self.live,self.stage,self.backup)
        self.assertEqual("keep",self.backup.read_text())
    def test_prepare_single_province_and_promote(self):
        with closing(sqlite3.connect(self.live)) as c:
            c.execute("DELETE FROM addresses WHERE province_code<>'10'");c.commit()
        stage=self.root/"prepared.sqlite3"
        self.assertEqual({"10":1},prepare(self.live,stage,progress=lambda *a,**k:None))
        self.assertEqual(1,promote(self.live,stage,self.backup)["replaced"])

if __name__=="__main__":unittest.main()
