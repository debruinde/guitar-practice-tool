# Creates (or refreshes) a "Stem Practice" shortcut on your Desktop that launches
# the app with no console window. Run once:
#   powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

$pythonw = Join-Path $root ".venv\Scripts\pythonw.exe"
if (-not (Test-Path $pythonw)) {
  Write-Host "Virtual environment not found ($pythonw). Run setup.ps1 first." -ForegroundColor Red
  exit 1
}

$icon = Join-Path $root "assets\icon.ico"
$desktop = [Environment]::GetFolderPath("Desktop")
$lnk = Join-Path $desktop "Stem Practice.lnk"

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnk)
$sc.TargetPath = $pythonw
$sc.Arguments = "app.py"
$sc.WorkingDirectory = $root
$sc.IconLocation = $icon
$sc.WindowStyle = 1
$sc.Description = "Stem Practice - separate songs into stems and practice along"
$sc.Save()

Write-Host "Created shortcut: $lnk" -ForegroundColor Green
Write-Host "Double-click 'Stem Practice' on your Desktop to launch the app."
