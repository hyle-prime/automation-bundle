# Stripe Window Arranger

Local PowerShell WinForms tool for arranging GoLogin/Orbita profile windows, then sending the Stripe extension hotkeys to each arranged profile.

## Open

Recommended:

```text
Open Window Arranger.vbs
```

Manual command:

```powershell
powershell -ExecutionPolicy Bypass -STA -File .\arrange-orbita-gui.ps1
```

## Hotkeys

- `Import Data`: sends `Ctrl+Shift+7`.
- `Start`: sends `Ctrl+Shift+8`.

The Stripe extension handles the actual import/start logic. The arranger only focuses arranged browser windows and sends hotkeys.

## Uzbekistan Import Verification

The tool verifies each import before moving to the next profile:

- `UZBEKISTAN.txt` decreases by 7 lines (country plus six address fields).
- The same target window title receives `[IMPORT OK]`.

If either check fails, that profile is counted as failed and the tool does not treat the import as successful.

## Defaults

- Profile keyword: `profile` (also matches email/numbered titles like `name@hotmail.com` and `49. name@hotmail.com`)
- Columns: `3`
- Max primary windows: `6`
- Focus delay: `500ms`
- Hotkey delay: `1500ms`
- Import wait: `8000ms`

Increase `Import wait` to `12000` or `15000` if many profiles or slow proxies cause import acknowledgement timeouts.

## Notes

`Import Data` needs the profile to be on an `http/https` page so the extension content script can receive the hotkey. `Start` sends `Ctrl+Shift+8` to every arranged window as requested.

Debug log:

```text
arranger-debug.log
```
