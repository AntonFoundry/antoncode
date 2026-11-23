// Harness lifecycle: spawn, readiness, stop, and restart — with the same
// environment contract and kill ladder the Bun bridge uses.
package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Harness is one managed child process.
type Harness struct {
	mu        sync.Mutex
	cmd       *exec.Cmd
	launchErr error
}

// Start spawns the harness once; a live child is reused. The mutex guards
// only the child handle — readiness polling runs outside it, because the
// poll reads Running().
func (h *Harness) Start(cfg *Config) (started bool, reused bool, err error) {
	h.mu.Lock()
	if h.cmd != nil && h.cmd.Process != nil && h.cmd.ProcessState == nil {
		h.mu.Unlock()
		return false, true, nil
	}
	h.mu.Unlock()
	if _, err := os.Stat(cfg.HarnessEntry); err != nil {
		return false, false, fmt.Errorf("harness entry missing at %s: %w", cfg.HarnessEntry, err)
	}
	cmd := exec.Command(cfg.NodeBinary, cfg.HarnessEntry, "--profile", cfg.Profile, "--port", strconv.Itoa(cfg.HarnessPort), "--no-open")
	cmd.Dir = cfg.DshRoot
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	env := os.Environ()
	env = append(env,
		"ANTON_NATIVE_CONSENT_STDIN="+map[bool]string{true: "1", false: ""}[cfg.ConsentStdinWrite],
		"ANTON_CONTEXT_ENDPOINT="+cfg.ContextEndpoint,
		"ANTON_CONTEXT_API_KEY="+cfg.ContextAPIKey,
		"DSH_HOME="+cfg.DshHome,
	)
	// The Console plugin reads its key login from this environment name; an
	// entry under the console route's own reference wins over the stored
	// workspace sign-in until it is removed.
	if token := storedCredentialRef(cfg.DshHome, "OPENCODE_CONSOLE_TOKEN"); token != "" {
		env = append(env, "OPENCODE_API_KEY="+token)
	}
	cmd.Env = env
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return false, false, err
	}
	if err := cmd.Start(); err != nil {
		return false, false, err
	}
	if cfg.ConsentStdinWrite {
		// The native consent key arrives as one line; the launcher wrote the
		// key through ANTON_LAUNCHER_CONSENT_KEY when the app launched us.
		if key := os.Getenv("ANTON_LAUNCHER_CONSENT_KEY"); key != "" {
			_, _ = io.WriteString(stdin, key+"\n")
		}
	}
	stdin.Close()
	h.mu.Lock()
	h.cmd = cmd
	h.mu.Unlock()
	go func() {
		_ = cmd.Wait()
	}()
	if !h.waitReady(cfg, 30*time.Second) {
		h.killNow()
		h.mu.Lock()
		if h.cmd == cmd {
			h.cmd = nil
		}
		h.mu.Unlock()
		return false, false, errors.New("DeepSeek Harness did not become ready within 30 seconds")
	}
	return true, false, nil
}

// Stop terminates the managed child (SIGTERM, then SIGKILL after the grace
// window) and waits until the old listener stopped accepting requests.
func (h *Harness) Stop(cfg *Config) error {
	h.mu.Lock()
	cmd := h.cmd
	h.mu.Unlock()
	if cmd == nil || cmd.Process == nil || cmd.ProcessState != nil {
		if harnessRunning(cfg) {
			return errors.New("Harness is running, but it was not started by this bridge. Stop it from its owning process first.")
		}
		return nil
	}
	h.killNow()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if !harnessRunning(cfg) {
			h.mu.Lock()
			if h.cmd == cmd {
				h.cmd = nil
			}
			h.mu.Unlock()
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("Harness did not stop accepting requests before restart")
}

// Running reports whether a managed child is alive.
func (h *Harness) Running() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cmd != nil && h.cmd.Process != nil && h.cmd.ProcessState == nil
}

// PID of the managed child, or 0.
func (h *Harness) PID() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cmd == nil || h.cmd.Process == nil {
		return 0
	}
	return h.cmd.Process.Pid
}

func (h *Harness) killNow() {
	h.mu.Lock()
	cmd := h.cmd
	h.mu.Unlock()
	if cmd == nil || cmd.Process == nil || cmd.ProcessState != nil {
		return
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cmd.ProcessState != nil {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
}

// waitReady polls the harness URL until it answers or the child exits.
func (h *Harness) waitReady(cfg *Config, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 2 * time.Second}
	for time.Now().Before(deadline) {
		if !h.Running() {
			return false
		}
		response, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/", cfg.HarnessPort))
		if err == nil {
			_ = response.Body.Close()
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	return false
}

// harnessRunning reports whether anything listens on the harness port.
func harnessRunning(cfg *Config) bool {
	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/", cfg.HarnessPort))
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return true
}

// storedCredentialRef reads one refs entry from the managed credential
// document, mirroring the Bun bridge's narrow parser (plain or single-quoted
// scalars under a top-level `refs:` map).
func storedCredentialRef(home string, ref string) string {
	raw, err := os.ReadFile(filepath.Join(home, ".credentials.yaml"))
	if err != nil {
		return ""
	}
	lines := strings.Split(string(raw), "\n")
	refsAt := -1
	for index, line := range lines {
		if strings.TrimRight(line, " \t\r") == "refs:" {
			refsAt = index
			break
		}
	}
	if refsAt == -1 {
		return ""
	}
	for index := refsAt + 1; index < len(lines); index++ {
		line := lines[index]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if !strings.HasPrefix(line, "  ") {
			break
		}
		entry := strings.SplitN(trimmed, ":", 2)
		if len(entry) != 2 || entry[0] != ref {
			continue
		}
		value := strings.TrimSpace(entry[1])
		if len(value) >= 2 && value[0] == '\'' && value[len(value)-1] == '\'' {
			value = strings.ReplaceAll(value[1:len(value)-1], "''", "'")
		} else if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
			value = strings.ReplaceAll(value[1:len(value)-1], "\\\"", "\"")
		}
		if value != "" {
			return value
		}
		return ""
	}
	return ""
}
