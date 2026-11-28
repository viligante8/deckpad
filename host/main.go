// deckhost: DeckPad's program for the computers around the Deck.
//
//	deckhost hub       on the Mac the Deck is plugged into: serves game packs to the Deck
//	deckhost agent     on the gaming PC: tells the hub which game runs, tails its log, sends copied items
//	deckhost install   runs either one at login (a LaunchAgent on macOS, a scheduled task on Windows)
//	deckhost pair      shows the hub's pairing code, or saves it on the agent's computer (pair.go)
//
// With no command it's an agent on Windows and a hub elsewhere, so on the PC you just run the .exe.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

func main() {
	log.SetFlags(log.Ltime)
	args := os.Args[1:]
	cmd := defaultRole()
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch cmd {
	case "hub":
		cfg := parseHub(args)
		startLog(cfg.log)
		h := newHub(cfg.opt)
		for _, target := range cfg.reverse {
			go keepReverseTunnel(ctx, target)
		}
		if err := h.Run(ctx); err != nil {
			log.Fatal(err)
		}
	case "agent":
		addr, logFile := parseAgent(args)
		startLog(logFile)
		log.Printf("DeckPad agent %s", Version)
		runAgent(ctx, addr)
	case "install", "uninstall":
		role := defaultRole()
		if len(args) > 0 && (args[0] == "hub" || args[0] == "agent") {
			role, args = args[0], args[1:]
		}
		var err error
		if cmd == "install" {
			err = install(role, args)
		} else {
			err = uninstall(role)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "deckhost:", err)
			os.Exit(1)
		}
	case "pair":
		if err := pair(args); err != nil {
			fmt.Fprintln(os.Stderr, "deckhost:", err)
			os.Exit(1)
		}
	case "version", "--version", "-version":
		fmt.Println("deckhost", Version)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
}

const usage = `usage: deckhost <command> [flags]

  hub        serve game packs to the Deck (the Mac it's plugged into)
  agent      tell the hub which game runs, tail its log, send copied items (the gaming PC)
  install    run the hub or the agent at login: deckhost install [hub|agent] [its flags]
  uninstall  stop that: deckhost uninstall [hub|agent]
  pair       on the hub's computer: show the pairing code agents need (--new: a new one)
             on the agent's computer: deckhost pair <code>
  version

With no command it's an agent on Windows and a hub elsewhere. "deckhost hub -h" lists the hub's flags.
`

// defaultRole: an agent on Windows (where games run), a hub elsewhere.
func defaultRole() string {
	if runtime.GOOS == "windows" {
		return "agent"
	}
	return "hub"
}

type hubConfig struct {
	opt     HubOptions
	log     string
	reverse []string
}

func parseHub(args []string) hubConfig {
	fs := flag.NewFlagSet("hub", flag.ExitOnError)
	var packDirs, sims, reverse multiFlag
	fs.Var(&packDirs, "packs", "a folder of packs (repeatable; default: the bundled packs, then ~/.deckpad/packs)")
	deck := fs.String("deck", "http://192.168.77.1:8765", "the Deck's daemon")
	self := fs.String("self", fmt.Sprintf("http://192.168.77.2:%d", HTTPPort), "this hub, as the Deck reaches it")
	pack := fs.String("pack", "", "always show this pack on the Deck (development)")
	fs.Var(&sims, "sim", "pretend a game runs: pack=logfile, tails the file as its log (development)")
	noLocal := fs.Bool("no-local-agent", false, "don't watch for games on this computer")
	fs.Var(&reverse, "reverse", "an SSH destination ([user@]host) whose agent can't connect here: keep a tunnel "+
		"from its 127.0.0.1:8767 to this hub (repeatable; the agent there uses --hub 127.0.0.1)")
	logFile := fs.String("log", "", "append the log to this file")
	pob := fs.String("pob", "", "Path of Building (PoE 1) checkout for the pob service (default: ~/.deckpad/PathOfBuilding, ~/dev/PathOfBuilding)")
	pob2 := fs.String("pob2", "", "Path of Building (PoE 2) checkout (default: ~/.deckpad/PathOfBuilding-PoE2, ~/dev/PathOfBuilding-PoE2)")
	fs.Parse(args)
	if fs.NArg() > 0 {
		log.Fatalf("hub: unexpected argument %q", fs.Arg(0))
	}

	home, _ := os.UserHomeDir()
	if len(packDirs) == 0 {
		packDirs = append(packDirs, bundledPacks()...)
		packDirs = append(packDirs, filepath.Join(home, ".deckpad", "packs"))
	}
	simLogs := map[string]string{}
	for _, s := range sims {
		id, file, ok := strings.Cut(s, "=")
		if !ok {
			log.Fatalf("--sim wants pack=logfile, got %q", s)
		}
		simLogs[id] = file
	}
	return hubConfig{
		opt: HubOptions{PackDirs: packDirs, DataDir: filepath.Join(home, ".deckpad", "data"), DeckURL: *deck,
			SelfURL: strings.TrimRight(*self, "/"), ForcePack: *pack, SimLogs: simLogs, LocalAgent: !*noLocal,
			PoBDir: *pob, PoB2Dir: *pob2},
		log:     *logFile,
		reverse: reverse,
	}
}

func parseAgent(args []string) (addr, logFile string) {
	fs := flag.NewFlagSet("agent", flag.ExitOnError)
	hub := fs.String("hub", "", "the hub's address, host[:port] (default: found by its broadcast)")
	lf := fs.String("log", "", "append the log to this file (for an agent started without a console)")
	fs.Parse(args)
	if fs.NArg() > 0 {
		log.Fatalf("agent: unexpected argument %q", fs.Arg(0))
	}
	addr = *hub
	if addr != "" && !strings.Contains(addr, ":") {
		addr = fmt.Sprintf("%s:%d", addr, AgentPort)
	}
	return addr, *lf
}

// pair: with a code, save it (the agent's computer); without one, show this computer's, making one first
// on a hub's computer.
func pair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ExitOnError)
	fresh := fs.Bool("new", false, "make a new code (every agent then needs pairing again)")
	fs.Parse(args)
	if fs.NArg() > 0 {
		if err := savePairing(strings.Join(fs.Args(), "")); err != nil {
			return err
		}
		fmt.Printf("paired: saved in %s; a running agent uses it within seconds\n", pairingPath())
		return nil
	}
	if *fresh {
		if err := savePairing(newCode()); err != nil {
			return err
		}
	}
	code, err := readPairing()
	if err != nil && err.Error() == errNotPairedYet && defaultRole() == "hub" {
		code, _, err = hubPairing()
	}
	if err != nil {
		if err.Error() == errNotPairedYet {
			return errors.New("not paired: run `deckhost pair` on the hub's computer, then `deckhost pair <code>` here")
		}
		return err
	}
	fmt.Printf("pairing code: %s\non the agent's computer: deckhost pair %s\n", formatCode(code), formatCode(code))
	if *fresh {
		fmt.Println("(agents paired with the old code are refused from now on)")
	}
	return nil
}

func startLog(path string) {
	if path == "" {
		return
	}
	if err := logTo(path); err != nil {
		log.Fatal(err)
	}
}

// logTo appends the log to path, starting it over once it passes 1 MB.
func logTo(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if st, err := os.Stat(path); err == nil && st.Size() > 1<<20 {
		os.Rename(path, path+".old")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	log.SetFlags(log.Ldate | log.Ltime)
	log.SetOutput(f)
	return nil
}

// bundledPacks: packs/ next to the binary, or in the checkout it was built in (../packs).
func bundledPacks() []string {
	exe, err := os.Executable()
	if err != nil {
		return nil
	}
	dir := filepath.Dir(exe)
	for _, c := range []string{filepath.Join(dir, "packs"), filepath.Join(dir, "..", "packs"), filepath.Join(dir, "..", "..", "packs")} {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return []string{c}
		}
	}
	return nil
}
