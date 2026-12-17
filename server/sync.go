package main

import (
	"compress/gzip"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

const maxBody = 2 << 20
const maxRecord = 256 << 10

func reply(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(data)
}
func decode(w http.ResponseWriter, r *http.Request, target any) bool {
	var src io.Reader = http.MaxBytesReader(w, r.Body, maxBody)
	switch r.Header.Get("Content-Encoding") {
	case "gzip":
		z, err := gzip.NewReader(src)
		if err != nil {
			w.WriteHeader(400)
			return false
		}
		defer z.Close()
		src = z
	case "":
	default:
		w.WriteHeader(415)
		return false
	}
	b, err := io.ReadAll(io.LimitReader(src, maxBody+1))
	if err != nil || len(b) > maxBody {
		w.WriteHeader(413)
		return false
	}
	if json.Unmarshal(b, target) != nil {
		w.WriteHeader(400)
		return false
	}
	return true
}

type device struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Rev     string `json:"rev"`
	Updated int64  `json:"updated"`
}

func (h *hub) register(w http.ResponseWriter, r *http.Request) {
	var d device
	if !decode(w, r, &d) {
		return
	}
	if uuid.Validate(d.ID) != nil || strings.TrimSpace(d.Name) == "" || len(d.Name) > 256 {
		w.WriteHeader(400)
		return
	}
	err := h.db.QueryRowContext(r.Context(), `INSERT INTO devices(id,name) VALUES(?,?)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name RETURNING rev,updated`, d.ID, d.Name).Scan(&d.Rev, &d.Updated)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	reply(w, map[string]any{"database": h.id, "device": d, "version": 1})
}
func (h *hub) devices(w http.ResponseWriter, r *http.Request) {
	rows, err := h.db.QueryContext(r.Context(), "SELECT id,name,rev,updated FROM devices ORDER BY id")
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer rows.Close()
	list := []device{}
	for rows.Next() {
		var d device
		if rows.Scan(&d.ID, &d.Name, &d.Rev, &d.Updated) != nil {
			w.WriteHeader(500)
			return
		}
		list = append(list, d)
	}
	if rows.Err() != nil {
		w.WriteHeader(500)
		return
	}
	reply(w, list)
}

type record struct {
	Kind string          `json:"kind"`
	ID   string          `json:"id"`
	Data json.RawMessage `json:"data"`
}
type packet struct {
	Database string   `json:"database"`
	Device   string   `json:"device"`
	Base     string   `json:"base"`
	Rev      string   `json:"rev"`
	Part     int      `json:"part"`
	Final    bool     `json:"final"`
	Full     bool     `json:"full"`
	Rows     []record `json:"rows"`
}

func (h *hub) push(w http.ResponseWriter, r *http.Request) {
	var p packet
	if !decode(w, r, &p) {
		return
	}
	if p.Database != h.id {
		w.WriteHeader(409)
		return
	}
	if uuid.Validate(p.Rev) != nil || p.Part < 0 || len(p.Rows) > 512 {
		w.WriteHeader(400)
		return
	}
	tx, err := h.db.BeginTx(r.Context(), nil)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer tx.Rollback()
	var rev, pending string
	var seq, part int
	err = tx.QueryRow("SELECT rev,seq,pending,part FROM devices WHERE id=?", p.Device).Scan(&rev, &seq, &pending, &part)
	if err != nil {
		w.WriteHeader(409)
		return
	}
	// A lost final acknowledgement can be replayed without applying anything.
	if rev == p.Rev {
		reply(w, map[string]string{"rev": rev})
		return
	}
	if rev != p.Base || (p.Part > 0 && (pending != p.Rev || part != p.Part)) {
		w.WriteHeader(409)
		return
	}
	if p.Part == 0 {
		_, err = tx.Exec("DELETE FROM staging WHERE device=?", p.Device)
		if err != nil {
			w.WriteHeader(500)
			return
		}
	}
	stmt, err := tx.Prepare("INSERT OR REPLACE INTO staging VALUES(?,?,?,?)")
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer stmt.Close()
	for _, row := range p.Rows {
		switch row.Kind {
		case "thread", "turn", "event", "meta":
		default:
			w.WriteHeader(400)
			return
		}
		if row.ID == "" || len(row.ID) > 4096 || len(row.Data) == 0 || len(row.Data) > maxRecord || (row.Data[0] != '{' && string(row.Data) != "null") {
			w.WriteHeader(400)
			return
		}
		if _, err = stmt.Exec(p.Device, row.Kind, row.ID, []byte(row.Data)); err != nil {
			w.WriteHeader(500)
			return
		}
	}
	if p.Final {
		seq++
		if p.Full {
			// Invalidate cursors from prior snapshots, including restored backups.
			if _, err = tx.Exec("DELETE FROM commits WHERE device=?", p.Device); err != nil {
				w.WriteHeader(500)
				return
			}
			if _, err = tx.Exec("DELETE FROM facts WHERE device=?", p.Device); err != nil {
				w.WriteHeader(500)
				return
			}
		}
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{"INSERT OR REPLACE INTO facts(device,kind,id,data,seq) SELECT device,kind,id,data,? FROM staging WHERE device=?", []any{seq, p.Device}},
			{"DELETE FROM staging WHERE device=?", []any{p.Device}},
			{"INSERT INTO commits VALUES(?,?,?)", []any{p.Device, p.Rev, seq}},
			{"UPDATE devices SET rev=?,seq=?,updated=?,pending='',part=0 WHERE id=?", []any{p.Rev, seq, time.Now().UnixMilli(), p.Device}},
		} {
			if _, err = tx.Exec(q.sql, q.args...); err != nil {
				w.WriteHeader(500)
				return
			}
		}
		rev = p.Rev
	} else {
		if _, err = tx.Exec("UPDATE devices SET pending=?,part=? WHERE id=?", p.Rev, p.Part+1, p.Device); err != nil {
			w.WriteHeader(500)
			return
		}
	}
	if tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	reply(w, map[string]string{"rev": rev})
}

func (h *hub) pull(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	device, base := q.Get("device"), q.Get("base")
	cursor, err := strconv.ParseInt(q.Get("cursor"), 10, 64)
	if err != nil || cursor < 0 {
		w.WriteHeader(400)
		return
	}
	tx, err := h.db.BeginTx(r.Context(), nil)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer tx.Rollback()
	var rev string
	if tx.QueryRow("SELECT rev FROM devices WHERE id=?", device).Scan(&rev) != nil || rev != q.Get("rev") {
		w.WriteHeader(409)
		return
	}
	var since int
	err = tx.QueryRow("SELECT seq FROM commits WHERE device=? AND rev=?", device, base).Scan(&since)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		w.WriteHeader(500)
		return
	}
	// Every replacement receives a new monotonic row number. Check the target
	// revision on each page so a concurrent commit never mixes snapshots.
	rows, err := tx.Query("SELECT n,kind,id,data FROM facts WHERE device=? AND n>? AND seq>? ORDER BY n LIMIT 513", device, cursor, since)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer rows.Close()
	batch := []record{}
	size := 0
	more := false
	for rows.Next() {
		var item record
		var n int64
		var data []byte
		if rows.Scan(&n, &item.Kind, &item.ID, &data) != nil {
			w.WriteHeader(500)
			return
		}
		size += len(data) + len(item.ID)
		if size > 1<<20 || len(batch) >= 512 {
			more = true
			break
		}
		item.Data = data
		batch = append(batch, item)
		cursor = n
	}
	if rows.Err() != nil {
		w.WriteHeader(500)
		return
	}
	rows.Close()
	tx.Rollback()
	body, err := json.Marshal(map[string]any{"rows": batch, "full": since == 0, "cursor": cursor, "more": more, "rev": rev})
	if err != nil {
		w.WriteHeader(500)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		z, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
		defer z.Close()
		_, _ = z.Write(body)
	} else {
		_, _ = w.Write(body)
	}
}
