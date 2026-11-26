package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
)

// Windows: a Task Scheduler task that runs at logon in the user's desktop session. No admin rights needed.

func taskName(role string) string { return "DeckPad " + role }

func installService(role, exe string, args []string, logPath string) error {
	u, err := user.Current()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return err
	}
	conhost := filepath.Join(os.Getenv("WINDIR"), "System32", "conhost.exe")
	desc := "DeckPad: tells the hub which game runs, tails its log, sends copied items."
	if role == "hub" {
		desc = "DeckPad: serves game packs to the Steam Deck."
	}
	f, err := os.CreateTemp("", "deckpad-task-*.xml")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(utf16File(taskXML(u.Username, desc, conhost, exe, args, filepath.Dir(exe))))
	f.Close()
	if err != nil {
		return err
	}
	name := taskName(role)
	stopTask(name)
	if err := schtasks("/create", "/tn", name, "/xml", f.Name(), "/f"); err != nil {
		return err
	}
	return schtasks("/run", "/tn", name)
}

func uninstallService(role string) error {
	name := taskName(role)
	stopTask(name)
	if exec.Command("schtasks", "/query", "/tn", name).Run() != nil {
		return nil // not installed
	}
	return schtasks("/delete", "/tn", name, "/f")
}

// stopTask ends the task and the deckhost it started: /end stops only conhost, whose child lives on
// (and keeps the .exe locked, so a new one can't be copied over it). Other deckhost processes go too,
// but not this one.
func stopTask(name string) {
	exec.Command("schtasks", "/end", "/tn", name).Run()
	image := "deckhost.exe"
	if exe, err := os.Executable(); err == nil {
		image = filepath.Base(exe)
	}
	exec.Command("taskkill", "/f", "/fi", "IMAGENAME eq "+image, "/fi", fmt.Sprintf("PID ne %d", os.Getpid())).Run()
}

func schtasks(args ...string) error {
	out, err := exec.Command("schtasks", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("schtasks %s: %v: %s", args[0], err, strings.TrimSpace(string(out)))
	}
	return nil
}
