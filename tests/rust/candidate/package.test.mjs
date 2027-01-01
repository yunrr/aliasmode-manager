import assert from 'node:assert/strict'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  appEntry, assertPrivate, assertWindowsX64, buildEnvironment, nsisInspector, pathRemaps, selectInstaller, verifyImporterRuntime,
} from '../../../scripts/rust/package.mjs'
import { ensureDirectory, publishCandidate, withBuildLock, withFreshNsis } from '../../../scripts/rust/publish.mjs'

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

test('large binary privacy scanning finds paths spanning a chunk boundary', () => {
  const boundary = 8 * 1024 * 1024
  const image = Buffer.alloc(boundary + 256)
  const prefix = 'D:/Synthetic Workspace/项目'
  assert.doesNotThrow(() => assertPrivate(image, remaps, 'fixture.exe'))
  for (const [encoding, alignment] of [['utf8', 0], ['utf16le', 0], ['utf16le', 1]]) {
    for (const offset of [boundary - 4 + alignment, boundary + 64 + alignment]) {
      image.write(prefix.toUpperCase(), offset, encoding)
      assert.throws(() => assertPrivate(image, remaps, 'fixture.exe'), /含本机编译路径/)
      image.fill(0, offset)
    }
  }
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

test('NSIS inspection finds the sole main executable and rejects bundled helpers', () => {
  const app = '$INSTDIR\\aliasmode-manager.exe'
  const listing = `Path = ${app}\r\nSize = 123\r\n\r\nPath = $PLUGINSDIR\\System.dll\r\nPath = uninstall.exe\r\n`
  assert.equal(appEntry(listing), app)
  assert.equal(appEntry('Path = aliasmode-manager.exe\n'), 'aliasmode-manager.exe')
  assert.throws(() => appEntry(`${listing}Path = import-legacy.exe\r\n`))
  assert.throws(() => appEntry(`${listing}Path = another/aliasmode-manager.exe\r\n`))
  assert.throws(() => appEntry('Path = uninstall.exe\r\n'))
})

const project = fileURLToPath(new URL('../../../', import.meta.url))
const testDirectory = join(project, '.runtime', 'rust-full', 'package-tests')
const portable = 'AliasMode-Manager-x64-portable.exe'
const installer = 'AliasMode-Manager-x64-setup.exe'
const importer = 'import-legacy.exe'
const sidecar = 'import-legacy-runtime'
const fileNames = [portable, installer, importer]

function fixture(t) {
  ensureDirectory(project, testDirectory)
  const root = mkdtempSync(join(testDirectory, 'pack-'))
  t.after(() => rmSync(root, { recursive: true }))
  const intermediate = join(root, 'build')
  const release = join(root, 'release')
  const run = (build) => withBuildLock(root, intermediate, build)

  const artifacts = (revision) => ({
    appBytes: Buffer.from(`portable ${revision}`),
    setupBytes: Buffer.from(`setup ${revision}`),
    importerBytes: Buffer.from(`importer ${revision}`),
  })
  const publish = (revision, { move } = {}) =>
    run((workspace) => publishCandidate(root, workspace, artifacts(revision), move))
  const outputBytes = () => fileNames.map((name) => readFileSync(join(release, name), 'utf8'))
  return { root, intermediate, release, artifacts, run, publish, outputBytes }
}

function denied() {
  return Object.assign(new Error('synthetic sharing violation'), { code: 'EPERM' })
}

test('publication writes only the fixed EXEs and leaves an existing legacy runtime alone', (t) => {
  const f = fixture(t)
  mkdirSync(join(f.release, 'historical'), { recursive: true })
  writeFileSync(join(f.release, 'historical', portable), 'historical copy')
  writeFileSync(join(f.release, 'builder-debug.yml'), 'keep')

  f.publish(1)
  assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
  assert.deepEqual(readdirSync(f.release).sort(), [...fileNames, 'builder-debug.yml', 'historical'].sort())

  const runtime = join(f.release, sidecar)
  const external = join(f.root, 'historical-runtime')
  mkdirSync(external)
  writeFileSync(join(external, 'marker'), 'old unowned runtime')
  symlinkSync(external, runtime, 'junction')
  f.publish(2, { move(source, destination) {
    assert.notEqual(basename(source), sidecar)
    assert.notEqual(basename(destination), sidecar)
    if (source === join(f.release, portable)) {
      for (const name of ['7zip', 'nsis-built']) {
        const scratch = join(f.intermediate, '.package-lock', name)
        mkdirSync(scratch)
        writeFileSync(join(scratch, 'fixture.exe'), 'build scratch')
      }
    }
    renameSync(source, destination)
  } })
  assert.deepEqual(f.outputBytes(), ['portable 2', 'setup 2', 'importer 2'])
  assert.ok(lstatSync(runtime).isSymbolicLink())
  assert.deepEqual(readdirSync(runtime), ['marker'])
  assert.equal(readFileSync(join(runtime, 'marker'), 'utf8'), 'old unowned runtime')
  assert.equal(readFileSync(join(f.release, 'builder-debug.yml'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(f.release, 'historical', portable), 'utf8'), 'historical copy')
  assert.deepEqual(readdirSync(f.release).sort(), [...fileNames, sidecar, 'builder-debug.yml', 'historical'].sort())
  assert.deepEqual(readdirSync(f.intermediate), [])
})

test('an occupied old target restores previous moves and allows a normal retry', (t) => {
  const f = fixture(t)
  f.publish(1)
  assert.throws(() => f.publish(2, { move(source, destination) {
    if (source === join(f.release, installer)) throw denied()
    renameSync(source, destination)
  } }), /无法替换 AliasMode-Manager-x64-setup.exe（EPERM）。发布已回滚/)
  assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
  assert.deepEqual(readdirSync(f.intermediate), [])
  f.publish(3)
  assert.deepEqual(f.outputBytes(), ['portable 3', 'setup 3', 'importer 3'])
})

test('failed installation after moving new artifacts restores old executables and preserves the legacy runtime', (t) => {
  const f = fixture(t)
  f.publish(1)
  const runtime = join(f.release, sidecar)
  mkdirSync(runtime)
  writeFileSync(join(runtime, 'electron.exe'), 'old runtime')

  assert.throws(() => f.publish(2, { move(source, destination) {
    if (destination === join(f.release, importer) && basename(join(source, '..')) === 'staged') throw denied()
    renameSync(source, destination)
  } }), /无法替换 import-legacy\.exe（EPERM）。发布已回滚/)
  assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
  assert.equal(readFileSync(join(runtime, 'electron.exe'), 'utf8'), 'old runtime')
  assert.deepEqual(readdirSync(f.intermediate), [])
})

test('failed rollback retains the old artifact in a named recovery directory and blocks another build', (t) => {
  const f = fixture(t)
  f.publish(1)
  assert.throws(() => f.publish(2, { move(source, destination) {
    if (destination === join(f.release, installer)) throw denied()
    renameSync(source, destination)
  } }), /未能回滚 AliasMode-Manager-x64-setup.exe。请从 .*package-lock 中的 backup 恢复/)
  assert.equal(readFileSync(join(f.intermediate, '.package-lock', 'backup', installer), 'utf8'), 'setup 1')
  assert.equal(readFileSync(join(f.release, portable), 'utf8'), 'portable 1')
  assert.equal(readFileSync(join(f.release, importer), 'utf8'), 'importer 1')
  assert.throws(() => f.publish(3), /打包锁 .* 已存在/)
})

test('publication rejects linked release paths and conflicting output types', (t) => {
  const f = fixture(t)
  const elsewhere = join(f.root, 'other')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, f.release, 'junction')
  assert.throws(() => f.publish(1), /release 的类型或链接/)
  assert.deepEqual(readdirSync(elsewhere), [])
  rmSync(f.release)
  mkdirSync(join(f.release, importer), { recursive: true })
  assert.throws(() => f.publish(2), /import-legacy.exe 的类型或链接/)
  assert.deepEqual(readdirSync(f.release), [importer])
})

for (const conflict of ['portable directory', 'setup hard link', 'unexpected backup file']) {
  test(`publication retains the ${conflict} introduced after preflight`, (t) => {
    const f = fixture(t)
    f.publish(1)
    const lock = join(f.intermediate, '.package-lock')
    const backup = join(lock, 'backup')
    const savedPortable = join(f.root, 'original-portable.exe')
    const savedSetup = join(f.root, 'linked-setup.exe')
    const marker = conflict === 'portable directory' ? join(backup, portable, 'marker')
      : join(backup, conflict === 'setup hard link' ? installer : 'marker')

    let injected = false
    try {
      assert.throws(() => f.publish(2, { move(source, destination) {
        if (conflict === 'portable directory' && destination === join(backup, portable)) {
          renameSync(source, savedPortable)
          mkdirSync(source)
          writeFileSync(join(source, 'marker'), 'user data')
          injected = true
        }
        renameSync(source, destination)
        if (conflict === 'setup hard link' && destination === join(backup, installer)) {
          linkSync(destination, savedSetup)
          injected = true
        }
        if (conflict === 'unexpected backup file' && destination === join(f.release, importer)) {
          writeFileSync(marker, 'user data', { flag: 'wx' })
          injected = true
        }
      } }), /无法安全清理发布备份.*package-lock.*backup/)
    } finally {
      assert.ok(injected, 'the fault injection ran')
      assert.ok(existsSync(marker), 'the conflicting backup entry survived cleanup')
      assert.equal(readFileSync(marker, 'utf8'), conflict === 'setup hard link' ? 'setup 1' : 'user data')
    }

    const original = conflict === 'portable directory' ? savedPortable : join(backup, portable)
    assert.equal(readFileSync(original, 'utf8'), 'portable 1')
    assert.equal(readFileSync(join(backup, importer), 'utf8'), 'importer 1')
    assert.deepEqual(f.outputBytes(), ['portable 2', 'setup 2', 'importer 2'])
    assert.throws(() => f.publish(3), /打包锁 .* 已存在/)
  })
}

test('failed publication retains a replacement directory moved back into staging', (t) => {
  const f = fixture(t)
  f.publish(1)
  const staged = join(f.intermediate, '.package-lock', 'staged')
  const installed = join(f.release, portable)
  const marker = join(staged, portable, 'marker')
  const movedAside = join(f.root, 'new-portable.exe')

  let injected = false
  try {
    assert.throws(() => f.publish(2, { move(source, destination) {
      if (source === join(staged, installer) && !injected) {
        renameSync(installed, movedAside)
        mkdirSync(installed)
        writeFileSync(join(installed, 'marker'), 'user data')
        injected = true
      }
      if (source === join(staged, installer)) throw denied()
      renameSync(source, destination)
    } }), /EPERM.*发布已回滚.*无法安全清理发布暂存.*package-lock.*staged/)
  } finally {
    assert.ok(injected, 'the fault injection ran')
    assert.ok(existsSync(marker), 'the conflicting staged entry survived cleanup')
    assert.equal(readFileSync(marker, 'utf8'), 'user data')
  }

  assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
  assert.equal(readFileSync(movedAside, 'utf8'), 'portable 2')
  assert.throws(() => f.publish(3), /打包锁 .* 已存在/)
})

test('the build lock rejects concurrent work and releases after a failed build', (t) => {
  const f = fixture(t)
  assert.throws(() => f.run(() => f.run(() => assert.fail('second build acquired lock'))), /打包锁 .* 已存在/)
  assert.deepEqual(readdirSync(f.intermediate), [])
  assert.equal(f.run(() => 'ran'), 'ran')
})

test('a failure before publication preserves unknown entries inside the build lock', (t) => {
  const f = fixture(t)
  const name = 'user-file'
  assert.throws(() => f.run((workspace) => {
    writeFileSync(join(workspace.path, name), 'unrelated')
    throw new Error('build failed')
  }), /build failed.*无法清理打包锁/)
  assert.equal(readFileSync(join(f.intermediate, '.package-lock', name), 'utf8'), 'unrelated')
  assert.throws(() => f.run(() => assert.fail('build acquired a recovery lock')), /打包锁 .* 已存在/)
})

function runtimeCheckFixture(t) {
  const f = fixture(t)
  const file = join(f.root, importer)
  const artifacts = f.artifacts(2)
  const env = { Systemroot: 'system-fixture', USERPROFILE: profile, TeMp: 'foreign-temp', TMP: 'foreign-tmp' }
  writeFileSync(file, artifacts.importerBytes)
  f.publish(1)
  const checkAndPublish = (spawn) => f.run((workspace) => {
    verifyImporterRuntime(file, artifacts.importerBytes, workspace, env, spawn)
    assert.deepEqual(readdirSync(workspace.path), [])
    return publishCandidate(f.root, workspace, artifacts)
  })
  return { ...f, file, checkAndPublish }
}

const marker = Buffer.from('STOCK_RUNTIME_OK\n')

test('runtime check runs the exact importer under the lock with an isolated environment', (t) => {
  const f = runtimeCheckFixture(t)
  f.checkAndPublish((file, args, options) => {
    const cwd = join(f.intermediate, '.package-lock', 'verify-runtime')
    const temp = join(cwd, 'temp')
    assert.equal(file, f.file)
    assert.deepEqual(args, ['--verify-runtime'])
    assert.equal(options.cwd, cwd)
    assert.deepEqual(options.env, { SystemRoot: 'system-fixture', TEMP: temp, TMP: temp, SystemTemp: temp })
    assert.equal(options.timeout, 120_000)
    assert.equal(options.maxBuffer, 4096)
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'])
    assert.deepEqual(readdirSync(cwd), ['temp'])
    assert.deepEqual(readdirSync(temp), [])
    assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
    assert.throws(() => f.run(() => assert.fail('second build acquired lock')), /打包锁 .* 已存在/)
    const extracted = join(temp, 'stock')
    mkdirSync(extracted)
    writeFileSync(join(extracted, 'electron.exe'), 'fixture runtime')
    rmSync(extracted, { recursive: true })
    return { status: 0, stdout: marker }
  })
  assert.deepEqual(f.outputBytes(), ['portable 2', 'setup 2', 'importer 2'])
  assert.deepEqual(readdirSync(f.intermediate), [])
})

test('runtime check rejects errors and any stdout other than the exact success marker', (t) => {
  const f = runtimeCheckFixture(t)
  const failures = [
    [{ error: { code: 'ETIMEDOUT' }, status: null, stdout: marker }, /ETIMEDOUT/],
    [{ error: { code: 'ENOBUFS' }, status: null, stdout: marker }, /ENOBUFS/],
    [{ status: null, signal: 'SIGTERM', stdout: marker }, /SIGTERM/],
    [{ status: 1, stdout: marker }, /退出码 1/],
    ...['', 'STOCK_RUNTIME_OK', 'STOCK_RUNTIME_OK\r\n', 'STOCK_RUNTIME_OK\nextra', ' STOCK_RUNTIME_OK\n'].map((value) =>
      [{ status: 0, stdout: Buffer.from(value) }, /精确的成功标记/]),
  ]
  for (const [failure, expected] of failures) {
    assert.throws(() => f.checkAndPublish(() => ({ ...failure, stderr: Buffer.from(profile) })), (error) => {
      assert.match(error.message, expected)
      assert.ok(!error.message.includes(profile))
      return true
    })
    assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
    assert.deepEqual(readdirSync(f.intermediate), [])
  }
  f.checkAndPublish(() => ({ status: 0, stdout: marker }))
  assert.deepEqual(f.outputBytes(), ['portable 2', 'setup 2', 'importer 2'])
})

for (const location of ['cwd', 'TEMP']) {
  test(`runtime check refuses publication if ${location} still contains files`, (t) => {
    const f = runtimeCheckFixture(t)
    let residue
    assert.throws(() => f.checkAndPublish((_file, _args, options) => {
      residue = join(location === 'cwd' ? options.cwd : options.env.TEMP, 'residue')
      writeFileSync(residue, 'unexpected')
      return { status: 0, stdout: marker }
    }), /无法安全清理导入器自检工作区/)
    assert.equal(readFileSync(residue, 'utf8'), 'unexpected')
    assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
    assert.throws(() => f.run(() => assert.fail('build acquired a recovery lock')), /打包锁 .* 已存在/)
  })
}

test('runtime check rejects changed executable bytes both before and after running', (t) => {
  const f = runtimeCheckFixture(t)
  assert.throws(() => f.checkAndPublish((file) => {
    writeFileSync(file, 'changed during check')
    return { status: 0, stdout: marker }
  }), /与本次构建的字节不一致/)
  assert.throws(() => f.checkAndPublish(() => assert.fail('ran changed executable')), /与本次构建的字节不一致/)
  assert.deepEqual(f.outputBytes(), ['portable 1', 'setup 1', 'importer 1'])
  assert.deepEqual(readdirSync(f.intermediate), [])
})

test('NSIS builds repeat in a clean output directory and restore prior contents on error', (t) => {
  const f = fixture(t)
  const output = join(f.intermediate, 'target', 'bundle', 'nsis')
  const current = 'AliasMode Manager Rust_0.1.0_x64-setup.exe'
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, current), 'previous package')
  writeFileSync(join(output, 'notes.txt'), 'unrelated')
  const build = (fail) => f.run((workspace) => withFreshNsis(f.root, output, workspace, () => {
    assert.deepEqual(readdirSync(output), [])
    writeFileSync(join(output, current), 'new package')
    if (fail) throw new Error('bundle failed')
    return selectInstaller(readdirSync(output), '0.1.0')
  }))

  assert.equal(build(false), current)
  assert.throws(() => build(true), /bundle failed/)
  assert.equal(build(false), current)
  assert.equal(readFileSync(join(output, 'notes.txt'), 'utf8'), 'unrelated')
  assert.equal(readFileSync(join(output, current), 'utf8'), 'previous package')
  assert.deepEqual(readdirSync(join(f.intermediate, 'target', 'bundle')), ['nsis'])
  assert.deepEqual(readdirSync(f.intermediate), ['target'])
})

function nsisRecoveryFixture(t) {
  const f = fixture(t)
  const output = join(f.intermediate, 'bundle', 'nsis')
  const lock = join(f.intermediate, '.package-lock')
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'setup.exe'), 'previous setup')
  const build = (move) => f.run((workspace) => withFreshNsis(f.root, output, workspace, () => {
    writeFileSync(join(output, 'setup.exe'), 'new setup')
    return 'built'
  }, move))
  return { ...f, output, lock, build }
}

const windowsRename = { skip: process.platform !== 'win32' }

test('NSIS cleanup retries a transient sharing violation without repeating successful moves', windowsRename, (t) => {
  const f = nsisRecoveryFixture(t)
  const attempts = []
  assert.equal(f.build((source, destination) => {
    const name = basename(destination)
    attempts.push(name)
    if (name === 'nsis-built' && attempts.length === 2) throw denied()
    renameSync(source, destination)
  }), 'built')
  assert.deepEqual(attempts, ['nsis-before', 'nsis-built', 'nsis-built', 'nsis'])
  assert.equal(readFileSync(join(f.output, 'setup.exe'), 'utf8'), 'previous setup')
  assert.deepEqual(readdirSync(f.intermediate), ['bundle'])
})

test('NSIS cleanup stops after bounded retries and preserves the backup on a persistent sharing violation', windowsRename, (t) => {
  const f = nsisRecoveryFixture(t)
  const attempts = []
  assert.throws(() => f.build((source, destination) => {
    const name = basename(destination)
    attempts.push(name)
    if (name === 'nsis-built') throw denied()
    renameSync(source, destination)
  }), /无法恢复 NSIS 中间输出（EPERM）/)
  assert.deepEqual(attempts, ['nsis-before', ...Array(4).fill('nsis-built')])
  assert.equal(readFileSync(join(f.lock, 'nsis-before', 'setup.exe'), 'utf8'), 'previous setup')
  assert.equal(readFileSync(join(f.output, 'setup.exe'), 'utf8'), 'new setup')
  assert.throws(() => f.run(() => assert.fail('build acquired a recovery lock')), /打包锁 .* 已存在/)
})

test('NSIS cleanup checks that the destination is still vacant after a transient sharing violation', windowsRename, (t) => {
  const f = nsisRecoveryFixture(t)
  let attempts = 0
  assert.throws(() => f.build((source, destination) => {
    if (basename(destination) === 'nsis-built') {
      attempts++
      writeFileSync(destination, 'unexpected destination', { flag: 'wx' })
      throw denied()
    }
    renameSync(source, destination)
  }), /无法恢复 NSIS 中间输出（EEXIST）/)
  assert.equal(attempts, 1)
  assert.equal(readFileSync(join(f.lock, 'nsis-built'), 'utf8'), 'unexpected destination')
  assert.equal(readFileSync(join(f.lock, 'nsis-before', 'setup.exe'), 'utf8'), 'previous setup')
  assert.equal(readFileSync(join(f.output, 'setup.exe'), 'utf8'), 'new setup')
})

function missing7Zip(command) {
  if (command === '7z.exe') {
    const cause = Object.assign(new Error('synthetic missing executable'), { code: 'ENOENT' })
    throw new Error('could not launch 7-Zip', { cause })
  }
}

function installSynthetic7Zip(project) {
  let directory = project
  for (const name of ['electron-builder', 'app-builder-lib', 'electron-winstaller']) {
    directory = join(directory, 'node_modules', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name }))
  }
  const vendor = join(directory, 'vendor')
  mkdirSync(vendor)
  writeFileSync(join(vendor, '7z-x64.exe'), 'fixture EXE')
  writeFileSync(join(vendor, '7z-x64.dll'), 'fixture DLL')
  return vendor
}

test('installed 7-Zip is preferred and reports unsupported formats and execution failures', (t) => {
  const f = fixture(t)
  const programFiles = join(f.root, 'Program Files')
  const installed = join(programFiles, '7-Zip', '7z.exe')
  mkdirSync(join(programFiles, '7-Zip'), { recursive: true })
  writeFileSync(installed, 'installed 7-Zip')
  f.run((workspace) => {
    assert.equal(nsisInspector(f.root, workspace, { env: { ProgramFiles: programFiles } }, (command, args) => {
      assert.equal(command, installed)
      assert.deepEqual(args, ['i', '-sccUTF-8'])
      return Buffer.from('Formats:\n    Nsis')
    }), installed)
    assert.throws(() => nsisInspector(f.root, workspace, { env: {} }, (command) => {
      assert.equal(command, '7z.exe')
      return Buffer.from('Formats:\n    7z')
    }), /需要支持 NSIS/)
    assert.throws(() => nsisInspector(f.root, workspace, { env: {} }, () => { throw denied() }), { code: 'EPERM' })
    assert.deepEqual(readdirSync(workspace.path), [])
  })
})

test('missing system 7-Zip uses the paired project EXE and DLL and checks NSIS support', (t) => {
  const f = fixture(t)
  const vendor = installSynthetic7Zip(f.root)
  f.run((workspace) => {
    const selected = nsisInspector(f.root, workspace, { env: {} }, (command) => {
      missing7Zip(command)
      assert.equal(command, join(workspace.path, '7zip', '7z.exe'))
      assert.equal(readFileSync(command, 'utf8'), 'fixture EXE')
      assert.equal(readFileSync(join(workspace.path, '7zip', '7z.dll'), 'utf8'), 'fixture DLL')
      return Buffer.from('Formats:\n    Nsis')
    })
    assert.equal(basename(selected), '7z.exe')
  })
  assert.deepEqual(readdirSync(f.intermediate), [])
  assert.throws(() => f.run((workspace) => nsisInspector(f.root, workspace, { env: {} }, (command) => {
    missing7Zip(command)
    return Buffer.from('Formats:\n    7z')
  })), /需要支持 NSIS/)

  rmSync(join(vendor, '7z-x64.dll'))
  assert.throws(() => f.run((workspace) => nsisInspector(f.root, workspace, { env: {} }, (command) => {
    missing7Zip(command)
    assert.fail('must not run a partial 7-Zip installation')
  })), /项目依赖中的 7z-x64.exe 或 7z-x64.dll 不可用/)
})

test('missing system 7-Zip rejects vendor directories linked outside the dependency tree', (t) => {
  const f = fixture(t)
  const vendor = installSynthetic7Zip(f.root)
  const external = join(f.root, 'foreign-vendor')
  renameSync(vendor, external)
  symlinkSync(external, vendor, 'junction')
  assert.throws(() => f.run((workspace) => nsisInspector(f.root, workspace, { env: {} }, (command) => {
    missing7Zip(command)
    assert.fail('must not run linked vendor binaries')
  })), /项目依赖中的 7z-x64.exe 或 7z-x64.dll 不可用/)
})
