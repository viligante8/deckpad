package main

// The Sites page: what the Deck's browser view shows under its "Sites" button, so a site is a tap
// away instead of an address typed with a thumb. The pack on the Deck comes first, with its
// bookmarks (pack.json "bookmarks"), then the other packs'.

import (
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"
)

type Bookmark struct {
	Name string `json:"name"`
	URL  string `json:"url"`
	Note string `json:"note,omitempty"` // a few words under the name
}

func (b Bookmark) validate() error {
	if b.Name == "" {
		return fmt.Errorf("a bookmark needs a name")
	}
	u, err := url.Parse(b.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return fmt.Errorf("%s: url must be an http(s) address, got %q", b.Name, b.URL)
	}
	return nil
}

func (h *Hub) sites(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	ids := sortedIDs(h.packs)
	order := []string{}
	if h.active != "" {
		order = append(order, h.active)
	}
	for _, id := range ids {
		if id != h.active {
			order = append(order, id)
		}
	}
	type group struct {
		name  string
		marks []Bookmark
	}
	var groups []group
	seen := map[string]bool{}
	for _, id := range order {
		p := h.packs[id]
		var marks []Bookmark
		for _, b := range p.Bookmarks {
			if !seen[b.URL] {
				seen[b.URL] = true
				marks = append(marks, b)
			}
		}
		if len(marks) > 0 {
			groups = append(groups, group{p.Name, marks})
		}
	}
	h.mu.Unlock()

	var b strings.Builder
	b.WriteString(sitesHead)
	if len(groups) == 0 {
		b.WriteString("<p class=muted>No bookmarks: packs list them in pack.json \"bookmarks\".</p>")
	}
	for _, g := range groups {
		fmt.Fprintf(&b, "<h2>%s</h2><div class=grid>", html.EscapeString(g.name))
		for _, m := range g.marks {
			u, _ := url.Parse(m.URL)
			note := m.Note
			if note == "" {
				note = strings.TrimPrefix(u.Host, "www.")
			}
			fmt.Fprintf(&b, "<a href=\"%s\"><b>%s</b><small>%s</small></a>", html.EscapeString(m.URL), html.EscapeString(m.Name), html.EscapeString(note))
		}
		b.WriteString("</div>")
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Write([]byte(b.String()))
}

const sitesHead = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>Sites</title>
<style>
  body { margin: 0; padding: 18px 22px; background: #101114; color: #e8e6e3; font: 17px system-ui, sans-serif; }
  h2 { margin: 6px 0 10px; font-size: 14px; color: #c8a96a; text-transform: uppercase; letter-spacing: .08em; }
  .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 18px; }
  a { display: flex; flex-direction: column; justify-content: center; gap: 4px; min-height: 84px; padding: 0 18px; border-radius: 14px;
      background: #1b1c20; border: 1px solid #2c2d33; color: inherit; text-decoration: none; }
  a:active { background: #2a2b31; }
  a b { font-size: 20px; } a small { color: #8d8a85; font-size: 14px; }
  .muted { color: #8d8a85; }
</style>`
