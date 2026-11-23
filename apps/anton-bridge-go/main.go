// Anton bridge (Go) — phase 1 entry point.
//
// Serves the bridge port with the core contract: status, harness lifecycle,
// and the web proxy. Endpoints not yet ported answer bridge/unported so a
// caller fails loud instead of silently losing a surface.
package main

import (
	"fmt"
	"net/http"
	"os"
)

func main() {
	cfg, _, err := ReadConfig()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	harness := &Harness{}
	server := NewServer(cfg, harness)
	if cfg.AutoStart {
		if _, reused, err := harness.Start(cfg); err != nil {
			fmt.Fprintln(os.Stderr, "harness start failed:", err)
		} else if reused {
			fmt.Fprintln(os.Stderr, "Using an already-running DeepSeek Harness instance")
		} else {
			fmt.Fprintln(os.Stderr, "DeepSeek Harness started by Anton Bridge (go)")
		}
	}
	address := fmt.Sprintf("127.0.0.1:%d", cfg.BridgePort)
	if cfg.LanEnabled {
		address = fmt.Sprintf("0.0.0.0:%d", cfg.BridgePort)
	}
	fmt.Fprintf(os.Stderr, "Anton Bridge (go) listening at %s\n", address)
	if err := http.ListenAndServe(address, server.Handler()); err != nil {
		fmt.Fprintln(os.Stderr, "bridge server failed:", err)
		os.Exit(1)
	}
}
