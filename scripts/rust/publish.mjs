import {
  cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

const lockName = '.package-lock'
const runtimeName = 'import-legacy-runtime'
const sharingRetries = process.platform === 'win32' ? 3 : 0
const retryDelay = 50
const retryWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

function ordinaryEntry(path, directory) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && ((directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) ||
      entry.isSymbolicLink() || relative(path, realpathSync(path)) !== '')) {
    throw new Error(`${basename(path)} 的类型或链接不符合打包约定。`)
  }
  return entry
}

export function ensureDirectory(root, path) {
  const location = relative(root, path)
  if (isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) {
    throw new Error('候选输出路径必须位于工作区内。')
  }
  let current = root
  for (const segment of location.split(sep).filter(Boolean)) {
    current = join(current, segment)
    if (ordinaryEntry(current, true)) continue
    try {
      mkdirSync(current)
    } catch (error) {
      // Another build can create the shared parent before either acquires the lock.
      if (error.code !== 'EEXIST' || !ordinaryEntry(current, true)) throw error
    }
  }
}

function withCleanup(action, cleanup) {
  let result
  try {
    result = action()
  } catch (error) {
    try {
      cleanup()
    } catch (cleanupError) {
      const message = error.code ? `候选处理失败（${error.code}）。` : error.message
      throw new AggregateError([error, cleanupError], `${message} ${cleanupError.message}`, { cause: cleanupError })
    }
    throw error
  }
  cleanup()
  return result
}

export function withBuildLock(root, runtime, build) {
  ensureDirectory(root, runtime)
  const path = join(runtime, lockName)
  const label = relative(root, path)
  try {
    mkdirSync(path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`打包锁 ${label} 已存在。请先确认构建已退出，并检查是否有待恢复的备份。`, { cause: error })
  }
  const workspace = { path, label, preserve: false }
  return withCleanup(() => build(workspace), () => {
    if (workspace.preserve) return
    if (workspace.publication) cleanPublication(workspace)
    try {
      const options = { recursive: true, maxRetries: sharingRetries, retryDelay }
      if (workspace.publication) {
        // These scratch directories contain build tools and fresh NSIS output.
        for (const name of ['7zip', 'nsis-built']) {
          const scratch = join(path, name)
          if (ordinaryEntry(scratch, true)) rmSync(scratch, options)
        }
        retrySharingViolation(() => rmdirSync(path))
      } else {
        rmSync(path, options)
      }
    } catch (error) {
      throw new Error(`无法清理打包锁 ${label}（${error.code ?? error.message}）。请检查其中的暂存和备份。`, { cause: error })
    }
  })
}

function retrySharingViolation(action) {
  for (let retries = 0; ; retries++) {
    try {
      action()
      return
    } catch (error) {
      if (retries >= sharingRetries || (error.code !== 'EPERM' && error.code !== 'EBUSY')) throw error
      // The CLI is synchronous. Keep the lock while the sharing violation clears.
      Atomics.wait(retryWait, 0, 0, retryDelay * (retries + 1))
    }
  }
}

function moveToVacant(source, destination, move) {
  retrySharingViolation(() => {
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      throw Object.assign(new Error('目标路径已存在。'), { code: 'EEXIST' })
    }
    move(source, destination)
  })
}

export function withFreshNsis(root, directory, workspace, build, move = renameSync) {
  ensureDirectory(root, dirname(directory))
  const previous = ordinaryEntry(directory, true)
  const backup = join(workspace.path, 'nsis-before')
  if (previous) moveToVacant(directory, backup, move)
  let created = false
  return withCleanup(() => {
    mkdirSync(directory)
    created = true
    return build()
  }, () => {
    try {
      if (created && ordinaryEntry(directory, true)) moveToVacant(directory, join(workspace.path, 'nsis-built'), move)
      if (previous) moveToVacant(backup, directory, move)
    } catch (error) {
      workspace.preserve = true
      throw new Error(`无法恢复 NSIS 中间输出（${error.code ?? '路径冲突'}）。请检查 ${workspace.label}。`, { cause: error })
    }
  })
}

function assertManagedRuntime(directory, stock, entries) {
  // Protect entries outside the stock layout, even when the runtime fingerprint is already invalid.
  const expectedNames = new Set(readdirSync(stock))
  for (const name of readdirSync(directory)) {
    if (!expectedNames.has(name)) throw new Error('现有导入运行库含未托管文件或目录，请先检查该目录。')
    const expected = join(stock, name)
    const path = join(directory, name)
    const isDirectory = lstatSync(expected).isDirectory()
    ordinaryEntry(path, isDirectory)
    if (isDirectory) assertManagedRuntime(path, expected, entries)
    entries?.push({ path, isDirectory })
  }
}

function publicationEntries(directory, expected, stock, backup) {
  const entries = []
  const present = ordinaryEntry(directory, true)
  const names = present ? readdirSync(directory) : []
  if (names.some((name) => !expected.has(name)) || (backup && names.length !== expected.size)) {
    throw new Error('目录条目与本次发布记录不符。')
  }
  for (const name of names) {
    const path = join(directory, name)
    const isDirectory = name === runtimeName
    if (!ordinaryEntry(path, isDirectory)) throw new Error('发布文件在检查时消失。')
    if (isDirectory) {
      try {
        assertManagedRuntime(path, stock, entries)
      } catch (error) {
        const location = backup ? '备份' : '暂存'
        throw new Error(`导入运行库${location}检查失败。`, { cause: error })
      }
    }
    entries.push({ path, isDirectory })
  }
  if (present) entries.push({ path: directory, isDirectory: true })
  return entries
}

function cleanPublication(workspace) {
  const { backup, staged, stock, changes, stagedNames } = workspace.publication
  const savedNames = new Set()
  for (const change of changes) {
    if (change.saved) savedNames.add(basename(change.backup))
    if (change.installed) stagedNames.delete(basename(change.staged))
  }
  let directory = backup
  try {
    const backups = publicationEntries(backup, savedNames, stock, true)
    directory = staged
    const staging = publicationEntries(staged, stagedNames, stock, false)
    for (const [root, entries] of [[backup, backups], [staged, staging]]) {
      directory = root
      // A late addition can keep a directory nonempty. Only delete the checked entries.
      for (const { path, isDirectory } of entries) {
        retrySharingViolation(() => {
          if (!ordinaryEntry(path, isDirectory)) return
          if (isDirectory) rmdirSync(path)
          else unlinkSync(path)
        })
      }
    }
  } catch (error) {
    const location = directory === backup ? '备份' : '暂存'
    const reason = error.code ?? error.message
    throw new Error(`无法安全清理发布${location}（${reason}），已保留打包锁。请检查 ${workspace.label} 中的 ${basename(directory)}。`, { cause: error })
  }
}

function stageRuntime(source, destination, staged, verifyStock) {
  const bytes = verifyStock(source)
  const existing = Boolean(ordinaryEntry(destination, true))
  if (existing) {
    assertManagedRuntime(destination, source)
    try {
      if (verifyStock(destination) === bytes) return { bytes, reuse: true }
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error
    }
  }
  cpSync(source, staged, { recursive: true, errorOnExist: true, force: false })
  if (verifyStock(staged) !== bytes) throw new Error('暂存的导入运行库字节数与已安装运行库不一致。')
  return { bytes, existing }
}

function replaceArtifacts(changes, workspace, move) {
  let destination
  try {
    for (const change of changes) {
      destination = change.destination
      if (change.existing) {
        moveToVacant(destination, change.backup, move)
        change.saved = true
      }
    }
    for (const change of changes) {
      destination = change.destination
      moveToVacant(change.staged, destination, move)
      change.installed = true
    }
  } catch (error) {
    const failed = []
    for (const change of changes.toReversed()) {
      try {
        if (change.installed) {
          moveToVacant(change.destination, change.staged, move)
          change.installed = false
        }
        if (change.saved) {
          moveToVacant(change.backup, change.destination, move)
          change.saved = false
        }
      } catch {
        failed.push(basename(change.destination))
      }
    }
    const detail = `无法替换 ${basename(destination)}（${error.code ?? '未知错误'}）。`
    if (failed.length) {
      workspace.preserve = true
      throw new Error(`${detail} 未能回滚 ${failed.join('、')}。请从 ${workspace.label} 中的 backup 恢复。`, { cause: error })
    }
    throw new Error(`${detail}发布已回滚。`, { cause: error })
  }
}

export function publishCandidate(root, workspace, { appBytes, setupBytes, importerBytes, stock }, verifyStock, move = renameSync) {
  const output = join(root, 'release')
  ensureDirectory(root, output)
  const staged = join(workspace.path, 'staged')
  const backup = join(workspace.path, 'backup')
  const entry = (name) => ({
    destination: join(output, name), staged: join(staged, name), backup: join(backup, name),
  })
  const files = [
    ['AliasMode-Manager-x64-portable.exe', appBytes],
    ['AliasMode-Manager-x64-setup.exe', setupBytes],
    ['import-legacy.exe', importerBytes],
  ]
  const changes = []
  const stagedNames = new Set([...files.map(([name]) => name), runtimeName])
  workspace.publication = { backup, staged, stock, changes, stagedNames }
  mkdirSync(staged)
  mkdirSync(backup)
  for (const [name, bytes] of files) {
    const file = entry(name)
    const existing = Boolean(ordinaryEntry(file.destination, false))
    writeFileSync(file.staged, bytes, { flag: 'wx' })
    if (!readFileSync(file.staged).equals(bytes)) throw new Error(`${name} 的暂存字节与本次构建不一致。`)
    changes.push({ ...file, existing })
  }
  const runtime = entry(runtimeName)
  const prepared = stageRuntime(stock, runtime.destination, runtime.staged, verifyStock)
  if (!prepared.reuse) changes.push({ ...runtime, existing: prepared.existing })
  replaceArtifacts(changes, workspace, move)
  return { files: files.map(([name, bytes]) => [join(output, name), bytes]), runtime: runtime.destination, bytes: prepared.bytes }
}
