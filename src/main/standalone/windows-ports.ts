import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { z } from 'zod'
import { checkedWindowsPowerShell, fixedPowerShellArgs } from './windows-powershell.js'

const PORT_QUERY_TIMEOUT_MS = 4_000

// A JSON object avoids the PowerShell 5.1/7 difference in enumerating a top-level array.
const portOnlyScript = `$ErrorActionPreference='Stop'
$clock=[Diagnostics.Stopwatch]::StartNew()
# Leave room for local child cleanup; the outer process still has its hard deadline.
$netshDeadline=${PORT_QUERY_TIMEOUT_MS}-250
$ports=@((ConvertFrom-Json $env:ALIASMODE_PORTS).ports)
$listeners=@()
for($i=0;$i -lt $ports.Count;$i+=64){
 $last=[Math]::Min($i+63,$ports.Count-1)
 $filter='('+((@($ports[$i..$last] | ForEach-Object {'LocalPort='+[int]$_})) -join ' OR ')+')'
 Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter ('State=2 AND '+$filter) | ForEach-Object {$listeners+=@{port=[int]$_.LocalPort;pid=[int]$_.OwningProcess;address=[string]$_.LocalAddress;protocol='tcp'}}
 Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetUDPEndpoint -Filter $filter | ForEach-Object {$listeners+=@{port=[int]$_.LocalPort;pid=[int]$_.OwningProcess;address=[string]$_.LocalAddress;protocol='udp'}}
}
$excluded=@()
$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=$env:SystemRoot+'\\System32\\netsh.exe'
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.RedirectStandardOutput=$true
$start.RedirectStandardError=$true
foreach($family in @('ipv4','ipv6')){foreach($proto in @('tcp','udp')){
 if($clock.ElapsedMilliseconds -ge $netshDeadline){throw 'query failed'}
 # Only the four loop literals enter this argument string, on both .NET editions.
 $start.Arguments='interface {0} show excludedportrange protocol={1}' -f $family,$proto
 $child=[Diagnostics.Process]::new()
 $started=$false
 $stdoutReader=$stderrReader=$null
 try {
  $child.StartInfo=$start
  $started=$child.Start()
  if(!$started){throw 'query failed'}
  # Drain both pipes before waiting so neither can stall the child; discard stderr.
  $stdoutReader=$child.StandardOutput
  $stderrReader=$child.StandardError
  $stdout=$stdoutReader.ReadToEndAsync()
  $stderr=$stderrReader.BaseStream.CopyToAsync([IO.Stream]::Null)
  $left=$netshDeadline-$clock.ElapsedMilliseconds
  if($left -le 0 -or !$child.WaitForExit([int]$left)){throw 'query failed'}
  $left=$netshDeadline-$clock.ElapsedMilliseconds
  if($left -le 0 -or ![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout,$stderr),[int]$left) -or $child.ExitCode -ne 0){throw 'query failed'}
  foreach($line in ($stdout.Result -split '\\r\\n|\\n|\\r')){if($line -match '^\\s*(\\d+)\\s+(\\d+)\\s*\\*?\\s*$'){$excluded+=@{start=[int]$Matches[1];end=[int]$Matches[2]}}}
 } finally {
  try {
   if($started -and !$child.HasExited){$child.Kill();$null=$child.WaitForExit(100)}
  } finally {
   try {if($null -ne $stdoutReader){$stdoutReader.Dispose()}} finally {
    try {if($null -ne $stderrReader){$stderrReader.Dispose()}} finally {$child.Dispose()}
   }
  }
 }
}}
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
@{listeners=@($listeners);excluded=@($excluded)} | ConvertTo-Json -Depth 4 -Compress`

const PortNumber = z.number().int().min(1).max(65535)
const PortObservation = z.strictObject({
  listeners: z.array(z.strictObject({
    port: PortNumber,
    pid: z.number().int().nonnegative().max(0xffffffff),
    address: z.string().min(1).max(128),
    protocol: z.enum(['tcp', 'udp']),
  })).max(4096),
  excluded: z.array(z.strictObject({ start: PortNumber, end: PortNumber }).refine(({ start, end }) => start <= end)).max(4096),
})
export type WindowsPortObservation = z.infer<typeof PortObservation>

function checkedPortList(ports: number[]): number[] {
  if (!Array.isArray(ports) || !ports.length || ports.length > 512) throw new Error('verifyFailed')
  const checked: number[] = []
  for (let index = 0; index < ports.length; index++) {
    const port = ports[index]
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('verifyFailed')
    checked.push(port)
  }
  return checked
}

async function queryPortSnapshot(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<unknown> {
  const output = await new Promise<Buffer>((resolve, reject) => {
    execFile(executable, fixedPowerShellArgs(portOnlyScript),
      { shell: false, windowsHide: true, timeout: PORT_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer', env, signal },
      (error, stdout) => { if (error) reject(error); else resolve(stdout) })
  })
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output)) as unknown
}

export async function windowsPortQuery(ports: number[], signal: AbortSignal): Promise<WindowsPortObservation> {
  try {
    const checked = checkedPortList(ports)
    const requested = new Set(checked)
    if (requested.size !== checked.length) throw new Error('verifyFailed')
    signal.throwIfAborted()
    const { executable, systemRoot } = await checkedWindowsPowerShell()
    signal.throwIfAborted()
    const PSModulePath = `${win32.join(win32.dirname(executable), 'Modules')};${win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')}`
    const result = PortObservation.parse(await queryPortSnapshot(executable, {
      SystemRoot: systemRoot, PSModulePath, ALIASMODE_PORTS: JSON.stringify({ ports: checked }),
    }, signal))
    if (result.listeners.some(({ port }) => !requested.has(port))) throw new Error('verifyFailed')
    return result
  } catch { throw new Error('verifyFailed') }
}
