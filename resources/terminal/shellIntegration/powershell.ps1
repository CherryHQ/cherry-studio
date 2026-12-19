# Cherry Studio managed PowerShell integration.
$global:__CherryToken = $env:CHERRY_TERMINAL_TOKEN
Remove-Item Env:CHERRY_TERMINAL_TOKEN
$global:__CherrySequence = 0
$global:__CherryDrain = $false
$global:__CherryCommandResult = $null
$global:__CherryPendingPrompt = 0
$global:__CherryOriginalPrompt = $function:prompt
function global:prompt {
    $lastSuccess = $?
    $result = if ($null -ne $global:__CherryCommandResult) { $global:__CherryCommandResult } elseif ($lastSuccess) { 0 } elseif ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }
    $global:__CherryCommandResult = $null
    if ($global:__CherryDrain) {
        # Consume queued keys before PSReadLine can treat them as another command.
        try {
            $challenge = [Guid]::NewGuid().ToString('N')
            [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;D;$challenge$([char]7)")
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $line = ''
            while ($timer.Elapsed.TotalSeconds -lt 10) {
                if (![Console]::KeyAvailable) {
                    [Threading.Thread]::Sleep(5)
                    continue
                }
                $key = [Console]::ReadKey($true)
                if ($key.Key -eq [ConsoleKey]::Enter) {
                    if ($line -ceq $challenge) {
                        $global:__CherryDrain = $false
                        break
                    }
                    $line = ''
                } elseif ($line.Length -le 32) {
                    $line += $key.KeyChar
                }
            }
        } finally {
            if ($global:__CherryDrain) { [Environment]::Exit(1) }
        }
    }
    $global:__CherrySequence++
    $global:__CherryPendingPrompt = $global:__CherrySequence
    $cwd = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($PWD.ProviderPath))
    $idle = ''
    try {
        $jobs = Microsoft.PowerShell.Core\Get-Job -ErrorAction Stop
        # Event subscriptions such as our PSReadLine idle hook live for the entire session.
        $active = $jobs | Where-Object {
            $_ -isnot [System.Management.Automation.PSEventJob] -and $_.State -notin 'Completed', 'Failed', 'Stopped'
        }
        if (!$active) { $idle = ';no-jobs' }
    } catch { }
    [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;P;$result;$cwd$idle$([char]7)")
    if ($global:__CherryOriginalPrompt) { & $global:__CherryOriginalPrompt } else { "PS $PWD> " }
}
Import-Module PSReadLine -ErrorAction SilentlyContinue
$global:__CherryOriginalReadLine = $function:PSConsoleHostReadLine
if ($global:__CherryOriginalReadLine) {
    function global:PSConsoleHostReadLine {
        $line = & $global:__CherryOriginalReadLine
        if ($line) {
            $global:__CherryPendingPrompt = 0
            $global:__CherrySequence++
            $bytes = [Text.Encoding]::UTF8.GetBytes($line)
            $encoded = if ($bytes.Length -le 8192) { [Convert]::ToBase64String($bytes) } else { '' }
            [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;B;$encoded$([char]7)")
        }
        return $line
    }
    $null = Register-EngineEvent -SourceIdentifier PowerShell.OnIdle -Action {
        if ($global:__CherryPendingPrompt -gt 0) {
            $line = $null
            $cursor = 0
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
            if ([string]::IsNullOrEmpty($line)) {
                $global:__CherrySequence++
                [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;R;$global:__CherryPendingPrompt$([char]7)")
                $global:__CherryPendingPrompt = 0
            }
        }
    }
}
