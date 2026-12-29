# Load the two inbox modules by path before any cmdlet can scan machine-wide module catalogs.
param([scriptblock]$OnImport)

foreach ($moduleName in 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Utility') {
    $manifest = [IO.Path]::Combine($PSHOME, 'Modules', $moduleName, $moduleName + '.psd1')
    Import-Module -Name $manifest -ErrorAction Stop
    if ($OnImport) { & $OnImport $moduleName }
}
