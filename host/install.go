package main

import (
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf16"
)

// install makes the hub or the agent start at login, with these flags, from where this binary is now
// (so keep it there). Running it again replaces the old setup; uninstall removes it.
func install(role string, args []string) error {
	switch role { // the flags are checked now, not at the next login (a bad one exits with the usage)
	case "hub":
		parseHub(args)
	case "agent":
		parseAgent(args)
	default:
		return fmt.Errorf("install what? hub or agent, got %q", role)
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil {
		return err
	}
	logPath := defaultLogPath(role)
	if err := installService(role, exe, serviceArgs(role, args, logPath), logPath); err != nil {
		return err
	}
	fmt.Printf("deckhost %s starts at login now, and runs: %s\nlog: %s\n", role, exe, logPath)
	return nil
}

func uninstall(role string) error {
	if role != "hub" && role != "agent" {
		return fmt.Errorf("uninstall what? hub or agent, got %q", role)
	}
	if err := uninstallService(role); err != nil {
		return err
	}
	fmt.Printf("deckhost %s no longer starts at login\n", role)
	return nil
}

// serviceArgs: the command line the service runs, with a log file unless the flags name one.
func serviceArgs(role string, args []string, logPath string) []string {
	out := append([]string{role}, args...)
	for _, a := range args {
		if a == "--log" || a == "-log" || strings.HasPrefix(a, "--log=") || strings.HasPrefix(a, "-log=") {
			return out
		}
	}
	return append(out, "--log", logPath)
}

func defaultLogPath(role string) string {
	if runtime.GOOS == "windows" {
		if dir := os.Getenv("LOCALAPPDATA"); dir != "" {
			return filepath.Join(dir, "DeckPad", role+".log")
		}
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".deckpad", role+".log")
}

func xmlText(s string) string {
	var b strings.Builder
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

// launchdPlist: a LaunchAgent that starts at login and again whenever it exits.
func launchdPlist(label, exe string, args []string, logPath string) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>` + xmlText(label) + `</string>
	<key>ProgramArguments</key>
	<array>
		<string>` + xmlText(exe) + `</string>
`)
	for _, a := range args {
		b.WriteString("\t\t<string>" + xmlText(a) + "</string>\n")
	}
	b.WriteString(`	</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>5</integer>
	<key>ProcessType</key><string>Interactive</string>
	<key>StandardErrorPath</key><string>` + xmlText(logPath) + `</string>
</dict>
</plist>
`)
	return b.String()
}

// taskXML: a Task Scheduler task that runs at the user's logon, in their desktop session (the agent needs
// it for the window in front and the clipboard), restarts if it fails and never times out. conhost
// --headless gives the console program a console nobody sees.
func taskXML(user, desc, conhost, exe string, args []string, workDir string) string {
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>` + xmlText(desc) + `</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>` + xmlText(user) + `</UserId></LogonTrigger></Triggers>
  <Principals>
    <Principal id="Author"><UserId>` + xmlText(user) + `</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>` + xmlText(conhost) + `</Command>
      <Arguments>` + xmlText("--headless "+winArgs(append([]string{exe}, args...))) + `</Arguments>
      <WorkingDirectory>` + xmlText(workDir) + `</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`
}

// winArgs joins arguments into a Windows command line (the CommandLineToArgvW rules).
func winArgs(args []string) string {
	out := make([]string, len(args))
	for i, a := range args {
		if a != "" && !strings.ContainsAny(a, " \t\"") {
			out[i] = a
			continue
		}
		var b strings.Builder
		b.WriteByte('"')
		slashes := 0
		for _, r := range a {
			switch r {
			case '\\':
				slashes++
				continue
			case '"':
				b.WriteString(strings.Repeat(`\`, slashes*2+1))
			default:
				b.WriteString(strings.Repeat(`\`, slashes))
			}
			slashes = 0
			b.WriteRune(r)
		}
		b.WriteString(strings.Repeat(`\`, slashes*2))
		b.WriteByte('"')
		out[i] = b.String()
	}
	return strings.Join(out, " ")
}

// utf16File: what schtasks /xml reads reliably, UTF-16LE with a byte order mark.
func utf16File(s string) []byte {
	units := utf16.Encode([]rune(s))
	out := []byte{0xFF, 0xFE}
	for _, u := range units {
		out = append(out, byte(u), byte(u>>8))
	}
	return out
}
