//go:build !windows

package backend

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestListPrintersCachesAndServesStale(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "lpstat")
	write := func(body string) {
		if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write("#!/bin/sh\ncase \"$1\" in\n  -e) echo Bixolon ;;\n  -d) echo 'system default destination: Bixolon' ;;\n  -v) echo 'device for Bixolon: usb://BIXOLON/SRP-350III' ;;\nesac\n")
	// Keep only the fake command on PATH: after it is removed the refresh must fail
	// (a system lpstat would otherwise answer successfully with no printers).
	t.Setenv("PATH", dir)
	// The process environment cache may have been populated by another test.
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	b := &cupsBackend{}
	list, err := b.ListPrinters(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Name != "Bixolon" || !list[0].IsDefault {
		t.Fatalf("printers = %#v", list)
	}

	// A second call is served from the cache even with the command gone.
	if err := os.Remove(script); err != nil {
		t.Fatal(err)
	}
	list, err = b.ListPrinters(context.Background())
	if err != nil || len(list) != 1 {
		t.Fatalf("cached list = %#v, err = %v", list, err)
	}

	// An expired cache with a failed refresh keeps the last known list, so a
	// transient lpstat failure does not empty the printer wizard.
	b.printersMu.Lock()
	b.printersAt = time.Now().Add(-2 * cupsPrinterTTL)
	b.printersMu.Unlock()
	list, err = b.ListPrinters(context.Background())
	if err != nil {
		t.Fatalf("stale refresh failed: %v", err)
	}
	if len(list) != 1 || list[0].Name != "Bixolon" {
		t.Fatalf("stale list = %#v", list)
	}
	b.printersMu.Lock()
	done := b.refreshDone
	b.printersMu.Unlock()
	if done != nil {
		<-done
	}
}

// The /v1/health probe gives up after 300 ms while a shared refresh is still
// running. With a previous list, the probe must count those printers instead of
// reporting zero (M17.4).
func TestListPrintersServesStaleWhenTheWaiterDeadlineExpires(t *testing.T) {
	done := make(chan struct{})
	b := &cupsBackend{
		printers:    []Printer{{Name: "Bixolon", IsDefault: true}},
		printersAt:  time.Now().Add(-2 * cupsPrinterTTL),
		refreshing:  true,
		refreshDone: done,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	list, err := b.ListPrinters(ctx)
	close(done)
	if err != nil {
		t.Fatalf("stale waiter returned an error: %v", err)
	}
	if len(list) != 1 || list[0].Name != "Bixolon" {
		t.Fatalf("stale list = %#v", list)
	}
}

func TestListPrintersServesStaleWhenItsOwnRefreshIsSlow(t *testing.T) {
	original := cupsRun
	defer func() { cupsRun = original }()
	release := make(chan struct{})
	cupsRun = func(ctx context.Context, _ string, _ ...string) (string, error) {
		<-release
		return "", ctx.Err()
	}
	b := &cupsBackend{
		printers:   []Printer{{Name: "Bixolon"}},
		printersAt: time.Now().Add(-2 * cupsPrinterTTL),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer cancel()
	list, err := b.ListPrinters(ctx)
	if err != nil {
		t.Fatalf("stale leader returned an error: %v", err)
	}
	if len(list) != 1 || list[0].Name != "Bixolon" {
		t.Fatalf("stale list = %#v", list)
	}
	b.printersMu.Lock()
	done := b.refreshDone
	b.printersMu.Unlock()
	close(release)
	if done != nil {
		<-done
	}
}

// `lpstat -d` and `lpstat -v` are independent; both must be in flight together
// so a slow CUPS daemon does not cost two sequential timeouts (M17.4).
func TestEnumerateRunsDefaultAndDevicesConcurrently(t *testing.T) {
	original := cupsRun
	defer func() { cupsRun = original }()
	started := make(chan string, 2)
	release := make(chan struct{})
	cupsRun = func(_ context.Context, _ string, args ...string) (string, error) {
		switch args[0] {
		case "-e":
			return "Bixolon\n", nil
		case "-d":
			started <- "d"
			<-release
			return "system default destination: Bixolon\n", nil
		case "-v":
			started <- "v"
			<-release
			return "device for Bixolon: usb://BIXOLON/SRP-350III\n", nil
		}
		return "", nil
	}
	type result struct {
		list []Printer
		err  error
	}
	got := make(chan result, 1)
	go func() {
		list, err := (&cupsBackend{}).enumerate(context.Background())
		got <- result{list: list, err: err}
	}()
	seen := map[string]bool{}
	for len(seen) < 2 {
		select {
		case name := <-started:
			seen[name] = true
		case <-time.After(time.Second):
			close(release)
			t.Fatalf("commands did not run concurrently: saw %v", seen)
		}
	}
	close(release)
	res := <-got
	if res.err != nil {
		t.Fatal(res.err)
	}
	if len(res.list) != 1 || res.list[0].Name != "Bixolon" ||
		!res.list[0].IsDefault || res.list[0].Port != "usb://BIXOLON/SRP-350III" {
		t.Fatalf("printers = %#v", res.list)
	}
}

func TestCupsPrintUsesValidatedDimensionsAndReleasesThePayload(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "lp-args")
	script := filepath.Join(dir, "lp")
	body := "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > " + argsFile +
		"\necho 'request id is Bixolon-42 (1 file(s))'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	// The data is not a PNG: the manager already validated the header and passed
	// the dimensions, so CUPS must not decode it again (L11).
	job := &Job{
		ID:          "job-1",
		Printer:     "Bixolon",
		Mode:        "driver",
		Encoding:    "png",
		PaperMM:     80,
		WidthDots:   576,
		Data:        []byte("not a png"),
		ImageWidth:  576,
		ImageHeight: 2030,
	}
	spoolID, err := (&cupsBackend{}).Print(context.Background(), job)
	if err != nil {
		t.Fatal(err)
	}
	if spoolID != "Bixolon-42" {
		t.Fatalf("spool id = %q", spoolID)
	}
	if job.Data != nil {
		t.Fatal("the encoded payload stayed referenced after spooling")
	}
	data, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	args := string(data)
	for _, want := range []string{"natural-scaling=100", "ppi=203", "media=Custom.80x254mm", "Bikri job-1"} {
		if !strings.Contains(args, want) {
			t.Fatalf("lp arguments %q missing %q", args, want)
		}
	}
}

func TestCachedPrintersStartsBackgroundRefreshWhenExpired(t *testing.T) {
	original := cupsRun
	defer func() { cupsRun = original }()
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	cupsRun = func(_ context.Context, _ string, args ...string) (string, error) {
		once.Do(func() { close(started) })
		<-release
		switch args[0] {
		case "-e":
			return "NewQueue\n", nil
		case "-d":
			return "system default destination: NewQueue\n", nil
		case "-v":
			return "device for NewQueue: usb://NEW/QUEUE\n", nil
		}
		return "", nil
	}
	b := &cupsBackend{
		printers:   []Printer{{Name: "OldQueue"}},
		printersAt: time.Now().Add(-2 * cupsPrinterTTL),
	}
	list, ok := b.CachedPrinters()
	if !ok || len(list) != 1 || list[0].Name != "OldQueue" {
		t.Fatalf("cached list = %#v, ok = %v", list, ok)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("expired CachedPrinters did not start a refresh")
	}
	close(release)
	deadline := time.Now().Add(time.Second)
	for {
		b.printersMu.Lock()
		refreshing := b.refreshing
		got := clonePrinters(b.printers)
		b.printersMu.Unlock()
		if !refreshing && len(got) == 1 && got[0].Name == "NewQueue" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("browser refresh did not publish new list: refreshing=%v list=%#v", refreshing, got)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestCupsPrintSingleRawJobUsesStdin(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "lp-args")
	stdinFile := filepath.Join(dir, "lp-stdin")
	script := filepath.Join(dir, "lp")
	body := "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > " + argsFile +
		"\ncat > " + stdinFile + "\necho 'request id is Bixolon-77 (1 file(s))'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil
	job := &Job{
		ID:      "raw-1",
		Printer: "Bixolon",
		Mode:    "raw",
		Copies:  1,
		Data:    []byte("escpos-bytes"),
	}
	spoolID, err := (&cupsBackend{}).Print(context.Background(), job)
	if err != nil {
		t.Fatal(err)
	}
	if spoolID != "Bixolon-77" {
		t.Fatalf("spool id = %q", spoolID)
	}
	data, err := os.ReadFile(stdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "escpos-bytes" {
		t.Fatalf("stdin = %q", data)
	}
	args, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(args), "bikri-print-") || strings.Contains(string(args), "\n--\n") {
		t.Fatalf("single raw job still referenced a temp file: %q", args)
	}
	if job.Data != nil {
		t.Fatal("payload stayed referenced after spooling")
	}
}

func TestCupsPrintRepeatsRawCopiesInStdin(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "lp-args")
	stdinFile := filepath.Join(dir, "lp-stdin")
	script := filepath.Join(dir, "lp")
	body := "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > " + argsFile +
		"\ncat > " + stdinFile + "\necho 'request id is Bixolon-78 (1 file(s))'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil
	job := &Job{
		ID:      "raw-2",
		Printer: "Bixolon",
		Mode:    "raw",
		Copies:  2,
		Data:    []byte("escpos-bytes"),
	}
	spoolID, err := (&cupsBackend{}).Print(context.Background(), job)
	if err != nil {
		t.Fatal(err)
	}
	if spoolID != "Bixolon-78" {
		t.Fatalf("spool id = %q", spoolID)
	}
	stdin, err := os.ReadFile(stdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(stdin) != "escpos-bytesescpos-bytes" {
		t.Fatalf("stdin = %q", stdin)
	}
	args, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "-n\n1\n") {
		t.Fatalf("raw copies were not repeated explicitly: %q", args)
	}
}

func TestParseQueueNames(t *testing.T) {
	got := parseQueueNames("Bixolon\n\nOffice  \n")
	if len(got) != 2 || got[0] != "Bixolon" || got[1] != "Office" {
		t.Fatalf("names = %#v", got)
	}
}

func TestParseDefaultQueue(t *testing.T) {
	got := parseDefaultQueue("system default destination: Bixolon\n")
	if got != "Bixolon" {
		t.Fatalf("default = %q", got)
	}
}

func TestParseDevices(t *testing.T) {
	devices := parseDevices("device for Bixolon: usb://BIXOLON/SRP-350III\ndevice for Office: ipp://printer.local/ipp/print\n")
	if devices["Bixolon"] != "usb://BIXOLON/SRP-350III" {
		t.Fatalf("devices = %#v", devices)
	}
	if devices["Office"] != "ipp://printer.local/ipp/print" {
		t.Fatalf("devices = %#v", devices)
	}
}

func TestParseRequestID(t *testing.T) {
	if got := parseRequestID("request id is Bixolon-42 (1 file(s))\n"); got != "Bixolon-42" {
		t.Fatalf("request id = %q", got)
	}
	if got := parseRequestID("no id here"); got != "" {
		t.Fatalf("request id = %q", got)
	}
}

func TestCupsEnvForcesCLocale(t *testing.T) {
	env := cupsEnv([]string{"HOME=/home/shop", "LANG=ur_PK.UTF-8", "LC_ALL=ur_PK.UTF-8", "PATH=/usr/bin"})
	var localeAll, lang int
	for _, entry := range env {
		switch entry {
		case "LC_ALL=C":
			localeAll++
		case "LANG=C":
			lang++
		case "LANG=ur_PK.UTF-8", "LC_ALL=ur_PK.UTF-8":
			t.Fatalf("localized locale survived: %#v", env)
		}
	}
	if localeAll != 1 || lang != 1 {
		t.Fatalf("locale entries = %#v", env)
	}
	if env[len(env)-1] != "LANG=C" || env[len(env)-2] != "LC_ALL=C" {
		t.Fatalf("locale entries are not last: %#v", env)
	}
}

func TestSpoolIDPatternRejectsOptions(t *testing.T) {
	for _, id := range []string{
		"-a", "--all", "-1", "-queue-1", "Bixolon", "Bixolon-x", "Bixolon-1;rm",
		"Bixolon-", "-", "", "Bixolon-1\n",
	} {
		if spoolIDPattern.MatchString(id) {
			t.Fatalf("unsafe spool id accepted: %q", id)
		}
	}
	for _, id := range []string{
		"Bixolon-42",
		"Office_1-7",
		"queue.name-123",
		".hidden-9",
		"a-1",
		"Brother_HL+2350-42",
		"کاؤنٹر-7",
	} {
		if !spoolIDPattern.MatchString(id) {
			t.Fatalf("valid spool id rejected: %q", id)
		}
	}
}

func TestSpoolIDPatternRejectsControlCharacters(t *testing.T) {
	codes := make([]byte, 0, 0x21)
	for code := 0x00; code <= 0x1f; code++ {
		codes = append(codes, byte(code))
	}
	codes = append(codes, 0x7f)
	for _, code := range codes {
		control := string(code)
		for _, id := range []string{
			control + "Bixolon-42",
			"Bix" + control + "olon-42",
			"Bixolon" + control + "-42",
		} {
			if spoolIDPattern.MatchString(id) {
				t.Fatalf("control character %#x accepted in %q", code, id)
			}
		}
	}
}

func TestClonePrintersKeepsEmptyNonNil(t *testing.T) {
	if list := clonePrinters(nil); list != nil {
		t.Fatalf("nil source = %#v, want nil", list)
	}
	if list := clonePrinters([]Printer{}); list == nil || len(list) != 0 {
		t.Fatalf("empty source = %#v, want non-nil empty", list)
	}
}

// A zero-printer cache expired and the leader's refresh failed while a waiter
// was blocked. The waiter must serve the cached [] (like the leader) instead of
// treating it as "no cache" and returning 502.
func TestListPrintersWaiterKeepsEmptyCacheOnFailedRefresh(t *testing.T) {
	b := &cupsBackend{
		printers:    []Printer{},
		printersAt:  time.Now().Add(-2 * cupsPrinterTTL),
		refreshing:  true,
		refreshDone: make(chan struct{}),
		refreshErr:  &Error{Code: "CUPS_UNAVAILABLE", Message: "lpstat failed"},
	}
	type result struct {
		list []Printer
		err  error
	}
	got := make(chan result, 1)
	go func() {
		list, err := b.ListPrinters(context.Background())
		got <- result{list: list, err: err}
	}()
	// Let the waiter observe the in-flight refresh, then publish the failure.
	time.Sleep(10 * time.Millisecond)
	close(b.refreshDone)
	res := <-got
	if res.err != nil {
		t.Fatalf("waiter returned an error: %v", res.err)
	}
	if res.list == nil {
		t.Fatal("waiter received a nil list")
	}
	if len(res.list) != 0 {
		t.Fatalf("waiter list = %#v", res.list)
	}
}

// OpenPrinting/Apple CUPS `cancel` has no `--` end-of-options marker: `cancel --
// Bixolon-42` fails with "unknown option '-'", so every DELETE /v1/jobs/{id} on
// Linux and macOS returned 502 before this fix.
func TestCancelPassesTheSpoolIDWithoutAnOptionTerminator(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "cancel-args")
	script := filepath.Join(dir, "cancel")
	body := "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > " + argsFile + "\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	b := &cupsBackend{}
	if err := b.Cancel(context.Background(), "Bixolon", "Bixolon-42"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(data)); got != "Bixolon-42" {
		t.Fatalf("cancel arguments = %q, want just the spool id", got)
	}
}

// An id that starts with a hyphen must be rejected before any command runs.
func TestCancelRejectsAnOptionLikeSpoolID(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "cancel-ran")
	script := filepath.Join(dir, "cancel")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n: > "+marker+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	b := &cupsBackend{}
	if err := b.Cancel(context.Background(), "Bixolon", "-a"); err == nil {
		t.Fatal("an option-like spool id was accepted")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("cancel ran with an unsafe spool id")
	}
}

func TestContainsJob(t *testing.T) {
	if !containsJob("Bixolon-42 user 1024 Wed\n", "Bixolon-42") {
		t.Fatal("job not found")
	}
	if containsJob("Bixolon-41 user 1024 Wed\n", "Bixolon-42") {
		t.Fatal("wrong job found")
	}
}

func TestDriverGeometryKeepsTheDotGrid(t *testing.T) {
	ppi, media, ok := driverGeometry(576, 2030, 80)
	if !ok || ppi != 203 || media != "Custom.80x254mm" {
		t.Fatalf("80 mm geometry = %d, %q, %v", ppi, media, ok)
	}
	ppi, media, ok = driverGeometry(384, 1600, 58)
	if !ok || ppi != 203 || media != "Custom.58x200mm" {
		t.Fatalf("58 mm geometry = %d, %q, %v", ppi, media, ok)
	}
	// 512-dot 80 mm (42-column) profile spans the same 72 mm printable area.
	ppi, media, ok = driverGeometry(512, 2030, 80)
	if !ok || ppi != 181 || media != "Custom.80x285mm" {
		t.Fatalf("80 mm 512-dot geometry = %d, %q, %v", ppi, media, ok)
	}
	ppi, media, ok = driverGeometry(1240, 1754, 210)
	if !ok || ppi != 151 || media != "iso_a4_210x297mm" {
		t.Fatalf("A4 geometry = %d, %q, %v", ppi, media, ok)
	}
	// Unknown paper falls back to the 80 mm default, missing dots disable it.
	if _, media, ok := driverGeometry(576, 2030, 0); !ok || media != "Custom.80x254mm" {
		t.Fatalf("default paper media = %q, %v", media, ok)
	}
	if _, _, ok := driverGeometry(0, 2030, 80); ok {
		t.Fatal("missing width produced geometry")
	}
	// Implausible ppi falls back to a 203 dpi head.
	if ppi, _, ok := driverGeometry(2048, 2030, 80); !ok || ppi != 203 {
		t.Fatalf("fallback ppi = %d, %v", ppi, ok)
	}
}

func TestCupsDriverArgsAreNotPageRelative(t *testing.T) {
	// `scaling=100` is page-relative and distorts receipts; the driver path must
	// keep the image at its real ppi and give CUPS a page tall enough for it.
	args := strings.Join(cupsDriverArgs(Job{WidthDots: 576, PaperMM: 80}, 2030), " ")
	want := "-o natural-scaling=100 -o ppi=203 -o media=Custom.80x254mm"
	if args != want {
		t.Fatalf("driver args = %q, want %q", args, want)
	}
	if got := strings.Join(cupsDriverArgs(Job{WidthDots: 0, PaperMM: 80}, 0), " "); got != "-o natural-scaling=100" {
		t.Fatalf("fallback args = %q", got)
	}
	// A4 must fit the sheet to the PPD imageable area, not print at 151 ppi.
	a4 := strings.Join(
		cupsDriverArgs(Job{WidthDots: 1240, PaperMM: 210}, 1754),
		" ",
	)
	if a4 != "-o fit-to-page -o media=iso_a4_210x297mm" {
		t.Fatalf("A4 driver args = %q", a4)
	}
}

func TestQueueFault(t *testing.T) {
	cases := []struct {
		out  string
		code string
	}{
		{"printer Bixolon disabled since Mon 17 Nov 2025 - out of paper\n", "PAPER_OUT"},
		{"printer Bixolon disabled since Mon 17 Nov 2025 - media-empty\n", "PAPER_OUT"},
		{"printer Bixolon disabled since Mon 17 Nov 2025 - reason unknown\n", "PRINTER_OFFLINE"},
		{"printer Bixolon is idle.  enabled since Mon 17 Nov 2025\n", ""},
		{"printer Bixolon now printing Bixolon-42.  enabled since Mon 17 Nov 2025\n", ""},
	}
	for _, tc := range cases {
		code, _ := queueFault(tc.out)
		if code != tc.code {
			t.Fatalf("queueFault(%q) = %q, want %q", tc.out, code, tc.code)
		}
	}
}

// A caller with a short deadline (the /v1/health probe) must not cancel the
// refresh a 30 s print job is waiting on.
func TestListPrintersRefreshOutlivesTheFirstCaller(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "lpstat")
	body := "#!/bin/sh\nsleep 0.15\ncase \"$1\" in\n  -e) echo Bixolon ;;\n  -d) echo 'system default destination: Bixolon' ;;\n  -v) echo 'device for Bixolon: usb://BIXOLON/SRP-350III' ;;\nesac\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	b := &cupsBackend{}
	short, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := b.ListPrinters(short); err == nil {
		t.Fatal("the short-deadline caller did not time out")
	}
	list, err := b.ListPrinters(context.Background())
	if err != nil {
		t.Fatalf("refresh failed after the first caller left: %v", err)
	}
	if len(list) != 1 || list[0].Name != "Bixolon" {
		t.Fatalf("printers = %#v", list)
	}
}

func TestListPrintersWaitsForFreshListOnExpiredCache(t *testing.T) {
	original := cupsRun
	defer func() { cupsRun = original }()
	var mu sync.Mutex
	name := "Old"
	cupsRun = func(_ context.Context, _ string, args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		switch args[0] {
		case "-e":
			return name + "\n", nil
		case "-d":
			return "", nil
		case "-v":
			return "", nil
		}
		return "", nil
	}
	b := &cupsBackend{}
	list, err := b.ListPrinters(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "Old" {
		t.Fatalf("initial list = %#v, err = %v", list, err)
	}
	mu.Lock()
	name = "New"
	mu.Unlock()
	b.printersMu.Lock()
	b.printersAt = time.Now().Add(-2 * cupsPrinterTTL)
	b.printersMu.Unlock()
	list, err = b.ListPrinters(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Name != "New" {
		t.Fatalf("expired cache returned stale list = %#v, want New", list)
	}
}

func TestListPrintersJoiningWaiterReceivesRefreshedList(t *testing.T) {
	done := make(chan struct{})
	b := &cupsBackend{
		printers:    []Printer{{Name: "Old"}},
		printersAt:  time.Now().Add(-2 * cupsPrinterTTL),
		refreshing:  true,
		refreshDone: done,
	}
	go func() {
		time.Sleep(10 * time.Millisecond)
		b.printersMu.Lock()
		b.printers = []Printer{{Name: "New"}}
		b.printersAt = time.Now()
		b.refreshErr = nil
		b.refreshing = false
		b.refreshDone = nil
		close(done)
		b.printersMu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	list, err := b.ListPrinters(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Name != "New" {
		t.Fatalf("joined list = %#v, want New", list)
	}
}

func TestCupsPrintMultiPagePassesAllFilesInOneCommand(t *testing.T) {
	dir := t.TempDir()
	argsFile := filepath.Join(dir, "lp-args")
	script := filepath.Join(dir, "lp")
	body := "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done > " + argsFile +
		"\necho 'request id is Office-88 (2 file(s))'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	cupsEnvOnce = sync.Once{}
	cupsEnvCache = nil

	job := &Job{
		ID:        "job-a4-2p",
		Printer:   "Office",
		Mode:      "driver",
		Encoding:  "png",
		PaperMM:   210,
		WidthDots: 1240,
		Pages:     [][]byte{[]byte("page1"), []byte("page2")},
		PageSizes: [][2]int{{1240, 1754}, {1240, 1754}},
	}
	spoolID, err := (&cupsBackend{}).Print(context.Background(), job)
	if err != nil {
		t.Fatal(err)
	}
	if spoolID != "Office-88" {
		t.Fatalf("spool id = %q", spoolID)
	}
	for i, p := range job.Pages {
		if p != nil {
			t.Fatalf("page %d stayed referenced after spooling", i)
		}
	}
	raw, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 3 || lines[len(lines)-3] != "--" || !strings.HasSuffix(lines[len(lines)-2], ".png") || !strings.HasSuffix(lines[len(lines)-1], ".png") {
		t.Fatalf("expected '-- page1.png page2.png' at tail of lp args, got %#v", lines)
	}
}
