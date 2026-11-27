Option Explicit
Dim shell, command, argument
Set shell = CreateObject("WScript.Shell")
command = ""
For Each argument In WScript.Arguments
  command = command & """" & argument & """ "
Next
WScript.Quit shell.Run(command, 0, True)
