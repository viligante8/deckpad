package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// macOS: a LaunchAgent in ~/Library/LaunchAgents, loaded into the user's GUI session right away.

func launchAgent(role string) (label, plist string) {
	label = "com.deckpad." + role
	home, _ := os.UserHomeDir()
	return label, filepath.Join(home, "Library", "LaunchAgents", label+".plist")
}

func installService(role, exe string, args []string, logPath string) error {
	label, plist := launchAgent(role)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(plist), 0o755); err != nil {
		return err
	}
	domain := fmt.Sprintf("gui/%d", os.Getuid())
	exec.Command("launchctl", "bootout", domain+"/"+label).Run() // the old one, if any
	if err := os.WriteFile(plist, []byte(launchdPlist(label, exe, args, logPath)), 0o644); err != nil {
		return err
	}
	if out, err := exec.Command("launchctl", "bootstrap", domain, plist).CombinedOutput(); err != nil {
		return fmt.Errorf("launchctl bootstrap: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func uninstallService(role string) error {
	label, plist := launchAgent(role)
	exec.Command("launchctl", "bootout", fmt.Sprintf("gui/%d/%s", os.Getuid(), label)).Run()
	if err := os.Remove(plist); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
