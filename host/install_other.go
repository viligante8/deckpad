//go:build !darwin && !windows

package main

import "errors"

var errNoInstall = errors.New("install isn't supported on this system yet: start deckhost from your session's autostart")

func installService(role, exe string, args []string, logPath string) error { return errNoInstall }

func uninstallService(role string) error { return errNoInstall }
