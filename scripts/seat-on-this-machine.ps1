#Requires -RunAsAdministrator
<#
Seats the compact-by-pruning plugin as an organization plugin ON THIS MACHINE ONLY, so that its
compaction hook is not passed over where Claude Code's organization guard loads (a Team or
Enterprise login, or any machine with managed settings).

This writes machine-wide policy for Claude Code. It is the decision of whoever administers the
machine and the organization's Claude Code policy. Run it yourself from an elevated PowerShell,
and run it again after every change to the plugin code (the seated copy is what loads):

    powershell -ExecutionPolicy Bypass -File scripts\seat-on-this-machine.ps1

What it changes:
  1. Copies the marketplace file and plugin\ to
     C:\Program Files\ClaudeCode\mods\compact-by-pruning  (writable by administrators only).
  2. Writes C:\Program Files\ClaudeCode\managed-settings.json with three keys: that folder as a
     marketplace, the plugin enabled, and the plugin listed in appendPlugins.
  3. Removes the folder this script used before the plugin was renamed
     (C:\Program Files\ClaudeCode\mods\jev-context-pruner), if it is there.

A managed-settings.json that this script did not write is never touched: it stops instead.
The plugin does nothing unless a session sets COMPACT_BY_PRUNING=on. Undo with scripts\unseat.ps1.
#>
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$root = 'C:\Program Files\ClaudeCode'
$name = 'compact-by-pruning'
# Marketplace names this script has seated under: the current one and the one before the rename.
$known = @($name, 'jev-context-pruner')
$dest = Join-Path $root "mods\$name"
$settings = Join-Path $root 'managed-settings.json'
$id = "${name}@${name}"

if (Test-Path $settings) {
    $j = Get-Content $settings -Raw | ConvertFrom-Json
    $keys = @($j.PSObject.Properties.Name | Sort-Object) -join ','
    $foreign = @($j.appendPlugins) | Where-Object { ($_ -split '@')[-1] -notin $known }
    if ($keys -ne 'appendPlugins,enabledPlugins,extraKnownMarketplaces' -or $foreign) {
        throw "$settings holds settings this script did not write. Nothing was changed: merge the three keys by hand."
    }
}

foreach ($old in $known) {
    $folder = Join-Path $root "mods\$old"
    if (Test-Path $folder) { Remove-Item -Recurse -Force -Confirm:$false $folder }
}
New-Item -ItemType Directory -Force (Join-Path $dest '.claude-plugin') | Out-Null
Copy-Item (Join-Path $repo '.claude-plugin\marketplace.json') (Join-Path $dest '.claude-plugin\marketplace.json') -Force
Copy-Item (Join-Path $repo 'plugin') (Join-Path $dest 'plugin') -Recurse -Force

$path = $dest -replace '\\', '\\'
$json = @"
{
  "extraKnownMarketplaces": {
    "$name": { "source": { "source": "directory", "path": "$path" } }
  },
  "enabledPlugins": { "$id": true },
  "appendPlugins": ["$id"]
}
"@
# No byte-order mark: a BOM can make the file unreadable as JSON.
[IO.File]::WriteAllText($settings, $json, (New-Object Text.UTF8Encoding($false)))

"Seated: $id"
"From:   $dest"
"Wrote:  $settings"
"Start a new Claude Code session to load it; /status should list managed settings (file)."
