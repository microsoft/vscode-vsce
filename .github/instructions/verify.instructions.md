---
description: Consider the impact on vsce verify for every feature and bug fix.
applyTo: '**'
---

# Keep `vsce verify` in sync

For every feature or bug fix, ask whether `vsce verify` could now reject a valid VSIX or accept a broken one. If so, update verification and its tests in the same change. If the change has no effect on the finished package or what makes it valid, no verifier change is needed.

## What belongs in verification?

- Check rules that can be evaluated from the VSIX alone: archive structure and integrity, required files, manifest fields and content types, agreement between manifests, referenced assets and entry points, and target or engine compatibility.
- Distinguish required data from optional metadata. Keep accepting older valid packages when a new field is optional. For example, if a feature adds an optional asset, check that its declared path exists, but don't require every extension to include it.
- Keep source-only checks and remote policy out of `verify`. For example, check that a declared entry point is packaged, not which ignore rule excluded it. Publisher permissions, version availability and signature verification belong to other commands.

## How to add a check

- Reuse or extract a shared validation rule when packaging or publishing enforces the same constraint. Keep archive reading in `src/zip.ts`, VSIX checks in `src/verify.ts` and CLI handling in `src/main.ts`.
- Keep verification offline and read-only. Don't run extension code, build scripts, package managers or update checks. Stream payloads and retain only the metadata needed for validation.
- Name the offending file and field or path, explain what's expected and report independent problems together. Invalid packages must produce a non-zero exit code.
- In `src/test/verify.test.ts`, exercise a valid packaged extension and a VSIX modified to reproduce the failure. Assert the specific diagnostic. Cover older packages or boundary values when relevant, and update the README if user-facing behavior changes.
- For rules shared with `package`, test that both commands reject the same defect for the same reason. Use `src/test/fixtures/verify` to zip the invalid inputs directly, since a failed `package` run produces no VSIX.
