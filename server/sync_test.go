package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

func TestAtomicExchange(t *testing.T) {
	h, err := openHub(t.TempDir(), "test-key")
	if err != nil {
		t.Fatal(err)
	}
	defer h.db.Close()
	handler := h.handler()
	call := func(path string, data any, status int) []byte {
		t.Helper()
		method := "GET"
		var body bytes.Buffer
		if data != nil {
			method = "POST"
			z := gzip.NewWriter(&body)
			if err := json.NewEncoder(z).Encode(data); err != nil {
				t.Fatal(err)
			}
			z.Close()
		}
		r := httptest.NewRequest(method, "/api/v1/"+path, &body)
		r.Header.Set("Authorization", "Bearer test-key")
		if data != nil {
			r.Header.Set("Content-Encoding", "gzip")
		}
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, r)
		if out.Code != status {
			t.Fatalf("%s: got %d expected %d", path, out.Code, status)
		}
		return out.Body.Bytes()
	}
	d := uuid.NewString()
	register := func() string {
		var info struct{ Device device }
		if err := json.Unmarshal(call("register", device{ID: d, Name: "test"}, 200), &info); err != nil {
			t.Fatal(err)
		}
		return info.Device.Rev
	}
	if register() != "" {
		t.Fatal("unexpected initial revision")
	}
	p := packet{Database: h.id, Device: d, Rev: uuid.NewString(), Full: true, Rows: []record{{"thread", "a", json.RawMessage(`{"id":"a"}`)}}}
	call("push", p, 200)
	if register() != "" {
		t.Fatal("partial snapshot published")
	}
	p.Part = 2
	p.Final = true
	call("push", p, 409)
	p.Part = 1
	p.Rows = []record{{"thread", "b", json.RawMessage(`{"id":"b"}`)}}
	call("push", p, 200)
	call("push", p, 200)
	if register() != p.Rev {
		t.Fatal("lost acknowledgement")
	}
	pull := "pull?device=" + d + "&cursor=0&rev="
	first := p.Rev
	if !bytes.Contains(call(pull+first, nil, 200), []byte(`"id":"a"`)) {
		t.Fatal("first page missing")
	}
	p.Part = 0
	p.Rev = uuid.NewString()
	p.Full = false
	call("push", p, 409)
	p.Base = first
	p.Rows = []record{{"thread", "b", json.RawMessage("null")}}
	call("push", p, 200)
	call(pull+first, nil, 409)
	body := call(pull+p.Rev+"&base="+first, nil, 200)
	if !bytes.Contains(body, []byte(`"data":null`)) || bytes.Contains(body, []byte(`"id":"a"`)) {
		t.Fatal("expected only tombstone")
	}
	p.Base = p.Rev
	p.Rev = uuid.NewString()
	p.Full = true
	p.Rows = nil
	call("push", p, 200)
	if !bytes.Contains(call(pull+p.Rev+"&base="+first, nil, 200), []byte(`"full":true`)) {
		t.Fatal("stale cursor reused")
	}
}

func TestLimits(t *testing.T) {
	handler := (&hub{}).handler()
	r := httptest.NewRequest("GET", "/api/v1/devices", nil)
	out := httptest.NewRecorder()
	handler.ServeHTTP(out, r)
	if out.Code != http.StatusUnauthorized {
		t.Fatal("missing key accepted")
	}
	var compressed bytes.Buffer
	z := gzip.NewWriter(&compressed)
	z.Write(bytes.Repeat([]byte(" "), maxBody+1))
	z.Close()
	r = httptest.NewRequest("POST", "/", &compressed)
	r.Header.Set("Content-Encoding", "gzip")
	out = httptest.NewRecorder()
	if decode(out, r, &packet{}) || out.Code != 413 {
		t.Fatal("expanded body limit ignored")
	}
}
