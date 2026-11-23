// Anton bridge (Go): the control plane the Mac app and web view talk to.
//
// Phase 1 of the Go port of the Bun bridge. It owns the core loop —
// configuration, harness lifecycle, status, and the web proxy — with the
// exact env and endpoint contract the Bun bridge serves today. Surfaces not
// yet ported (LAN pairing, consent challenges, mail signing, notify, chrome,
// busy gate, engine restart flag) are listed in PARITY.md; run it only when
// those are not needed, or keep the Bun bridge as the default.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Config is the bridge runtime configuration, resolved from bridge.json with
// environment overrides, mirroring the Bun bridge's resolution order.
type Config struct {
	BridgePort        int
	HarnessPort       int
	LanEnabled        bool
	DshRoot           string
	DshHome           string
	NodeBinary        string
	HarnessEntry      string
	Profile           string
	ContextEndpoint   string
	ContextAPIKey     string
	AutoStart         bool
	InstallCLI        bool
	AutoRepair        bool
	ConsentStdinWrite bool
}

// ReadConfig resolves the runtime configuration the same way the Bun bridge
// does: bridge.json (path from ANTON_BRIDGE_CONFIG) supplies file facts, and
// ANTON_* environment overrides win per field.
func ReadConfig() (*Config, string, error) {
	configPath := envOr("ANTON_BRIDGE_CONFIG", "")
	cfg := &Config{Profile: "web"}
	var file map[string]any
	if configPath != "" {
		raw, err := os.ReadFile(configPath)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, configPath, fmt.Errorf("read bridge config: %w", err)
		}
		if err == nil {
			if err := json.Unmarshal(raw, &file); err != nil {
				return nil, configPath, fmt.Errorf("parse bridge config: %w", err)
			}
		}
	}
	pick := func(name string, fileKey string) string {
		if v := os.Getenv(name); v != "" {
			return v
		}
		if fileKey != "" {
			if raw, ok := file[fileKey]; ok {
				if s, ok := raw.(string); ok && s != "" {
					return s
				}
			}
		}
		return ""
	}
	boolEnv := func(name string, fileKey string) bool {
		v := strings.ToLower(pick(name, fileKey))
		if v == "" {
			return file[func() string { if fileKey == "" { return "\x00" }; return fileKey }()] == true
		}
		return v == "1" || v == "true" || v == "yes"
	}
	cfg.BridgePort = intEnv(pick("ANTON_BRIDGE_PORT", "port"), 3742)
	cfg.HarnessPort = intEnv(pick("ANTON_HARNESS_PORT", "harness_port"), 3080)
	cfg.LanEnabled = boolEnv("ANTON_BRIDGE_LAN", "lan_enabled")
	cfg.DshRoot = pick("ANTON_DSH_ROOT", "dsh_root")
	cfg.DshHome = pick("ANTON_DSH_HOME", "dsh_home")
	cfg.NodeBinary = pick("ANTON_NODE_BINARY", "node_binary")
	cfg.HarnessEntry = pick("ANTON_HARNESS_ENTRY", "harness_entry")
	cfg.ContextEndpoint = pick("ANTON_CONTEXT_ENDPOINT", "context_endpoint")
	cfg.ContextAPIKey = pick("ANTON_CONTEXT_API_KEY", "context_api_key")
	cfg.AutoStart = boolEnv("ANTON_AUTO_START", "auto_start")
	cfg.InstallCLI = boolEnv("ANTON_INSTALL_CLI", "install_cli")
	cfg.AutoRepair = boolEnv("ANTON_AUTO_REPAIR", "auto_repair")
	cfg.ConsentStdinWrite = os.Getenv("ANTON_NATIVE_CONSENT_STDIN") == "1"
	if cfg.DshRoot == "" {
		return nil, configPath, errors.New("anton-bridge-go: no harness root (set ANTON_DSH_ROOT)")
	}
	if cfg.HarnessEntry == "" {
		cfg.HarnessEntry = filepath.Join(cfg.DshRoot, "apps", "cli", "lib", "bin.js")
	}
	if cfg.NodeBinary == "" {
		if bundled := filepath.Join(cfg.DshRoot, "node", "bin", "node"); fileExists(bundled) {
			cfg.NodeBinary = bundled
		} else {
			cfg.NodeBinary = "node"
		}
	}
	if cfg.DshHome == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, configPath, err
		}
		cfg.DshHome = filepath.Join(home, ".anton", "dsh")
	}
	if cfg.ContextEndpoint == "" {
		return nil, configPath, errors.New("anton-bridge-go: no context endpoint (set ANTON_CONTEXT_ENDPOINT)")
	}
	return cfg, configPath, nil
}

func intEnv(value string, fallback int) int {
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < 1 || parsed > 65535 {
		return fallback
	}
	return parsed
}

func envOr(name string, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// readyClient polls the harness URL until it answers.
func readyClient() *http.Client {
	return &http.Client{Timeout: 2 * time.Second}
}
