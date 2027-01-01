# AliasMode Manager offline migration

`import-legacy` is a separate Windows x64 executable built with Cargo's `legacy` feature. Its only input is the absolute directory of stock Electron 45.8.2 for Windows x64. The importer verifies the entire staged distribution against the same SHA-256 identity as the T08 fixture. The daily application does not call the importer.

For a separately authorized migration, quit both Managers, disconnect from the network and run `import-legacy.exe --electron-dist <absolute-stock-directory>` as the Windows user who owns the old profile. Confirm the native dialog to proceed. The importer reads the fixed Roaming AppData profile `aliasmode-manager` and writes the fixed Local AppData profile `local.aliasmode.manager.rust/data`. The only migrated records are `subscriptions-v2.bin` and `standalone-v1.bin`. The protected key preference from `Local State` is needed when either record exists. Cached Ping data stays with the old program. Importing a core trust record does not launch the core.

The importer refuses an active old profile and a busy, damaged or conflicting new store. Correct the underlying issue before retrying. An identical retry leaves the new ciphertext unchanged. The old profile remains available to the old program after the new program exits. Edits made after switching are not synchronized back to the old program. Redirected or linked paths, other Electron runtimes and cross-account decryption are outside this workflow. The importer limits the state and preferences input to 512 MiB and 256 KiB respectively.

## Synthetic Windows x64 acceptance

From the workspace root, prepare the already approved **stock runtime fixture** in `.runtime/rust-full/electron-45.8.2-win32-x64`. That directory must contain the unmodified contents of the official stock archive, including `version`, `electron.exe` and `resources/default_app.asar`. Use an already available fixture or extract a verified archive in that workspace directory. The test checks the full distribution SHA-256 `ebb796d619f77a8aea147caef01cde2f3dbcceb9b3deb7fee655afa9ca40d612` before running a fresh isolated copy. The existing workspace TypeScript dependencies are needed to load the M1 synthetic records. The test never looks for an installed application.

```powershell
node --check scripts/rust/migration/legacy-helper.cjs
node --check tests/rust/migration/fixture.cjs
rustfmt --edition 2021 --check src-tauri/manager/src/bin/import-legacy.rs
cargo test --manifest-path src-tauri/manager/Cargo.toml --locked --no-default-features --features legacy --bin import-legacy windows_roundtrip
```

The test is compiled only by Rust's test harness. It seeds the old stores with stock `safeStorage`, compares the reopened DPAPI pair to the old fixture digest, verifies the source ciphertext and idempotent destination ciphertext, refuses locked and aliased inputs, rejects damaged ciphertext and invalid state or preferences, and checks preservation of a damaged destination. It then restores and reopens the old encrypted snapshot through the old storage implementation. The actual migration runs headless in a child job with isolated paths and anonymous pipes. The fixture child returns only a digest, and its stderr is discarded. No production profile or installed Electron is used by these commands.
