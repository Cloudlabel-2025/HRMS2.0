$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$toolsRoot = Join-Path $PSScriptRoot '..\.tools'
$toolsRoot = [System.IO.Path]::GetFullPath($toolsRoot)
New-Item -ItemType Directory -Force -Path $toolsRoot | Out-Null
$jdkRoot = Join-Path $toolsRoot 'jdk'
if (-not (Test-Path -LiteralPath $jdkRoot)) {
  $release = Invoke-RestMethod 'https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=x64&image_type=jdk&os=windows'
  $package = $release[0].binary.package
  $archive = Join-Path $toolsRoot 'jdk.zip'
  & curl.exe --fail --location --silent --show-error --retry 3 --connect-timeout 30 --max-time 600 --output $archive $package.link
  if ($LASTEXITCODE -ne 0) { throw 'JDK download failed' }
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLower() -ne $package.checksum) { throw 'JDK archive checksum mismatch' }
  Expand-Archive -LiteralPath $archive -DestinationPath $jdkRoot
}
$jdkHome = (Get-ChildItem -LiteralPath $jdkRoot -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'bin\java.exe') } | Select-Object -First 1).FullName
if (-not $jdkHome) { throw 'JDK installation not found' }
$env:JAVA_HOME = $jdkHome
$env:JAVA_TOOL_OPTIONS = '-Djavax.net.ssl.trustStoreType=Windows-ROOT -Djavax.net.ssl.trustStore=NONE'
$env:PATH = (Join-Path $jdkHome 'bin') + ';' + $env:PATH
$sdkRoot = Join-Path $toolsRoot 'android-sdk'
$manager = Join-Path $sdkRoot 'cmdline-tools\latest\bin\sdkmanager.bat'
if (-not (Test-Path -LiteralPath $manager)) {
  [xml]$repository = (Invoke-WebRequest -UseBasicParsing 'https://dl.google.com/android/repository/repository2-3.xml').Content
  $package = $repository.SelectSingleNode("//*[local-name()='remotePackage' and @path='cmdline-tools;latest']")
  $archiveInfo = $package.SelectSingleNode("./*[local-name()='archives']/*[local-name()='archive'][*[local-name()='host-os']='windows']/*[local-name()='complete']")
  $url = $archiveInfo.SelectSingleNode("./*[local-name()='url']").InnerText
  $checksum = $archiveInfo.SelectSingleNode("./*[local-name()='checksum']").InnerText
  $archive = Join-Path $toolsRoot 'android-cli.zip'
  Write-Output 'Downloading Android command-line tools...'
  & curl.exe --fail --location --silent --show-error --retry 3 --connect-timeout 30 --max-time 600 --output $archive ('https://dl.google.com/android/repository/' + $url)
  if ($LASTEXITCODE -ne 0) { throw 'Android command-line tools download failed' }
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA1).Hash.ToLower() -ne $checksum) { throw 'Android command-line tools checksum mismatch' }
  $unpack = Join-Path $toolsRoot 'android-cli'
  Expand-Archive -LiteralPath $archive -DestinationPath $unpack -Force
  New-Item -ItemType Directory -Force -Path (Join-Path $sdkRoot 'cmdline-tools') | Out-Null
  foreach ($candidate in @((Join-Path $unpack 'cmdline-tools'), (Join-Path $sdkRoot 'cmdline-tools\latest'))) {
    $absolute = [System.IO.Path]::GetFullPath($candidate)
    if (-not $absolute.StartsWith($toolsRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Refusing SDK move outside workspace tools' }
  }
  Move-Item -LiteralPath (Join-Path $unpack 'cmdline-tools') -Destination (Join-Path $sdkRoot 'cmdline-tools\latest')
}
$env:ANDROID_HOME = $sdkRoot
$env:ANDROID_SDK_ROOT = $sdkRoot
$android = Join-Path $sdkRoot 'cmdline-tools\latest\bin\android.exe'
& $android "--sdk=$sdkRoot" --no-metrics sdk install 'platform-tools' 'platforms/android-36' 'build-tools/36.0.0'
if ($LASTEXITCODE -ne 0) { throw 'Android SDK package installation failed' }
foreach ($required in @('platforms\android-36\android.jar','build-tools\36.0.0\apksigner.bat','platform-tools\adb.exe')) {
  if (-not (Test-Path -LiteralPath (Join-Path $sdkRoot $required))) { throw ('Android SDK package missing: ' + $required) }
}
Write-Output 'Android build tools ready in the workspace .tools directory.'
