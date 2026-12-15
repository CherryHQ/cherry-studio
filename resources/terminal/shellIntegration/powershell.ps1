# Cherry Studio managed PowerShell integration.
$global:__CherryToken = $env:CHERRY_TERMINAL_TOKEN
Remove-Item Env:CHERRY_TERMINAL_TOKEN
$global:__CherrySequence = 0
$global:__CherryDrain = $false
$global:__CherryCommandResult = $null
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
    $cwd = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($PWD.ProviderPath))
    [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;P;$result;$cwd$([char]7)")
    if ($global:__CherryOriginalPrompt) { & $global:__CherryOriginalPrompt } else { "PS $PWD> " }
}
Import-Module PSReadLine -ErrorAction SilentlyContinue
$command = Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue
if ($command -and $command.Parameters.ContainsKey('AddToHistoryHandler')) {
    $global:__CherryHistoryHandler = (Get-PSReadLineOption).AddToHistoryHandler
    Set-PSReadLineOption -AddToHistoryHandler {
        param($line)
        $global:__CherrySequence++
        [Console]::Write("$([char]27)]633;Cherry;$global:__CherryToken;$global:__CherrySequence;B$([char]7)")
        if ($global:__CherryHistoryHandler) { return (& $global:__CherryHistoryHandler $line) }
        return $true
    }
}
