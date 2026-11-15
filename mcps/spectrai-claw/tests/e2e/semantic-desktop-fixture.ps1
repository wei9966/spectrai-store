param(
  [Parameter(Mandatory = $true)][string]$Marker
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
'@ -Name Fg -Namespace SemanticFix

function Write-Event([string]$line) {
  [System.IO.File]::AppendAllText($Marker, "$line`r`n", [System.Text.Encoding]::UTF8)
}

# Target background window
$target = New-Object System.Windows.Forms.Form
$target.Text = 'ClawSemanticTarget'
$target.StartPosition = 'Manual'
$target.Location = New-Object System.Drawing.Point(80, 80)
$target.Size = New-Object System.Drawing.Size(480, 380)

$nameBox = New-Object System.Windows.Forms.TextBox
$nameBox.Name = 'NameInput'
$nameBox.AccessibleName = 'NameInput'
$nameBox.Text = 'initial-name'
$nameBox.Location = New-Object System.Drawing.Point(20, 20)
$nameBox.Size = New-Object System.Drawing.Size(300, 28)
$target.Controls.Add($nameBox)

$pwBox = New-Object System.Windows.Forms.TextBox
$pwBox.Name = 'SecretInput'
$pwBox.AccessibleName = 'SecretInput'
$pwBox.UseSystemPasswordChar = $true
$pwBox.Text = 'super-secret-123'
$pwBox.Location = New-Object System.Drawing.Point(20, 60)
$pwBox.Size = New-Object System.Drawing.Size(300, 28)
$target.Controls.Add($pwBox)

$chk = New-Object System.Windows.Forms.CheckBox
$chk.Name = 'RememberCheck'
$chk.AccessibleName = 'RememberCheck'
$chk.Text = 'Remember'
$chk.Location = New-Object System.Drawing.Point(20, 100)
$chk.Size = New-Object System.Drawing.Size(180, 28)
$target.Controls.Add($chk)

$rbAlpha = New-Object System.Windows.Forms.RadioButton
$rbAlpha.Name = 'RadioAlpha'
$rbAlpha.AccessibleName = 'Alpha'
$rbAlpha.Text = 'Alpha'
$rbAlpha.Checked = $true
$rbAlpha.Location = New-Object System.Drawing.Point(20, 140)
$rbAlpha.Size = New-Object System.Drawing.Size(140, 28)
$target.Controls.Add($rbAlpha)

$rbBeta = New-Object System.Windows.Forms.RadioButton
$rbBeta.Name = 'RadioBeta'
$rbBeta.AccessibleName = 'Beta'
$rbBeta.Text = 'Beta'
$rbBeta.Location = New-Object System.Drawing.Point(20, 175)
$rbBeta.Size = New-Object System.Drawing.Size(140, 28)
$target.Controls.Add($rbBeta)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'ApplyButton'
$btn.AccessibleName = 'Apply Semantic'
$btn.Text = 'Apply Semantic'
$btn.Location = New-Object System.Drawing.Point(20, 250)
$btn.Size = New-Object System.Drawing.Size(150, 34)
$btn.Add_Click({
  $sel = if ($rbBeta.Checked) { 'Beta' } elseif ($rbAlpha.Checked) { 'Alpha' } else { '' }
  Write-Event ("CLICKED|name=$($nameBox.Text)|pwLen=$($pwBox.Text.Length)|chk=$($chk.Checked)|sel=$sel")
})
$target.Controls.Add($btn)

# Front covering window (occludes target)
$front = New-Object System.Windows.Forms.Form
$front.Text = 'ClawSemanticFrontCover'
$front.StartPosition = 'Manual'
$front.Location = New-Object System.Drawing.Point(60, 60)
$front.Size = New-Object System.Drawing.Size(540, 440)
$front.TopMost = $true

$target.Add_Shown({
  $front.Show($target) | Out-Null
  for ($i = 0; $i -lt 5; $i++) {
    $front.Activate()
    $fg = [SemanticFix.Fg]::GetForegroundWindow()
    $tid = 0
    [void][SemanticFix.Fg]::GetWindowThreadProcessId($fg, [ref]$tid)
    $my = [SemanticFix.Fg]::GetCurrentThreadId()
    if ([SemanticFix.Fg]::AttachThreadInput($my, $tid, $true)) {
      [void][SemanticFix.Fg]::SetForegroundWindow($front.Handle)
      [void][SemanticFix.Fg]::BringWindowToTop($front.Handle)
      [void][SemanticFix.Fg]::AttachThreadInput($my, $tid, $false)
    }
    if ([SemanticFix.Fg]::GetForegroundWindow() -eq $front.Handle) { break }
    Start-Sleep -Milliseconds 150
  }
  [Console]::Out.WriteLine("READY|$($target.Handle.ToInt64())|$($front.Handle.ToInt64())|$PID")
  [Console]::Out.Flush()
})

[void][System.Windows.Forms.Application]::Run($target)
