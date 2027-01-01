import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

const lockName = '.package-lock'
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
      // These scratch directories contain build tools and fresh NSIS output.
      for (const name of ['7zip', 'nsis-built']) {
        const scratch = join(path, name)
        if (ordinaryEntry(scratch, true)) rmSync(scratch, options)
      }
      // An unknown sibling (or a recovery directory) must keep the lock intact.
      retrySharingViolation(() => rmdirSync(path))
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

export function withRuntimeCheckWorkspace(workspace, verify) {
  const cwd = join(workspace.path, 'verify-runtime')
  const temp = join(cwd, 'temp')
  mkdirSync(cwd)
  let createdTemp = false
  return withCleanup(() => {
    mkdirSync(temp)
    createdTemp = true
    return verify(cwd, temp)
  }, () => {
    try {
      // The importer owns its temporary files. Any residue must fail the check.
      for (const directory of createdTemp ? [temp, cwd] : [cwd]) {
        retrySharingViolation(() => {
          if (!ordinaryEntry(cwd, true) || !ordinaryEntry(directory, true)) {
            throw new Error('自检目录在清理前消失。')
          }
          rmdirSync(directory)
        })
      }
    } catch (error) {
      workspace.preserve = true
      throw new Error(`无法安全清理导入器自检工作区（${error.code ?? error.message}）。请检查 ${workspace.label} 中的 verify-runtime。`, { cause: error })
    }
  })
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

function publicationEntries(directory, expected, backup) {
  const present = ordinaryEntry(directory, true)
  const names = present ? readdirSync(directory) : []
  if (names.some((name) => !expected.has(name)) || (backup && names.length !== expected.size)) {
    throw new Error('目录条目与本次发布记录不符。')
  }
  const files = names.map((name) => join(directory, name))
  for (const path of files) {
    if (!ordinaryEntry(path, false)) throw new Error('发布文件在检查时消失。')
  }
  return { present, files }
}

function cleanPublication(workspace) {
  const { backup, staged, changes, stagedNames } = workspace.publication
  const savedNames = new Set()
  for (const change of changes) {
    if (change.saved) savedNames.add(basename(change.backup))
    if (change.installed) stagedNames.delete(basename(change.staged))
  }
  let directory = backup
  try {
    const backups = publicationEntries(backup, savedNames, true)
    directory = staged
    const staging = publicationEntries(staged, stagedNames, false)
    for (const [root, { present, files }] of [[backup, backups], [staged, staging]]) {
      directory = root
      // A late addition can keep a directory nonempty. Only delete the checked files.
      for (const path of files) {
        retrySharingViolation(() => {
          if (ordinaryEntry(path, false)) unlinkSync(path)
        })
      }
      if (present) retrySharingViolation(() => {
        if (ordinaryEntry(root, true)) rmdirSync(root)
      })
    }
  } catch (error) {
    const location = directory === backup ? '备份' : '暂存'
    const reason = error.code ?? error.message
    throw new Error(`无法安全清理发布${location}（${reason}），已保留打包锁。请检查 ${workspace.label} 中的 ${basename(directory)}。`, { cause: error })
  }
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

export function publishCandidate(root, workspace, { appBytes, setupBytes, importerBytes }, move = renameSync) {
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
  const stagedNames = new Set(files.map(([name]) => name))
  workspace.publication = { backup, staged, changes, stagedNames }
  mkdirSync(staged)
  mkdirSync(backup)
  for (const [name, bytes] of files) {
    const file = entry(name)
    const existing = Boolean(ordinaryEntry(file.destination, false))
    writeFileSync(file.staged, bytes, { flag: 'wx' })
    if (!readFileSync(file.staged).equals(bytes)) throw new Error(`${name} 的暂存字节与本次构建不一致。`)
    changes.push({ ...file, existing })
  }
  replaceArtifacts(changes, workspace, move)
  return { files: files.map(([name, bytes]) => [join(output, name), bytes]) }
}
