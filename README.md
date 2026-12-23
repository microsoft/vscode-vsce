# @vscode/vsce

> _The Visual Studio Code Extension Manager_

[![Build Status](https://dev.azure.com/monacotools/Monaco/_apis/build/status/npm/microsoft.vscode-vsce?repoName=microsoft%2Fvscode-vsce&branchName=main)](https://dev.azure.com/monacotools/Monaco/_build/latest?definitionId=446&repoName=microsoft%2Fvscode-vsce&branchName=main)
[![Version](https://img.shields.io/npm/v/@vscode/vsce.svg)](https://npmjs.org/package/@vscode/vsce)

This tool assists in packaging and publishing Visual Studio Code extensions.

Read the [**Documentation**](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) on the VS Code website.

## Requirements

[Node.js](https://nodejs.org/en/) at least `22.x.x`.

### Linux

In order to save credentials safely, this project uses [`@napi-rs/keyring`](https://www.npmjs.com/package/@napi-rs/keyring), which uses the system Secret Service and falls back to the Linux kernel keyring. Setting the `VSCE_STORE=file` environment variable will revert back to the file credential store. Using the `VSCE_PAT` environment variable will also avoid using the system credential store.

### Signing

Signing (`--sign-tool`, `generate-manifest`, `verify-signature`, and `publish` with `--manifestPath` and `--signaturePath`) uses [`@vscode/vsce-sign`](https://www.npmjs.com/package/@vscode/vsce-sign), an optional dependency that npm installs by default. If it can't be installed, for example because it doesn't support your platform, the rest of `vsce` still works and only signing fails. Publishing with a signature archive made elsewhere (`--sigzipPath`) doesn't need it.

`@vscode/vsce-sign` puts its platform binary in place with a `postinstall` script. Package managers that block dependency install scripts skip it: npm 12 by default, pnpm 10 and later, and any install with `--ignore-scripts`. The signing commands then stop with an error that says so. To sign, allow the script for `@vscode/vsce-sign`:

| How you installed `vsce` | What to run |
| --- | --- |
| npm, in a project | `npm approve-scripts @vscode/vsce-sign`, then `npm rebuild @vscode/vsce-sign` (npm 12 also accepts `npm install-scripts approve`) |
| npm, globally | `npm install -g @vscode/vsce --allow-scripts=@vscode/vsce-sign` |
| npx | `npx --allow-scripts=@vscode/vsce-sign @vscode/vsce <command>` |
| pnpm | `pnpm approve-builds` (with `-g` for global installs), then select `@vscode/vsce-sign` |

If your npm configuration sets `ignore-scripts=true`, also pass `--ignore-scripts=false` to `npm rebuild`.

### Upgrading saved PATs

When a command needs a saved Personal Access Token and the publisher has none in the current native credential store, `vsce` checks for that publisher's old `keytar` credential. If one is found in an interactive terminal, it offers:

```text
A saved PAT for publisher 'your-publisher' was found in the previous credential store. Copy it to the new store? [y/N]
```

Enter `Y` to copy just that publisher's PAT and continue without re-entering it. Enter `N` (or press Enter) to continue to the normal PAT prompt without copying anything. Migration is skipped in non-interactive runs such as CI.

- **Windows:** reads the requested Windows Credential Manager entry using the built-in Windows PowerShell. No `keytar` installation is needed.
- **Linux:** requires `secret-tool` (`libsecret-tools` on Debian/Ubuntu) and access to the same desktop Secret Service used previously. You may be prompted to unlock the keyring.
- **macOS:** existing Keychain entries are already compatible; no copying is necessary.

Existing PATs in the new store take precedence; migration does not run while listing publishers or logging out. Each copied PAT is read back before it is used. **Old keytar entries are never modified or deleted**, so older `vsce` versions can still use them. Declining or logging out does not permanently suppress the offer: the old PAT can be offered again when needed, but copying always requires fresh consent. Logout removes only the new entry and does not revoke the PAT.

Credential writes are serialized across `vsce` processes, and the destination is checked again after confirmation to avoid overwriting a newer PAT. The non-secret lock lives under `~/.vsce-keytar-migration`; no PATs or consent decisions are stored there. A command waits up to 30 seconds for the lock; a lock abandoned by a crashed process can be recovered after two minutes.

If legacy lookup or copying fails, `vsce` displays a warning and continues to the normal PAT prompt. Install the required helper/unlock the keyring and retry, or enter a PAT to save it normally. Migration helpers time out after 30 seconds. Using `VSCE_STORE=file`, `VSCE_PAT`, or `--pat` does not trigger this native-store migration; the existing plaintext-file migration is unchanged.

## Usage

```console
$ npx @vscode/vsce --version
```

`@vscode/vsce` is meant to be mainly used as a command-line tool. It can also be used as a library since it exposes a small [API](https://github.com/microsoft/vscode-vsce/blob/main/src/api.ts). When using `@vscode/vsce` as a library, be sure to sanitize any user input used in API calls to prevent security issues.

Supported package managers:

- `npm >=6`
- `yarn >=1 <2`
- `pnpm` with an isolated or hoisted `node_modules` installation
- `bun` with an isolated or hoisted `node_modules` installation

If you [bundle](https://code.visualstudio.com/api/working-with-extensions/bundling-extension) your extension or don't have a package manager, it is recommended to use the `--no-dependencies` flag, or `vsce.dependencies: false` in your `package.json`. When `dependencies` is not set, `vsce` skips dependency collection if `node_modules` is present in your ignore patterns. Use `--dependencies` (or `vsce.dependencies: true`) to force dependency collection.

### Packaging a Bun extension

Run `bun install` first, then run `vsce ls`, `vsce package` or `vsce publish` from the extension directory. Select Bun with `--bun` or `"vsce": { "bun": true }`. This also works in a workspace where the Bun lockfile is in a parent directory.

`vsce` recognizes `"packageManager": "bun@..."` in the extension's `package.json`. Otherwise, it uses a local `bun.lock` or `bun.lockb` only if no other package manager was detected. Existing npm, Yarn and pnpm lockfiles take precedence over a Bun lockfile. Use `--no-bun` to disable Bun detection. Neither `--no-yarn` nor `--no-pnpm` switches an existing pipeline to Bun based on a lockfile.

`vsce` follows installed production dependencies, including linked workspace packages, without copying the Bun store or requiring npm. If removing workspace symlinks would make a missing optional peer visible, `vsce` stops rather than changing what the extension loads. Bundle the extension in that case. For bundled extensions, `vsce package --bun --no-dependencies` still runs `bun run vscode:prepublish` if defined. Version bumps use `bun pm version`. Keep Bun on `PATH` for these commands.

In the API, use `PackageManager.Bun` for `listFiles` (which defaults to npm), or `useBun: true` for `createVSIX` and `publish`.

### Verifying a VSIX before publishing

```console
$ vsce verify my-extension-1.0.0.vsix
```

Run `vsce verify` on an existing package, from any directory. You can also pass the path with `-i` or `--packagePath`. It checks each file's ZIP checksum and looks for duplicate paths without extracting the extension. It validates `extension/package.json` (including the publisher), `extension.vsixmanifest` and `[Content_Types].xml`, then checks that the manifests agree and reference files in the package.

The command runs offline and exits with a non-zero status if verification fails. It doesn't run extension scripts, require Marketplace credentials or check a signature (use `vsce verify-signature` for that). Passing these local checks doesn't guarantee Marketplace acceptance.

### Packaging a pnpm extension

Run `pnpm install` first, then run `vsce ls`, `vsce package` or `vsce publish` from the extension directory. `vsce` detects pnpm from the `packageManager` field, `pnpm-lock.yaml`, the installed pnpm metadata or a `pnpm-workspace.yaml` in the project or a parent directory. Use `--pnpm` (or `"vsce": { "pnpm": true }`) to select it explicitly, or `--no-pnpm` to disable detection. The existing `--yarn` and `--no-yarn` flags still select Yarn and npm respectively.

`vsce` packages installed production dependencies, including linked workspace packages, as regular files under `node_modules`. You don't need `--follow-symlinks` or `shamefully-hoist`. Use the paths shown by `vsce ls` in `.vscodeignore` or `package.json`'s `files` list, not paths inside the pnpm store. If you bundle all dependencies, use `--no-dependencies`. This still runs `pnpm run vscode:prepublish` when the script is defined.

Keep pnpm on `PATH` so `vsce` can read the production graph with `pnpm list`, including `packageExtensions` and overrides. A cycle that refers back to a package under a different alias can require symlinks to preserve module identity. If `vsce` reports such a cycle, bundle the extension instead.

In the API, use `PackageManager.Pnpm` for `listFiles` (which defaults to npm), or `usePnpm: true` for `createVSIX` and `publish`.

## Configuration

You can configure the behavior of `vsce` by using CLI flags (run `vsce --help` to list them all). Example:

```console
$ npx @vscode/vsce publish --baseImagesUrl https://my.custom/base/images/url
```

Or you can also set them in the `package.json`, so that you avoid having to retype the common options again. Example:

```jsonc
// package.json
{
  "vsce": {
    "baseImagesUrl": "https://my.custom/base/images/url",
    "dependencies": false, // almost never true
    "yarn": false
  },
  "packageManager": "pnpm@11.0.0", // optional
}
```

### Trusted publishing

`vsce publish --oidc` publishes from GitHub Actions without storing a Personal Access Token. Configure a trusted
publishing policy for the repository and workflow on the Visual Studio Marketplace, then grant the workflow permission
to request an OIDC token:

```yaml
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx @vscode/vsce publish --oidc
```

OIDC publishing requests a GitHub Actions token for the `marketplace.visualstudio.com` audience and exchanges it for a
Marketplace session token valid for up to 15 minutes. The exchange uses
`POST /_apis/gallery/token?api-version=7.2-preview.1` with `Authorization: FederatedToken <GitHub OIDC JWT>` and a JSON
body containing `publisherName`. The session token is then used in place of a PAT for publishing. It does not fall back
to a PAT when token acquisition or exchange fails.

## Development

First clone this repository, then:

```console
$ npm install
$ npm run watch:build # or `watch:test` to also build tests
```

Once the watcher is up and running, you can run out of sources with:

```console
$ node vsce
```

Tests can be executed with:

```console
$ npm test
```

> **Note:** [Yarn](https://www.npmjs.com/package/yarn) is required to run the tests. Install [pnpm](https://pnpm.io/installation) and [Bun](https://bun.com/docs/installation) to also run their respective offline installation tests. CI sets `VSCE_TEST_REQUIRE_PNPM=1` to require the pnpm tests and `VSCE_TEST_REQUIRE_BUN=1` on Linux to require the Bun tests.

The [Bun fixture](./src/test/fixtures/bun) contains only source files. The tests pack its local dependencies into temporary tarballs, install them with both linkers, and compare the extension's behavior before and after packaging. Run just these integration tests with `npm test -- --grep "Bun offline installs"`.
