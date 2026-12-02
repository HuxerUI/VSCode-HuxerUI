param(
    [string]$Sdk = "$env:LOCALAPPDATA/HuxerUI-versions/0.5.5",
    [string]$Code = (Get-Command code.cmd).Source,
    [switch]$Library,
    [switch]$Benchmark,
    [switch]$CheckRelease,
    [switch]$Pinned
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$fixture = Join-Path $root ("build/live-preview/integration-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$workspace = (New-Item -ItemType Directory -Path (Join-Path $fixture 'project with spaces') -Force).FullName
$app = $workspace
$relative = 'component.cpp'
if ($Library) {
    $app = (New-Item -ItemType Directory -Path (Join-Path $workspace 'examples/preview') -Force).FullName
    $relative = 'examples/preview/component.cpp'
    'find_package(HuxerUI CONFIG REQUIRED)' | Set-Content -Encoding utf8 (Join-Path $workspace 'CMakeLists.txt')
}
$version = if ($Sdk -match '0\.5\.0') { '0.5.0' } else { '0.5.5' }
$user = (New-Item -ItemType Directory -Path (Join-Path $fixture 'vscode/User') -Force).FullName
@{
    'huxerui.sdkVersion' = $version
    'files.autoSave' = 'off'
} | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $user 'settings.json')
if ($Pinned) {
    New-Item -ItemType Directory -Path (Join-Path $workspace '.vscode') | Out-Null
    @{ 'huxerui.preview.hotReload' = @{ source = $relative; factory = 'Component' } } |
        ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $workspace '.vscode/settings.json')
}
@'
cmake_minimum_required(VERSION 3.20)
project(smoke LANGUAGES CXX)
include(HuxerUIProject.cmake)
if (HUXERUI_PROJECT_PLAN_ONLY)
    return()
endif ()
huxerui_add_app(smoke SOURCES app.cpp component.cpp cards.cpp BUNDLE_IDENTIFIER dev.huxerui.smoke)
target_compile_definitions(smoke PRIVATE PREVIEW_TITLE="From CMake")
'@ | Set-Content -Encoding utf8 (Join-Path $app 'CMakeLists.txt')
@'
if (HUXERUI_PROJECT_PLAN_OUTPUT)
    file(WRITE "${HUXERUI_PROJECT_PLAN_OUTPUT}" [=[
{"schema":1,"kind":"app","name":"smoke","id":"dev.huxerui.smoke","target":"smoke"}
]=])
endif ()
if (HUXERUI_PROJECT_PLAN_ONLY)
    return()
endif ()
find_package(HuxerUI CONFIG REQUIRED PATHS "${HUXERUI_HOME}" NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH)
'@ | Set-Content -Encoding utf8 (Join-Path $app 'HuxerUIProject.cmake')
@'
#include <huxerui/huxerui.h>
huxerui::View Component();
const char* AppLabel() { return "Label provided by the full application"; }
const huxerui::Application application{Component};
'@ | Set-Content -Encoding utf8 (Join-Path $app 'app.cpp')
@'
#include <huxerui/huxerui.h>
using namespace huxerui;
const char* AppLabel();
[[huxerui::composable]]
View Component() {
  auto count = UseState(0);
  return Column{Text("First"), Text(PREVIEW_TITLE), Text(count), Button("Add").OnClick([count] { ++count; })};
}
'@ | Set-Content -Encoding utf8 (Join-Path $app 'component.cpp')
@'
#include <huxerui/huxerui.h>
namespace panels {
[[huxerui::composable]]
huxerui::View Detail() { return huxerui::Text("Detail original"); }
[[huxerui::composable]]
huxerui::View Overview() { return huxerui::Text("Overview original"); }
}
'@ | Set-Content -Encoding utf8 (Join-Path $app 'cards.cpp')

$env:HUXERUI_HOME = (Resolve-Path $Sdk).Path
if ($CheckRelease) {
    $emsdk = "$env:LOCALAPPDATA/HuxerUI Tools/emsdk/4.0.19"
    $env:EM_CONFIG = Join-Path $emsdk '.emscripten'
    $env:EMSDK_PYTHON = Join-Path $emsdk 'python/3.13.3_64bit/python.exe'
    $release = Join-Path $workspace 'build/release'
    $toolchain = Join-Path $emsdk 'upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake'
    $inputs = @{}
    foreach ($sourceName in @('app.cpp', 'component.cpp', 'cards.cpp')) {
        $sourcePath = Join-Path $app $sourceName
        $inputs[$sourcePath] = [IO.File]::ReadAllBytes($sourcePath)
    }
    function Get-ReleaseManifest {
        Get-ChildItem -LiteralPath $release -File -Filter 'smoke.*' | Sort-Object Name | ForEach-Object {
            [PSCustomObject]@{ name = $_.Name; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
        } | ConvertTo-Json -Compress
    }
    cmake -S $app -B $release -G Ninja "-DCMAKE_TOOLCHAIN_FILE=$toolchain" '-DCMAKE_BUILD_TYPE=Release' "-DHUXERUI_HOME=$env:HUXERUI_HOME"
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    cmake --build $release --target smoke --parallel
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $before = Get-ReleaseManifest
    if (!$before) { throw 'No application Release artifacts were produced.' }
}
if ($Benchmark) { $env:HUXERUI_PREVIEW_BENCHMARK = '1' }
Write-Output "Integration workspace: $workspace"
& $Code --new-window --disable-extensions --skip-welcome --skip-release-notes --disable-workspace-trust --wait `
    --user-data-dir (Join-Path $fixture 'vscode') --extensions-dir (Join-Path $fixture 'extensions') `
    --extensionDevelopmentPath $root --extensionTestsPath (Join-Path $PSScriptRoot 'live-preview.cjs') $workspace
$result = Get-Content -Raw (Join-Path $workspace 'result.json')
Write-Output $result
if (!($result | ConvertFrom-Json).passed) { exit 1 }
if ($CheckRelease) {
    if ($before -ne (Get-ReleaseManifest)) { throw 'The preview changed existing application Release artifacts.' }
    foreach ($entry in $inputs.GetEnumerator()) { [IO.File]::WriteAllBytes($entry.Key, $entry.Value) }
    cmake --build $release --target smoke --clean-first --parallel
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $after = Get-ReleaseManifest
    if ($before -ne $after) { throw 'Release files did not reproduce the same manifest after the preview run.' }
    $after | Set-Content -Encoding utf8 (Join-Path $workspace 'release-manifest.json')
    Write-Output 'Application Release filenames, sizes and SHA-256 match.'
}
