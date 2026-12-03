param([string]$Name,[string]$Directory,[int]$OwnerPid,[string]$OwnerStart,[int]$TimeoutMs)
$ErrorActionPreference='Stop'
$mutex=$null
$held=$false
try {
  $mutex=[Threading.Mutex]::new($false,$Name)
  try { $held=$mutex.WaitOne($TimeoutMs) } catch [Threading.AbandonedMutexException] { $held=$true }
  if(-not $held){ [IO.File]::WriteAllText((Join-Path $Directory 'error'),'mutex timeout'); exit 2 }
  [IO.File]::WriteAllText((Join-Path $Directory 'ready'),'ready')
  while(-not [IO.File]::Exists((Join-Path $Directory 'release'))){
    $owner=Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue
    if(-not $owner -or $owner.StartTime.ToUniversalTime().Ticks.ToString() -ne $OwnerStart){break}
    Start-Sleep -Milliseconds 25
  }
} catch {
  [IO.File]::WriteAllText((Join-Path $Directory 'error'),$_.Exception.Message)
} finally {
  if($held){$mutex.ReleaseMutex()}
  if($mutex){$mutex.Dispose()}
  [IO.File]::WriteAllText((Join-Path $Directory 'done'),'done')
}
