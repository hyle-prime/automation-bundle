"""Read-only inventory, writing metadata only to --output.
No uploads, process control, secret export, Git changes or application writes.
"""
import argparse
import base64
import collections
import csv
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

CACHE = {'.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache',
         'cache', 'code cache', 'gpucache', 'dawnwebgpucache',
         'dawngraphitecache', 'npm-scratch-cache', 'isolated-npm-cache'}
HOSTS = {'com.gla_chatgpt_login_bridge', 'com.gla_chatgpt_login_bridge_autocreate',
         'com.noi.orbita_session', 'com.stripe_autofill_new_site.data_import',
         'com.local.student_queue_bridge', 'com.local.document_bridge'}
WINDOWS_PATH_LITERAL = re.compile(r"(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\"'\x60\r\n<>|]*")

def classify(component, rel):
    low = rel.lower()
    name = Path(rel).name.lower()
    if name.endswith(('.pending', '.tmp')):
        return 'TRANSACTION_RECOVERY_REVIEW'
    if name.endswith('.lock') or '.lock.' in name or name in {
        'lockfile', 'devtoolsactiveport', 'api_port.dat', 'window_session.dat',
        'noi-companion-startup-status.json'}:
        return 'TRANSIENT_DO_NOT_RESTORE'
    if 'private.dpapi' in low or name == 'local state' or name.endswith('.bin'):
        return 'MACHINE_BOUND_REVIEW'
    if component in {'operator-runtime', 'operator-userdata', 'companion-userdata',
                     'gologin-userdata', 'gpm-userdata', 'gpm-settings', 'identity-vault'}:
        return 'PRIVATE_STATE_QUIESCENT_EXPORT'
    if component == 'operator' and Path(rel).parts[0] in {
        'work', '.audit-snapshots', 'verification', 'outputs', 'logs', 'tmp'}:
        if low.startswith('work/native-session-activation/'):
            return 'NATIVE_RELEASE_SOURCE_RETAIN_REVIEW'
        return 'EVIDENCE_OR_BACKUP_REVIEW'
    if component == 'noi-release':
        return 'RELEASE_SOURCE_AND_MACHINE_STATE_REVIEW'
    if component in {'noi-verified', 'gologin-local'}:
        return 'INSTALLED_PACKAGE_OR_PROVIDER_STATE_REVIEW'
    if (name.startswith('.env') and name not in {'.env.example', '.env.template'}
        or name.endswith(('.pem', '.pfx', '.p12', '.key', '.secrets.txt', '.credentials.txt'))
        or 'config.json' in name or any(x in low for x in [
            'success', 'accounts', 'outlook', 'student_info', '_card', 'attempt_events',
            'bindings', 'pending', 'results.txt'])
        or name.endswith(('.sqlite3', '.sqlite', '.db', '.jsonl'))):
        return 'PRIVATE_CONFIG_OR_DURABLE_DATA'
    if component == 'operator' and rel.startswith('artifacts/'):
        return 'PRIVATE_RESULTS_OR_EVIDENCE_REVIEW'
    if name.endswith(('.zip', '.exe', '.dll', '.pak', '.asar', '.7z', '.crx')):
        return 'BINARY_RETAIN_OR_REBUILD_REVIEW'
    return 'SOURCE_OR_RESOURCE_RETAIN'

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--operator-root', type=Path, default=Path.cwd())
    ap.add_argument('--uzbek-root', type=Path, default=Path('C:/New_folder/Code/python/Uzebekistan'))
    ap.add_argument('--home', type=Path, default=Path.home())
    ap.add_argument('--output', type=Path, required=True)
    a = ap.parse_args()
    r, u, h, out = [x.resolve() for x in [a.operator_root, a.uzbek_root, a.home, a.output]]
    out.mkdir(parents=True, exist_ok=True)
    roots = {
        'operator': r, 'uzbekistan': u,
        'noi-verified': h/'Noi-Desktop-Verified-02',
        'noi-release': h/'Noi-Release-Staging-67aca65c',
        'identity-vault': h/'AppData/Local/NoiIdentityVault-01',
        'operator-runtime': h/'AppData/Local/GoLogin UI Automation',
        'operator-userdata': h/'AppData/Roaming/gologin-ui-automation',
        'companion-userdata': h/'AppData/Roaming/gologin-ui-automation-noi-service',
        'gologin-local': h/'.gologin', 'gologin-userdata': h/'AppData/Roaming/GoLogin',
        'gologin-install': h/'AppData/Local/Programs/GoLogin',
        'gpm-settings': h/'Documents/GPMLogin', 'gpm-userdata': h/'AppData/Roaming/GPMLogin',
        'link-pay': u.parent/'Link_pay', 'card-results': u.parent/'chkrr/chrome-extension-project',
        'document-bridge': h/'Documents/ChatGPT/VER STUDENT/transcript_tool',
        'stripe-reuse': u.parent/'stripe-autofill-reuse-billing', 'paypal': u.parent/'Paypal'}
    issues, registrations = [], []
    if os.name == 'nt':
        import winreg
        for vendor in ['Google/Chrome', 'Chromium', 'BraveSoftware/Brave-Browser',
                       'Microsoft/Edge', 'Orbita-Browser', 'Orbita', 'GoLogin/Orbita-Browser']:
            key = 'Software/'+vendor+'/NativeMessagingHosts'
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key.replace('/', '\\')) as parent:
                    for n in range(winreg.QueryInfoKey(parent)[0]):
                        name = winreg.EnumKey(parent, n)
                        if name not in HOSTS:
                            continue
                        with winreg.OpenKey(parent, name) as sub:
                            manifest = winreg.QueryValue(sub, None)
                        registrations.append(dict(hive='HKCU', key=key+'/'+name,
                                                  manifest=manifest, exists=Path(manifest).is_file()))
            except FileNotFoundError:
                pass
            except OSError as e:
                issues.append(dict(path=key, error=type(e).__name__))
    records, omitted, manifests, references = [], [], [], []
    env_names, counts = set(), collections.Counter()
    for component, base in roots.items():
        if not base.exists():
            issues.append(dict(component=component, path=str(base), error='ROOT_MISSING_OR_OPTIONAL_NOT_INSTALLED'))
            continue
        def onerror(e):
            issues.append(dict(component=component, path=str(e.filename), error=type(e).__name__))
        for current, dirs, files in os.walk(base, followlinks=False, onerror=onerror):
            cur, keep = Path(current), []
            for d in sorted(dirs):
                p, reason = cur/d, None
                if p.resolve() == out:
                    reason = 'GENERATED_INVENTORY'
                elif d.lower() in CACHE:
                    reason = 'REINSTALLABLE_DEPENDENCY_OR_CACHE_OR_GIT_METADATA'
                elif p.is_symlink() or getattr(p, 'is_junction', lambda: False)():
                    reason = 'LINK_REVIEW_TARGET_SEPARATELY'
                elif component in {'gologin-local', 'gologin-userdata', 'gpm-userdata', 'gpm-settings'} and d.lower() in {
                    'profiles', 'gologin-cached-profiles'}:
                    reason = 'LIVE_PROFILE_DATA_REQUIRES_PROVIDER_EXPORT_OR_QUIESCENT_SNAPSHOT'
                if reason:
                    omitted.append(dict(component=component, path=str(p), reason=reason))
                else:
                    keep.append(d)
            dirs[:] = keep
            for f in sorted(files):
                p = cur/f
                rel = p.relative_to(base).as_posix()
                try:
                    st = p.lstat()
                    if p.is_symlink() or getattr(st, 'st_file_attributes', 0) & 1024:
                        omitted.append(dict(component=component, path=str(p), reason='FILE_REPARSE_POINT_REVIEW'))
                        continue
                    records.append(dict(component=component, relative_path=rel, absolute_path=str(p),
                                        category=classify(component, rel), size=st.st_size,
                                        mtime_ns=st.st_mtime_ns, over_100MiB=st.st_size >= 100*1024*1024))
                    counts[component] += 1
                    if f == 'manifest.json' and (component in {'gologin-local', 'uzbekistan'} or
                                                 component == 'operator' and rel.startswith('extensions/')):
                        try:
                            b = p.read_bytes()
                            m = json.loads(b.decode('utf-8-sig'))
                            if isinstance(m, dict) and 'manifest_version' in m:
                                eid = ''
                                if m.get('key'):
                                    hx = hashlib.sha256(base64.b64decode(m['key'])).hexdigest()[:32]
                                    eid = ''.join(chr(97+int(x, 16)) for x in hx)
                                manifests.append(dict(component=component, path=str(p), name=m.get('name'),
                                    version=m.get('version'), extension_id_from_key=eid,
                                    manifest_sha256=hashlib.sha256(b).hexdigest(),
                                    options_page=(m.get('options_ui') or {}).get('page')))
                        except Exception as e:
                            issues.append(dict(path=str(p), error='MANIFEST_'+type(e).__name__))
                    current_source = (component == 'operator' and rel.startswith(('src/', 'scripts/'))
                                      or component == 'uzbekistan' and len(Path(rel).parts) == 1)
                    if current_source and p.suffix.lower() in {'.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.cs', '.ps1', '.bat'} and st.st_size < 2_000_000 and '.test.' not in f:
                        text = p.read_text(encoding='utf-8-sig', errors='replace')
                        for n, line in enumerate(text.splitlines(), 1):
                            for match in WINDOWS_PATH_LITERAL.finditer(line):
                                if len(match.group()) < 800:
                                    references.append(dict(component=component, file=rel, line=n, path_literal=match.group()))
                        env_names.update(re.findall(r'process\.env\.([A-Z][A-Z0-9_]+)', text))
                except OSError as e:
                    issues.append(dict(component=component, path=str(p), error=type(e).__name__))
    records.sort(key=lambda x: (x['component'], x['relative_path']))
    def dump(name, data):
        (out/name).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf8')
    dump('roots.json', {k: dict(path=str(v), exists=v.exists(), enumerated_files=counts[k]) for k,v in roots.items()})
    for name, data in [('omitted-subtrees', omitted), ('issues', issues),
                       ('native-host-registrations', registrations), ('extension-manifests', manifests),
                       ('source-path-references', references), ('environment-variable-names', sorted(env_names))]:
        dump(name+'.json', data)
    with (out/'files.csv').open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=list(records[0]) if records else ['component'])
        writer.writeheader()
        writer.writerows(records)
    with (out/'TREE.txt').open('w', encoding='utf8') as f:
        f.write('Metadata only. Live files were not copied or hashed. See omitted-subtrees.json and issues.json.\n')
        for component, base in roots.items():
            f.write('\n'+component+' = '+str(base)+'\n')
            for x in records:
                if x['component'] == component:
                    f.write('  '+x['relative_path']+' ['+x['category']+']\n')
    summary = dict(generated_at=datetime.now(timezone.utc).isoformat(), metadata_only=True,
                   live_snapshot_consistent=False, roots=len(roots), files=len(records),
                   omitted_subtrees=len(omitted), issues=issues,
                   bytes=sum(x['size'] for x in records), counts=dict(counts),
                   large_files=[{k:x[k] for k in ['component', 'relative_path', 'size']} for x in records if x['over_100MiB']])
    dump('summary.json', summary)
    print(json.dumps({k: summary[k] for k in ['generated_at', 'roots', 'files', 'omitted_subtrees', 'bytes', 'counts']}, indent=2))
    print('ISSUES', json.dumps(issues, ensure_ascii=False))

if __name__ == '__main__':
    main()
