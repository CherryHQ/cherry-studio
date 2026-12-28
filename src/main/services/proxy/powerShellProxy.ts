import path from 'node:path'

// Windows PowerShell does not read proxy environment variables for its web cmdlets.
const configureWebProxy = String.raw`& {
  $ErrorActionPreference = 'Stop'
  $proxyUrl = $env:HTTPS_PROXY
  if (-not $proxyUrl) { $proxyUrl = $env:ALL_PROXY }
  if ($proxyUrl -match '^https?://') {
    $bypass = @($env:NO_PROXY -split '[,\s;]+' | Where-Object { $_ })
    if ($bypass -contains '*') {
      [Net.WebRequest]::DefaultWebProxy = $null
    } else {
      $proxyUri = [Uri]$proxyUrl
      $proxy = [Net.WebProxy]::new($proxyUri)
      if ($proxyUri.UserInfo) {
        $user, $password = $proxyUri.UserInfo -split ':', 2
        $proxy.Credentials = [Net.NetworkCredential]::new([Uri]::UnescapeDataString($user), [Uri]::UnescapeDataString([string]$password))
      }
      $proxy.BypassList = [string[]]@(foreach ($rule in $bypass) {
        $authority = $null
        $hostRule = $rule.TrimStart([char[]]'*.')
        if ([Uri]::TryCreate("https://$hostRule", [UriKind]::Absolute, [ref]$authority)) {
          $hostPattern = [regex]::Escape($authority.Host)
          $portPattern = if ($authority.IsDefaultPort) { '(?::443)?' } else { ':' + $authority.Port }
          if ($hostRule -eq $authority.Host) { $portPattern = '(?::[0-9]+)?' }
          "^https://(?:[^.:/]+\.)*$hostPattern$portPattern$"
        }
      })
      [Net.WebRequest]::DefaultWebProxy = $proxy
    }
  }
}`

export function withWindowsPowerShellProxy(command: string, args: string[]): string[] {
  if (!/^powershell(?:\.exe)?$/i.test(path.win32.basename(command))) return args
  const commandIndex = args.findIndex((arg) => arg.toLowerCase() === '-command') + 1
  if (!commandIndex || commandIndex >= args.length) return args

  const prepared = [...args]
  prepared[commandIndex] = `${configureWebProxy}\n${args[commandIndex]}`
  return prepared
}
