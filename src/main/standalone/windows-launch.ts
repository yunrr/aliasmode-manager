import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { imagePinScript, localImagePath, localPath, readPinnedImage, untilAbort } from './windows-image.js'
import { checkedWindowsPowerShell, fixedPowerShellArgs } from './windows-powershell.js'

const inspectScript = `${imagePinScript}
try {
 PinPath $req.file $true $false
 [Console]::WriteLine('pinned')
 $null=[Console]::ReadLine()
} finally {foreach($h in $handles.Values){$h.Dispose()}}`

// The same helper holds the image and creates the suspended child. All native calls
// are reflected in memory on both PowerShell editions; there is no intermediate DLL.
const launchScript = imagePinScript.replace('$native=$builder.CreateType()', String.raw`
DefineCall 'CreateJobObjectW' ([IntPtr]) @([IntPtr],[IntPtr])
DefineCall 'SetInformationJobObject' ([int]) @([IntPtr],[int],[IntPtr],[uint32])
DefineCall 'InitializeProcThreadAttributeList' ([int]) @([IntPtr],[int],[int],[IntPtr])
DefineCall 'UpdateProcThreadAttribute' ([int]) @([IntPtr],[uint32],[IntPtr],[IntPtr],[IntPtr],[IntPtr],[IntPtr])
DefineCall 'DeleteProcThreadAttributeList' ([void]) @([IntPtr])
DefineCall 'CreateProcessW' ([int]) @([string],[IntPtr],[IntPtr],[IntPtr],[int],[uint32],[IntPtr],[string],[IntPtr],[IntPtr])
DefineCall 'GetCurrentProcess' ([IntPtr]) @()
DefineCall 'GetStdHandle' ([IntPtr]) @([int])
DefineCall 'DuplicateHandle' ([int]) @([IntPtr],[IntPtr],[IntPtr],[IntPtr],[uint32],[int],[uint32])
DefineCall 'CreatePipe' ([int]) @([IntPtr],[IntPtr],[IntPtr],[int])
DefineCall 'ResumeThread' ([uint32]) @([IntPtr])
DefineCall 'WaitForSingleObject' ([uint32]) @([IntPtr],[uint32])
DefineCall 'GetExitCodeProcess' ([int]) @([IntPtr],[IntPtr])
DefineCall 'PeekNamedPipe' ([int]) @([IntPtr],[IntPtr],[uint32],[IntPtr],[IntPtr],[IntPtr])
DefineCall 'CloseHandle' ([int]) @([IntPtr])
$native=$builder.CreateType()` ) + String.raw`
if([IntPtr]::Size -ne 8){throw 'launch failed'}
$m=[Runtime.InteropServices.Marshal]
$zero=[IntPtr]::Zero
$infinite=[uint32]::MaxValue
$memory=[Collections.Generic.List[IntPtr]]::new()
function Block([int]$bytes){
 if($bytes -lt 1 -or $bytes -gt 65536){throw 'launch failed'}
 $p=$m::AllocHGlobal($bytes)
 $memory.Add($p)
 $m::Copy([byte[]]::new($bytes),0,$p,$bytes)
 return $p
}
function Valid([IntPtr]$h){return ($h -ne $zero -and $h -ne [IntPtr]::new(-1))}
function CloseNative([IntPtr]$h){if(Valid $h){$null=$native::CloseHandle($h)}}
function Inherit([IntPtr]$h){
 $out=Block 8
 if(!(Valid $h) -or $native::DuplicateHandle($me,$h,$me,$out,0,1,2) -eq 0){throw 'launch failed'}
 return $m::ReadIntPtr($out)
}
$job=$core=$thread=$write=$attr=$zero
$read=$childRead=$childNul=$witness=$zero
$outRead=$outWrite=$childOut=$zero
$attrReady=$false
try {
 try {
  PinPath $req.file $true $false
  [Console]::WriteLine('pinned')
  $action=[Console]::ReadLine()
  $check=$action -ceq 'check'
  if(!$check -and $action -cne 'start'){return}
  if($req.run -cnotmatch '^run-[0-9a-f]{32}$'){throw 'launch failed'}
  PinPath $req.home $false $true
  $dir=[IO.Path]::Combine($req.home,$req.run)
  if($native::CreateDirectoryW(('\\?\'+$dir),$zero) -eq 0){throw 'launch failed'}
  PinPath $dir $false $false
  $me=$native::GetCurrentProcess()
  $job=$native::CreateJobObjectW($zero,$zero)
  if(!(Valid $job)){throw 'launch failed'}
  # 64-bit JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144), BasicLimitInformation.LimitFlags at 16.
  $limits=Block 144
  $m::WriteInt32($limits,16,0x2000) # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. Never inherited.
  if($native::SetInformationJobObject($job,9,$limits,144) -eq 0){throw 'launch failed'}
  $pipe=Block 16
  if($native::CreatePipe($pipe,[IntPtr]::Add($pipe,8),$zero,0) -eq 0){throw 'launch failed'}
  $read=$m::ReadIntPtr($pipe)
  $write=$m::ReadIntPtr($pipe,8)
  $childRead=Inherit $read
  $nullDevice=$native::CreateFileW('NUL',0x40000000,3,$zero,3,0,$zero)
  try {$childNul=Inherit ($nullDevice.DangerousGetHandle())} finally {$nullDevice.Dispose()}
  # Unused inherited control-pipe endpoint: helper exit alone cannot release the EOF witness.
  $witness=Inherit ($native::GetStdHandle(-11))
  $size=Block 8
  $null=$native::InitializeProcThreadAttributeList($zero,2,0,$size)
  $attr=Block ([int]($m::ReadInt64($size)))
  if($native::InitializeProcThreadAttributeList($attr,2,0,$size) -eq 0){throw 'launch failed'}
  $attrReady=$true
  $fds=Block 32
  $fdsSize=24
  $m::WriteIntPtr($fds,0,$childRead)
  $m::WriteIntPtr($fds,8,$childNul)
  $m::WriteIntPtr($fds,16,$witness)
  if($check){
   if($native::CreatePipe($pipe,[IntPtr]::Add($pipe,8),$zero,0) -eq 0){throw 'launch failed'}
   $outRead=$m::ReadIntPtr($pipe)
   $outWrite=$m::ReadIntPtr($pipe,8)
   $childOut=Inherit $outWrite
   $m::WriteIntPtr($fds,24,$childOut)
   $fdsSize=32
  }
  if($native::UpdateProcThreadAttribute($attr,0,[IntPtr]::new(0x00020002),$fds,[IntPtr]::new($fdsSize),$zero,$zero) -eq 0){throw 'launch failed'}
  $jobs=Block 8
  $m::WriteIntPtr($jobs,$job)
  # PROC_THREAD_ATTRIBUTE_JOB_LIST is atomic with creation. No create-then-assign window.
  if($native::UpdateProcThreadAttribute($attr,0,[IntPtr]::new(0x0002000d),$jobs,[IntPtr]::new(8),$zero,$zero) -eq 0){throw 'launch failed'}
  # 64-bit STARTUPINFOEX: size 112; dwFlags 60; std handles 80, 88, 96; attribute list 104.
  $si=Block 112
  $m::WriteInt32($si,0,112)
  $m::WriteInt32($si,60,0x100)
  $m::WriteIntPtr($si,80,$childRead)
  if($check){$m::WriteIntPtr($si,88,$childOut)}else{$m::WriteIntPtr($si,88,$childNul)}
  $m::WriteIntPtr($si,96,$childNul)
  $m::WriteIntPtr($si,104,$attr)
  $pi=Block 24
  $q=[char]34
  # Pinned upstream main.go accepts -f - for stdin. No data crosses argv or the environment.
  $mode=if($check){' -t'}else{''}
  $cmd=$m::StringToHGlobalUni(('{0}{1}{0}{3} -d {0}{2}{0} -f -' -f $q,$req.file,$dir,$mode)); $memory.Add($cmd)
  $envBlock=$m::StringToHGlobalUni(('SystemRoot='+$env:SystemRoot+[char]0+[char]0)); $memory.Add($envBlock)
  # NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | UNICODE_ENVIRONMENT | SUSPENDED.
  if($native::CreateProcessW($req.file,$cmd,$zero,$zero,1,0x08080404,$envBlock,$dir,$si,$pi) -eq 0){throw 'launch failed'}
  $core=$m::ReadIntPtr($pi,0)
  $thread=$m::ReadIntPtr($pi,8)
  $childId=[BitConverter]::ToUInt32([BitConverter]::GetBytes($m::ReadInt32($pi,16)),0)
 } finally {
  foreach($h in $handles.Values){$h.Dispose()}
  foreach($h in @($read,$childRead,$childNul,$witness,$outWrite,$childOut)){CloseNative $h}
  if($attrReady){$native::DeleteProcThreadAttributeList($attr)}
  foreach($p in $memory){$m::FreeHGlobal($p)}
  $memory.Clear()
 }
 if($native::ResumeThread($thread) -eq $infinite){throw 'launch failed'}
 [Console]::WriteLine('core '+$childId.ToString([Globalization.CultureInfo]::InvariantCulture))
 $line=[Console]::ReadLine()
 if([string]::IsNullOrEmpty($line)){return}
 $bytes=[Convert]::FromBase64String($line)
 $inputHandle=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($write,$true)
 $write=$zero
 try {
  $pipeStream=[IO.FileStream]::new($inputHandle,[IO.FileAccess]::Write)
  try {$pipeStream.Write($bytes,0,$bytes.Length)} finally {$pipeStream.Dispose()}
 } finally {$inputHandle.Dispose();[Array]::Clear($bytes,0,$bytes.Length)}
 [Console]::WriteLine('fed')
 if($check){
  if([Console]::ReadLine() -cne 'result'){throw 'launch failed'}
  $out=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($outRead,$true)
  $outRead=$zero
  try {
   $stream=[IO.FileStream]::new($out,[IO.FileAccess]::Read)
   try {
    $buf=[byte[]]::new(4096)
    $tail=''
    while(($n=$stream.Read($buf,0,$buf.Length)) -gt 0){
     $tail+=[Text.Encoding]::ASCII.GetString($buf,0,$n)
     if($tail.Length -gt 32){$tail=$tail.Substring($tail.Length-32)}
    }
   } finally {$stream.Dispose()}
  } finally {$out.Dispose()}
  $status=Block 4
  if($native::WaitForSingleObject($core,$infinite) -ne 0 -or $native::GetExitCodeProcess($core,$status) -eq 0){throw 'launch failed'}
  $code=$m::ReadInt32($status)
  $rejected=$tail -cmatch '(?:\A|\n)configuration test failed\r?\n\z'
  if($code -eq 1 -and $rejected){[Console]::WriteLine('rejected')}
  elseif($code -eq 0 -and !$rejected){[Console]::WriteLine('valid')}
  else{throw 'launch failed'}
  if([Console]::ReadLine() -cne 'release'){throw 'launch failed'}
  return
 }
 # The manager never pipelines frames; the next control message or EOF is on this pipe,
 # not buffered behind a previously read line. No worker/thread or PID search is needed.
 $available=Block 4
 $control=$native::GetStdHandle(-10)
 while($native::WaitForSingleObject($core,100) -eq 258){
  if($native::PeekNamedPipe($control,$zero,0,$zero,$available,$zero) -eq 0){break}
  if($m::ReadInt32($available) -eq 0){continue}
  if([Console]::ReadLine() -cne 'prove' -or $native::WaitForSingleObject($core,0) -ne 258){break}
  [Console]::WriteLine('live')
 }
} finally {
 CloseNative $job
 if(Valid $core){$null=$native::WaitForSingleObject($core,$infinite)}
 foreach($h in @($core,$thread,$write,$outRead)){CloseNative $h}
 foreach($p in $memory){$m::FreeHGlobal($p)}
}`

function waitFor<T>(work: Promise<T>, ms: number): Promise<T> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), ms)
  return untilAbort(work, abort.signal).finally(() => clearTimeout(timer))
}

export async function connectWindowsImage(file: string, home: string | null, signal: AbortSignal) {
  localImagePath(file)
  if (home !== null) localPath(home)
  signal.throwIfAborted()
  const { executable, systemRoot } = await untilAbort(checkedWindowsPowerShell(), signal)
  signal.throwIfAborted()
  const run = home === null ? null : `run-${randomUUID().replaceAll('-', '')}`
  const args = fixedPowerShellArgs(run === null ? inspectScript : launchScript)
  const driver = spawn(executable, args, {
    cwd: systemRoot, env: { SystemRoot: systemRoot, PSModulePath: win32.join(win32.dirname(executable), 'Modules'), NODE_V8_COVERAGE: undefined },
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lost = new AbortController()
  const protocolFault = new AbortController()
  const failed = () => lost.abort()
  const fault = () => { protocolFault.abort(); failed() }
  const operation = AbortSignal.any([signal, lost.signal])
  let helperClosed = false
  let startSent = false
  let releasingCheck = false
  let cleanCheckClose = false
  let witness: 'reading' | 'eof' | 'lost' = 'reading'
  let pending: ((line: string) => void) | undefined
  let reply = ''
  const hasExited = () => helperClosed && (!startSent || witness === 'eof')
  const exitEvidence = new Promise<boolean>((resolve) => {
    const observe = () => {
      if (hasExited()) resolve(true)
      else if (helperClosed && witness === 'lost') resolve(false)
    }
    driver.once('close', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      cleanCheckClose = releasingCheck && code === 0 && exitSignal === null
      helperClosed = true
      failed()
      observe()
    })
    driver.stdout.once('end', () => {
      if (witness === 'reading') witness = 'eof'
      failed()
      observe()
    })
    // A local error or close before EOF loses the witness, even if the helper closes.
    const loseWitness = () => {
      if (witness === 'reading') { witness = 'lost'; fault() }
      observe()
    }
    driver.stdout.on('error', () => { fault(); loseWitness() })
    driver.stdout.once('close', loseWitness)
  })
  driver.on('error', fault)
  driver.once('exit', failed) // NOT proof that the supervised core exited.
  driver.stdin.on('error', fault)
  driver.stdout.on('data', (data: Buffer) => {
    if (releasingCheck) { fault(); return } // No output is allowed after the result frame.
    if (lost.signal.aborted) return
    if (reply.length + data.length > 64) { fault(); return }
    // Unlike Buffer's ASCII decoder, latin1 does not mask off high bits on invalid frames.
    reply += data.toString('latin1')
    const newline = reply.indexOf('\n')
    if (newline === -1) return
    const line = reply.slice(0, newline).replace(/\r$/, '')
    const consumer = pending
    pending = undefined
    if (!consumer || newline + 1 !== reply.length) { fault(); return }
    reply = ''
    consumer(line)
  })

  function exchange(command: string, rule: RegExp): Promise<string> {
    operation.throwIfAborted()
    return untilAbort(new Promise<string>((resolve, reject) => {
      if (pending) { reject(new Error('launchFailed')); return }
      pending = (line) => { if (rule.test(line)) resolve(line); else fault() }
      // Creation is possible once we attempt either write, even without a PID reply.
      if (command === 'start' || command === 'check') startSent = true
      driver.stdin.write(`${command}\n`, (error) => { if (error) fault() })
    }), operation)
  }

  async function feed(command: 'start' | 'check', config: string) {
    if (run === null) throw new Error('launchFailed')
    const pid = Number((await exchange(command, /^core [1-9][0-9]{0,9}$/)).slice(5))
    if (pid > 0xffffffff) throw new Error('launchFailed')
    await exchange(Buffer.from(config, 'utf8').toString('base64'), /^fed$/)
    return pid
  }

  async function stopAndWait() {
    if (hasExited()) return
    if (!helperClosed) {
      try { driver.stdin.end() } catch { /* escalate through the owned handle below */ }
    }
    let confirmed: boolean
    try { confirmed = await waitFor(exitEvidence, 1_000) }
    catch {
      if (!helperClosed) {
        try { driver.kill() } catch { /* killing the helper does not prove cleanup */ }
      }
      try { confirmed = await waitFor(exitEvidence, 3_000) } catch { throw new Error('stopFailed') }
    }
    if (!confirmed) throw new Error('stopFailed')
  }
  let stopping: Promise<void> | undefined
  return {
    owned: {
      alive: () => !hasExited(),
      supervisionLost: lost.signal,
      stop: () => stopping ??= stopAndWait().finally(() => { stopping = undefined }),
    },
    async inspect() {
      const metadata = Buffer.from(JSON.stringify({ file, home, run }), 'utf8').toString('base64')
      await exchange(metadata, /^pinned$/)
      return await untilAbort(readPinnedImage(file, operation), operation)
    },
    start: (config: string) => feed('start', config),
    async check(config: string): Promise<'valid' | 'rejected'> {
      await feed('check', config)
      const result = await exchange('result', /^(?:valid|rejected)$/)
      operation.throwIfAborted()
      // Only now is helper exit expected. It must receive this release frame, exit
      // cleanly and leave the inherited pipe at EOF. Status alone proves none of that.
      releasingCheck = true
      const completion = AbortSignal.any([signal, protocolFault.signal])
      const sent = new Promise<void>((resolve, reject) => {
        driver.stdin.write('release\n', (error) => {
          if (error) reject(new Error('launchFailed'))
          else resolve()
        })
      })
      const [confirmed] = await untilAbort(Promise.all([exitEvidence, sent]), completion)
      completion.throwIfAborted()
      if (!confirmed || !cleanCheckClose) throw new Error('launchFailed')
      return result === 'valid' ? 'valid' : 'rejected'
    },
    async prove() { await exchange('prove', /^live$/); operation.throwIfAborted() },
  }
}
