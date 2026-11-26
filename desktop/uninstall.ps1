# DSH 自愈医院 · 卸载
# 只删「每两小时查一遍」这个计划任务；文件你自己删
#   -DryRun  只看它会删什么，什么都不动
param([switch]$DryRun)

$ErrorActionPreference = 'Continue'
$taskName = 'DSH-自愈夜巡'

Write-Host ''
Write-Host '  DSH 自愈医院 · 卸载'
Write-Host '  ------------------'
Write-Host ''

$t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($t) {
    if ($DryRun) {
        Write-Host "  （试运行）会删掉计划任务「$taskName」。"
    } else {
        try {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
            Write-Host "  已删掉计划任务「$taskName」。"
        } catch {
            Write-Host "  删任务失败：$($_.Exception.Message)"
            Write-Host '  用管理员权限重跑一次，或者在「任务计划程序」里手动删掉它。'
        }
    }
} else {
    Write-Host '  本来就没有这个计划任务，不用删。'
}

$rootFile = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'doctor-root.txt'
if (Test-Path $rootFile) {
    if ($DryRun) { Write-Host '  （试运行）会删掉 doctor-root.txt。' }
    else { Remove-Item $rootFile -Force; Write-Host '  已删掉 doctor-root.txt。' }
}

Write-Host ''
Write-Host '  它从来没有改过你的 DSH 配置（默认只读）；现在两个文件夹可以直接整个删掉。'
Write-Host '  想先看会删什么：卸载.bat -DryRun'
Write-Host ''
