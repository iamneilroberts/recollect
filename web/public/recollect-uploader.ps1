# Recollect folder uploader.
# Watches the folder your scanner app saves into and sends each new scan to one Recollect batch.
# Sent scans move into an "Uploaded" folder inside it; files Recollect cannot take move into "Not uploaded".
#
# Run it: right-click this file and choose "Run with PowerShell". The first time, paste the upload key
# (make one on the batch page in Recollect) and pick the folder. Both are remembered for next time.
# To start over with a different key or folder: run it with -Reset.
param([string]$Folder, [string]$Key, [string]$Url = "https://recollect.family", [switch]$Reset)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Net.Http
# Windows PowerShell 5.1 runs on .NET Framework, which may not offer TLS 1.2 by default
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$Exts = '^\.(jpe?g|png|tiff?)$'
$ConfigDir = Join-Path ([Environment]::GetFolderPath("ApplicationData")) "Recollect"
$ConfigPath = Join-Path $ConfigDir "uploader.json"

function Stop-Uploader($msg) {
    Write-Host $msg -ForegroundColor Red
    Read-Host "Press Enter to close"
    exit 1
}

# ---- settings: the key is saved encrypted for this Windows user (DPAPI), never in plain text ----
if ($Reset -and (Test-Path $ConfigPath)) { Remove-Item $ConfigPath }
$saved = $null
if (Test-Path $ConfigPath) { $saved = Get-Content $ConfigPath -Raw | ConvertFrom-Json }
if (-not $Key -and $saved -and $saved.key) {
    $secure = ConvertTo-SecureString $saved.key
    $Key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
}
if (-not $Folder -and $saved) { $Folder = $saved.folder }
if (-not $Key) { $Key = (Read-Host "Paste your upload key from Recollect").Trim() }
if (-not $Folder) {
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
        $dlg.Description = "Pick the folder your scanner saves into"
        if ($dlg.ShowDialog() -eq "OK") { $Folder = $dlg.SelectedPath }
    } catch { }
    if (-not $Folder) { $Folder = (Read-Host "Type the folder your scanner saves into").Trim('" ') }
}
if (-not (Test-Path -LiteralPath $Folder -PathType Container)) { Stop-Uploader "That folder does not exist: $Folder" }

# ---- talking to Recollect ----
$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AllowAutoRedirect = $false  # a redirect means a sign-in page, never a success
$client = New-Object System.Net.Http.HttpClient($handler)
$client.Timeout = [TimeSpan]::FromMinutes(30)
$client.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $Key)

# Returns @{ code; json } where json is $null unless the reply was JSON.
function Invoke-Recollect([string]$method, [string]$path, [string]$file) {
    $req = New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod($method)), "$Url$path")
    $fs = $null
    try {
        if ($file) {
            $fs = [IO.File]::OpenRead($file)
            $req.Content = New-Object System.Net.Http.StreamContent($fs)  # sends Content-Length
            $req.Content.Headers.ContentType = New-Object System.Net.Http.Headers.MediaTypeHeaderValue("application/octet-stream")
        }
        $res = $client.SendAsync($req).GetAwaiter().GetResult()
        $text = $res.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $json = $null
        try { $json = $text | ConvertFrom-Json } catch { }
        return @{ code = [int]$res.StatusCode; json = $json }
    } finally {
        if ($fs) { $fs.Dispose() }
        $req.Dispose()
    }
}

function Why($r) {
    if ($r.json -and $r.json.error) { return $r.json.error }
    if ($r.code -ge 300 -and $r.code -lt 400) { return "Recollect is not set up for the folder uploader yet (ask Neil)" }
    return "error $($r.code)"
}

try { $check = Invoke-Recollect "GET" "/u/check" $null } catch { Stop-Uploader "Could not reach $Url ($($_.Exception.Message))" }
if ($check.code -ne 200 -or -not $check.json.batch_title) {
    if ($check.code -eq 401 -and (Test-Path $ConfigPath)) { Remove-Item $ConfigPath }
    Stop-Uploader "Recollect did not accept this key: $(Why $check)"
}
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
@{ key = (ConvertTo-SecureString $Key -AsPlainText -Force | ConvertFrom-SecureString); folder = $Folder } | ConvertTo-Json | Set-Content $ConfigPath

$Sent = Join-Path $Folder "Uploaded"
$NotSent = Join-Path $Folder "Not uploaded"

# Moves a file into a subfolder, adding (2), (3)... if the name is taken.
function Move-Into([IO.FileInfo]$f, [string]$dir) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $dest = Join-Path $dir $f.Name
    $n = 2
    while (Test-Path -LiteralPath $dest) { $dest = Join-Path $dir ("{0} ({1}){2}" -f $f.BaseName, $n, $f.Extension); $n++ }
    Move-Item -LiteralPath $f.FullName -Destination $dest
}

$seen = @{}   # path -> size and time last seen; a file is sent once it stops changing
$fails = @{}  # path -> failed tries
$wait = @{}   # path -> time of the next try

function Send-Scan([IO.FileInfo]$f) {
    try { ([IO.File]::Open($f.FullName, "Open", "Read", "None")).Dispose() } catch { return }  # scanner still writing
    $modified = ([DateTimeOffset]$f.LastWriteTimeUtc).ToUnixTimeMilliseconds()
    Write-Host ("{0:HH:mm} Sending {1} ({2:N1} MB)..." -f (Get-Date), $f.Name, ($f.Length / 1MB))
    try {
        $r = Invoke-Recollect "PUT" "/u/upload?name=$([Uri]::EscapeDataString($f.Name))&modified=$modified" $f.FullName
    } catch {
        $r = @{ code = 0; json = $null; err = $_.Exception.Message }
    }
    if ($r.code -eq 200 -and $r.json.id) {
        Move-Into $f $Sent
        $fails.Remove($f.FullName); $wait.Remove($f.FullName)
        Write-Host "      sent." -ForegroundColor Green
    } elseif ($r.code -eq 401) {
        Stop-Uploader "      Recollect stopped accepting this key: $(Why $r). Make a new key and run this again with -Reset."
    } elseif ($r.code -eq 413 -or $r.code -eq 415) {
        Move-Into $f $NotSent
        Write-Host "      not sent: $(Why $r). Moved to ""Not uploaded""." -ForegroundColor Yellow
    } else {
        $n = 1 + [int]$fails[$f.FullName]
        $fails[$f.FullName] = $n
        $delay = [Math]::Min(300, [Math]::Pow(2, $n))
        $wait[$f.FullName] = (Get-Date).AddSeconds($delay)
        $reason = if ($r.err) { $r.err } else { Why $r }
        Write-Host "      not sent ($reason). Trying again in $delay seconds." -ForegroundColor Yellow
    }
}

Write-Host "Sending new scans from $Folder to the batch ""$($check.json.batch_title)""." -ForegroundColor Cyan
Write-Host "Leave this window open while you scan. Close it to stop."
while ($true) {
    foreach ($f in @(Get-ChildItem -LiteralPath $Folder -File | Where-Object { $_.Extension -match $Exts -and -not $_.Name.StartsWith(".") })) {
        $sig = "$($f.Length)|$($f.LastWriteTimeUtc.Ticks)"
        if ($seen[$f.FullName] -ne $sig) { $seen[$f.FullName] = $sig; continue }  # new or still changing
        if ($wait.ContainsKey($f.FullName) -and (Get-Date) -lt $wait[$f.FullName]) { continue }
        Send-Scan $f
    }
    Start-Sleep -Seconds 3
}
