package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
)

// keepReverseTunnel keeps `ssh -R` running to target, so that an agent there reaches this hub at its own
// 127.0.0.1:8767. It's for a gaming PC that can't open a connection to the hub (a VPN that NATs, a firewall),
// but that this computer can SSH into. It uses the system's ssh and its config (keys, user, host aliases),
// never asks for a password, and starts over with a growing pause whenever ssh exits.
func keepReverseTunnel(ctx context.Context, target string) {
	const minPause, maxPause = 2 * time.Second, time.Minute
	pause := minPause
	lastErr := ""
	for ctx.Err() == nil {
		cmd := exec.CommandContext(ctx, "ssh", reverseArgs(target)...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		started := time.Now()
		if lastErr == "" {
			log.Printf("hub: tunnel to %s: starting", target)
		}
		err := cmd.Run()
		if ctx.Err() != nil {
			return
		}
		msg := lastLine(stderr.String())
		if msg == "" && err != nil {
			msg = err.Error()
		}
		if msg == "" {
			msg = "ssh exited"
		}
		if msg != lastErr { // the same failure every pause: say it once
			log.Printf("hub: tunnel to %s: %s (retrying)", target, msg)
			lastErr = msg
		}
		if time.Since(started) > 2*time.Minute { // it was up: a dropped link, reconnect soon
			pause = minPause
		} else {
			pause = min(pause*2, maxPause)
		}
		sleep(ctx, pause)
	}
}

func reverseArgs(target string) []string {
	return []string{
		"-N", "-T",
		"-o", "BatchMode=yes", // a key or nothing: there's nobody to type a password
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ConnectTimeout=10",
		"-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
		"-R", fmt.Sprintf("127.0.0.1:%d:127.0.0.1:%d", AgentPort, AgentPort),
		"--", target,
	}
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}
