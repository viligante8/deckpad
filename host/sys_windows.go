//go:build windows

package main

// Windows: processes from a Toolhelp snapshot, the foreground window's process, and the
// clipboard's Unicode text (only read when its sequence number changes). Plain Win32 calls
// through syscall, so the .exe has no dependencies.

import (
	"fmt"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	user32   = syscall.NewLazyDLL("user32.dll")

	procCreateToolhelp32Snapshot   = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW            = kernel32.NewProc("Process32FirstW")
	procProcess32NextW             = kernel32.NewProc("Process32NextW")
	procOpenProcess                = kernel32.NewProc("OpenProcess")
	procQueryFullProcessImageNameW = kernel32.NewProc("QueryFullProcessImageNameW")
	procGlobalLock                 = kernel32.NewProc("GlobalLock")
	procGlobalUnlock               = kernel32.NewProc("GlobalUnlock")
	procGlobalSize                 = kernel32.NewProc("GlobalSize")

	procGetForegroundWindow        = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId   = user32.NewProc("GetWindowThreadProcessId")
	procGetClipboardSequenceNumber = user32.NewProc("GetClipboardSequenceNumber")
	procOpenClipboard              = user32.NewProc("OpenClipboard")
	procCloseClipboard             = user32.NewProc("CloseClipboard")
	procGetClipboardData           = user32.NewProc("GetClipboardData")
)

const (
	th32csSnapProcess              = 0x2
	processQueryLimitedInformation = 0x1000
	cfUnicodeText                  = 13
)

type processEntry32 struct {
	Size            uint32
	Usage           uint32
	ProcessID       uint32
	DefaultHeapID   uintptr
	ModuleID        uint32
	Threads         uint32
	ParentProcessID uint32
	PriClassBase    int32
	Flags           uint32
	ExeFile         [260]uint16
}

func listProcesses() ([]Proc, error) {
	h, _, err := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if syscall.Handle(h) == syscall.InvalidHandle {
		return nil, err
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	var e processEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	var out []Proc
	r, _, _ := procProcess32FirstW.Call(h, uintptr(unsafe.Pointer(&e)))
	for r != 0 {
		out = append(out, Proc{PID: int(e.ProcessID), Name: syscall.UTF16ToString(e.ExeFile[:])})
		r, _, _ = procProcess32NextW.Call(h, uintptr(unsafe.Pointer(&e)))
	}
	return out, nil
}

func processPath(pid int) string {
	h, _, _ := procOpenProcess.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if h == 0 {
		return ""
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	buf := make([]uint16, 2048)
	n := uint32(len(buf))
	r, _, _ := procQueryFullProcessImageNameW.Call(h, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&n)))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func foregroundPID() int {
	w, _, _ := procGetForegroundWindow.Call()
	if w == 0 {
		return 0
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(w, uintptr(unsafe.Pointer(&pid)))
	return int(pid)
}

type clipWatcher struct{ seq uintptr }

// poll returns the clipboard's text when it changed since the last call.
func (c *clipWatcher) poll() (string, bool) {
	seq, _, _ := procGetClipboardSequenceNumber.Call()
	if seq == c.seq {
		return "", false
	}
	c.seq = seq
	text, ok := readClipboard()
	return text, ok
}

// skip: whatever is on the clipboard now isn't news (the agent put it there).
func (c *clipWatcher) skip() {
	c.seq, _, _ = procGetClipboardSequenceNumber.Call()
}

func readClipboard() (string, bool) {
	if r, _, _ := procOpenClipboard.Call(0); r == 0 {
		return "", false
	}
	defer procCloseClipboard.Call()
	h, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if h == 0 {
		return "", false
	}
	size, _, _ := procGlobalSize.Call(h)
	p, _, _ := procGlobalLock.Call(h)
	if p == 0 {
		return "", false
	}
	defer procGlobalUnlock.Call(h)
	n := int(size / 2)
	if n > 65536 {
		n = 65536
	}
	chars := unsafe.Slice((*uint16)(unsafe.Pointer(p)), n)
	return syscall.UTF16ToString(chars), true
}

var (
	procEmptyClipboard   = user32.NewProc("EmptyClipboard")
	procSetClipboardData = user32.NewProc("SetClipboardData")
	procGlobalAlloc      = kernel32.NewProc("GlobalAlloc")
	procGlobalFree       = kernel32.NewProc("GlobalFree")
)

const gmemMoveable = 0x2

// writeClipboard puts text on the clipboard (CF_UNICODETEXT). The clipboard owns the memory after
// SetClipboardData succeeds.
func writeClipboard(text string) error {
	u, err := syscall.UTF16FromString(text)
	if err != nil {
		return err
	}
	var opened uintptr
	for i := 0; i < 10 && opened == 0; i++ { // another program may hold it for a moment
		if opened, _, _ = procOpenClipboard.Call(0); opened == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if opened == 0 {
		return fmt.Errorf("the clipboard is busy")
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()
	h, _, _ := procGlobalAlloc.Call(gmemMoveable, uintptr(len(u)*2))
	if h == 0 {
		return fmt.Errorf("GlobalAlloc failed")
	}
	p, _, _ := procGlobalLock.Call(h)
	if p == 0 {
		procGlobalFree.Call(h)
		return fmt.Errorf("GlobalLock failed")
	}
	copy(unsafe.Slice((*uint16)(unsafe.Pointer(p)), len(u)), u)
	procGlobalUnlock.Call(h)
	if r, _, err := procSetClipboardData.Call(cfUnicodeText, h); r == 0 {
		procGlobalFree.Call(h)
		return fmt.Errorf("SetClipboardData: %v", err)
	}
	return nil
}

var (
	procSendInput      = user32.NewProc("SendInput")
	procMapVirtualKeyW = user32.NewProc("MapVirtualKeyW")
)

const (
	inputKeyboard  = 1
	keyeventfKeyUp = 0x2
	keyGap         = 15 * time.Millisecond // between key events, like a quick typist: games poll their input
)

// keyInput is Win32's INPUT with a KEYBDINPUT, laid out for 64-bit Windows (40 bytes).
type keyInput struct {
	typ   uint32
	_     uint32
	vk    uint16
	scan  uint16
	flags uint32
	time  uint32
	_     uint32
	extra uintptr
	_     [8]byte
}

// pressChord presses the keys in order and lets them go in reverse, as one would by hand. The events
// carry the scan code too: games that read scan codes see the same keys.
func pressChord(codes []uint16) error {
	send := func(vk uint16, flags uint32) error {
		scan, _, _ := procMapVirtualKeyW.Call(uintptr(vk), 0)
		in := keyInput{typ: inputKeyboard, vk: vk, scan: uint16(scan), flags: flags}
		n, _, err := procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
		if n != 1 {
			return fmt.Errorf("SendInput: %v", err)
		}
		time.Sleep(keyGap)
		return nil
	}
	for i, vk := range codes {
		if err := send(vk, 0); err != nil {
			for j := i - 1; j >= 0; j-- {
				send(codes[j], keyeventfKeyUp)
			}
			return err
		}
	}
	for i := len(codes) - 1; i >= 0; i-- {
		if err := send(codes[i], keyeventfKeyUp); err != nil {
			return err
		}
	}
	return nil
}
