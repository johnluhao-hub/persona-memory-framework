param(
    [ValidateSet('Plan','Apply','Restore')][string]$Mode = 'Plan',
    [string]$Path,
    [string]$ExpectedHash,
    [string]$Receipt
)
# Default is read-only. Apply adds WRITE_OWNER to the current owner on ONE directory.
# It never changes the owner, grants Everyone rights, elevates, or disables the sandbox.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
# A Node child can inherit PowerShell Core's module search path. Resolve the
# inbox Desktop module explicitly when invoked by powershell.exe (5.1).
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop

function Hash-Text([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Hash-Dacl([string]$Sddl) {
    # Set-Acl can set AUTO_INHERITED even when no ACE or inheritance boundary
    # changed. Ignore only this bookkeeping bit; retain protected/required flags
    # and every ordered ACE, trustee, mask and propagation flag in the CAS hash.
    $raw = New-Object Security.AccessControl.RawSecurityDescriptor($Sddl)
    $raw.SetFlags([Security.AccessControl.ControlFlags]([int]$raw.ControlFlags -band (-bnot 0x400)))
    return Hash-Text ($raw.GetSddlForm([Security.AccessControl.AccessControlSections]::Access))
}
function Save-Receipt($Value, [bool]$Create) {
    $json = $Value | ConvertTo-Json -Depth 12
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($json+"`n")
    $fileMode = [IO.FileMode]::Open
    if ($Create) { $fileMode = [IO.FileMode]::CreateNew }
    $stream = [IO.File]::Open($script:receiptFile,$fileMode,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $stream.SetLength(0); $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) }
    finally { $stream.Dispose() }
}
function Get-Directory([string]$Value) {
    if (!$Value) { throw 'Path is required' }
    $item = Get-Item -LiteralPath $Value -Force
    if (!$item.PSIsContainer -or $item.PSProvider.Name -ne 'FileSystem') { throw 'Path must be an existing filesystem directory' }
    $full = $item.FullName.TrimEnd('\')
    if ($full.StartsWith('\\') -or $full -eq [IO.Path]::GetPathRoot($full).TrimEnd('\')) { throw 'UNC paths and volume roots are outside this repair scope' }
    $walk = $item
    while ($null -ne $walk) {
        if (($walk.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse points in the target path are outside this repair scope' }
        $walk = $walk.Parent
    }
    return $full
}
function Get-State([string]$Target) {
    $acl = Get-Acl -LiteralPath $Target
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    $dacl = $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
    $denied = $false
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny -and ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::TakeOwnership) -ne 0 -and $script:tokenSids.Contains($rule.IdentityReference.Value)) { $denied = $true }
    }
    return [pscustomobject]@{ acl=$acl; owner=$owner; dacl=$dacl; hash=(Hash-Dacl $dacl); denied=$denied; writeOwner=[DirectoryRightProbe]::Check($Target,0x80000); writeDac=[DirectoryRightProbe]::Check($Target,0x40000) }
}
function Set-Dacl([string]$Target,[string]$Sddl) {
    $security = New-Object Security.AccessControl.DirectorySecurity
    $security.SetSecurityDescriptorSddlForm($Sddl,[Security.AccessControl.AccessControlSections]::Access)
    Set-Acl -LiteralPath $Target -AclObject $security
}

try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DirectoryRightProbe {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    public static int Check(string path, uint access) {
        using (var handle = CreateFileW(path, access, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            return handle.IsInvalid ? Marshal.GetLastWin32Error() : 0;
        }
    }
}
'@
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $sid = $identity.User.Value
    $script:tokenSids = New-Object 'Collections.Generic.HashSet[string]'
    [void]$script:tokenSids.Add($sid)
    foreach ($group in $identity.Groups) { [void]$script:tokenSids.Add($group.Value) }
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($Mode -eq 'Restore') {
        if (!$Receipt) { throw 'Receipt is required for Restore' }
        $script:receiptFile = [IO.Path]::GetFullPath($Receipt)
        $record = Get-Content -LiteralPath $script:receiptFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.schema -ne 1 -or $record.operation -ne 'directory-write-owner' -or $record.sid -ne $sid) { throw 'Receipt does not belong to this operation and user' }
        $target = Get-Directory $record.target
        if ($Path -and (Get-Directory $Path) -ne $target) { throw 'Receipt target does not match Path' }
        $state = Get-State $target
        if ($state.owner -ne $sid -or $state.hash -ne $record.expectedAfterHash -or (Hash-Dacl $record.beforeDacl) -ne $record.beforeHash) { throw 'RESTORE_CONFLICT: permissions changed; preserve receipt for manual review' }
        Set-Dacl $target $record.beforeDacl
        $after = Get-State $target
        if ($after.hash -ne $record.beforeHash) { throw 'Restore verification failed; no retry' }
        $record.status = 'restored'
        $record | Add-Member -NotePropertyName restoredAt -NotePropertyValue (Get-Date -Format o) -Force
        Save-Receipt $record $false
        [pscustomobject]@{status='restored';target=$target;daclHash=$after.hash;scope='DACL only; DSH grants and labels are not reverted'} | ConvertTo-Json
        exit 0
    }
    $target = Get-Directory $Path
    $state = Get-State $target
    $eligible = $state.owner -eq $sid -and !$state.denied -and !$state.acl.AreAccessRulesProtected -and $state.acl.AreAccessRulesCanonical -and $state.writeDac -eq 0 -and $state.writeOwner -eq 5
    $status = 'unsupported'
    if ($state.writeOwner -eq 0) { $status = 'not-needed' }
    elseif ($eligible) { $status = 'repairable' }
    $plan = [ordered]@{ schema=1; mode=$Mode; status=$status; target=$target; sid=$sid; ownerSid=$state.owner; elevated=$elevated; canWriteOwner=($state.writeOwner -eq 0); writeOwnerError=$state.writeOwner; canWriteDac=($state.writeDac -eq 0); writeDacError=$state.writeDac; denyWriteOwner=$state.denied; aclProtected=$state.acl.AreAccessRulesProtected; beforeHash=$state.hash; scope='current user; directory only; WRITE_OWNER; no owner change'; sandboxVerified=$false }
    if ($Mode -eq 'Plan') { $plan | ConvertTo-Json -Depth 6; exit 0 }
    if (!$Receipt -or !$ExpectedHash) { throw 'Apply requires Receipt and ExpectedHash from Plan' }
    if ($state.hash -ne $ExpectedHash) { throw 'APPLY_CONFLICT: permissions changed after Plan' }
    if ($status -eq 'not-needed') { $plan | ConvertTo-Json; exit 0 }
    if (!$eligible) { throw 'Not eligible: requires current ownership, unprotected canonical DACL, WRITE_DAC, missing WRITE_OWNER and no matching deny' }
    $script:receiptFile = [IO.Path]::GetFullPath($Receipt)
    if (!(Test-Path -LiteralPath ([IO.Path]::GetDirectoryName($script:receiptFile)) -PathType Container)) { throw 'Receipt parent must already exist' }
    $proposed = New-Object Security.AccessControl.DirectorySecurity
    $proposed.SetSecurityDescriptorSddlForm($state.dacl,[Security.AccessControl.AccessControlSections]::Access)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity.User,[Security.AccessControl.FileSystemRights]::TakeOwnership,[Security.AccessControl.InheritanceFlags]::None,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    [void]$proposed.AddAccessRule($rule)
    $afterDacl = $proposed.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
    $record = [ordered]@{schema=1;operation='directory-write-owner';status='prepared';createdAt=(Get-Date -Format o);target=$target;sid=$sid;beforeDacl=$state.dacl;beforeHash=$state.hash;expectedAfterHash=(Hash-Dacl $afterDacl);expectedAfterDacl=$afterDacl;hashMode='DACL SDDL excluding AUTO_INHERITED metadata only';note='TakeOwnership right also includes Synchronize via .NET; no inheritance or owner change'}
    Save-Receipt $record $true
    $fresh = Get-State $target
    if ($fresh.hash -ne $state.hash -or $fresh.owner -ne $state.owner) { throw 'APPLY_CONFLICT after receipt; no ACL write' }
    Set-Dacl $target $afterDacl
    $after = Get-State $target
    if ($after.hash -ne $record.expectedAfterHash -or $after.writeOwner -ne 0 -or $after.owner -ne $sid) { throw 'Apply verification failed; preserve receipt; no retry' }
    $record.status = 'applied'
    Save-Receipt $record $false
    $plan.status = 'applied'
    $plan.afterHash = $after.hash
    $plan.receipt = $script:receiptFile
    $plan | ConvertTo-Json -Depth 6
    exit 0
} catch {
    [pscustomobject]@{status='error';mode=$Mode;detail=$_.Exception.Message;automaticRetry=$false;sandboxVerified=$false} | ConvertTo-Json -Depth 4
    exit 2
}
