$ErrorActionPreference = 'Stop'

function Remove-OwnedEntry([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer) {
        if (!($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            foreach ($child in [IO.Directory]::GetFileSystemEntries($Path)) {
                if ([IO.Path]::GetFileName($child) -ine '.chaos-roll-owned') { Remove-OwnedEntry $child }
            }
            $marker = Join-Path $Path '.chaos-roll-owned'
            if ([IO.File]::Exists($marker)) { [IO.File]::Delete($marker) }
        }
        [IO.Directory]::Delete($Path, $false)
    } else {
        [IO.File]::Delete($Path)
    }
}

$plan = $env:DLCR_CLEANUP_PLAN | ConvertFrom-Json
try {
    $running = @(Get-Process -Name node,deadlock,deadworks,ChaosRollLauncher,ChaosRollServer -ErrorAction SilentlyContinue | ForEach-Object Path)
    $errors = @()
    foreach ($target in $plan.targets) {
        try {
            if (!$target.proof -and $errors.Count) { continue }
            $path = [IO.Path]::GetFullPath($target.path)
            if ($target.proof) {
                if ($target.proof -notin @('.chaos-roll-owned', 'game/bin/win64/deadworks.exe', 'game/citadel/deadworks_mods/pak01_dir.vpk')) {
                    throw "Unknown cleanup ownership proof: $path"
                }
            } elseif ([IO.Path]::GetFileName($path) -ine 'ChaosRoll') {
                throw "Unexpected launcher data folder: $path"
            }
            $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
            if (!$item) { continue }
            if (!$item.PSIsContainer -or $item.FullName -ine $target.path -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Cleanup target changed: $path"
            }
            for ($parent = $item.Parent; $parent; $parent = $parent.Parent) {
                if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Cleanup parent changed: $path" }
            }
            if ($target.proof -and !(Test-Path -LiteralPath (Join-Path $path $target.proof) -PathType Leaf)) {
                throw "Cleanup ownership is missing: $path"
            }
            if ($running | Where-Object { $_ -and $_.StartsWith($path + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) }) {
                throw "The launcher or game is still using $path"
            }
            Remove-OwnedEntry $path
        } catch { $errors += $_.Exception.Message }
    }
    if ($errors.Count) {
        Set-Content -LiteralPath $plan.report -Encoding UTF8 -Value $errors
        exit 1
    }
} catch {
    Set-Content -LiteralPath $plan.report -Encoding UTF8 -Value $_.Exception.Message
    exit 1
}
