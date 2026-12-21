' bdy-connect 静默启动器：登录时由"启动"文件夹调用，隐藏窗口后台常驻。
' 不写注册表；统一走 cli.mjs open——它幂等检测（已在跑就不重复启动）、
' 写状态文件供 stop/status 管理、日志追加到 server.log，避免与手动启动双进程冲突。
Option Explicit
Dim shell, fso, nodeExe, workDir, script, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
nodeExe = "C:\Program Files\nodejs\node.exe"
workDir = "C:\Users\yushi\CodeBuddy\bdy-connect"
script = workDir & "\bin\cli.mjs"

If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

shell.CurrentDirectory = workDir
cmd = """" & nodeExe & """ """ & script & """ open"
' 0 = 隐藏窗口；False = 不等待，立即返回
shell.Run cmd, 0, False
