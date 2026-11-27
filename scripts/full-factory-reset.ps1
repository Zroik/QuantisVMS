$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object Windows.Forms.Form
$form.Text = 'Quantis full factory reset'
$form.ClientSize = [Drawing.Size]::new(620, 320)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.AutoScaleMode = 'Dpi'

$description = New-Object Windows.Forms.Label
$description.SetBounds(20, 18, 580, 78)
$description.Text = 'Clears Quantis accounts, cameras, settings, audit history, database IDs, queues and local app data. Stop Quantis with stop-vms.bat first. Choose what to do with recorded and compressed video.'
$form.Controls.Add($description)

$keep = New-Object Windows.Forms.RadioButton
$keep.SetBounds(20, 100, 580, 35)
$keep.Text = 'Keep video in a separate archive'
$form.Controls.Add($keep)
$delete = New-Object Windows.Forms.RadioButton
$delete.SetBounds(20, 139, 580, 35)
$delete.Text = 'Permanently delete video'
$form.Controls.Add($delete)

$prompt = New-Object Windows.Forms.Label
$prompt.SetBounds(20, 188, 580, 24)
$prompt.Text = 'Select a footage option to see the confirmation phrase.'
$form.Controls.Add($prompt)
$entry = New-Object Windows.Forms.TextBox
$entry.SetBounds(20, 217, 580, 28)
$entry.Enabled = $false
$form.Controls.Add($entry)

$cancel = New-Object Windows.Forms.Button
$cancel.SetBounds(320, 270, 110, 32)
$cancel.Text = 'Cancel'
$cancel.DialogResult = [Windows.Forms.DialogResult]::Cancel
$form.Controls.Add($cancel)
$form.CancelButton = $cancel
$confirm = New-Object Windows.Forms.Button
$confirm.SetBounds(444, 270, 156, 32)
$confirm.Text = 'Full factory reset'
$confirm.Enabled = $false
$confirm.DialogResult = [Windows.Forms.DialogResult]::OK
$form.Controls.Add($confirm)
$form.ActiveControl = $cancel

$updateChoice = {
    $entry.Clear()
    $entry.Enabled = $keep.Checked -or $delete.Checked
    if ($keep.Checked) { $prompt.Text = 'Type RESET QUANTIS' }
    if ($delete.Checked) { $prompt.Text = 'Type RESET QUANTIS AND DELETE VIDEO' }
}
$keep.Add_CheckedChanged($updateChoice)
$delete.Add_CheckedChanged($updateChoice)
$entry.Add_TextChanged({
    $confirm.Enabled = ($keep.Checked -and $entry.Text -ceq 'RESET QUANTIS') -or
        ($delete.Checked -and $entry.Text -ceq 'RESET QUANTIS AND DELETE VIDEO')
})
try {
    if ($form.ShowDialog() -ne [Windows.Forms.DialogResult]::OK) { exit 0 }
    $mode = if ($keep.Checked) { '--keep-video' } else { '--delete-video' }
    & node scripts/full-factory-reset.mjs $mode --confirm $entry.Text
    exit $LASTEXITCODE
} finally {
    $form.Dispose()
}

