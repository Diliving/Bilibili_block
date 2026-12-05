param(
    [string]$WebView2Dir = (Join-Path $PSScriptRoot "dist"),
    [string]$OutputPath = (Join-Path $PSScriptRoot "dist\BilibiliBlock.exe")
)

$ErrorActionPreference = "Stop"

$cscCandidates = @(
    "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
    throw "Cannot find .NET Framework csc.exe. Install .NET Framework 4.8 first."
}

$core = Join-Path $WebView2Dir "Microsoft.Web.WebView2.Core.dll"
$winforms = Join-Path $WebView2Dir "Microsoft.Web.WebView2.WinForms.dll"
if (-not (Test-Path -LiteralPath $core) -or -not (Test-Path -LiteralPath $winforms)) {
    throw "WebView2 DLLs were not found in $WebView2Dir. Put Microsoft.Web.WebView2.Core.dll and Microsoft.Web.WebView2.WinForms.dll there."
}

$source = Join-Path $PSScriptRoot "src\BilibiliBlock.cs"
$preset = Join-Path $PSScriptRoot "src\preset.js"
$filter = Join-Path $PSScriptRoot "src\bilibili-blocker.user.js"
$icon = Join-Path $PSScriptRoot "assets\app.ico"

& $csc /nologo /target:winexe /platform:x64 /out:"$OutputPath" /win32icon:"$icon" `
    /r:"$core" /r:"$winforms" `
    /resource:"$preset",preset.js `
    /resource:"$filter",bilibili-blocker.user.js `
    "$source"

if ($LASTEXITCODE -ne 0) {
    throw "Compilation failed with exit code $LASTEXITCODE"
}

Write-Host "Built: $OutputPath"
Write-Host "Keep WebView2Loader.dll and the WebView2 DLLs next to the executable."
