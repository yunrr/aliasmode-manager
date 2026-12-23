import { lstat, realpath } from 'node:fs/promises'
import { win32 } from 'node:path'
import process from 'node:process'

async function checkedSystemExecutable(file: string): Promise<string | undefined> {
  const { root } = win32.parse(file)
  const parts = file.slice(root.length).split(win32.sep)
  let path = root
  // Check every prefix before going deeper: a redirected parent with no target is not absence.
  for (const [index, part] of parts.entries()) {
    path = win32.join(path, part)
    let info
    try { info = await lstat(path) }
    catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined
      throw error
    }
    if (info.isSymbolicLink() || !(index === parts.length - 1 ? info.isFile() : info.isDirectory())) throw new Error('windowsPowerShellUnavailable')
    if ((await realpath(path)).toLowerCase() !== path.toLowerCase()) throw new Error('windowsPowerShellUnavailable')
  }
  return file
}

export async function checkedWindowsPowerShell(): Promise<{ executable: string; systemRoot: string }> {
  if (process.platform !== 'win32') throw new Error('windowsPowerShellUnavailable')
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !/^[A-Za-z]:\\Windows$/i.test(systemRoot)) throw new Error('windowsPowerShellUnavailable')
  // Bind the inherited root to the kernel's SystemRoot rather than trusting another drive.
  if ((await realpath('\\\\?\\GLOBALROOT\\SystemRoot')).toLowerCase() !== systemRoot.toLowerCase()) throw new Error('windowsPowerShellUnavailable')
  const pwsh = win32.join(win32.parse(systemRoot).root, 'Program Files', 'PowerShell', '7', 'pwsh.exe')
  const executable = await checkedSystemExecutable(pwsh)
    ?? await checkedSystemExecutable(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  if (!executable) throw new Error('windowsPowerShellUnavailable')
  return { executable, systemRoot }
}

export function fixedPowerShellArgs(command: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
}
