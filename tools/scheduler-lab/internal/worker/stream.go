// Package worker validates the offline adapter protocol. Validation never invokes a tool.
package worker

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
)

var id = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
var extra = map[string][]string{
	"start": {"capabilities"}, "progress": {"stage"}, "tool": {"callId", "capability"}, "cancel": {}, "result": {"status"},
}
var common = []string{"v", "type", "job", "project", "epoch", "seq", "provider", "billing"}

type frame struct {
	V, Seq, Epoch                                                            int64
	Type, Job, Project, Provider, Billing, Stage, CallID, Capability, Status string
	Capabilities                                                             []string
}

// encoding/json alone accepts duplicate names and case-insensitive matches. Require
// exactly the fields permitted on this frame, including the envelope's spelling.
func parse(line []byte) (frame, bool) {
	var f frame
	if json.Unmarshal(line, &f) != nil {
		return f, false
	}
	own, ok := extra[f.Type]
	if !ok {
		return f, false
	}
	keys := map[string]bool{}
	for _, k := range common {
		keys[k] = true
	}
	for _, k := range own {
		keys[k] = true
	}
	d := json.NewDecoder(bytes.NewReader(line))
	if _, err := d.Token(); err != nil {
		return f, false
	}
	for d.More() {
		key, err := d.Token()
		s, ok := key.(string)
		if err != nil || !ok || !keys[s] {
			return f, false
		}
		delete(keys, s)
		var raw json.RawMessage
		if d.Decode(&raw) != nil || string(raw) == "null" {
			return f, false
		}
	}
	return f, len(keys) == 0
}

func Validate(input io.Reader) bool {
	const limit = 4 << 20
	data, e := io.ReadAll(io.LimitReader(input, limit+1))
	if e != nil || len(data) > limit {
		return false
	}
	var start frame
	calls, capabilities := map[string]bool{}, map[string]bool{}
	var seq int64
	cancelled, done := false, false
	for line := range bytes.SplitSeq(bytes.TrimSuffix(data, []byte("\n")), []byte("\n")) {
		// The TS sender's closed ASCII vocabulary never requires escapes or spaces.
		if len(line) > 4096 || bytes.ContainsAny(line, " \t\r\\") {
			return false
		}
		seq++
		f, ok := parse(line)
		if !ok || done || seq > 4096 || f.Seq != seq || f.V != 1 || f.Billing != "subscription" {
			return false
		}
		if seq == 1 {
			if f.Type != "start" || !id.MatchString(f.Job) || !id.MatchString(f.Project) || f.Epoch < 1 || f.Epoch > 9007199254740991 || (f.Provider != "claude" && f.Provider != "codex") {
				return false
			}
			for _, c := range f.Capabilities {
				if capabilities[c] || (c != "read" && c != "test" && c != "write") {
					return false
				}
				capabilities[c] = true
			}
			start = f
			continue
		}
		if f.Job != start.Job || f.Project != start.Project || f.Epoch != start.Epoch || f.Provider != start.Provider || cancelled && f.Type != "result" {
			return false
		}
		switch f.Type {
		case "progress":
			if f.Stage != "started" && f.Stage != "checking" {
				return false
			}
		case "tool":
			if !capabilities[f.Capability] || !id.MatchString(f.CallID) || calls[f.CallID] {
				return false
			}
			calls[f.CallID] = true
		case "cancel":
			cancelled = true
		case "result":
			if cancelled {
				done = f.Status == "cancelled"
			} else {
				done = f.Status == "ok" || f.Status == "failed"
			}
			if !done {
				return false
			}
		default:
			return false
		}
	}
	return done
}
