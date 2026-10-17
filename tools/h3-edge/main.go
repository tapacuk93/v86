// h3-edge: the HTTP/3 front of a remote v86 machine.
//
// Node has no QUIC, so this small program terminates it and leaves the
// machine to node:
//
//   - static files (the page, its modules, bios and disk images) over HTTP/3,
//     with range requests, so disk chunks are fetched as parallel requests on
//     one connection. A TLS/TCP listener on the same port serves the same
//     files and advertises h3 through Alt-Svc, which is how a browser
//     discovers it.
//   - WebTransport sessions at /wt. Every WebTransport stream, in either
//     direction, becomes its own connection to the node host's unix socket,
//     so the screen, audio, input and every disk request travel in parallel
//     and none waits behind another's lost packet.
//
// Protocol to the node host (src/remote/edge_bridge.js), per connection: one
// JSON line, then raw stream bytes.
//
//   {"t":"session","sid":N}   control connection for session N. JSON lines:
//                             node -> edge {"open":"uni"|"bidi","tag":T}
//                             closing it on either side ends the session
//   {"t":"bidi","sid":N}      a bidirectional stream the browser opened
//   {"t":"uni","sid":N}       a unidirectional stream the browser opened
//   {"t":"opened","sid":N,"tag":T}  the stream node asked for with tag T
//
// Usage:
//
//	h3-edge -root ../.. -backend ../../build/remote.sock [-listen :8443] [-cert c.pem -key k.pem]
//
// Without -cert a self-signed ECDSA certificate valid for 13 days is made, the
// longest a browser accepts through serverCertificateHashes, and its hashes
// are printed along with the Chrome flags that make a page load trust it.
package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

var (
	listen  = flag.String("listen", "127.0.0.1:8443", "address for HTTP/3 (udp) and the Alt-Svc advertising TLS listener (tcp)")
	root    = flag.String("root", ".", "repository root to serve")
	images  = flag.String("images", "", "extra directory served at /images/ (default ROOT/images)")
	backend = flag.String("backend", "build/remote.sock", "unix socket of the node host")
	cert    = flag.String("cert", "", "certificate (PEM); self-signed if empty")
	key     = flag.String("key", "", "private key (PEM)")
	origins = flag.String("origins", "", "comma separated extra origins allowed to open WebTransport sessions")
	parent  = flag.Bool("exit-with-stdin", false, "exit when stdin closes (set when a parent process owns this one)")
)

// served paths, as in tools/remote-server.mjs, plus what a browser-run machine needs
var servedPrefixes = []string{"/examples/", "/src/", "/lib/", "/bios/", "/build/", "/images/", "/v86.css", "/cert-hash"}

func main() {
	flag.Parse()

	if *parent {
		// the parent holds the other end of stdin; when it dies, so do we
		go func() {
			io.Copy(io.Discard, os.Stdin)
			log.Printf("parent gone, exiting")
			os.Exit(0)
		}()
	}

	tlsConf, certHash, spkiHash := tlsConfig()

	mux := http.NewServeMux()
	// only a self-signed certificate is pinned by hash; a CA-issued one must not be,
	// since serverCertificateHashes also limits validity to 14 days
	mux.HandleFunc("/cert-hash", func(w http.ResponseWriter, r *http.Request) {
		if *cert != "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("content-type", "text/plain")
		w.Header().Set("cache-control", "no-store")
		fmt.Fprint(w, base64.StdEncoding.EncodeToString(certHash[:]))
	})
	mux.Handle("/", staticHandler())

	h3 := &http3.Server{
		Addr:      *listen,
		TLSConfig: http3.ConfigureTLSConfig(tlsConf),
		Handler:   mux,
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			// screen, audio, control, and many disk requests at once
			MaxIncomingStreams:             1000,
			MaxIncomingUniStreams:          1000,
			MaxStreamReceiveWindow:         16 << 20,
			MaxConnectionReceiveWindow:     64 << 20,
			KeepAlivePeriod:                10 * time.Second,
			MaxIdleTimeout:                 60 * time.Second,
			InitialStreamReceiveWindow:     1 << 20,
			InitialConnectionReceiveWindow: 4 << 20,
		},
	}
	wt := &webtransport.Server{H3: h3, CheckOrigin: checkOrigin}
	webtransport.ConfigureHTTP3Server(h3)

	var sessionIDs atomic.Int64
	mux.HandleFunc("/wt", func(w http.ResponseWriter, r *http.Request) {
		sess, err := wt.Upgrade(w, r)
		if err != nil {
			log.Printf("webtransport upgrade: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		go bridgeSession(sess, sessionIDs.Add(1))
	})

	// TLS over TCP: same files, and the Alt-Svc header that moves a browser to h3
	go func() {
		srv := &http.Server{
			Addr:      *listen,
			TLSConfig: tlsConf.Clone(),
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				h3.SetQUICHeaders(w.Header())
				mux.ServeHTTP(w, r)
			}),
		}
		if err := srv.ListenAndServeTLS("", ""); err != nil {
			log.Printf("tcp listener: %v", err)
		}
	}()

	log.Printf("h3-edge: https://%s/ (HTTP/3 on udp, Alt-Svc on tcp), backend %s", *listen, *backend)
	if *cert == "" {
		log.Printf("self-signed certificate, sha-256 %s", base64.StdEncoding.EncodeToString(certHash[:]))
		log.Printf("chrome flags: --origin-to-force-quic-on=%s --ignore-certificate-errors-spki-list=%s", *listen, spkiHash)
	}
	if err := wt.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func checkOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" || strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://") == r.Host {
		return true
	}
	for _, o := range strings.Split(*origins, ",") {
		if o != "" && o == origin {
			return true
		}
	}
	return false
}

func staticHandler() http.Handler {
	rootDir := http.Dir(*root)
	imagesDir := *images
	if imagesDir == "" {
		imagesDir = filepath.Join(*root, "images")
	}
	images := http.StripPrefix("/images/", http.FileServer(http.Dir(imagesDir)))
	files := http.FileServer(rootDir)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/" {
			http.Redirect(w, r, "/examples/remote.html", http.StatusFound)
			return
		}
		allowed := false
		for _, prefix := range servedPrefixes {
			if strings.HasPrefix(p, prefix) {
				allowed = true
				break
			}
		}
		if !allowed || strings.Contains(p, "..") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("cache-control", "no-cache")
		// v86 fetches disk images with range requests; let any origin do so
		w.Header().Set("access-control-allow-origin", "*")
		w.Header().Set("access-control-expose-headers", "content-range, content-length")
		if strings.HasSuffix(p, ".mjs") || strings.HasSuffix(p, ".js") {
			w.Header().Set("content-type", "text/javascript")
		}
		if strings.HasPrefix(p, "/images/") {
			images.ServeHTTP(w, r)
			return
		}
		files.ServeHTTP(w, r)
	})
}

// --- webtransport <-> node bridge ---

func dialBackend(header map[string]any) (net.Conn, error) {
	conn, err := net.Dial("unix", *backend)
	if err != nil {
		return nil, err
	}
	line, _ := json.Marshal(header)
	if _, err := conn.Write(append(line, '\n')); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

func bridgeSession(sess *webtransport.Session, sid int64) {
	ctx := sess.Context()
	control, err := dialBackend(map[string]any{"t": "session", "sid": sid, "remote": sess.RemoteAddr().String()})
	if err != nil {
		log.Printf("session %d: backend: %v", sid, err)
		sess.CloseWithError(1, "machine unavailable")
		return
	}

	var once sync.Once
	end := func() {
		once.Do(func() {
			control.Close()
			sess.CloseWithError(0, "")
		})
	}
	defer end()

	// node asks for streams over the control connection
	go func() {
		defer end()
		r := bufio.NewReader(control)
		for {
			line, err := r.ReadBytes('\n')
			if err != nil {
				return
			}
			var req struct {
				Open string `json:"open"`
				Tag  int64  `json:"tag"`
			}
			if json.Unmarshal(line, &req) != nil {
				continue
			}
			go openForNode(sess, sid, req.Open, req.Tag)
		}
	}()

	go func() {
		for {
			str, err := sess.AcceptUniStream(ctx)
			if err != nil {
				return
			}
			go func() {
				conn, err := dialBackend(map[string]any{"t": "uni", "sid": sid})
				if err != nil {
					str.CancelRead(1)
					return
				}
				io.Copy(conn, str)
				closeWrite(conn)
				// node closes when it has read everything
				io.Copy(io.Discard, conn)
				conn.Close()
			}()
		}
	}()

	for {
		str, err := sess.AcceptStream(ctx)
		if err != nil {
			return
		}
		go func() {
			conn, err := dialBackend(map[string]any{"t": "bidi", "sid": sid})
			if err != nil {
				str.CancelRead(1)
				str.CancelWrite(1)
				return
			}
			pipeBidi(str, conn)
		}()
	}
}

func openForNode(sess *webtransport.Session, sid int64, kind string, tag int64) {
	ctx, cancel := context.WithTimeout(sess.Context(), 10*time.Second)
	defer cancel()
	conn, err := dialBackend(map[string]any{"t": "opened", "sid": sid, "tag": tag})
	if err != nil {
		return
	}
	switch kind {
	case "uni":
		str, err := sess.OpenUniStreamSync(ctx)
		if err != nil {
			conn.Close()
			return
		}
		io.Copy(str, conn)
		str.Close()
		conn.Close()
	case "bidi":
		str, err := sess.OpenStreamSync(ctx)
		if err != nil {
			conn.Close()
			return
		}
		pipeBidi(str, conn)
	default:
		conn.Close()
	}
}

func pipeBidi(str *webtransport.Stream, conn net.Conn) {
	done := make(chan struct{}, 2)
	go func() {
		io.Copy(conn, str)
		closeWrite(conn)
		done <- struct{}{}
	}()
	go func() {
		io.Copy(str, conn)
		str.Close()
		done <- struct{}{}
	}()
	<-done
	<-done
	conn.Close()
}

func closeWrite(conn net.Conn) {
	if c, ok := conn.(*net.UnixConn); ok {
		c.CloseWrite()
	}
}

// --- certificates ---

func tlsConfig() (*tls.Config, [32]byte, string) {
	if *cert != "" {
		c, err := tls.LoadX509KeyPair(*cert, *key)
		if err != nil {
			log.Fatal(err)
		}
		leaf, _ := x509.ParseCertificate(c.Certificate[0])
		c.Leaf = leaf
		return &tls.Config{Certificates: []tls.Certificate{c}}, sha256.Sum256(c.Certificate[0]), spki(leaf)
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		log.Fatal(err)
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	host, _, _ := net.SplitHostPort(*listen)
	templ := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "v86 h3-edge"},
		NotBefore:    time.Now().Add(-time.Hour),
		// serverCertificateHashes accepts at most 14 days
		NotAfter:    time.Now().Add(13 * 24 * time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:    []string{"localhost"},
	}
	if ip := net.ParseIP(host); ip != nil {
		templ.IPAddresses = []net.IP{ip}
	} else if host != "" {
		templ.DNSNames = append(templ.DNSNames, host)
	}
	if ip := net.ParseIP("127.0.0.1"); ip != nil && host != "127.0.0.1" {
		templ.IPAddresses = append(templ.IPAddresses, ip)
	}
	der, err := x509.CreateCertificate(rand.Reader, templ, templ, &priv.PublicKey, priv)
	if err != nil {
		log.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv, Leaf: leaf}}},
		sha256.Sum256(der), spki(leaf)
}

func spki(c *x509.Certificate) string {
	h := sha256.Sum256(c.RawSubjectPublicKeyInfo)
	return base64.StdEncoding.EncodeToString(h[:])
}

func init() {
	log.SetOutput(os.Stderr)
	log.SetFlags(log.Ltime)
}
