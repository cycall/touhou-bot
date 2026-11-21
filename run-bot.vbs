' Touhou bot launcher
' Starts QQ / SnowLuma / the bot, each only if it is not already running.
' Everything runs without a visible window.
'
' 如果你的安装路径不一样，改下面两个常量就行。
Option Explicit

Dim SNOWLUMA_HOME, QQ_EXE
SNOWLUMA_HOME = "C:\SnowLuma"
QQ_EXE = "C:\Program Files\Tencent\QQNT\QQ.exe"

Dim sh, fso, botDir
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' 机器人目录 = 这个脚本所在目录，换机器不用改
botDir = fso.GetParentFolderName(WScript.ScriptFullName)

' 1) QQ client -- SnowLuma only works when QQ is running
If sh.Run("cmd /c tasklist /fi ""imagename eq QQ.exe"" | find /i ""QQ.exe"" >nul", 0, True) <> 0 Then
  If fso.FileExists(QQ_EXE) Then
    sh.Run """" & QQ_EXE & """", 0, False
    WScript.Sleep 15000
  End If
End If

' 2) SnowLuma OneBot gateway on port 3001
If sh.Run("cmd /c netstat -ano | findstr ""LISTENING"" | findstr "":3001"" >nul", 0, True) <> 0 Then
  If fso.FileExists(SNOWLUMA_HOME & "\node.exe") Then
    sh.CurrentDirectory = SNOWLUMA_HOME
    sh.Run """" & SNOWLUMA_HOME & "\node.exe"" ""index.mjs""", 0, False
    WScript.Sleep 12000
  End If
End If

' 3) The bot itself on port 3200
If sh.Run("cmd /c netstat -ano | findstr ""LISTENING"" | findstr "":3200"" >nul", 0, True) <> 0 Then
  sh.Run "cmd /c """ & botDir & "\run-bot.cmd""", 0, False
End If
