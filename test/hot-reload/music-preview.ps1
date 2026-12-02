param(
    [string]$Project,
    [string]$Code = (Get-Command code.cmd).Source,
    [switch]$CheckRelease
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (!$Project) { $Project = Join-Path $repo '../HuxerUI-Demos/Huxer-Music' }
$projectRoot = (Resolve-Path $Project).Path
$oldCache = Get-Content -Raw (Join-Path $projectRoot 'build/live-preview/CMakeCache.txt')
$dependency = [regex]::Match($oldCache, '(?m)^huxerui_media_SOURCE_DIR:STATIC=(.+)$').Groups[1].Value.Trim()
if (!(Test-Path (Join-Path $dependency 'CMakeLists.txt'))) {
    throw 'A configured Huxer-Music Web build with its pinned Media checkout is required.'
}
$depName = (Split-Path $dependency -Leaf) -replace '-src$', ''
$depOption = '-DFETCHCONTENT_SOURCE_DIR_' + $depName.ToUpperInvariant() + ':PATH=' + $dependency
$fixture = Join-Path $repo ('build/live-preview/music-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = (New-Item -ItemType Directory -Force -Path (Join-Path $fixture 'Huxer-Music')).FullName
foreach ($name in @('CMakeLists.txt', 'HuxerUIProject.cmake', 'src', 'resources', 'platform')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $name) -Destination $app -Recurse
}
$user = (New-Item -ItemType Directory -Force -Path (Join-Path $fixture 'vscode/User')).FullName
@{'huxerui.sdkVersion' = '0.5.5'; 'files.autoSave' = 'off'} | ConvertTo-Json |
    Set-Content -Encoding utf8 (Join-Path $user 'settings.json')
$env:HUXERUI_HOME = "$env:LOCALAPPDATA/HuxerUI-versions/0.5.5"
$emsdk = "$env:LOCALAPPDATA/HuxerUI Tools/emsdk/4.0.19"
$env:EM_CONFIG = Join-Path $emsdk '.emscripten'
$env:EMSDK_PYTHON = Join-Path $emsdk 'python/3.13.3_64bit/python.exe'
$toolchain = "-DCMAKE_TOOLCHAIN_FILE=$emsdk/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake"
$common = @('-S', $app, '-G', 'Ninja', $toolchain, "-DHUXERUI_HOME=$env:HUXERUI_HOME", $depOption)
cmake @common -B (Join-Path $app 'build/live-preview') '-DCMAKE_BUILD_TYPE=Debug'
if ($LASTEXITCODE) { exit $LASTEXITCODE }

if ($CheckRelease) {
    $source = Join-Path $app 'src/app.cpp'
    $original = [IO.File]::ReadAllBytes($source)
    $release = Join-Path $app 'build/release'
    function Get-MusicRelease {
        Get-ChildItem -LiteralPath $release -File -Filter 'huxer_music.*' | Sort-Object Name | ForEach-Object {
            [PSCustomObject]@{ name = $_.Name; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
        } | ConvertTo-Json -Compress
    }
    cmake @common -B $release '-DCMAKE_BUILD_TYPE=Release'
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    cmake --build $release --target huxer_music --parallel 8
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $before = Get-MusicRelease
    if (!$before) { throw 'No Release artifacts were produced.' }
}
Write-Output "Music integration workspace: $app"
& $Code --new-window --disable-extensions --skip-welcome --skip-release-notes --disable-workspace-trust --wait `
    --user-data-dir (Join-Path $fixture 'vscode') --extensions-dir (Join-Path $fixture 'extensions') `
    --extensionDevelopmentPath $repo --extensionTestsPath (Join-Path $PSScriptRoot 'music-preview.cjs') $app
$result = Get-Content -Raw (Join-Path $app 'music-preview-result.json')
Write-Output $result
if (!($result | ConvertFrom-Json).passed) { exit 1 }
if ($CheckRelease) {
    if ($before -ne (Get-MusicRelease)) { throw 'The preview changed existing Release artifacts.' }
    [IO.File]::WriteAllBytes($source, $original)
    cmake --build $release --target huxer_music --clean-first --parallel 8
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $after = Get-MusicRelease
    if ($before -ne $after) { throw 'Release artifacts changed after restoring and rebuilding the original source.' }
    $after | Set-Content -Encoding utf8 (Join-Path $app 'release-manifest.json')
    Write-Output 'Huxer-Music Release filenames, sizes and SHA-256 match.'
}
