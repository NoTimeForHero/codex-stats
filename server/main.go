package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

type hub struct {
	db  *sql.DB
	id  string
	key [32]byte
}

func openHub(dir string, key string) (*hub, error) {
	db, err := sql.Open("sqlite", filepath.Join(dir, "statistics.db"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	h := &hub{db: db, key: sha256.Sum256([]byte("Bearer " + key))}
	_, err = db.Exec(`
 PRAGMA journal_mode=WAL;
 PRAGMA busy_timeout=5000;
 PRAGMA cache_size=-4096;
 PRAGMA temp_store=FILE;
 CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY,identity TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,name TEXT NOT NULL,updated INTEGER DEFAULT 0,
    rev TEXT DEFAULT '',seq INTEGER DEFAULT 0, pending TEXT DEFAULT '',part INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS commits(device TEXT,rev TEXT,seq INTEGER,PRIMARY KEY(device,rev));
 CREATE TABLE IF NOT EXISTS facts(n INTEGER PRIMARY KEY AUTOINCREMENT,device TEXT,kind TEXT,id TEXT,data BLOB,seq INTEGER,UNIQUE(device,kind,id));
 CREATE INDEX IF NOT EXISTS changes ON facts(device,n);
 CREATE TABLE IF NOT EXISTS staging(device TEXT,kind TEXT,id TEXT,data BLOB,PRIMARY KEY(device,kind,id));
 PRAGMA user_version=1;
 `)
	if err == nil {
		_, err = db.Exec("INSERT OR IGNORE INTO metadata VALUES(1,?)", uuid.NewString())
	}
	if err == nil {
		err = db.QueryRow("SELECT identity FROM metadata WHERE id=1").Scan(&h.id)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return h, nil
}

func (h *hub) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/health", func(w http.ResponseWriter, r *http.Request) { reply(w, map[string]any{"version": 1, "database": h.id}) })
	mux.HandleFunc("GET /api/v1/devices", h.devices)
	mux.HandleFunc("POST /api/v1/register", h.register)
	mux.HandleFunc("POST /api/v1/push", h.push)
	mux.HandleFunc("GET /api/v1/pull", h.pull)
	slots := make(chan struct{}, 4)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := sha256.Sum256([]byte(r.Header.Get("Authorization")))
		if subtle.ConstantTimeCompare(auth[:], h.key[:]) != 1 {
			w.WriteHeader(401)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			w.WriteHeader(503)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

// A fresh installation gets a private certificate and a shared random key.
// Clients verify the fingerprint out of band before sending credentials.
func initFiles(dir string) error {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return err
	}
	tmpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "Codex Stats"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(10, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, DNSNames: []string{"codex-stats.local"}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return err
	}
	secret, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return err
	}
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		return err
	}
	for _, f := range []struct {
		name string
		data []byte
	}{
		{"access.key", []byte(hex.EncodeToString(token) + "\n")},
		{"server.key", pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: secret})},
		{"server.crt", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})},
	} {
		file, err := os.OpenFile(filepath.Join(dir, f.name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = file.Write(f.data)
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	fmt.Printf("SHA-256: %x\nAccess key saved to %s\n", sha256.Sum256(der), filepath.Join(dir, "access.key"))
	return nil
}

func run() error {
	dir := flag.String("data", "data", "directory for database, certificate and shared key")
	addr := flag.String("listen", ":8080", "HTTPS address")
	initOnly := flag.Bool("init", false, "create access.key and TLS certificate, then exit")
	backup := flag.String("backup", "", "write a consistent SQLite copy to a new file, then exit")
	flag.Parse()
	if err := os.MkdirAll(*dir, 0700); err != nil {
		return err
	}
	if *initOnly {
		return initFiles(*dir)
	}
	raw, err := os.ReadFile(filepath.Join(*dir, "access.key"))
	if err != nil {
		return fmt.Errorf("read key (use -init on first installation): %w", err)
	}
	key := strings.TrimSpace(string(raw))
	if len(key) < 32 {
		return errors.New("access.key must be at least 32 characters")
	}
	h, err := openHub(*dir, key)
	if err != nil {
		return err
	}
	defer h.db.Close()
	if *backup != "" {
		_, err = h.db.Exec("VACUUM INTO ?", *backup)
		return err
	}
	srv := &http.Server{Addr: *addr, Handler: h.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12}}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() {
		done <- srv.ListenAndServeTLS(filepath.Join(*dir, "server.crt"), filepath.Join(*dir, "server.key"))
	}()
	select {
	case <-ctx.Done():
		timeout, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return srv.Shutdown(timeout)
	case err := <-done:
		return err
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
