import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('transfer', Path(__file__).with_name('transfer.py'))
t = importlib.util.module_from_spec(spec)
spec.loader.exec_module(t)


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'state.json').write_bytes(b'{"count":1}')
        self.plan = {'schema':1,'components':[{'id':'state','source':str(self.source),'required':True}]}
        self.out = self.root / 'capture'

    def capture(self, callback=lambda p: None):
        return t.capture(self.plan,self.out,callback)

    def alter_manifest(self, callback):
        path = self.out/'manifest.json'
        data = t.read_json(path)
        callback(data)
        path.write_text(json.dumps(data),encoding='utf8')

    def test_capture_and_verify(self):
        result = self.capture()
        self.assertEqual(t.verify(self.out), result)
        self.assertFalse(result['cross_machine_restore_verified'])
        self.assertTrue((self.out/'COPY-VERIFIED.json').exists())

    def test_capture_rejects_insufficient_space_without_creating_destination(self):
        before=(self.source/'state.json').read_bytes()
        with patch.object(t.shutil,'disk_usage',return_value=SimpleNamespace(free=0)):
            with self.assertRaisesRegex(t.TransferError,'Insufficient destination space'):
                self.capture()
        self.assertFalse(self.out.exists())
        self.assertEqual((self.source/'state.json').read_bytes(),before)

    def test_stage_rejects_insufficient_space_without_creating_destination(self):
        self.capture()
        target=self.root/'stage'
        with patch.object(t.shutil,'disk_usage',return_value=SimpleNamespace(free=0)):
            with self.assertRaisesRegex(t.TransferError,'Insufficient destination space'):
                t.stage(self.out,target)
        self.assertFalse(target.exists())
        self.assertTrue((self.out/'COPY-VERIFIED.json').exists())

    def test_capacity_check_accepts_nested_destination_with_space(self):
        with patch.object(t.shutil,'disk_usage',return_value=SimpleNamespace(free=100*1024*1024)) as usage:
            required=t.assert_destination_capacity(self.root/'new'/'nested',{'state/data':{'size':4097}})
        self.assertGreater(required,16*1024*1024+8192)
        usage.assert_called_once_with(self.root)

    def test_capacity_check_rejects_unavailable_destination_volume(self):
        with patch.object(Path,'exists',return_value=False):
            with self.assertRaisesRegex(t.TransferError,'Destination volume does not exist'):
                t.assert_destination_capacity(self.root/'missing',{})

    def test_stage_preserves_source_and_does_not_activate(self):
        self.capture()
        before = (self.source/'state.json').read_bytes()
        target=self.root/'stage'
        t.stage(self.out,target)
        self.assertEqual(before,(self.source/'state.json').read_bytes())
        self.assertEqual(before,(target/'files/state/state.json').read_bytes())
        self.assertTrue((target/'STAGED-NOT-ACTIVATED.json').exists())

    def test_active_writer_blocks_before_output(self):
        def running(_):raise t.TransferError('active')
        with self.assertRaises(t.TransferError):self.capture(running)
        self.assertFalse(self.out.exists())

    def test_source_change_invalidates_entire_capture(self):
        calls=[]
        def mutate(_):
            calls.append(1)
            if len(calls)==3:(self.source/'state.json').write_text('{"count":2}')
        with self.assertRaises(t.TransferError):self.capture(mutate)
        self.assertTrue((self.out/'INCOMPLETE.txt').exists())
        self.assertFalse((self.out/'COPY-VERIFIED.json').exists())

    def test_new_source_file_invalidates_capture(self):
        calls=[]
        def mutate(_):
            calls.append(1)
            if len(calls)==3:(self.source/'late.json').write_text('{}')
        with self.assertRaises(t.TransferError):self.capture(mutate)

    def test_removed_source_file_invalidates_capture(self):
        calls=[]
        def mutate(_):
            calls.append(1)
            if len(calls)==3:(self.source/'state.json').unlink()
        with self.assertRaises(t.TransferError):self.capture(mutate)

    def test_restarted_writer_invalidates_capture(self):
        calls=[]
        def mutate(_):
            calls.append(1)
            if len(calls)==3:raise t.TransferError('writer restarted')
        with self.assertRaises(t.TransferError):self.capture(mutate)
        self.assertFalse((self.out/'COPY-VERIFIED.json').exists())

    def test_existing_destination_never_overwritten(self):
        self.out.mkdir();(self.out/'sentinel').write_text('keep')
        with self.assertRaises(FileExistsError):self.capture()
        self.assertEqual('keep',(self.out/'sentinel').read_text())

    def test_destination_inside_source_refused(self):
        with self.assertRaises(t.TransferError):t.capture(self.plan,self.source/'nested',lambda p:None)

    def test_destination_ancestor_of_source_refused(self):
        with self.assertRaises(t.TransferError):t.capture(self.plan,self.root,lambda p:None)

    def test_required_missing_root_refused(self):
        self.plan['components'][0]['source']=str(self.root/'absent')
        with self.assertRaises(t.TransferError):self.capture()
        self.assertFalse(self.out.exists())

    def test_optional_missing_root_recorded(self):
        self.plan['components'].append({'id':'optional','source':str(self.root/'absent'),'required':False})
        self.assertEqual(['optional'],self.capture()['missing_optional_components'])

    def test_overlap_refused(self):
        self.plan['components'].append({'id':'nested','source':str(self.source/'nested')})
        with self.assertRaises(t.TransferError):self.capture()

    def test_duplicate_component_refused(self):
        self.plan['components'].append(dict(self.plan['components'][0]))
        with self.assertRaises(t.TransferError):self.capture()

    def test_relative_source_refused(self):
        self.plan['components'][0]['source']='relative'
        with self.assertRaises(t.TransferError):self.capture()

    def test_exclusions_recorded(self):
        (self.source/'node_modules').mkdir()
        (self.source/'node_modules/ignored.txt').write_text('ignored')
        self.plan['components'][0]['exclude_dirs']=['node_modules']
        result=self.capture()
        self.assertEqual(['state/node_modules'],result['excluded_paths'])
        self.assertEqual(1,len(result['files']))

    def test_nested_unicode_file(self):
        path=self.source/'dữ liệu'/'tệp.txt';path.parent.mkdir();path.write_text('Việt Nam',encoding='utf8')
        self.assertEqual(2,len(self.capture()['files']))

    def test_opaque_ciphertext_kept_byte_for_byte(self):
        opaque=bytes(range(256))*7
        (self.source/'private.dpapi').write_bytes(opaque)
        self.capture()
        self.assertEqual(opaque,(self.out/'files/state/private.dpapi').read_bytes())

    def test_tampered_payload_rejected(self):
        self.capture();(self.out/'files/state/state.json').write_bytes(b'bad')
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_unexpected_payload_rejected(self):
        self.capture();(self.out/'files/state/unexpected').write_bytes(b'bad')
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_missing_payload_rejected(self):
        self.capture();(self.out/'files/state/state.json').unlink()
        with self.assertRaises(OSError):t.verify(self.out)

    def test_manifest_traversal_rejected(self):
        self.capture()
        self.alter_manifest(lambda d:d['files'].update({'state/../../escape':next(iter(d['files'].values()))}))
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_case_collision_rejected(self):
        self.capture()
        self.alter_manifest(lambda d:d['files'].update({'STATE/STATE.JSON':next(iter(d['files'].values()))}))
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_receipt_tampering_rejected(self):
        self.capture();self.alter_manifest(lambda d:d.update(snapshot_id='different'))
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_staging_requires_success_receipt(self):
        self.capture();(self.out/'COPY-VERIFIED.json').unlink()
        with self.assertRaises(t.TransferError):t.stage(self.out,self.root/'stage')

    def test_staging_never_overwrites_existing(self):
        self.capture();target=self.root/'stage';target.mkdir();(target/'keep').write_text('safe')
        with self.assertRaises(FileExistsError):t.stage(self.out,target)
        self.assertEqual('safe',(target/'keep').read_text())

    def test_unsafe_windows_paths_rejected(self):
        for path in ['../a','/a','a//b','a\\b','a/NUL.txt','a/x:stream','a/trailing.','a/trailing ','a/*','a/./b','a/COM1']:
            with self.subTest(path=path),self.assertRaises(t.TransferError):t.safe_relative(path)

    def test_incomplete_marker_blocks_verification(self):
        self.capture();(self.out/'INCOMPLETE.txt').write_text('interrupted')
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_invalid_size_record_rejected(self):
        self.capture()
        self.alter_manifest(lambda d:next(iter(d['files'].values())).update(size=True))
        with self.assertRaises(t.TransferError):t.verify(self.out)

    def test_running_registry_blocks_without_process_query(self):
        registry=self.root/'registry.json';registry.write_text('{"mode":"running"}')
        self.plan['registry']=str(registry)
        with patch.object(t.subprocess,'run') as run:
            with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)
            run.assert_not_called()

    def test_unknown_registry_mode_blocks(self):
        registry=self.root/'registry.json';registry.write_text('{"mode":"unknown"}')
        self.plan['registry']=str(registry)
        with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)

    def test_process_inspection_failure_blocks(self):
        with patch.object(t.subprocess,'run',return_value=SimpleNamespace(returncode=1,stdout='')):
            with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)

    def test_noi_native_writer_blocks(self):
        result=SimpleNamespace(returncode=0,stdout=json.dumps([{'ProcessId':99999999,'Name':'NoiNativeHost.exe','CommandLine':'noi','ExecutablePath':'noi'}]))
        with patch.object(t.subprocess,'run',return_value=result):
            with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)

    def test_unrelated_process_is_allowed(self):
        result=SimpleNamespace(returncode=0,stdout=json.dumps([{'ProcessId':99999999,'Name':'unrelated.exe','CommandLine':'unrelated'}]))
        with patch.object(t.subprocess,'run',return_value=result):t.assert_windows_offline(self.plan)

    def test_scoped_python_writer_blocks(self):
        result=SimpleNamespace(returncode=0,stdout=json.dumps([{'ProcessId':99999999,'Name':'python.exe','CommandLine':str(self.source/'helper.py')}]))
        with patch.object(t.subprocess,'run',return_value=result):
            with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)

    def test_unreadable_possible_writer_blocks(self):
        result=SimpleNamespace(returncode=0,stdout=json.dumps([{'ProcessId':99999999,'Name':'electron.exe','CommandLine':None}]))
        with patch.object(t.subprocess,'run',return_value=result):
            with self.assertRaises(t.TransferError):t.assert_windows_offline(self.plan)

    def test_shipped_plan_excludes_gpm_components(self):
        plan=t.read_json(Path(__file__).with_name('source-plan.json'))
        for component in plan['components']:
            self.assertNotIn('gpm',component['id'].lower())
            self.assertNotIn('gpmlogin',component['source'].lower())
            self.assertIn('*gpm*',component['exclude_name_patterns'])

    def test_gpm_named_files_and_directories_excluded(self):
        self.plan['components'][0]['exclude_name_patterns']=['*gpm*']
        (self.source/'GPM-cache').mkdir()
        (self.source/'GPM-cache'/'state.json').write_text('fixture')
        (self.source/'settings.json.before-gpm-v4.bak').write_text('fixture')
        self.capture()
        self.assertEqual(len(t.inventory(self.plan)['excluded_paths']),2)
        self.assertFalse((self.out/'files'/'state'/'GPM-cache').exists())
        self.assertTrue((self.out/'files'/'state'/'state.json').exists())
        self.assertTrue((self.source/'GPM-cache'/'state.json').exists())
        self.assertEqual(len(t.inventory(self.plan)['files']),1)

    def test_exclusion_pattern_cannot_span_directories(self):
        self.plan['components'][0]['exclude_name_patterns']=['../*']
        with self.assertRaises(t.TransferError):t.validate_plan(self.plan)

    def test_invalid_exclusion_pattern_type_rejected(self):
        self.plan['components'][0]['exclude_name_patterns']=[None]
        with self.assertRaises(t.TransferError):t.validate_plan(self.plan)

    def test_gpm_process_does_not_block_unrelated_transfer(self):
        result=SimpleNamespace(returncode=0,stdout=json.dumps([{'ProcessId':99999999,'Name':'GPMLoginGlobal.exe','CommandLine':'unrelated'}]))
        with patch.object(t.subprocess,'run',return_value=result):t.assert_windows_offline(self.plan)


if __name__=='__main__':unittest.main()
