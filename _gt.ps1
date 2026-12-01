
Set-Location "H:/WorkSpace/lx-aggregate/sources/lx-music-source"
$all = @{}
Get-ChildItem -Directory | ForEach-Object {
  $f = Join-Path $_.FullName 'latest.js'
  if (-not (Test-Path $f)) { return }
  $t = Get-Content -Raw $f
  $m = [regex]::Matches($t, 'globalThis\s*(\.|\.\s*)([A-Za-z_$][\w$]*)|globalThis\s*\[\s*[''"]([^''"]+)[''"]\s*\]')
  foreach ($x in $m) {
    $k = if ($x.Groups[2].Value) { $x.Groups[2].Value } else { '[' + $x.Groups[3].Value + ']' }
    if (-not $all.ContainsKey($k)) { $all[$k] = @() }
    $all[$k] += $_.Name
  }
}
foreach ($k in ($all.Keys | Sort-Object)) {
  $names = $all[$k] | Sort-Object -Unique
  Write-Output ($k + "  <-  " + ($names -join ','))
}
