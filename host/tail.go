package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"strings"
	"time"
)

const (
	backlogBytes = 512 << 10 // history sent when tailing starts: about a session of Client.txt
	maxBatch     = 500       // lines per message
	tailPoll     = 250 * time.Millisecond
)

// tailFile sends the end of the file as one backlog, then every new line as it's written,
// until ctx ends. It copes with the file being truncated or replaced (reopens from the start).
func tailFile(ctx context.Context, path string, send func(lines []string, backlog bool)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { f.Close() }()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	start := st.Size() - backlogBytes
	if start < 0 {
		start = 0
	}
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return err
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return err
	}
	offset := start + int64(len(data))
	if start > 0 { // drop the partial first line
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			data = data[i+1:]
		}
	}
	var partial []byte
	lines, rest := splitLines(data)
	partial = rest
	sendBatches(lines, true, send)

	buf := make([]byte, 64<<10)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(tailPoll):
		}
		st, err := os.Stat(path)
		if err != nil {
			continue // rotated away for a moment
		}
		if st.Size() < offset { // truncated or replaced: start over from its beginning
			f.Close()
			if f, err = os.Open(path); err != nil {
				return err
			}
			offset, partial = 0, nil
		}
		for st.Size() > offset {
			n, err := f.ReadAt(buf, offset)
			if n > 0 {
				offset += int64(n)
				var lines []string
				lines, partial = splitLines(append(partial, buf[:n]...))
				sendBatches(lines, false, send)
			}
			if err != nil {
				break
			}
		}
	}
}

func splitLines(data []byte) ([]string, []byte) {
	var lines []string
	for {
		i := bytes.IndexByte(data, '\n')
		if i < 0 {
			break
		}
		lines = append(lines, strings.TrimRight(string(data[:i]), "\r"))
		data = data[i+1:]
	}
	return lines, append([]byte(nil), data...)
}

func sendBatches(lines []string, backlog bool, send func([]string, bool)) {
	if backlog && len(lines) == 0 {
		send(nil, true) // an empty history still resets the pack
		return
	}
	for len(lines) > 0 {
		n := min(len(lines), maxBatch)
		send(lines[:n], backlog)
		lines = lines[n:]
		backlog = false // only the first batch resets; the rest of the history appends
	}
}
