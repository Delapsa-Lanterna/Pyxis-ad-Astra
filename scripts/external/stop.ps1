param([Parameter(Mandatory)][int]$ApplicationPid)
$ErrorActionPreference = 'Stop'

# Take handles before terminating the tree. The host can exit before its children's working directories are released.
$root = Get-Process -Id $ApplicationPid
$owned = @{ $ApplicationPid = $root }
try {
    [void]$root.Handle
    $owner = (Get-Process -Id $PID).Parent.Id
    if (-not $owner -or $root.Parent.Id -ne $owner) { throw "Not a child of this test runner: $ApplicationPid" }
    $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)
    do {
        $count = $owned.Count
        foreach ($entry in $all) {
            $id = [int]$entry.ProcessId
            $parent = $owned[[int]$entry.ParentProcessId]
            if (-not $parent -or $owned.ContainsKey($id) -or $entry.CreationDate -lt $parent.StartTime) { continue }
            $child = Get-Process -Id $id -ErrorAction SilentlyContinue
            if ($child -and -not $child.HasExited) {
                [void]$child.Handle
                $owned.Add($id, $child)
            }
        }
    } while ($owned.Count -ne $count)
    if (-not $root.HasExited) { $root.Kill($true) }
    foreach ($app in $owned.Values) {
        if (-not $app.WaitForExit(5000)) { throw "External test process did not exit: $($app.Id)" }
    }
} finally {
    foreach ($app in $owned.Values) { $app.Dispose() }
}
