' bdy-connect 开机自启安装器：按脚本自身位置在「启动」文件夹创建快捷方式。
' 不复制 start-hidden.vbs（复制会破坏它的相对路径推导），不写注册表。
' 双击运行即启用自启；删除「启动」文件夹中的 bdy-connect.lnk 即取消。
Option Explicit
Dim shell, fso, here, root, startup, target, lnk
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
target = fso.BuildPath(here, "start-hidden.vbs")
startup = shell.SpecialFolders("Startup")

If Not fso.FileExists(target) Then
  MsgBox "未找到 start-hidden.vbs：请与 setup-autostart.vbs 保持同目录。", 16, "bdy-connect"
  WScript.Quit 1
End If

Set lnk = shell.CreateShortcut(fso.BuildPath(startup, "bdy-connect.lnk"))
lnk.TargetPath = target
lnk.WorkingDirectory = root
lnk.Description = "bdy-connect 静默启动"
lnk.Save()
MsgBox "已设置开机静默自启。" & vbCrLf & "如需取消，删除「启动」文件夹里的 bdy-connect.lnk 即可。", 64, "bdy-connect"
