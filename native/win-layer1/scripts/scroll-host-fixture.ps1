# WPF scrollable host fixture: exposes a real UIA ScrollPattern, unlike owner-drawn Tk.
$script:hwndFile = if ($env:INFRAME_SCROLL_HWND_FILE) { $env:INFRAME_SCROLL_HWND_FILE } else { Join-Path $env:TEMP 'inframe-scroll-host-hwnd.txt' }
Add-Type -AssemblyName PresentationFramework
[xml]$xaml = @"
<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
        Title='inframe scroll host fixture' Width='420' Height='300'
        WindowStartupLocation='Manual' Left='900' Top='200'
        Topmost='false'>
  <ScrollViewer Name='sv' VerticalScrollBarVisibility='Visible' HorizontalScrollBarVisibility='Disabled'>
    <StackPanel Name='panel'/>
  </ScrollViewer>
</Window>
"@
$reader = New-Object System.Xml.XmlNodeReader $xaml
$win = [Windows.Markup.XamlReader]::Load($reader)
$panel = $win.FindName('panel')
1..400 | ForEach-Object {
  $t = New-Object System.Windows.Controls.TextBlock
  $t.Text = "line $($_) scroll fixture content for inframe validation"
  $t.FontSize = 14
  $panel.Children.Add($t) | Out-Null
}
$win.Add_Loaded({
  $h = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
  [System.IO.File]::WriteAllText($script:hwndFile, $h.ToString())
})
$win.ShowDialog() | Out-Null
