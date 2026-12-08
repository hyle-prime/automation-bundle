"""Public-v8 regressions, independently of the frozen historical suites."""
import hashlib
import io
import json
import re
import sys
import tempfile
import unittest
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0,str(ROOT))
import thai_generator_v8 as g  # Frozen V8 reader/generator regressions; public V9 has its own suite.
import thai_generator_v8 as core
import thai_legacy as old
import thai_address_profiles as a
import thai_data_quality as q
import thai_language_review as review
import country_queue_helper as consumer


class PublicV8Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ctx=g._default_generation_context()
        cls.records,cls.seed=g.generate_records(total=1000,seed=20261110,
            location_catalog=cls.ctx.location_catalog,name_corpus=cls.ctx.name_corpus,village_catalog=cls.ctx.village_catalog)

    def generate(self,n=77,**kwargs):
        return g.generate_records(total=n,seed=42,location_catalog=self.ctx.location_catalog,
            name_corpus=self.ctx.name_corpus,village_catalog=self.ctx.village_catalog,**kwargs)

    def save(self,root,records=None,seed=None,ctx=None):
        records=self.records if records is None else records
        seed=self.seed if seed is None else seed
        pair=root/'queue.txt',root/'provenance.jsonl'
        g.save_queue(records,*pair,seed=seed,context=ctx or self.ctx)
        return pair

    def test_defaults_are_public_v8_and_two_intact_full_pool_names(self):
        self.assertEqual('thai-synthetic-v8',g.GENERATOR_VERSION)
        self.assertEqual(1,g.GenerationConfig().surname_min_codepoints)
        self.assertEqual('natural',g.GenerationConfig().address_profile)
        self.assertEqual('thai-address-components-v8.4',g.GenerationConfig().address_model)
        self.assertEqual(9805,len(g.long_surname_pool(self.ctx.name_corpus)))
        self.assertEqual(435,len(g.long_surname_pool(self.ctx.name_corpus,14)))
        first=set(self.ctx.name_corpus.first_names); family=set(self.ctx.name_corpus.surnames)
        for r in self.records:
            self.assertIsInstance(r,g.SyntheticRecord)
            self.assertEqual([r.given_name,r.family_name],r.name.split())
            self.assertIn(r.given_name,first); self.assertIn(r.family_name,family)
            self.assertEqual('',r.additional_name)
            self.assertEqual([g.COUNTRY,r.name,r.location.province_th,r.location.district_th],r.to_lines()[:4])
            self.assertEqual(r.location.postal_code,r.to_lines()[6])
            self.assertRegex(r.to_lines()[6],r'^[0-9]{5}$')
            prefix = 'แขวง' if r.location.province_code == '10' else 'ตำบล'
            self.assertEqual(prefix + r.location.subdistrict_th, r.to_lines()[5])
            self.assertNotIn(r.to_lines()[5],r.address1)
            g.validate_rendered_record_lines(r.to_lines(),numeric_style='thai')

    def test_curated_view_preserves_raw_catalog_and_all_115_known_cases(self):
        raw=old._default_village_catalog()
        changed=[]
        for key,v in raw.relations.items():
            new=self.ctx.village_catalog.relations[key]
            self.assertEqual(v.raw_source_label,new.raw_source_label)
            self.assertEqual(v.source_id,new.source_id)
            if v.display_name!=new.display_name:
                changed.append(key)
                self.assertIsNone(new.display_name)
        self.assertEqual(115,len(changed))
        self.assertIsNotNone(raw.relations[('130301',6)].display_name)
        self.assertIsNone(self.ctx.village_catalog.relations[('130301',6)].display_name)
        self.assertEqual(23,sum(v.display_name is not None and v.display_name.startswith('บ้านบ้าน')
                                for v in self.ctx.village_catalog.relations.values()))
        for v in self.ctx.village_catalog.relations.values():
            if v.display_name:
                self.assertEqual((),q.display_label_rejection_reasons(v.display_name))

    def test_patterns_independent_from_moo_and_display_safe(self):
        self.assertEqual(set(a.PATTERNS),{r.pattern for r in self.records})
        self.assertTrue(any(r.pattern=='apartment' and r.address_metadata.village for r in self.records))
        self.assertTrue(any(r.address_metadata.components.soi_number for r in self.records))
        self.assertTrue(any(r.address_metadata.components.project_name for r in self.records))
        for r in self.records:
            self.assertEqual((),a.component_rejection_reasons(r.address_metadata.components,r.location.subdistrict_code,
                None if r.address_metadata.village is None else r.address_metadata.village.moo_number))
            self.assertNotIn('หฒุ่ที่',r.address1)
            self.assertNotRegex(r.address1,r'หมูที่ [0-9๐-๙]')
        with_moo_and_street = [
            r for r in self.records
            if r.address_metadata.village and r.address_metadata.components.road_name
        ]
        self.assertTrue(with_moo_and_street)
        for r in with_moo_and_street:
            self.assertLess(r.address1.index('หมู่ที่ '), r.address1.index('ถนน'))
            if r.address_metadata.components.soi_number:
                self.assertLess(r.address1.index('หมู่ที่ '), r.address1.index('ซอย '))

    def test_seed_profiles_digits_and_semantic_identity(self):
        thai,seed=self.generate()
        repeat,_=self.generate()
        ascii_records,_=self.generate(numeric_style='ascii')
        detailed,_=self.generate(address_profile='detailed')
        compact,_=self.generate(address_profile='compact')
        self.assertEqual([r.to_lines() for r in thai],[r.to_lines() for r in repeat])
        self.assertEqual([r.address_key for r in thai],[r.address_key for r in ascii_records])
        self.assertEqual([r.address_key for r in thai],[r.address_key for r in detailed])
        self.assertEqual([r.address_key for r in thai],[r.address_key for r in compact])
        for t,s,d,c in zip(thai,ascii_records,detailed,compact):
            self.assertEqual(t.address1.translate(old.THAI_TO_ASCII_DIGITS),s.address1)
            self.assertTrue(d.address1.endswith(d.to_lines()[5]))
            self.assertEqual(t.to_lines()[5],c.to_lines()[5])
            g.validate_rendered_record_lines(s.to_lines(),numeric_style='ascii')
        with self.assertRaises(g.GenerationError):
            g.validate_rendered_record_lines(ascii_records[0].to_lines(),numeric_style='thai')

    def test_component_and_village_tampering_is_rejected(self):
        r=next(x for x in self.records if x.pattern=='apartment' and x.address_metadata.village)
        c=r.address_metadata.components
        for changed in (replace(c,road_name='ถนนที่แอบแก้'),replace(c,site_id='fake'),
                        replace(c,total_floors=99),replace(c,room='9999'),replace(c,moo_number=True)):
            metadata=replace(r.address_metadata,components=changed)
            with self.subTest(changed=changed),self.assertRaises(g.GenerationError):
                g.validate_records([replace(r,address_metadata=metadata)],context=self.ctx)
        bad=old._default_village_catalog().relations[('130301',6)]
        loc=self.ctx.location_catalog.locations_by_subdistrict['130301']
        comp=a.generate_components('130301',6,__import__('random').Random(1))
        metadata=g.AddressMetadata(comp,bad)
        self.assertIn('invalid_village_relation',g.candidate_hard_rejection_reasons(loc,metadata,self.ctx.village_catalog))
        with self.assertRaises(g.GenerationError):
            g.GenerationContext(self.ctx.location_catalog,self.ctx.name_corpus,old._default_village_catalog())

    def test_roundtrip_full_suffix_consumer_and_tampered_provenance(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); pair=self.save(root)
            g.validate_queue_pair(*pair,expected_total=1000)
            original=pair[1].read_text(encoding='utf-8').splitlines()
            lines=pair[0].read_text(encoding='utf-8').splitlines()
            # Existing consumer sees the exact schema2 keys, patterns and block hash.
            pair[1].rename(root/'address_pattern_log.txt')
            with patch.object(consumer,'BASE_DIR',root):
                consumer.read_and_validate_provenance({'file_name':'queue.txt','provenance_file_name':'address_pattern_log.txt'},lines)
            (root/'address_pattern_log.txt').rename(pair[1])
            for mutation in ('road','false_claim','bool_sequence','mixed_version','missing_version','batch_seed',
                             'schema_bool','bad_block_hash','sequence_gap','version_type'):
                rows=[json.loads(x) for x in original]
                if mutation=='road': rows[0]['address']['components']['road_name']='แก้ชื่อทาง'
                elif mutation=='false_claim': rows[0]['address']['delivery_verified']=True
                elif mutation=='bool_sequence': rows[0]['sequence']=True
                elif mutation=='mixed_version': rows[-1]['generator_version']='thai-synthetic-v7'
                elif mutation=='missing_version': rows[-1].pop('generator_version')
                elif mutation=='schema_bool': rows[-1]['schema_version']=True
                elif mutation=='bad_block_hash': rows[-1]['block_sha256']='0'*64
                elif mutation=='sequence_gap': rows[-1]['sequence']+=2
                elif mutation=='version_type': rows[-1]['generator_version']=[]
                else: rows[-1]['seed']='4'
                pair[1].write_text('\n'.join(json.dumps(x,ensure_ascii=False) for x in rows)+'\n',encoding='utf-8')
                with self.subTest(mutation=mutation),self.assertRaises(g.GenerationError):
                    g.validate_queue_pair(*pair)
                if mutation not in ('road','false_claim'):
                    with self.subTest(integrity_only=mutation),self.assertRaises(g.GenerationError):
                        g.validate_queue_pair(*pair,semantic=False)
            pair[1].write_text('\n'.join(original[37:])+'\n',encoding='utf-8')
            pair[0].write_text('\n'.join(lines[37*7:])+'\n',encoding='utf-8')
            g.validate_queue_pair(*pair,expected_total=963)
            g.validate_queue_pair(*pair,expected_total=963,semantic=False)

    def test_legacy_public_dispatch_full_suffix_and_byte_frozen(self):
        self.assertEqual('daae8f261678b1795571c7b100c5b6aa6420e6a8229673d421ec572c981d0d32',
            hashlib.sha256((ROOT/'thai_legacy.py').read_bytes()).hexdigest())
        for folder in ('thai_v5','thai_v6_compact_frozen','thai_v6_detailed_frozen',
                       'thai_v7_compact_frozen','thai_v7_detailed_frozen'):
            source=ROOT/'tests'/'fixtures'/folder
            queue=source/'queue.txt'; provenance=source/'provenance.jsonl'
            if not queue.exists():
                # Historical fixture directories use queue/provenance naming below.
                queue=next(source.glob('*.txt')); provenance=next(source.glob('*.jsonl'))
            with self.subTest(folder=folder):
                g.validate_queue_pair(queue,provenance)
                with tempfile.TemporaryDirectory() as tmp:
                    pair=Path(tmp)/'q.txt',Path(tmp)/'p.jsonl'
                    pair[0].write_text('\n'.join(queue.read_text(encoding='utf-8').splitlines()[7:])+'\n',encoding='utf-8')
                    pair[1].write_text('\n'.join(provenance.read_text(encoding='utf-8').splitlines()[1:])+'\n',encoding='utf-8')
                    g.validate_queue_pair(*pair)

    def test_writer_paths_config_and_missing_review_fail_before_write(self):
        records,seed=self.generate()
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            for target in ('gen_thai.py','thai_generator_v8.py','thai_legacy.py','thai_address_profiles.py','thai_data_quality.py','thai_language_review.py'):
                before=(ROOT/target).read_bytes()
                with self.subTest(target=target),self.assertRaises(g.GenerationError):
                    g.save_queue(records,ROOT/target,root/'p.jsonl',seed=seed)
                self.assertEqual(before,(ROOT/target).read_bytes())
            with self.assertRaises(g.GenerationError):
                g.save_queue(records,root/'q.txt',root/'p.jsonl',seed=seed,require_native_review=True)
            self.assertFalse((root/'q.txt').exists())
            with self.assertRaises(g.GenerationError):
                g.save_queue(records,root/'q.txt',root/'q.txt',seed=seed)
            with self.assertRaises(g.GenerationError):
                g.save_queue(records,root/'q.txt',root/'p.jsonl',seed=seed+1)
            for bad in (True,0,-1,'14',14.0):
                with self.subTest(minimum=bad),self.assertRaises(g.GenerationError):
                    g.GenerationConfig(surname_min_codepoints=bad)

    def test_suffix_cannot_escape_context_scope_or_change_batch(self):
        loc=self.ctx.location_catalog.locations[0]
        outside=self.ctx.location_catalog.locations[1]
        context=replace(self.ctx,location_codes=(loc.subdistrict_code,))
        records,seed=g.generate_records([loc],total=3,seed=3,location_catalog=self.ctx.location_catalog,
            name_corpus=self.ctx.name_corpus,village_catalog=self.ctx.village_catalog)
        with tempfile.TemporaryDirectory() as temp:
            pair=Path(temp)/'q.txt',Path(temp)/'p.jsonl'
            g.save_queue(records,*pair,seed=seed,context=context)
            remaining=records[1:]
            g.validate_records(remaining,context=context)
            outsider,other_seed=g.generate_records([outside],total=3,seed=3,location_catalog=self.ctx.location_catalog,
                name_corpus=self.ctx.name_corpus,village_catalog=self.ctx.village_catalog)
            forged=replace(outsider[-1],batch=records[0].batch)
            # Forge all hashes/provenance consistently; the scope check must still reject.
            pair[0].write_text(g.seven_line_payload(forged.to_lines())+'\n',encoding='utf-8')
            pair[1].write_text(json.dumps(core._provenance_entry(forged,3,context),ensure_ascii=False)+'\n',encoding='utf-8')
            with self.assertRaises(g.GenerationError):
                g.validate_queue_pair(*pair,context=context)
            with self.assertRaises(g.GenerationError):
                g.validate_records([replace(records[0],batch=replace(records[0].batch,context_fingerprint='0'*64))],context=context)

    def test_cli_transmits_new_options_and_review_export_never_writes_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); queue=root/'q.txt'; prov=root/'p.jsonl'
            with redirect_stdout(io.StringIO()) as output:
                result=g.main(['--count','7','--seed','0','--check-only','--numeric-style','ascii',
                    '--surname-min-codepoints','14','--address-profile','compact','--output',str(queue),'--provenance-output',str(prov)])
            self.assertEqual(0,result)
            self.assertIn('"numeric_style": "ascii"',output.getvalue())
            self.assertIn('"surname_profile": "long_source_surnames"',output.getvalue())
            self.assertFalse(queue.exists()); self.assertFalse(prov.exists())
            with redirect_stderr(io.StringIO()):
                self.assertEqual(1,g.main(['--count','7','--three-token-percent','1','--output',str(queue),'--provenance-output',str(prov)]))
            with redirect_stdout(io.StringIO()):
                self.assertEqual(0,g.main(['--count','7','--seed','0','--export-native-review',str(root/'review.json'),
                    '--output',str(queue),'--provenance-output',str(prov)]))
            self.assertFalse(queue.exists()); self.assertFalse(prov.exists())
            packet=json.loads((root/'review.json').read_text(encoding='utf-8'))
            self.assertEqual('thai-synthetic-v8',packet['batch']['generator_version'])
            self.assertNotIn('họ dài',packet['criteria']['full_name'])
            self.assertEqual('pending',packet['subjects'][0]['review']['decision'])


if __name__=='__main__':
    unittest.main()
