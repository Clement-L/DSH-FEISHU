param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('status', 'enable', 'disable', 'remove')]
    [string]$Action,
    [string]$Bot = 'default'
)

# One scheduled task per bot: "feishu-dsh-bot" (default) or "feishu-dsh-bot-<name>".
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI and
# would garble any non-ASCII characters here.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $here 'start-hidden.vbs'
$taskName = if ($Bot -eq 'default') { 'feishu-dsh-bot' } else { 'feishu-dsh-bot-' + $Bot }

function Get-BotTask {
    Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}

switch ($Action) {
    'status' {
        $t = Get-BotTask
        if ($null -eq $t) { 'absent' } else { $t.State.ToString().ToLowerInvariant() }
    }
    'enable' {
        $act = New-ScheduledTaskAction -Execute 'wscript.exe' `
            -Argument ('"' + $vbs + '" ' + $Bot) -WorkingDirectory $here
        $trigger = New-ScheduledTaskTrigger -AtLogOn
        try { $trigger.Delay = 'PT30S' } catch { }
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries -StartWhenAvailable `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        $principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) `
            -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trigger `
            -Settings $settings -Principal $principal -Force `
            -Description ('feishu-dsh-bot (' + $Bot + ') hidden start at logon') | Out-Null
        'enabled'
    }
    'disable' {
        $t = Get-BotTask
        if ($null -eq $t) { 'absent' } else {
            Disable-ScheduledTask -TaskName $taskName | Out-Null
            'disabled'
        }
    }
    'remove' {
        $t = Get-BotTask
        if ($null -eq $t) { 'absent' } else {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
            'removed'
        }
    }
}
