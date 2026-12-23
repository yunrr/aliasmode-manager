import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { win32 } from 'node:path'

const imageName = /^mihomo(?:-alpha|-smart)?(?:-windows-amd64(?:-(?:compatible|v[1-4]))?(?:-v?\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?|-alpha-[a-z0-9]+)?)?\.exe$/i
const imageLimit = 128 * 1024 * 1024
const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i

export function localPath(value: string): string {
  if (typeof value !== 'string' || value.length > 1024 || !/^[a-z]:\\/i.test(value) || win32.normalize(value) !== value) throw new Error('invalidCore')
  const parts = value.slice(3).split('\\')
  if (parts.some((part) => !part || part === '.' || /[<>:"/|?*\p{Cc}]/u.test(part) || part.endsWith('.') || part !== part.trimEnd() || reserved.test(part))) throw new Error('invalidCore')
  return value
}

export function localImagePath(value: string): string {
  if (!imageName.test(win32.basename(localPath(value)))) throw new Error('invalidCore')
  return value
}

// A process-name match is only a compatibility check, not an authenticity assertion.
function checkPE(header: Buffer, fileSize: number) {
  if (header.length < 256 || header.readUInt16LE(0) !== 0x5a4d) throw new Error('invalidCore')
  const pe = header.readUInt32LE(0x3c)
  if (pe < 64 || pe > header.length - 24 || header.readUInt32LE(pe) !== 0x4550) throw new Error('invalidCore')
  const machine = header.readUInt16LE(pe + 4)
  const sections = header.readUInt16LE(pe + 6)
  const size = header.readUInt16LE(pe + 20)
  const flags = header.readUInt16LE(pe + 22)
  const optional = pe + 24
  const table = optional + size
  if (sections < 1 || sections > 96 || size < 112 || table + sections * 40 > header.length
      || !(flags & 0x0002) || flags & 0x2000) throw new Error('invalidCore')
  if (machine !== 0x8664 || header.readUInt16LE(optional) !== 0x020b
      || ![2, 3].includes(header.readUInt16LE(optional + 68)) || header.readUInt32LE(optional + 16) === 0) throw new Error('invalidCore')
  for (let index = 0; index < sections; index++) {
    const offset = table + index * 40
    const bytes = header.readUInt32LE(offset + 16)
    const start = header.readUInt32LE(offset + 20)
    if (bytes && (start < table + sections * 40 || start + bytes > fileSize)) throw new Error('invalidCore')
  }
}

export async function readPinnedImage(file: string, signal: AbortSignal): Promise<{ path: string; sha256: string }> {
  const canonical = await realpath(file)
  if (canonical.toLowerCase() !== file.toLowerCase()) throw new Error('invalidCore')
  const info = await lstat(canonical)
  if (!info.isFile() || info.isSymbolicLink() || info.size < 256 || info.size > imageLimit) throw new Error('invalidCore')
  signal.throwIfAborted()
  const handle = await open(canonical, 'r')
  try {
    const before = await handle.stat()
    if (before.size !== info.size || before.ino !== info.ino || before.dev !== info.dev || before.mtimeMs !== info.mtimeMs || !before.isFile()) throw new Error('invalidCore')
    const hash = createHash('sha256')
    const block = Buffer.allocUnsafe(Math.min(info.size, 1024 * 1024))
    for (let offset = 0; offset < info.size;) {
      signal.throwIfAborted()
      const length = Math.min(block.length, info.size - offset)
      for (let used = 0; used < length;) {
        const { bytesRead } = await handle.read(block, used, length - used, offset + used)
        if (!bytesRead) throw new Error('invalidCore')
        used += bytesRead
      }
      if (offset === 0) checkPE(block.subarray(0, length), info.size)
      hash.update(block.subarray(0, length))
      offset += length
    }
    return { path: canonical, sha256: hash.digest('hex') }
  } finally { await handle.close() }
}

// The enclosing helper owns these locks until its own native CreateProcess has returned.
// Inspection needs only this in-memory Win32 surface and does not compile or launch an image.
export const imagePinScript = String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$req=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))
$an=[Reflection.AssemblyName]::new('AliasModeImagePin')
$run=[Reflection.Emit.AssemblyBuilderAccess]::Run
if($PSVersionTable.PSVersion.Major -ge 6){$asm=[Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($an,$run)}
else{$asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly($an,$run)}
$builder=$asm.DefineDynamicModule('ImagePin').DefineType('AliasModeImagePin',[Reflection.TypeAttributes]'Public, Abstract, Sealed')
function DefineCall([string]$name,[type]$returns,[type[]]$params){
 $m=$builder.DefinePInvokeMethod($name,'kernel32.dll',$name,[Reflection.MethodAttributes]'Public, Static, PinvokeImpl',[Reflection.CallingConventions]::Standard,$returns,$params,[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Unicode)
 $m.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
DefineCall 'CreateFileW' ([Microsoft.Win32.SafeHandles.SafeFileHandle]) @([string],[uint32],[uint32],[IntPtr],[uint32],[uint32],[IntPtr])
DefineCall 'GetFileAttributesW' ([uint32]) @([string])
DefineCall 'GetDriveTypeW' ([uint32]) @([string])
DefineCall 'GetFileType' ([uint32]) @([Microsoft.Win32.SafeHandles.SafeFileHandle])
DefineCall 'CreateDirectoryW' ([int]) @([string],[IntPtr])
$native=$builder.CreateType()
$handles=[Collections.Generic.Dictionary[string,Microsoft.Win32.SafeHandles.SafeFileHandle]]::new([StringComparer]::Ordinal)
function PinComponent([string]$path,[bool]$isFile,[bool]$create){
 if($handles.ContainsKey($path)){return}
 $full='\\?\'+$path
 if($create){$null=[IO.Directory]::CreateDirectory($full)}
 # OPEN_EXISTING; OPEN_REPARSE_POINT; BACKUP_SEMANTICS + LIST_DIRECTORY on directories.
 # READ_ATTRIBUTES alone does not participate in Windows share-mode accounting.
 if($isFile){$access=[uint32]2147483648;$flags=0x00200000}
 else{$access=[uint32]129;$flags=0x02200000}
 $h=$native::CreateFileW($full,$access,1,[IntPtr]::Zero,3,$flags,[IntPtr]::Zero)
 if($h.IsInvalid){$h.Dispose();throw 'pin failed'}
 $handles[$path]=$h
 $attr=$native::GetFileAttributesW($full)
 if($attr -eq [uint32]::MaxValue -or ($attr -band 0x400) -or ((-not $isFile) -ne [bool]($attr -band 0x10)) -or $native::GetFileType($h) -ne 1){throw 'pin failed'}
}
function PinPath([string]$path,[bool]$isFile,[bool]$create){
 $root=[IO.Path]::GetPathRoot($path)
 if($native::GetDriveTypeW($root) -notin @(2,3)){throw 'pin failed'}
 PinComponent $root $false $false
 $parts=$path.Substring($root.Length).Split('\')
 $at=$root
 for($i=0;$i -lt $parts.Length;$i++){
  $at=[IO.Path]::Combine($at,$parts[$i])
  $leaf=$i -eq ($parts.Length-1)
  PinComponent $at ($leaf -and $isFile) ($leaf -and $create)
 }
}
# Action body is fixed by the caller; request fields are only data.
`

export function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('launchFailed'))
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}
