package main

// The agent <-> hub protocol: newline-delimited JSON over TCP (port 8767).
//
//	agent -> hub  {"t":"hello","host":"GAMING-PC","os":"windows","version":"0.2.0","proof":"..."}
//	hub -> agent  {"t":"welcome","proof":"..."}                    (TLS and the pairing code: pair.go)
//	hub -> agent  {"t":"watch","watch":[{"pack":"poe","detect":[...],"tail":[...],"clipboard":{...}}]}
//	agent -> hub  {"t":"games","running":[{"pack":"poe","variant":"poe2","pid":42,"exe":"C:/...","foreground":true}]}
//	agent -> hub  {"t":"log","pack":"poe","file":"Client.txt","lines":["..."],"backlog":true}
//	agent -> hub  {"t":"clipboard","pack":"poe","text":"Item Class: ..."}
//	hub -> agent  {"t":"files","pack":"poe","id":7,"root":"pob","op":"list"}   (or "op":"read","file":"a/b.xml")
//	agent -> hub  {"t":"files","pack":"poe","id":7,"files":[...]}             (or "text", or "error")
//
// A log message with "backlog" carries the recent history of the file (the agent sends it
// whenever it starts tailing): packs rebuild their state from it instead of appending.

const (
	Version     = "0.2.0"
	AgentPort   = 8767 // hub: agents connect here
	HTTPPort    = 8766 // hub: the Deck loads packs from here, over the cable
	DiscoverUDP = 8768 // hub: broadcasts where it is, so agents need no configuration
)

type WatchSpec struct {
	Pack      string              `json:"pack"`
	Detect    []DetectRule        `json:"detect"`
	Tail      []string            `json:"tail,omitempty"`
	Clipboard *ClipSpec           `json:"clipboard,omitempty"`
	Press     []string            `json:"press,omitempty"`
	Paste     bool                `json:"paste,omitempty"`
	Files     map[string]FileRoot `json:"files,omitempty"`
}

type Running struct {
	Pack       string `json:"pack"`
	Variant    string `json:"variant,omitempty"`
	PID        int    `json:"pid"`
	Exe        string `json:"exe"`
	Foreground bool   `json:"foreground"`
	Host       string `json:"host,omitempty"` // filled in by the hub
}

type Msg struct {
	T       string      `json:"t"`
	Host    string      `json:"host,omitempty"`
	OS      string      `json:"os,omitempty"`
	Version string      `json:"version,omitempty"`
	Watch   []WatchSpec `json:"watch,omitempty"`
	Running []Running   `json:"running"`
	Pack    string      `json:"pack,omitempty"`
	File    string      `json:"file,omitempty"`
	Lines   []string    `json:"lines,omitempty"`
	Backlog bool        `json:"backlog,omitempty"`
	Text    string      `json:"text,omitempty"`
	Keys    string      `json:"keys,omitempty"`   // press: the chord
	Chords  []string    `json:"chords,omitempty"` // paste: the chords to press once the text is on the clipboard
	ID      int64       `json:"id,omitempty"`     // press: echoed in the answer
	Error   string      `json:"error,omitempty"`  // press answer: why it wasn't pressed
	Root    string      `json:"root,omitempty"`   // files: which of the pack's folders
	Op      string      `json:"op,omitempty"`     // files: list or read
	Files   []FileInfo  `json:"files,omitempty"`  // files: the listing
	Proof   string      `json:"proof,omitempty"`  // hello, welcome: knows the pairing code (pair.go)
}
