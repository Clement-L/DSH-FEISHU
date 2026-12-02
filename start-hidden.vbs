' Start feishu-dsh-bot without a console window.
' Used by the "feishu-dsh-bot" scheduled task at logon.
' Optional first argument = bot（profile）名字，对应 bots\<名字>\.env
Option Explicit

Dim sh, fso, here, nodeExe, cmdline, bot
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = here

nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

cmdline = """" & nodeExe & """ """ & here & "\bot.mjs"""

' 传了名字就只起那一个 profile；不传就是 default
If WScript.Arguments.Count > 0 Then
  bot = Trim(WScript.Arguments(0))
  If Len(bot) > 0 Then cmdline = cmdline & " --bot " & bot
End If

' 0 = hidden window, False = do not wait
sh.Run cmdline, 0, False
