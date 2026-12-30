import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decodeArrangerFrame, parsePlacementWatcherResult } from "./core/windowArrangerService.js";

const frame = (value: unknown) => `GLA_RESULT:${Buffer.from(JSON.stringify(value), "utf8").toString("base64")}`;
const value = { ok: true, elapsedMs: 1250, stableForMs: 750,
  slots: [{ profileName: "profile-fixture", placed: true, title: 'Thai ภาษาไทย\t\r\n"\\' + 'x'.repeat(5000) }] };

test("framed result preserves long unicode titles and control characters with progress output", () => {
  const stdout = 'GLA_PLACED:{"profileName":"profile-fixture","placed":true}\r\n' + frame(value) + '\r\n';
  // Capture can be split inside any base64 byte; the complete stdout is parsed
  // only after child completion, independently of progress chunk boundaries.
  const chunks = Array.from({ length: Math.ceil(stdout.length / 13) }, (_, i) => stdout.slice(i * 13, i * 13 + 13));
  assert.deepEqual(parsePlacementWatcherResult(chunks.join('')), value);
});

test("missing, duplicate, malformed and truncated frames fail closed", () => {
  for (const stdout of ['', JSON.stringify(value), frame(value) + '\n' + frame(value), 'GLA_RESULT:%%%!',
    'GLA_RESULT:' + Buffer.from('{"ok":true,').toString('base64'), frame({ ok: true })]) {
    assert.throws(() => parsePlacementWatcherResult(stdout));
  }
});

test("PowerShell console frame avoids formatter wrapping of long final JSON", { skip: process.platform !== 'win32' }, () => {
  const json = Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
  const script = `$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${json}')); [Console]::Out.WriteLine('GLA_RESULT:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))`;
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual(parsePlacementWatcherResult(stdout), value);
});

test("external arranger success and failure writers frame JSON without host wrapping", { skip: process.platform !== 'win32' }, () => {
  const source = readFileSync('C:/New_folder/Code/python/Uzebekistan/window-arranger/arrange-orbita-gui.ps1', 'utf8');
  const writers = source.match(/if \(\$Json\) \{\s+if \(\$FramedJson\) \{[\s\S]*?\} else \{ Write-Output[^\n]+\}\s+\}/g);
  assert.equal(writers?.length, 2);
  for (const writer of writers!) {
    const json = Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
    const script = `$Json=$true; $FramedJson=$true; $result = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${json}')) | ConvertFrom-Json; ${writer}`;
    const stdout = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {encoding:'utf8',windowsHide:true});
    assert.deepEqual(JSON.parse(decodeArrangerFrame(stdout)), value);
  }
  const failure = {ok:false, error:'fixture scan failure'};
  const data = Buffer.from(JSON.stringify(failure)).toString('base64');
  const script = `$Json=$true; $FramedJson=$true; $result = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json; ${writers![1]} ; exit 1`;
  const child = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {encoding:'utf8',windowsHide:true});
  assert.equal(child.status, 1);
  assert.deepEqual(JSON.parse(decodeArrangerFrame(child.stdout)), failure);
  assert.throws(() => decodeArrangerFrame('GLA_ARRANGER_RESULT:%%%'));
  assert.throws(() => decodeArrangerFrame(''));
});
