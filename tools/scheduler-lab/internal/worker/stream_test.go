package worker

import (
	"os"
	"strings"
	"testing"
)

func TestFrames(t *testing.T) {
	fixture := func(name string) string {
		data, e := os.ReadFile("../../fixtures/" + name + ".ndjson")
		if e != nil {
			t.Fatal(e)
		}
		return string(data)
	}
	ok, cancelled := fixture("success"), fixture("cancelled")
	for _, s := range []string{ok, cancelled, strings.ReplaceAll(ok, "claude", "codex"), strings.ReplaceAll(cancelled, "codex", "claude")} {
		if !Validate(strings.NewReader(s)) {
			t.Fatal("valid lifecycle refused")
		}
	}
	lines := strings.Split(ok, "\n")
	replace := func(a, b string) string { return strings.Replace(ok, a, b, 1) }
	for why, s := range map[string]string{
		"spaces": replace(":", ": "), "encoded": replace("job1", `job\u0031`), "crlf": replace("\n", "\r\n"),
		"missing": "", "wrong version": replace(`"v":1`, `"v":2`), "gap": replace(`"seq":3`, `"seq":8`),
		"replay": ok + ok, "missing end": lines[0], "malformed": ok + "not-json", "credentials": replace(`"seq":3`, `"seq":3,"token":"secret"`),
		"foreign job": replace("job1", "jobX"), "stale": replace(`"epoch":2`, `"epoch":1`), "billing": replace("subscription", "api"),
		"provider": replace("claude", "codex"), "action": replace("test", "ship"), "capability": replace(`"capability":"test"`, `"capability":"write"`),
		"dup key": replace(`"seq":3`, `"seq":2,"seq":3`), "mixed case": replace(`"epoch"`, `"Epoch"`),
		"duplicate call": replace(lines[1], strings.Replace(lines[2], `"seq":3`, `"seq":2`, 1)),
		"late success":   strings.Replace(cancelled, "cancelled", "ok", 1), "uncancelled": replace(`"ok"`, `"cancelled"`),
	} {
		if Validate(strings.NewReader(s)) {
			t.Error("accepted " + why)
		}
	}
}
