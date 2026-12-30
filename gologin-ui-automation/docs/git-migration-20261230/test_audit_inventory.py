import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('audit_inventory', Path(__file__).with_name('audit_inventory.py'))
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)

class ClassificationTests(unittest.TestCase):
    def test_source_is_retained(self):
        self.assertEqual(audit.classify('operator', 'src/core/autoCreateRegistry.ts'), 'SOURCE_OR_RESOURCE_RETAIN')
    def test_env_is_private(self):
        self.assertEqual(audit.classify('operator', '.env.local'), 'PRIVATE_CONFIG_OR_DURABLE_DATA')
    def test_durable_runtime_is_not_cache(self):
        self.assertEqual(audit.classify('operator-runtime', 'auto-create-registry.json'), 'PRIVATE_STATE_QUIESCENT_EXPORT')
    def test_secret_ledger_stays_private(self):
        self.assertEqual(audit.classify('operator-runtime', 'account-assignment-secret.json'), 'PRIVATE_STATE_QUIESCENT_EXPORT')
    def test_account_output_is_retained(self):
        self.assertEqual(audit.classify('operator', 'artifacts/chatgpt-registration-accounts.txt'), 'PRIVATE_CONFIG_OR_DURABLE_DATA')
    def test_database_is_retained(self):
        self.assertEqual(audit.classify('uzbekistan', 'thai_addresses.sqlite3'), 'PRIVATE_CONFIG_OR_DURABLE_DATA')
    def test_native_source_in_work_is_not_discarded(self):
        self.assertEqual(audit.classify('operator', 'work/native-session-activation/host/NoiNativeHost.cs'), 'NATIVE_RELEASE_SOURCE_RETAIN_REVIEW')
    def test_pending_is_recovery_data(self):
        self.assertEqual(audit.classify('uzbekistan', 'queue.pending'), 'TRANSACTION_RECOVERY_REVIEW')
    def test_tmp_requires_review(self):
        self.assertEqual(audit.classify('operator-runtime', 'receipt.json.tmp'), 'TRANSACTION_RECOVERY_REVIEW')
    def test_lock_is_transient(self):
        self.assertEqual(audit.classify('operator-runtime', 'owner.lock'), 'TRANSIENT_DO_NOT_RESTORE')
    def test_dpapi_is_machine_bound(self):
        self.assertEqual(audit.classify('identity-vault', 'private.dpapi'), 'MACHINE_BOUND_REVIEW')
    def test_release_source_is_reviewed(self):
        self.assertEqual(audit.classify('noi-release', 'release-tools/provision.cjs'), 'RELEASE_SOURCE_AND_MACHINE_STATE_REVIEW')
    def test_runtime_window_identity_is_transient(self):
        self.assertEqual(audit.classify('uzbekistan', 'window_session.dat'), 'TRANSIENT_DO_NOT_RESTORE')
    def test_manifest_is_retained(self):
        self.assertEqual(audit.classify('uzbekistan', 'manifest.json'), 'SOURCE_OR_RESOURCE_RETAIN')
    def test_https_is_not_a_windows_path(self):
        self.assertIsNone(audit.WINDOWS_PATH_LITERAL.search('https://example.invalid/path'))
    def test_escaped_windows_path_is_included(self):
        match = audit.WINDOWS_PATH_LITERAL.search('const x = "C:\\\\Users\\\\Example\\\\data.txt";')
        self.assertEqual(match.group(), 'C:\\\\Users\\\\Example\\\\data.txt')
    def test_drive_relative_path_is_not_absolute(self):
        self.assertIsNone(audit.WINDOWS_PATH_LITERAL.search('C:relative.txt'))

if __name__ == '__main__':
    unittest.main()
