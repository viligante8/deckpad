//go:build !windows && !darwin

package main

// Other systems (Linux): process detection from /proc; no foreground or clipboard yet.

import (
	"os"
	"path/filepath"
	"strconv"
)

func listProcesses() ([]Proc, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var out []Proc
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		if exe, err := os.Readlink(filepath.Join("/proc", e.Name(), "exe")); err == nil {
			out = append(out, Proc{PID: pid, Name: filepath.Base(exe)})
		}
	}
	return out, nil
}

func processPath(pid int) string {
	exe, _ := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "exe"))
	return exe
}

func foregroundPID() int { return 0 }

type clipWatcher struct{}

func (c *clipWatcher) poll() (string, bool) { return "", false }

func pressChord(codes []uint16) error { return errNoPress }

func readClipboard() (string, bool) { return "", false }

func writeClipboard(text string) error { return errNoPress }

func (c *clipWatcher) skip() {}
