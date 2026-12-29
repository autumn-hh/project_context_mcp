// Windows Script Host. Wait for the guard so Task Scheduler can track its exit code.
var args = WScript.Arguments;
if (args.length !== 2) WScript.Quit(1);
var shell = new ActiveXObject('WScript.Shell');
WScript.Quit(shell.Run('"' + args.Item(0) + '" "' + args.Item(1) + '"', 0, true));
