package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"sync"
	"testing"

	"github.com/mahdi-awadi/gopkg/ai/llm"
)

func TestHandoffSubject(t *testing.T) {
	cases := []struct{ channel, intent, want string }{
		{"whatsapp", "quote", "WhatsApp · Quote request"},
		{"whatsapp", "support", "WhatsApp · Support issue"},
		{"whatsapp", "weird", "WhatsApp · New message"},
		{"voice", "quote", "Voice call · Quote request"},
		{"voice", "support", "Voice call · Support issue"},
		{"", "", "Message · New message"},
	}
	for _, c := range cases {
		if got := handoffSubject(c.channel, c.intent); got != c.want {
			t.Fatalf("handoffSubject(%q,%q) = %q, want %q", c.channel, c.intent, got, c.want)
		}
	}
}

func TestNeoHandoffPostsSummaryToInbox(t *testing.T) {
	var gotAuth string
	var body map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		w.WriteHeader(200)
	}))
	defer srv.Close()

	h := neoHandoff(srv.URL, "sek", srv.Client())
	err := h(context.Background(), handoffMsg{Channel: "whatsapp", From: "+15551234567", FromName: "Ann", Intent: "quote", Summary: "Wants a quote for a 5-page site, ~2 weeks, budget $3k."})
	if err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer sek" {
		t.Fatalf("auth = %q", gotAuth)
	}
	if body["channel"] != "whatsapp" || body["from"] != "+15551234567" || body["fromName"] != "Ann" {
		t.Fatalf("inbox payload identity wrong: %+v", body)
	}
	if body["subject"] != "WhatsApp · Quote request" {
		t.Fatalf("subject = %q", body["subject"])
	}
	if body["text"] == "" || body["text"][:5] != "Wants" {
		t.Fatalf("text = %q", body["text"])
	}
}

func TestNeoHandoffNon200IsError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }))
	defer srv.Close()
	if err := neoHandoff(srv.URL, "s", srv.Client())(context.Background(), handoffMsg{From: "+1", Summary: "x"}); err == nil {
		t.Fatal("want error on non-200")
	}
}

func TestWhatsAppDispatcherRoutesHandoffAndCompany(t *testing.T) {
	var got handoffMsg
	var gotBrief string
	disp := whatsappDispatcher(
		ingressFunc(func(_ context.Context, brief string) (string, error) { gotBrief = brief; return "in stock", nil }),
		handoffFunc(func(_ context.Context, h handoffMsg) error { got = h; return nil }),
		"+15551234567", "Ann", "",
	)

	// handoff_to_operator → posts a summary for this customer
	if _, err := disp(context.Background(), llm.ToolCall{Name: "handoff_to_operator", Args: map[string]any{"intent": "support", "summary": "Login broken on order #7"}}); err != nil {
		t.Fatal(err)
	}
	if got.From != "+15551234567" || got.FromName != "Ann" || got.Intent != "support" || got.Summary != "Login broken on order #7" {
		t.Fatalf("handoff = %+v", got)
	}

	// dispatch_to_company → calls the ingress
	out, err := disp(context.Background(), llm.ToolCall{Name: "dispatch_to_company", Args: map[string]any{"brief": "is product X in stock?"}})
	if err != nil || out != "in stock" || gotBrief != "is product X in stock?" {
		t.Fatalf("dispatch out=%v brief=%q err=%v", out, gotBrief, err)
	}
}

func TestWhatsAppDispatcherRejectsEmptyAndUnknown(t *testing.T) {
	disp := whatsappDispatcher(
		ingressFunc(func(_ context.Context, _ string) (string, error) { return "", nil }),
		handoffFunc(func(_ context.Context, _ handoffMsg) error { return nil }),
		"+1", "", "",
	)
	if _, err := disp(context.Background(), llm.ToolCall{Name: "handoff_to_operator", Args: map[string]any{"intent": "quote", "summary": ""}}); err == nil {
		t.Fatal("empty summary must error")
	}
	if _, err := disp(context.Background(), llm.ToolCall{Name: "nope", Args: map[string]any{}}); err == nil {
		t.Fatal("unknown tool must error")
	}
}

func TestSignedWhatsAppHandoffUsesOriginalMessageID(t *testing.T) {
	sender := &fakeWASender{}
	gw, u := newWAGateway("tok", sender)
	var mu sync.Mutex
	var posts []map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		posts = append(posts, body)
		mu.Unlock()
		if body["text"] == "conflict" {
			w.WriteHeader(http.StatusConflict)
		}
	}))
	defer srv.Close()
	handoff := neoHandoff(srv.URL, "synthetic", srv.Client())
	gw.waReplyFn = func(ctx context.Context, sender, name, messageID string, _ []conversationMessage, text string) (string, error) {
		dispatch := whatsappDispatcher(nil, handoff, sender, name, messageID)
		if text == "zero" {
			return "ok", nil
		}
		summaries := []string{"fixture summary"}
		if text == "multi" {
			summaries = append(summaries, "other fixture summary")
		}
		if text == "reject" {
			summaries = []string{"conflict"}
		}
		for _, summary := range summaries {
			if _, err := dispatch(ctx, llm.ToolCall{Name: handoffTool.Name, Args: map[string]any{
				"intent": "support", "summary": summary, "messageId": "model-supplied",
			}}); err != nil {
				return "", err
			}
		}
		return "ok", nil
	}
	for _, request := range []struct {
		id, body string
		sign     bool
		want     int
	}{
		{" SM-fixture-A ", "multi", true, 200}, {" SM-fixture-A ", "multi", true, 200},
		{"SM-fixture-B", "multi", true, 200}, {"", "single", true, 200},
		{"SM-fixture-C", "zero", true, 200}, {"SM-fixture-D", "multi", false, 401},
		{"SM-fixture-E", "reject", true, 502},
	} {
		form := url.Values{"From": {"whatsapp:+15555550199"}, "ProfileName": {"Fixture"}, "Body": {request.body}}
		if request.id != "" {
			form.Set("MessageSid", request.id)
		}
		if got := postWA(gw, u, "tok", form, request.sign).Code; got != request.want {
			t.Fatalf("status = %d, want %d", got, request.want)
		}
	}

	mu.Lock()
	captured := append([]map[string]string(nil), posts...)
	mu.Unlock()
	var ids, summaries []string
	for _, post := range captured {
		ids = append(ids, post["messageId"])
		summaries = append(summaries, post["text"])
	}
	if want := []string{"SM-fixture-A", "SM-fixture-A", "SM-fixture-A", "SM-fixture-A", "SM-fixture-B", "SM-fixture-B", "", "SM-fixture-E"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("IDs = %v, want %v", ids, want)
	}
	if want := []string{"fixture summary", "other fixture summary", "fixture summary", "other fixture summary", "fixture summary", "other fixture summary", "fixture summary", "conflict"}; !reflect.DeepEqual(summaries, want) {
		t.Fatalf("summaries = %v, want %v", summaries, want)
	}
	if !reflect.DeepEqual(captured[0], captured[2]) || !reflect.DeepEqual(captured[1], captured[3]) {
		t.Fatal("retry changed the handoff envelope")
	}
	if _, included := captured[6]["messageId"]; included || sender.calls != 5 || sender.body != "ok" {
		t.Fatal("omitted ID and existing reply behavior were not preserved")
	}

	if err := handoff(context.Background(), handoffMsg{Channel: "voice", From: "+15555550199", Intent: "support", Summary: "voice fixture", MessageID: "unused"}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	wantVoice := map[string]string{
		"channel": "voice", "from": "+15555550199", "fromName": "",
		"subject": "Voice call · Support issue", "text": "voice fixture",
	}
	if len(posts) != 9 || !reflect.DeepEqual(posts[8], wantVoice) {
		t.Fatalf("expected one final voice envelope %v, got %v", wantVoice, posts)
	}
}
