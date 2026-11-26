# DSH 自愈医院 · 安装脚本
# 做四件事：找 node → 找 DSH 数据根 → 跑一遍体检 → 建两小时一次的夜巡
param(
    [string]$Root = '',
    [switch]$SkipTask,
    [switch]$Quiet
)
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
function Say($t) { if (-not $Quiet) { Write-Host $t } }

Say ''
Say '  DSH 自愈医院 · 安装'
Say '  ------------------'
Say ''

# ---------- 1. 找 node ----------
$node = $null
$cands = @()
$w = & where.exe node 2>$null
if ($w) { $cands += ($w | Select-Object -First 1) }
$cands += @(
    'D:\node.exe',
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
)
foreach ($c in $cands) {
    if ($c -and (Test-Path $c)) { $node = $c; break }
}
if (-not $node) {
    Say '  没找到 node.exe。'
    Say '  装一个 Node.js（https://nodejs.org）后重跑；或者直接把 node.exe 的完整路径粘进来。'
    $p = Read-Host '  node.exe 路径'
    if ($p -and (Test-Path $p)) { $node = $p } else { throw '没有可用的 node，装到一半停下。' }
}
$ver = & $node -v
Say "  node：$node（$ver）"

# ---------- 2. 找数据根 ----------
function LooksLikeDshRoot($p) {
    if (-not $p) { return $false }
    return (Test-Path (Join-Path $p 'profiles\desktop\package.json'))
}
$found = $null
foreach ($c in @($Root, $env:DOCTOR_ROOT, 'D:\deepseek\dsh-data',
        (Join-Path $env:USERPROFILE 'dsh-data'),
        (Join-Path $env:LOCALAPPDATA 'dsh-data'),
        (Join-Path $env:APPDATA 'dsh-data'),
        (Join-Path $env:USERPROFILE '.dsh\dsh-data'),
        (Join-Path $env:USERPROFILE '.dsh'))) {
    if (LooksLikeDshRoot $c) { $found = $c; break }
}
if (-not $found) {
    Say ''
    Say '  没自动找到 DSH 数据根（应该有 profiles\desktop\package.json 的那一层）。'
    Say '  不知道在哪的话：打开 DSH，看一眼它装在哪个盘、数据文件夹叫什么。'
    for ($i = 0; $i -lt 3; $i++) {
        $p = Read-Host '  DSH 数据根路径（例如 D:\deepseek\dsh-data）'
        if (LooksLikeDshRoot $p) { $found = $p; break }
        Say '  这个路径里没有 profiles\desktop\package.json，再试一次。'
    }
    if (-not $found) { throw '数据根没确定，装到一半停下。' }
}
$found = $found.TrimEnd('\', '/')
Say "  数据根：$found"

# ---------- 3. 记下数据根（写进同目录 doctor-root.txt，不带 BOM）----------
$rootFile = Join-Path $dir 'doctor-root.txt'
[System.IO.File]::WriteAllText($rootFile, $found, (New-Object System.Text.UTF8Encoding($false)))
Say "  已记下：$rootFile"

# ---------- 4. 跑第一遍体检 ----------
Say ''
Say '  跑第一遍体检（只读，不动任何配置）……'
Push-Location $dir
try {
    & $node (Join-Path $dir 'doctor.mjs') --log
} finally { Pop-Location }
$report = Join-Path $dir '自愈报告.html'
if (Test-Path $report) { Say "  报告：$report" } else { Say '  （报告没生成，看上面输出）' }

# ---------- 5. 建夜巡任务 ----------
if ($SkipTask) {
    Say '  （跳过夜巡任务：这次只装了文件）'
} else {
    $taskName = 'DSH-自愈夜巡'
    try {
        $act = New-ScheduledTaskAction -Execute $node -Argument "`"$(Join-Path $dir 'doctor.mjs')`" --brief --log"
        $start = (Get-Date).AddMinutes(3)
        $trg = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 2) -RepetitionDuration (New-TimeSpan -Days 3650)
        $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
        Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trg -Settings $set -Description '每两小时查一遍 DSH 有没有病，结果写进 自愈报告.html' -Force | Out-Null
        Say "  夜巡已建：任务「$taskName」，两小时一次，下次 $($start.ToString('HH:mm'))"
    } catch {
        Say "  夜巡没建成：$($_.Exception.Message)"
        Say '  （可以之后用管理员权限重跑 setup.bat）'
    }
}

Say ''
Say '  装好了。'
Say '  · 看报告：双击 自愈报告.html'
Say '  · 随时再查一遍：双击 体检.bat'
Say '  · 不想要了：双击 卸载.bat'
Say ''
if (-not $Quiet) {
    $ans = Read-Host '  现在打开报告看一眼？(y/N)'
    if ($ans -match '^[Yy]') { Start-Process $report }
}
