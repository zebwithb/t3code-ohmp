param([Parameter(Mandatory)][int]$OwnerPid, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference='Stop'
if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:GITHUB_REPOSITORY -cne 'zebwithb/t3code-ohmp') { throw 'Disposable runner required' }
Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::RootElement
$tree=[System.Windows.Automation.TreeScope]; $ae=[System.Windows.Automation.AutomationElement]
$pidFilter=[System.Windows.Automation.PropertyCondition]::new($ae::ProcessIdProperty,$OwnerPid)
$windows=$root.FindAll($tree::Children,$pidFilter)
foreach($window in $windows) {
    if ($window.Current.ClassName -notin '#32770','TaskDialog') { continue }
    $elements=$window.FindAll($tree::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
    $caption=(($elements | ForEach-Object { $_.Current.Name }) -join ' ')
    if ($caption -notlike "*$Version*" -or $caption -notmatch '(?i)install|restart') { continue }
    $buttons=@($elements | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.Name -cmatch '^(OK|Yes|Install|Confirm|Restart)$' })
    if($buttons.Count -ne 1){ throw 'Ambiguous Windows confirmation in the test desktop' }
    $buttons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); 'accepted'; return
}
