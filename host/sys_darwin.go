//go:build darwin

package main

// macOS: processes from ps, the front app from lsappinfo, the clipboard from pbpaste. All
// command-line tools that ship with macOS, so no permissions are needed.

import (
	"bufio"
	"bytes"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

var (
	pathMu   sync.Mutex
	pathByID = map[int]string{}
)

func listProcesses() ([]Proc, error) {
	out, err := exec.Command("ps", "-axo", "pid=,comm=").Output()
	if err != nil {
		return nil, err
	}
	var procs []Proc
	paths := map[int]string{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		sp := strings.IndexByte(line, ' ')
		if sp < 0 {
			continue
		}
		pid, err := strconv.Atoi(line[:sp])
		if err != nil {
			continue
		}
		path := strings.TrimSpace(line[sp+1:])
		paths[pid] = path
		procs = append(procs, Proc{PID: pid, Name: filepath.Base(path)})
	}
	pathMu.Lock()
	pathByID = paths
	pathMu.Unlock()
	return procs, nil
}

func processPath(pid int) string {
	pathMu.Lock()
	defer pathMu.Unlock()
	return pathByID[pid]
}

var lsPID = regexp.MustCompile(`"pid"\s*=\s*(\d+)`)

func foregroundPID() int {
	front, err := exec.Command("lsappinfo", "front").Output()
	if err != nil {
		return 0
	}
	out, err := exec.Command("lsappinfo", "info", "-only", "pid", strings.TrimSpace(string(front))).Output()
	if err != nil {
		return 0
	}
	if m := lsPID.FindSubmatch(out); m != nil {
		pid, _ := strconv.Atoi(string(m[1]))
		return pid
	}
	return 0
}

type clipWatcher struct {
	last  string
	ready bool
}

// poll returns the clipboard's text when it changed since the last call. The first call only
// records what's there, so text copied before the game started isn't sent.
func (c *clipWatcher) poll() (string, bool) {
	out, err := exec.Command("pbpaste").Output()
	if err != nil {
		return "", false
	}
	text := string(out)
	if !c.ready || text == c.last {
		c.ready, c.last = true, text
		return "", false
	}
	c.last = text
	return text, true
}

// pressChord: macOS lets programs press keys only with the Accessibility permission, so the Deck's own
// USB keyboard types the chord (the agent in the hub, on the Mac the Deck is plugged into). Path of
// Exile on the Mac copies an item with Ctrl+C but takes text-box chords with Cmd (Ctrl+F, Ctrl+V
// elsewhere), as Awakened PoE Trade presses them there.
func pressChord(codes []uint16) error {
	return pressOnDeck(codes, func(mods []string, key string) []string {
		if key == "c" {
			return mods
		}
		out := make([]string, len(mods))
		for i, m := range mods {
			if m == "ctrl" {
				m = "cmd"
			}
			out[i] = m
		}
		return out
	})
}

// readClipboard: the text on the clipboard now (pbpaste).
func readClipboard() (string, bool) {
	out, err := exec.Command("pbpaste").Output()
	return string(out), err == nil
}

// writeClipboard: text onto the clipboard (pbcopy).
func writeClipboard(text string) error {
	cmd := exec.Command("pbcopy")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

func (c *clipWatcher) skip() {}
