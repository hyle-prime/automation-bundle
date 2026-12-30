import unittest
from dataclasses import replace
from pathlib import Path
import tempfile
import sys
import json
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import thai_generator_v18 as g
import thai_generator_v17 as old
import thai_address_components_v18 as components

class StrictAddressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records,cls.seed=g.generate_records(total=1000,seed=42,numeric_style="ascii")
        cls.ctx=g._context_for(cls.records)
    def test_all_provinces_and_source_moo(self):
        self.assertEqual(77,len({r.location.province_code for r in self.records}))
        for r in self.records:
            v=r.address_metadata.village
            self.assertIsNotNone(v)
            self.assertTrue(self.ctx.village_catalog.contains(v,r.location))
            self.assertEqual(v.moo_number,r.address_metadata.components.moo_number)
    def test_exact_contract_all_profiles_and_digits(self):
        kinds=set()
        for r in self.records:
            c=r.address_metadata.components;kinds.add(c.site_model)
            for profile in ("detailed","natural","compact"):
                for style in ("ascii","thai"):
                    with self.subTest(kind=c.site_model,profile=profile,style=style):
                        first=g.format_address1(r.address_metadata,r.location,address_profile=profile,numeric_style=style)
                        second=g.format_address2(r.location,profile,metadata=r.address_metadata,numeric_style=style)
                        d=str.maketrans("๐๑๒๓๔๕๖๗๘๙","0123456789")
                        self.assertRegex(first.translate(d),r"^[0-9]+(?:/[0-9]+)? หมู่ที่ [0-9]+ ซอย [0-9]+ ถนน [ก-๛]+(?: [0-9]+)?$")
                        adm=("แขวง" if r.location.province_code=="10" else "ตำบล")+r.location.subdistrict_th
                        if c.building_name:
                            title=c.building_name+(" "+str(c.building_number) if c.building_number else "")
                            self.assertEqual(second.translate(d),f"อาคาร {title} ชั้น {c.floor} ห้อง {c.room} {adm}")
                        else:self.assertEqual(adm,second)
                        g.validate_rendered_record_lines([*r.to_lines()[:4],first,second,r.location.postal_code],numeric_style=style)
        self.assertEqual(kinds,{"house","housing_project","low_rise_apartment","condominium"})
    def test_missing_components_and_wrong_scope_rejected(self):
        r=self.records[0];c=r.address_metadata.components
        for patch in [dict(moo_number=None),dict(soi_number=None),dict(road_name=None),dict(subdistrict_code="999999")]:
            bad=replace(r.address_metadata,components=replace(c,**patch))
            self.assertTrue(g.candidate_hard_rejection_reasons(r.location,bad,self.ctx.village_catalog))
            with self.assertRaises(g.GenerationError):g.format_address1(bad,r.location)
        self.assertTrue(g.candidate_hard_rejection_reasons(r.location,replace(r.address_metadata,components=None),self.ctx.village_catalog))
        other=next(v for v in self.records if v.location.subdistrict_code!=r.location.subdistrict_code)
        with self.assertRaises(g.GenerationError):g.format_address2(other.location,metadata=r.address_metadata)
    def test_room_and_rendered_mutations_rejected(self):
        r=next(v for v in self.records if v.address_metadata.components.building_name)
        for patch in [dict(floor=None),dict(room=None),dict(room="99-99")]:
            bad=replace(r.address_metadata,components=replace(r.address_metadata.components,**patch))
            with self.assertRaises(g.GenerationError):g.format_address2(r.location,metadata=bad)
        for index,value in [(4,r.address1+" ตำบลผิด"),(5,r.to_lines()[5]+" ตำบลผิด"),(5,"โครงการทดสอบ "+r.to_lines()[5])]:
            lines=r.to_lines();lines[index]=value
            with self.assertRaises(g.GenerationError):g.validate_rendered_record_lines(lines,numeric_style="ascii")
    def test_no_moo_scope_fails_without_fabricating(self):
        ctx=g._default_generation_context()
        loc=next(l for l in ctx.location_catalog.locations if not ctx.village_catalog.for_location(l))
        with self.assertRaisesRegex(g.GenerationError,"Moo"):g.generate_records([loc],total=1,seed=42)
    def test_replay_and_historical_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            txt=Path(tmp)/"queue.txt";prov=Path(tmp)/"queue.jsonl"
            rows,seed=g.generate_records(total=77,seed=51)
            g.save_queue(rows,txt,prov,seed=seed)
            g.validate_queue_pair(txt,prov,expected_total=77)
            rows,seed=old.generate_records(total=77,seed=52)
            old.save_queue(rows,txt,prov,seed=seed)
            g.validate_queue_pair(txt,prov,expected_total=77)
    def test_punctuation_in_official_subdistricts(self):
        ctx=g._default_generation_context()
        checked=[]
        for loc in ctx.location_catalog.locations:
            if any(c in loc.subdistrict_th for c in ".-") and ctx.village_catalog.for_location(loc):
                rows,seed=g.generate_records([loc],total=2,seed=412)
                for row in rows:
                    self.assertTrue(row.to_lines()[5].endswith(loc.subdistrict_th))
                    g.validate_rendered_record_lines(row.to_lines(),numeric_style="thai")
                checked.append(loc.subdistrict_th)
        self.assertIn("แป-ระ",checked)
        self.assertTrue(any("." in name for name in checked))

    def test_deterministic_generation(self):
        rows,seed=g.generate_records(total=1000,seed=42,numeric_style="ascii")
        self.assertEqual([r.to_lines() for r in self.records],[r.to_lines() for r in rows])

if __name__=="__main__":unittest.main()
