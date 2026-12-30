package main

import (
	"strings"
	"testing"
)

func TestInputRefusals(t *testing.T) {
	for _, bad := range []string{
		`{"extra":true}`, `{}` + strings.Repeat(" ", 1<<20), `{}{}`, `not-json`,
	} {
		var input replayRequest
		if decode(strings.NewReader(bad), &input) == nil {
			t.Fatal("invalid request accepted")
		}
	}
}
