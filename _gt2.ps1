
$f = "H:/WorkSpace/lx-aggregate/sources/lx-music-source/flower/latest.js"
$t = Get-Content -Raw $f
$m = [regex]::Matches($t, '.{60}globalThis\s*\[.{40}')
foreach ($x in $m) { Write-Output ("--- " + $x.Value) }
Write-Output "==== fish ===="
$t2 = Get-Content -Raw "H:/WorkSpace/lx-aggregate/sources/lx-music-source/fish/latest.js"
[regex]::Matches($t2, '.{40}globalThis\s*\[.{40}') | Select-Object -First 3 | ForEach-Object { Write-Output ("--- " + $_.Value) }
