# UI Audit Report

## Passed

- Design quality: Geist, emerald accent, premium dark neutral base, asymmetric operator layout, consistent spacing and clear hierarchy.
- No emoji, cheap meta labels, generic AI-purple gradient, marketing hero or AIDA page structure.
- Button contrast, keyboard focus, dialog semantics, focus trap and reduced-motion handling are present.
- Config import supports CSV/JSON, row status, row inspector, masked passwords and normalized export.
- Dry-run safety is visible in the top bar and workflow pages.
- Real jobs require exact `RUN REAL JOB` input before the action button becomes enabled.
- Renderer is sandboxed and uses preload IPC; it does not import filesystem or Playwright.
- Main process owns config IO, report export, screenshots and core service execution.
- JobRunner blocks concurrent jobs and streams real log/profile/result events.
- Debug host is fixed to `127.0.0.1` across settings, IPC and launcher.
- Unknown verification remains distinct from success.
- Quick Create requires only quantity and one Create click; it does not require config, dry-run, or typed confirmation.
- Quick Create streams planned names, creating and final status to both Create and Results pages.
- Real validation created and independently re-verified `profile-001`, `profile-002`, `profile-004` and `profile-005` through the Electron UI. `profile-003` from an earlier validation attempt also remains in the account.
- Quick Create now skips post-create read-back by user request; earlier strict validation remains documented in logs/artifacts.
- Quantity validation rejects empty, zero, negative, decimal and over-limit values.
- Progress shows elapsed time, average/profile, remaining estimate, current item and whether post-create verification is skipped.
- CLI commands use the same core services and still typecheck.
- UI rendered without horizontal overflow at 1366 x 768.
- Production Electron preload and IPC were verified after fixing the preload format.

## Failed

- None found in the completed code paths.

## Risky

- Full `npm audit` reports development-toolchain advisories in Vite/electron-vite. Production dependencies pass `npm audit --omit=dev`.
- Stop job is cooperative: an in-progress GoLogin UI action finishes before the next step is cancelled.
- Some GoLogin bulk actions do not expose deterministic read-back and correctly remain `unknown`.
- The current Trial account paywalls Add Multiple Profiles, and Default Profile Settings does not expose the four required Advanced fields. Creation therefore remains sequential, but Quick Create no longer pays the post-create verification cost.

## Missing

- None for the Quick Create acceptance path.

## Required Fixes

- No critical Quick Create fixes remain after real validation.
- Do not apply `npm audit fix --force`; wait for an electron-vite release that officially supports the patched Vite major.
