# Catmux Windows remote setup. Contains one PUBLIC key only.
# Run in elevated Windows PowerShell as the same local account you will use for SSH.
$ErrorActionPreference = 'Stop'
$PublicKey = '@@PUBLIC_KEY@@'
$PairingId = '@@PAIRING_ID@@'
$Principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Open PowerShell as Administrator using your intended local login account, then run this script again.' }
Write-Host 'Catmux: Windows SSH authentication only. Native Windows cannot run Catmux tmux tasks; use WSL/Linux for tasks.'
Write-Host 'Client key fingerprint: @@KEY_FINGERPRINT@@'
Write-Host 'No private key is included. Existing authorized keys are preserved.'
if ((Read-Host 'Install/configure OpenSSH Server and authorize this key? Admin changes required. [y/N]') -notmatch '^[yY]$') { exit 1 }
$TargetUser = Read-Host "Local SSH login user (Enter for $env:USERNAME)"
if (-not $TargetUser) { $TargetUser = $env:USERNAME }
if ($TargetUser -notmatch '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$') { throw 'Only simple local login names are supported; use manual configuration for domain accounts or other names.' }
$Account = Get-LocalUser -Name $TargetUser -ErrorAction Stop
$Capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'
if ($Capability.State -ne 'Installed') { Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' | Out-Null }
$SshDir = Join-Path $env:ProgramData 'ssh'
$Sshd = Join-Path $env:WINDIR 'System32\OpenSSH\sshd.exe'
$Keygen = Join-Path $env:WINDIR 'System32\OpenSSH\ssh-keygen.exe'
$Config = Join-Path $SshDir 'sshd_config'
if ((Test-Path $SshDir) -and ((Get-Item $SshDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Refusing reparse-point system SSH directory.' }
# Start the standard service without rewriting any authentication settings.
Set-Service -Name sshd -StartupType Automatic
Start-Service sshd
& $Keygen -A
if ($LASTEXITCODE -ne 0) { throw 'SSH host key generation failed.' }
$Effective = @(& $Sshd -T 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'Cannot read effective SSH settings; inspect sshd_config before continuing.' }
$PortLine = $Effective | Where-Object { $_ -match '^port\s+\d+$' } | Select-Object -First 1
if (-not $PortLine) { throw 'Could not determine SSH port.' }
$Port = ($PortLine -split '\s+')[1]
# Stock Windows OpenSSH uses the shared administrators_authorized_keys file.
# Do not guess the path when a customized AuthorizedKeysFile is present.
$IsAdmin = @((Get-LocalGroupMember -SID 'S-1-5-32-544').SID.Value) -contains $Account.SID.Value
if ($IsAdmin) {
    $Authorized = Join-Path $SshDir 'administrators_authorized_keys'
    Write-Warning 'This is an administrator account. The stock OpenSSH authorized_keys file is shared across administrator accounts. This key can authorize administrator logins.'
    if ((Read-Host 'Authorize this key in the shared administrator file? [y/N]') -notmatch '^[yY]$') { exit 1 }
} else {
    $Profile = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Account.SID.Value)").ProfileImagePath
    if (-not $Profile) { throw 'Log into the target user account once to create its profile.' }
    $UserSsh = Join-Path $Profile '.ssh'
    if ((Test-Path $UserSsh) -and ((Get-Item $UserSsh -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Refusing reparse-point SSH directory.' }
    New-Item -ItemType Directory -Path $UserSsh -Force | Out-Null
    $Authorized = Join-Path $UserSsh 'authorized_keys'
}
$MatchSettings = @(& $Sshd -T -C "user=$TargetUser,host=localhost,addr=127.0.0.1" 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect user-specific SSH settings.' }
$KeysLine = ($MatchSettings | Where-Object { $_ -match '^authorizedkeysfile ' }) -join ' '
if ($IsAdmin -and $KeysLine -notmatch 'administrators_authorized_keys') { throw 'Custom administrator AuthorizedKeysFile detected. Install the key manually at the configured location.' }
if (-not $IsAdmin -and $KeysLine -notmatch '(?:^|\s)\.ssh/authorized_keys(?:\s|$)') { throw 'Custom AuthorizedKeysFile detected. Install the key manually at the configured location.' }
if ((Test-Path $Authorized) -and ((Get-Item $Authorized -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Refusing reparse-point authorized_keys.' }
$KeyData = ($PublicKey -split ' ')[1]
$Existing = if (Test-Path $Authorized) { [IO.File]::ReadAllText($Authorized) } else { '' }
if ($Existing -notmatch [regex]::Escape($KeyData)) {
    if (Test-Path $Authorized) { Copy-Item -LiteralPath $Authorized -Destination "$Authorized.catmux-backup.$([guid]::NewGuid().ToString('N'))" }
    [IO.File]::AppendAllText($Authorized, "`r`n$PublicKey`r`n", [Text.UTF8Encoding]::new($false))
}
$Acl = [Security.AccessControl.FileSecurity]::new()
$Acl.SetAccessRuleProtection($true, $false)
$OwnerSid = if ($IsAdmin) { [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544') } else { $Account.SID }
$Acl.SetOwner($OwnerSid)
foreach ($Sid in @($OwnerSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $Rule = [Security.AccessControl.FileSystemAccessRule]::new($Sid, 'FullControl', 'Allow')
    $Acl.AddAccessRule($Rule)
}
Set-Acl -LiteralPath $Authorized -AclObject $Acl
if ((Read-Host "Add an inbound TCP firewall rule for SSH port $Port? This exposes SSH to reachable networks. [y/N]") -match '^[yY]$') {
    if (-not (Get-NetFirewallRule -Name "Catmux-SSH-$Port" -ErrorAction SilentlyContinue)) { New-NetFirewallRule -Name "Catmux-SSH-$Port" -DisplayName "Catmux SSH TCP $Port" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null }
}
$Addresses = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress) -join ' '
$Fingerprints = (Get-ChildItem -LiteralPath $SshDir -Filter 'ssh_host_*_key.pub' | ForEach-Object { $Line = & $Keygen -lf $_.FullName -E sha256; ($Line -split '\s+')[1] }) -join ','
Write-Output 'CATMUX_DEVICE_BEGIN'
Write-Output 'version=1'
Write-Output "pairing=$PairingId"
Write-Output 'platform=windows'
Write-Output "user=$TargetUser"
Write-Output "addresses=$Addresses"
Write-Output "port=$Port"
Write-Output "fingerprints=$Fingerprints"
Write-Output 'CATMUX_DEVICE_END'
Write-Warning 'Import this block as SSH-only. For Catmux tasks generate the Linux script and run it INSIDE WSL, connecting to that Linux SSH service instead.'
