' bdy-connect 静默启动器：登录时由"启动"文件夹调用，隐藏窗口后台常驻。
' 不写注册表；统一走 cli.mjs open——它幂等检测（已在跑就不重复启动）、
' 写状态文件供 stop/status 管理、日志追加到 server.log，避免与手动启动双进程冲突。
' 路径全部相对脚本自身推导，不写死作者机器路径；node.exe 从项目内置/环境变量/PATH 查找。
Option Explicit
Dim shell, fso, here, workDir, script, nodeExe, candidates, c, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)
workDir = fso.GetParentFolderName(here)
script = fso.BuildPath(here, "cli.mjs")

candidates = Array( _
  fso.BuildPath(workDir, "node.exe"), _
  shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
  shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe"), _
  shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"), _
  "node.exe" _
)
nodeExe = ""
For Each c In candidates
  If Len(c) > 0 Then
    If c = "node.exe" Or fso.FileExists(c) Then
      nodeExe = c
      Exit For
    End If
  End If
Next

shell.CurrentDirectory = workDir
cmd = """" & nodeExe & """ """ & script & """ open"
' 0 = 隐藏窗口；False = 不等待，立即返回
shell.Run cmd, 0, False
