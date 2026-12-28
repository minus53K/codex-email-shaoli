Option Explicit
Dim shell, fso, root, address, req, i, silent, ready, node
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root
address = "http://127.0.0.1:17361"
silent = WScript.Arguments.Count > 0
node = "node.exe"
ready = False
For i = 0 To 40
  On Error Resume Next
  Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
  req.SetProxy 1
  req.SetTimeouts 500, 500, 1000, 1000
  req.Open "GET", address & "/health", False
  req.Send
  If Err.Number = 0 Then
    If req.Status = 200 And InStr(req.ResponseText, "codex-email-shaoli") > 0 Then ready = True
  End If
  Err.Clear
  On Error GoTo 0
  If ready Then Exit For
  If i = 0 Then shell.Run """" & node & """ lib\index.js", 0, False
  WScript.Sleep 250
Next
If Not silent Then
  If ready Then
    shell.Run address & "/"
  Else
    MsgBox "Cannot open Shaoli. Run npm start in " & root, 48, "Shaoli"
  End If
End If
