$ErrorActionPreference = 'Stop'
$supervisors = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -match 'guide-demo\.cjs"?\s+resume(?:\s|$)'
})
if ($supervisors.Count -ne 1) {
    throw 'Expected exactly one resumed Clausify guide demo supervisor.'
}
$supervisor = $supervisors[0]
$children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($supervisor.ProcessId)")
$api = @($children | Where-Object {
    $_.Name -eq 'node.exe' -and $_.CommandLine -match 'guide-demo\.cjs"?\s+api(?:\s|$)'
})
$ai = @($children | Where-Object {
    $_.Name -eq 'python.exe' -and $_.CommandLine -match 'uvicorn\.run.+port=8100'
})
if ($api.Count -ne 1 -or $ai.Count -ne 1) {
    throw 'Expected the guide demo API and AI child processes.'
}
$aiChildren = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($ai[0].ProcessId)" | Where-Object {
    $_.Name -eq 'python.exe' -and $_.CommandLine -match 'uvicorn\.run.+port=8100'
})
Stop-Process -Id $supervisor.ProcessId
foreach ($demoProcess in @($api) + @($aiChildren) + @($ai)) {
    Stop-Process -Id $demoProcess.ProcessId -ErrorAction SilentlyContinue
}
Write-Output 'Stopped the guide demo processes. Docker was left running.'
