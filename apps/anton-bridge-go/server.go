// HTTP surface: the control endpoints the Mac app and web view call, and the
// web proxy to the harness (SSE-safe streaming and WebSocket passthrough).
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

// Server owns the listening surface and the managed harness.
type Server struct {
	cfg     *Config
	harness *Harness
	started time.Time
	mux     *http.ServeMux
}

// NewServer builds the routes.
func NewServer(cfg *Config, harness *Harness) *Server {
	server := &Server{cfg: cfg, harness: harness, started: time.Now().UTC()}
	mux := http.NewServeMux()
	mux.HandleFunc("/bridge", server.controlPage)
	mux.HandleFunc("/bridge/", server.control)
	server.mux = mux
	return server
}

// Handler returns the root handler: control routes, then the web proxy.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if strings.HasPrefix(request.URL.Path, "/bridge") {
			s.mux.ServeHTTP(writer, request)
			return
		}
		s.proxyHarness(writer, request)
	})
}

func writeJSON(writer http.ResponseWriter, value any) {
	writer.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(writer).Encode(value)
}

func (s *Server) controlPage(writer http.ResponseWriter, _ *http.Request) {
	writer.Header().Set("content-type", "text/html; charset=utf-8")
	_, _ = io.WriteString(writer, "<!doctype html><title>Anton Bridge</title><h1>Anton Bridge</h1><p>Local controls are served by the desktop app; this page is the Go bridge's placeholder until the parity port completes (see PARITY.md).</p>")
}

// Status is the JSON the Mac app and `anton status` consume. Field shapes
// mirror the Bun bridge exactly.
func (s *Server) Status() map[string]any {
	running := s.harness.Running()
	contextHealthy := contextHealthy(s.cfg.ContextEndpoint)
	listening := "127.0.0.1"
	if s.cfg.LanEnabled {
		listening = "0.0.0.0"
	}
	return map[string]any{
		"bridge": map[string]any{
			"status":       "ok",
			"started_at":   s.started.Format(time.RFC3339Nano),
			"url":          fmt.Sprintf("http://antoncode.localhost:%d", s.cfg.BridgePort),
			"listening_on": fmt.Sprintf("%s:%d", listening, s.cfg.BridgePort),
			"lan_enabled":  s.cfg.LanEnabled,
		},
		"harness": map[string]any{
			"running":          running,
			"managed_by_bridge": running,
			"pid":              s.harness.PID(),
			"url":              fmt.Sprintf("http://127.0.0.1:%d", s.cfg.HarnessPort),
			"profile":          s.cfg.Profile,
			"root":             s.cfg.DshRoot,
			"entry":            s.cfg.HarnessEntry,
		},
		"context": map[string]any{
			"healthy":       contextHealthy,
			"endpoint":      s.cfg.ContextEndpoint,
			"configured_in": "ANTON_CONTEXT_ENDPOINT",
		},
		"pending_change": nil,
		"last_change":    nil,
	}
}

func contextHealthy(endpoint string) bool {
	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get(strings.TrimRight(endpoint, "/") + "/health")
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return response.StatusCode >= 200 && response.StatusCode < 500
}

// control dispatches the ported /bridge/api endpoints.
func (s *Server) control(writer http.ResponseWriter, request *http.Request) {
	path := strings.TrimSuffix(request.URL.Path, "/")
	switch {
	case path == "/bridge":
		s.controlPage(writer, request)
	case path == "/bridge/api/status" && request.Method == http.MethodGet:
		writeJSON(writer, s.Status())
	case (path == "/bridge/api/harness/start" || path == "/bridge/api/harness/restart") && request.Method == http.MethodPost:
		if path == "/bridge/api/harness/restart" {
			if err := s.harness.Stop(s.cfg); err != nil {
				writeJSON(writer, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		started, reused, err := s.harness.Start(s.cfg)
		if err != nil {
			writeJSON(writer, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(writer, map[string]any{"ok": true, "value": map[string]any{
			"started": started, "reused": reused, "status": s.Status(),
		}})
	case path == "/bridge/api/harness/stop" && request.Method == http.MethodPost:
		if err := s.harness.Stop(s.cfg); err != nil {
			writeJSON(writer, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(writer, map[string]any{"ok": true, "value": map[string]any{"stopped": true}})
	default:
		writeJSON(writer, map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":    "bridge/unported",
				"message": "this endpoint is not ported to the Go bridge yet; see PARITY.md",
			},
		})
	}
}

// proxyHarness forwards everything else to the harness, translating the
// public origin back to the private upstream origin. Streaming responses
// (SSE) flush through unbuffered; WebSocket upgrades pass through by
// hijacking both connections.
func (s *Server) proxyHarness(writer http.ResponseWriter, request *http.Request) {
	target, err := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", s.cfg.HarnessPort))
	if err != nil {
		http.Error(writer, "proxy target parse failed", http.StatusInternalServerError)
		return
	}
	if strings.EqualFold(request.Header.Get("upgrade"), "websocket") {
		s.proxyWebSocket(writer, request, target.Host)
		return
	}
	proxy := &httputil.ReverseProxy{
		Director: func(out *http.Request) {
			out.URL.Scheme = "http"
			out.URL.Host = target.Host
			if out.Header.Get("origin") != "" {
				out.Header.Set("origin", "http://127.0.0.1:"+fmt.Sprint(s.cfg.HarnessPort))
			}
			if referer := out.Header.Get("referer"); referer != "" {
				if refererURL, err := url.Parse(referer); err == nil {
					out.Header.Set("referer", target.Scheme+"://"+target.Host+refererURL.RequestURI())
				} else {
					out.Header.Del("referer")
				}
			}
			out.Header.Del("x-forwarded-host")
		},
		FlushInterval: 1 * time.Millisecond,
	}
	proxy.ServeHTTP(writer, request)
}

// proxyWebSocket pipes a hijacked upgrade bidirectionally to the harness.
func (s *Server) proxyWebSocket(writer http.ResponseWriter, request *http.Request, host string) {
	upstreamConn, err := net.Dial("tcp", host)
	if err != nil {
		http.Error(writer, "websocket upstream dial failed", http.StatusBadGateway)
		return
	}
	hijacker, ok := writer.(http.Hijacker)
	if !ok {
		http.Error(writer, "websocket hijack unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, clientBuffer, err := hijacker.Hijack()
	if err != nil {
		http.Error(writer, "websocket hijack failed", http.StatusInternalServerError)
		return
	}
	defer clientConn.Close()
	out := request.Clone(request.Context())
	out.URL = &url.URL{Host: host, Path: request.URL.Path, RawQuery: request.URL.RawQuery}
	out.RequestURI = request.RequestURI
	out.Header.Del("x-forwarded-host")
	if err := out.Write(upstreamConn); err != nil {
		_ = upstreamConn.Close()
		return
	}
	errc := make(chan error, 2)
	go func() { _, err := io.Copy(upstreamConn, clientBuffer); errc <- err; _ = upstreamConn.Close() }()
	go func() { _, err := io.Copy(clientConn, upstreamConn); errc <- err; _ = clientConn.Close() }()
	<-errc
}
