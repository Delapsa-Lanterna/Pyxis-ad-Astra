param([Parameter(Mandatory)][int]$ApplicationPid)
$ErrorActionPreference = 'Stop'

# Take handles before terminating the tree. The host can exit before its children's working directories are released.
$root = Get-Process -Id $ApplicationPid
$owned = @{ $ApplicationPid = $root }
try {
    [void]$root.Handle
    $owner = (Get-Process -Id $PID).Parent.Id
    if (-not $owner -or $root.Parent.Id -ne $owner) { throw "Not a child of this test runner: $ApplicationPid" }
    $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name)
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
    # Keep the owned process names for failure reports without exposing command arguments.
    $tree = foreach ($entry in $all) {
        if ($owned.ContainsKey([int]$entry.ProcessId)) { "$($entry.Name)[$($entry.ProcessId)]" }
    }
    Write-Output ("Active test processes: " + ($tree -join ', '))
    if (-not $root.HasExited) { $root.Kill($true) }
    foreach ($app in $owned.Values) {
        if (-not $app.WaitForExit(5000)) { throw "Test process did not exit: $($app.Id)" }
    }
} finally {
    foreach ($app in $owned.Values) { $app.Dispose() }
}
