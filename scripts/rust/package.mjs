import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const manager = join(root, 'src-tauri', 'manager')
const runtime = join(root, '.runtime', 'rust-full')
const candidateRoot = join(root, '.validation', 'rust-candidate')
const target = 'x86_64-pc-windows-msvc'
const app = 'aliasmode-manager'
const importer = 'import-legacy'
const binName = `${app}.exe`
const cargoTargetDir = join(runtime, 'target')
const release = join(cargoTargetDir, target, 'release')
const nsisDir = join(release, 'bundle', 'nsis')
const bufferLimit = 32 * 1024 * 1024
const cargoFlagSeparator = '\u001f'
const awsLcCflags = `AWS_LC_SYS_CFLAGS_${target.replaceAll('-', '_')}`

export function pathRemaps(profile, repository, cargoHome) {
  const directories = [[profile, '/build/user'], [repository, '/build/project']]
  if (cargoHome !== undefined) {
    if (!/^[a-z]:[\\/][^\\/]/i.test(cargoHome) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(cargoHome)) {
      throw new Error('候选构建要求 CARGO_HOME 使用明确的盘符绝对目录。')
    }
    directories.push([cargoHome, '/build/cargo'])
  }
  return directories.flatMap(([path, mapped]) => {
    if (!path || path.includes('=') || path.includes(cargoFlagSeparator)) {
      throw new Error('需要可用于 Rust 路径重映射的用户目录和工作区目录。')
    }
    const windows = path.replaceAll('/', '\\').replace(/\\+$/, '')
    return [windows, windows.replaceAll('\\', '/')].map((prefix) => [prefix, mapped])
  })
}

export function buildEnvironment(env, remaps, targetDir) {
  const [profile] = remaps.find(([prefix, mapped]) => mapped === '/build/user' && prefix.includes('\\')) ?? []
  // AWS-LC forwards this value as CFLAGS. Keep the MSVC argument a single token.
  if (!profile || !/^[a-z]:\\[^\\]/i.test(profile) || /[\s"']/.test(profile) ||
      Array.from(profile).some((character) => character.charCodeAt(0) < 32)) {
    throw new Error('无法将用户目录作为单个 AWS-LC MSVC 路径裁剪参数传递。')
  }
  const trimFlag = `/d1trimfile:${profile}\\`
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase()
    // AWS-LC prefers HOST/TARGET_CFLAGS. cc also prefers its hyphenated target key.
    if (/^(?:AWS_LC_SYS_)?(?:HOST|TARGET)_CFLAGS(?:_X86_64_PC_WINDOWS_MSVC)?$/.test(name) ||
        name === `CFLAGS_${target.toUpperCase()}` ||
        (name === awsLcCflags.toUpperCase() && (key !== awsLcCflags || value !== trimFlag))) {
      throw new Error('现有 AWS-LC 或目标 CFLAGS 可能覆盖 MSVC 路径裁剪参数。')
    }
  }
  return {
    ...env,
    CARGO_TARGET_DIR: targetDir,
    CARGO_ENCODED_RUSTFLAGS: remaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`).join(cargoFlagSeparator),
    [awsLcCflags]: trimFlag,
  }
}

export function assertPrivate(bytes, remaps, label) {
  const prefixes = remaps.map(([prefix]) => prefix.toLowerCase())
  for (const text of [bytes.toString('utf8'), bytes.toString('utf16le'), bytes.subarray(1).toString('utf16le')]) {
    const normalized = text.toLowerCase()
    if (prefixes.some((prefix) => normalized.includes(prefix))) {
      throw new Error(`${label} 含本机编译路径。`)
    }
  }
}

export function assertWindowsX64(bytes, label) {
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0
  if (pe < 64 || pe + 26 > bytes.length || bytes.readUInt16LE(0) !== 0x5a4d ||
      bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 ||
      bytes.readUInt16LE(pe + 24) !== 0x20b) {
    throw new Error(`${label} 不是 Windows x64 PE32+ 程序。`)
  }
}

export function selectInstaller(files, version) {
  const executables = files.filter((file) => file.toLowerCase().endsWith('.exe'))
  if (executables.length !== 1 || !executables[0].endsWith(`_${version}_x64-setup.exe`)) {
    throw new Error('应当恰好生成一个当前版本的 Windows x64 NSIS 安装器。')
  }
  return executables[0]
}

export function appEntry(listing) {
  const paths = Array.from(listing.matchAll(/^Path = ([^\r\n]+)\r?$/gm), (match) => match[1])
  const exes = paths.filter((path) => /\.exe$/i.test(path))
  const name = (path) => path.split(/[\\/]/).at(-1).toLowerCase()
  const apps = exes.filter((path) => name(path) === binName)
  if (apps.length !== 1 || exes.some((path) => ![binName, 'uninstall.exe'].includes(name(path)))) {
    throw new Error('NSIS 必须仅包含一个主程序及可选卸载程序。')
  }
  return apps[0]
}

function assertIdentical(actual, expected, label) {
  if (!actual.equals(expected)) throw new Error(`${label} 与本次构建的字节不一致。`)
}

function ensureDirectory(path) {
  let current = root
  for (const segment of relative(root, path).split(sep)) {
    current = join(current, segment)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) mkdirSync(current)
    else if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('候选输出路径必须是工作区内的普通目录。')
  }
}

function readArtifact(file) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info?.isFile() || info.size === 0) throw new Error(`${basename(file)} 缺失或不是非空普通文件。`)
  return readFileSync(file)
}

function configVersion() {
  // bundle 会自动合并平台配置，并可在打包前执行配置中的命令。
  if (process.env.TAURI_CONFIG !== undefined || readdirSync(manager).some((name) =>
    /^tauri\.windows\.conf\.(json5?|toml)$/i.test(name) || /^Tauri\.windows\.toml$/i.test(name))) {
    throw new Error('候选打包要求使用独立工作区中的默认 Tauri 配置。')
  }
  const config = JSON.parse(readFileSync(join(manager, 'tauri.conf.json'), 'utf8'))
  const { build, bundle, version } = config
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ||
      build?.frontendDist !== '../../.runtime/rust-full/renderer' || build.beforeBundleCommand ||
      config.mainBinaryName || !bundle?.active || !bundle.useLocalToolsDir ||
      bundle.targets?.length !== 1 || bundle.targets[0] !== 'nsis' || bundle.externalBin || bundle.resources ||
      bundle.createUpdaterArtifacts || bundle.windows?.bundleVCRuntime ||
      bundle.windows?.webviewInstallMode?.type !== 'skip' || bundle.windows.nsis?.installMode !== 'currentUser' ||
      bundle.windows.nsis.template || bundle.windows.nsis.installerHooks) {
    throw new Error('Tauri 配置不符合单应用 NSIS、当前用户安装和预装 WebView2 的候选约定。')
  }
  return version
}

function printDiagnostics(text, remaps) {
  let output = text
  for (const [prefix, mapped] of [...remaps].sort((a, b) => b[0].length - a[0].length)) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    output = output.replace(new RegExp(escaped, 'gi'), mapped)
  }
  if (output) process.stderr.write(output)
}

function invoke(command, args, { cwd, env, remaps, label, output = 'log', shell = false, maxBuffer = bufferLimit }) {
  const result = spawnSync(command, args, { cwd, env, shell, maxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  printDiagnostics(result.stderr?.toString('utf8') ?? '', remaps)
  if (output === 'log') printDiagnostics(result.stdout?.toString('utf8') ?? '', remaps)
  if (result.error || result.status !== 0) {
    throw new Error(`${label} 失败（${result.error?.code ?? result.signal ?? `退出码 ${result.status}`}）。`)
  }
  return result.stdout
}

function buildBinary(name, feature, options) {
  const file = join(release, `${name}.exe`)
  const messages = invoke('cargo', [
    'build', '--locked', '--release', '--target', target, '--no-default-features',
    '--features', feature, '--bin', name, '--message-format=json-render-diagnostics',
  ], { ...options, cwd: manager, label: `Cargo ${name} (${feature})`, output: 'cargo' })
  // Cargo 可复用依赖及同 feature 的缓存。每次仍须返回本轮解析的精确目标和 feature 集合。
  let matches = 0
  for (const line of messages.toString('utf8').split(/\r?\n/).filter(Boolean)) {
    const message = JSON.parse(line)
    if (message.reason !== 'compiler-artifact' || message.target?.name !== name ||
        !message.target.kind.includes('bin') || !message.executable ||
        resolve(message.executable).toLowerCase() !== file.toLowerCase() || message.profile?.test !== false) continue
    const expected = feature === 'desktop-test' ? ['desktop', 'desktop-test'] : [feature]
    if (message.features.length === expected.length && expected.every((item) => message.features.includes(item))) matches++
  }
  if (matches !== 1) throw new Error(`Cargo 未确认 ${name} (${feature}) 的发布产物。`)
  const bytes = readArtifact(file)
  assertWindowsX64(bytes, `${name}.exe`)
  assertPrivate(bytes, options.remaps, `${name}.exe`)
  return bytes
}

function prepareNsisOutput(retry) {
  ensureDirectory(nsisDir)
  if (readdirSync(nsisDir).length === 0) return
  if (!retry) throw new Error('NSIS 输出目录已有文件。确认没有其他构建后，用 --retry 保留旧输出并重新打包。')
  renameSync(nsisDir, `${nsisDir}-previous-${randomUUID()}`)
}

function nsisInspector(options) {
  const programFiles = options.env.ProgramFiles
  const default7Zip = programFiles && join(programFiles, '7-Zip', '7z.exe')
  const command = default7Zip && existsSync(default7Zip) ? default7Zip : '7z.exe'
  const formats = invoke(command, ['i', '-sccUTF-8'], {
    ...options, label: '7-Zip 格式检查', output: 'capture',
  })
  if (!/\bNsis\b/i.test(formats.toString('utf8'))) throw new Error('候选打包需要支持 NSIS 的完整版 7-Zip。')
  return command
}

function verifyNsis(command, file, expected, options) {
  // 使用完整版 7-Zip 的 NSIS 解析器，读取安装负载，无需运行安装器。
  const inspect = { ...options, label: '7-Zip NSIS 负载检查', output: 'capture' }
  const listing = invoke(command, ['l', '-ba', '-slt', '-sccUTF-8', '-tNsis', file], inspect).toString('utf8')
  assertPrivate(Buffer.from(listing, 'utf8'), options.remaps, 'NSIS 负载路径')
  const entry = appEntry(listing)
  const packedApp = invoke(command, ['x', '-so', '-spd', '-tNsis', file, entry], {
    ...inspect, maxBuffer: expected.length + 1024,
  })
  assertIdentical(packedApp, expected, 'NSIS 内的主程序')
}

export function candidateArtifacts(directory, { appBytes, setupName, setupBytes, importerBytes }) {
  return [
    [join(directory, 'AliasMode-Manager-x64-portable.exe'), appBytes],
    [join(directory, setupName), setupBytes],
    [join(directory, `${importer}.exe`), importerBytes],
  ]
}

function publishCandidate(artifacts) {
  ensureDirectory(candidateRoot)
  const id = randomUUID()
  const staging = join(candidateRoot, `.pending-${id}`)
  const output = join(candidateRoot, id)
  const files = candidateArtifacts(output, artifacts)
  mkdirSync(staging)
  for (const [destination, bytes] of files) {
    const name = basename(destination)
    const file = join(staging, name)
    writeFileSync(file, bytes, { flag: 'wx' })
    assertIdentical(readArtifact(file), bytes, name)
  }
  renameSync(staging, output)
  for (const [destination, bytes] of files) {
    const digest = createHash('sha256').update(bytes).digest('hex')
    console.log(`${digest}  ${relative(root, destination)}`)
  }
}

function main(args) {
  const flag = args[0]
  if (args.length > 1 || (flag && !['--retry', '--build-desktop-test'].includes(flag))) {
    throw new Error('用法：node scripts/rust/package.mjs [--retry | --build-desktop-test]')
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('候选构建需要 Windows x64 Node.js。')
  const version = configVersion()
  const remaps = pathRemaps(process.env.USERPROFILE, root, process.env.CARGO_HOME)
  const env = buildEnvironment(process.env, remaps, cargoTargetDir)
  const options = { cwd: root, remaps, env }
  ensureDirectory(cargoTargetDir)
  ensureDirectory(join(runtime, 'renderer'))
  const buildRenderer = () => invoke('pnpm run rust:renderer', [], { ...options, label: '隔离渲染器构建', shell: true })
  if (flag === '--build-desktop-test') {
    buildRenderer()
    buildBinary(app, 'desktop-test', options)
    console.log(relative(root, join(release, binName)))
    return
  }
  const sevenZip = nsisInspector(options)
  prepareNsisOutput(flag === '--retry')
  buildRenderer()
  const appBytes = buildBinary(app, 'desktop', options)
  const importerBytes = buildBinary(importer, 'legacy', options)
  // 命令为固定字面量，Windows 上通过 shell 解析 pnpm 的命令入口。
  invoke('pnpm exec tauri bundle --ci --no-sign -b nsis --no-binary-patching --features desktop --target x86_64-pc-windows-msvc', [], {
    ...options, cwd: manager, label: 'Tauri NSIS 打包', shell: true,
  })
  const setupName = selectInstaller(readdirSync(nsisDir), version)
  const setupPath = join(nsisDir, setupName)
  const setupBytes = readArtifact(setupPath)
  assertPrivate(setupBytes, remaps, 'NSIS 安装器')
  assertIdentical(readArtifact(join(release, binName)), appBytes, 'Tauri 打包后的主程序')
  verifyNsis(sevenZip, setupPath, appBytes, options)
  assertIdentical(readArtifact(setupPath), setupBytes, '核验后的 NSIS 安装器')
  publishCandidate({ appBytes, setupName, setupBytes, importerBytes })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    // 系统 I/O 异常的消息可能含本机绝对路径。
    console.error(error.code ? `候选处理失败（${error.code}）。` : error.message)
    process.exitCode = 1
  }
}
