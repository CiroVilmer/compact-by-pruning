#Requires -RunAsAdministrator
<#
Undoes scripts\seat-on-this-machine.ps1. Run it yourself from an elevated PowerShell:

    powershell -ExecutionPolicy Bypass -File scripts\unseat.ps1

It removes the managed-settings.json only if it is the one the seat script wrote (exactly its
three keys, listing only this plugin), and the copied plugin folder. Anything else is left alone.
#>
$ErrorActionPreference = 'Stop'
$root = 'C:\Program Files\ClaudeCode'
# Marketplace names the seat script has used: the current one and the one before the rename.
$known = @('compact-by-pruning', 'jev-context-pruner')
$settings = Join-Path $root 'managed-settings.json'

if (Test-Path $settings) {
    $j = Get-Content $settings -Raw | ConvertFrom-Json
    $keys = @($j.PSObject.Properties.Name | Sort-Object) -join ','
    $foreign = @($j.appendPlugins) | Where-Object { ($_ -split '@')[-1] -notin $known }
    if ($keys -eq 'appendPlugins,enabledPlugins,extraKnownMarketplaces' -and -not $foreign) {
        Remove-Item $settings -Force -Confirm:$false
        "Removed $settings"
    } else {
        "Left $settings in place: it holds more than this plugin's three keys. Remove its entries by hand."
    }
}
foreach ($name in $known) {
    $folder = Join-Path $root "mods\$name"
    if (Test-Path $folder) {
        Remove-Item -Recurse -Force -Confirm:$false $folder
        "Removed $folder"
    }
}
foreach ($dir in @((Join-Path $root 'mods'), $root)) {
    if ((Test-Path $dir) -and -not (Get-ChildItem $dir -Force)) {
        Remove-Item $dir -Force -Confirm:$false
        "Removed empty $dir"
    }
}
"Start a new Claude Code session for the change to take effect."
