import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import {
  appEntry, assertPrivate, assertWindowsX64, buildEnvironment, candidateArtifacts, pathRemaps, selectInstaller,
} from '../../../scripts/rust/package.mjs'

const profile = 'C:\\SyntheticUser\\Profile'
const repository = 'D:\\Synthetic Workspace\\项目'
const remaps = pathRemaps(profile, repository)

test('Rust flags remap both slash styles without splitting paths at spaces', () => {
  const directory = 'D:\\Synthetic Workspace\\target'
  const env = buildEnvironment({ CARGO_TARGET_DIR: 'unrelated-target' }, remaps, directory)
  assert.equal(env.CARGO_TARGET_DIR, directory)
  assert.deepEqual(env.CARGO_ENCODED_RUSTFLAGS.split('\u001f'), [
    `--remap-path-prefix=${profile}=/build/user`,
    '--remap-path-prefix=C:/SyntheticUser/Profile=/build/user',
    `--remap-path-prefix=${repository}=/build/project`,
    '--remap-path-prefix=D:/Synthetic Workspace/项目=/build/project',
  ])
  assert.throws(() => pathRemaps('', repository))
  assert.throws(() => pathRemaps('C:\\Synthetic=User', repository))
})

test('native trimming is scoped to AWS-LC x64 MSVC and preserves the proven single argument', () => {
  const key = 'AWS_LC_SYS_CFLAGS_x86_64_pc_windows_msvc'
  const inherited = { CFLAGS: '/O2', AWS_LC_SYS_CFLAGS_aarch64_pc_windows_msvc: '/O1' }
  const env = buildEnvironment(inherited, pathRemaps('C:/SyntheticUser/Profile/', repository), 'target')
  assert.equal(env[key], `/d1trimfile:${profile}\\`)
  assert.equal(env.CFLAGS, inherited.CFLAGS)
  assert.equal(env.AWS_LC_SYS_CFLAGS_aarch64_pc_windows_msvc, inherited.AWS_LC_SYS_CFLAGS_aarch64_pc_windows_msvc)
  assert.equal(Object.hasOwn(env, 'AWS_LC_SYS_CFLAGS'), false)
  assert.equal(buildEnvironment({ [key]: env[key] }, remaps, 'target')[key], env[key])
})

test('native trimming fails closed on ambiguous paths and overriding flags', () => {
  for (const unsafe of ['C:\\Synthetic User', 'C:\\Synthetic"User', 'C:RelativeUser']) {
    assert.throws(() => buildEnvironment({}, pathRemaps(unsafe, repository), 'target'), /单个 AWS-LC MSVC/)
  }
  for (const key of [
    'AWS_LC_SYS_CFLAGS_x86_64_pc_windows_msvc',
    'aws_lc_sys_cflags_x86_64_pc_windows_msvc',
    'AWS_LC_SYS_HOST_CFLAGS_x86_64_pc_windows_msvc',
    'TARGET_CFLAGS',
    'CFLAGS_x86_64-pc-windows-msvc',
  ]) {
    assert.throws(() => buildEnvironment({ [key]: '/O2' }, remaps, 'target'), /可能覆盖/)
  }
})

test('explicit Cargo home is remapped and scanned in both slash styles', () => {
  const home = 'E:/Synthetic Cargo/Registry'
  const withCargoHome = pathRemaps(profile, repository, home)
  const env = buildEnvironment({ CARGO_HOME: home }, withCargoHome, 'target')
  assert.equal(env.CARGO_HOME, home)
  for (const path of [home, home.replaceAll('/', '\\')]) {
    assert.ok(env.CARGO_ENCODED_RUSTFLAGS.split('\u001f').includes(`--remap-path-prefix=${path}=/build/cargo`))
    for (const encoding of ['utf8', 'utf16le']) {
      assert.throws(() => assertPrivate(Buffer.from(`${path}/src/fixture.c`, encoding), withCargoHome, 'fixture.exe'), /含本机编译路径/)
    }
  }
  assert.throws(() => pathRemaps(profile, repository, 'relative-cargo'), /CARGO_HOME/)
})

test('binary privacy checks reject UTF-8 and either UTF-16LE alignment', () => {
  for (const [prefix] of remaps) {
    for (const encoding of ['utf8', 'utf16le']) {
      for (const offset of [0, 1]) {
        const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(`${prefix.toUpperCase()}/crate.rs`, encoding)])
        assert.throws(() => assertPrivate(bytes, remaps, 'fixture.exe'), /^Error: fixture\.exe 含本机编译路径。$/)
      }
    }
  }
  assert.doesNotThrow(() => assertPrivate(Buffer.from('/build/project/src/main.rs'), remaps, 'fixture.exe'))
})

test('PE checks accept x64 and reject a truncated or non-x64 executable', () => {
  const image = Buffer.alloc(128)
  image.writeUInt16LE(0x5a4d)
  image.writeUInt32LE(64, 60)
  image.writeUInt32LE(0x4550, 64)
  image.writeUInt16LE(0x8664, 68)
  image.writeUInt16LE(0x20b, 88)
  assert.doesNotThrow(() => assertWindowsX64(image, 'fixture.exe'))
  assert.throws(() => assertWindowsX64(image.subarray(0, 89), 'fixture.exe'))
  image.writeUInt16LE(0xaa64, 68)
  assert.throws(() => assertWindowsX64(image, 'fixture.exe'))
})

test('installer selection requires one x64 current-version output', () => {
  const current = 'AliasMode Manager Rust_0.1.0_x64-setup.exe'
  const stale = 'AliasMode Manager Rust_0.0.9_x64-setup.exe'
  assert.equal(selectInstaller([current], '0.1.0'), current)
  assert.throws(() => selectInstaller([], '0.1.0'))
  assert.throws(() => selectInstaller([stale], '0.1.0'))
  assert.throws(() => selectInstaller([stale, current], '0.1.0'))
  assert.throws(() => selectInstaller([current.replace('x64', 'arm64')], '0.1.0'))
})

test('candidate publication maps the portable name, installer and standalone importer to their build bytes', () => {
  const directory = join('.validation', 'rust-candidate', 'fixture-batch')
  const setupName = 'AliasMode Manager Rust_0.1.0_x64-setup.exe'
  const appBytes = Buffer.from([0x01, 0x00])
  const setupBytes = Buffer.from([0x02, 0x00])
  const importerBytes = Buffer.from([0x03, 0x00])

  assert.deepEqual(candidateArtifacts(directory, { appBytes, setupName, setupBytes, importerBytes }), [
    [join(directory, 'AliasMode-Manager-x64-portable.exe'), appBytes],
    [join(directory, setupName), setupBytes],
    [join(directory, 'import-legacy.exe'), importerBytes],
  ])
})

test('NSIS inspection finds the sole main executable and rejects bundled helpers', () => {
  const app = '$INSTDIR\\aliasmode-manager.exe'
  const listing = `Path = ${app}\r\nSize = 123\r\n\r\nPath = $PLUGINSDIR\\System.dll\r\nPath = uninstall.exe\r\n`
  assert.equal(appEntry(listing), app)
  assert.equal(appEntry('Path = aliasmode-manager.exe\n'), 'aliasmode-manager.exe')
  assert.throws(() => appEntry(`${listing}Path = import-legacy.exe\r\n`))
  assert.throws(() => appEntry(`${listing}Path = another/aliasmode-manager.exe\r\n`))
  assert.throws(() => appEntry('Path = uninstall.exe\r\n'))
})
