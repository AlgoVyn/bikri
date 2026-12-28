//go:build !windows

package backend

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// cupsBackend talks to CUPS with the standard command-line tools. It works on
// Linux and macOS and never needs root: the agent runs as the logged-in user and
// CUPS policy decides whether that user may print.
type cupsBackend struct {
	printersMu  sync.Mutex
	printers    []Printer
	printersAt  time.Time
	refreshing  bool
	refreshDone chan struct{}
	refreshErr  error
}

// CUPS enumeration runs three lpstat commands; a 45 s TTL with
// stale-while-revalidate prevents submit and health calls from stalling on lpstat.
const cupsPrinterTTL = 45 * time.Second

// cupsRefreshTimeout bounds a shared refresh. It runs independently of the
// caller that started it (see ListPrinters): `/v1/health` leads with a 300 ms
// deadline while a 30 s print job may be waiting on the same singleflight.
const cupsRefreshTimeout = 15 * time.Second

var (
	requestIDPattern = regexp.MustCompile(`request id is (\S+)`)
	// CUPS `cancel` has no end-of-options marker (`cancel -- id` fails with
	// "unknown option '-'"), so the queue part cannot start with a hyphen and must
	// not contain whitespace, `/` or `#`. Unicode and `+` queue names are valid.
	// ASCII controls (including ESC, TAB and DEL) are rejected as defense in depth:
	// the id comes from `lp` stdout, but it must never reach a terminal.
	spoolIDPattern = regexp.MustCompile(`^[^\s/#\x00-\x08\x0b\x0e-\x1f\x7f-][^\s/#\x00-\x08\x0b\x0e-\x1f\x7f]*-[0-9]+$`)
)

func (b *cupsBackend) ListPrinters(ctx context.Context) ([]Printer, error) {
	// `/v1/jobs` verifies the requested queue, and health/printers/diagnostics
	// each list again. One refresh serves every waiter, and a transient lpstat
	// failure keeps the last known list instead of emptying the wizard.
	b.printersMu.Lock()
	if b.printers != nil && time.Since(b.printersAt) < cupsPrinterTTL {
		list := clonePrinters(b.printers)
		b.printersMu.Unlock()
		return list, nil
	}
	if b.refreshing {
		done := b.refreshDone
		hasStale := b.printers != nil
		stale := clonePrinters(b.printers)
		b.printersMu.Unlock()
		list, refreshErr, waitErr := b.wait(ctx, done)
		if waitErr != nil {
			if hasStale {
				return stale, nil
			}
			return nil, waitErr
		}
		if refreshErr != nil {
			if hasStale {
				return stale, nil
			}
			return nil, refreshErr
		}
		return list, nil
	}
	b.refreshing = true
	b.refreshDone = make(chan struct{})
	done := b.refreshDone
	hasStale := b.printers != nil
	stale := clonePrinters(b.printers)
	b.printersMu.Unlock()

	// A refresh runs independently of the caller that started it: `/v1/health`
	// leads with a 300 ms deadline while a 30 s print job may be waiting on the
	// same singleflight. Inheriting the first caller's ctx failed the print job
	// when the health probe gave up.
	go func() {
		refreshCtx, cancel := context.WithTimeout(context.Background(), cupsRefreshTimeout)
		defer cancel()
		b.refresh(refreshCtx, done)
	}()

	// Wait up to the caller's deadline for the refresh so an explicit
	// GET /v1/printers sees newly installed queues; fall back to the last known
	// list if the deadline expires or lpstat fails (M15).
	list, refreshErr, waitErr := b.wait(ctx, done)
	if waitErr != nil {
		if hasStale {
			return stale, nil
		}
		return nil, waitErr
	}
	if refreshErr != nil {
		if hasStale {
			return stale, nil
		}
		return nil, refreshErr
	}
	return list, nil
}

// CachedPrinters returns the last enumerated list without waiting for a refresh.
// When the cache has expired it starts the detached refresh before returning so a
// print-only till notices deleted queues instead of serving them forever (M13).
func (b *cupsBackend) CachedPrinters() ([]Printer, bool) {
	b.printersMu.Lock()
	if b.printers == nil {
		b.printersMu.Unlock()
		return nil, false
	}
	list := clonePrinters(b.printers)
	if time.Since(b.printersAt) < cupsPrinterTTL || b.refreshing {
		b.printersMu.Unlock()
		return list, true
	}
	b.refreshing = true
	b.refreshDone = make(chan struct{})
	done := b.refreshDone
	b.printersMu.Unlock()
	go func() {
		refreshCtx, cancel := context.WithTimeout(context.Background(), cupsRefreshTimeout)
		defer cancel()
		b.refresh(refreshCtx, done)
	}()
	return list, true
}

// wait blocks until the singleflight finishes or the caller's deadline wins.
func (b *cupsBackend) wait(ctx context.Context, done chan struct{}) ([]Printer, error, error) {
	select {
	case <-done:
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	}
	b.printersMu.Lock()
	list := clonePrinters(b.printers)
	refreshErr := b.refreshErr
	b.printersMu.Unlock()
	return list, refreshErr, nil
}

// refresh runs the enumeration and always publishes a result: a panic in a
// waiter-visible singleflight would otherwise leave `refreshing` true and make
// every later call block on a channel that is never closed.
func (b *cupsBackend) refresh(ctx context.Context, done chan struct{}) (list []Printer, err error) {
	defer func() {
		if value := recover(); value != nil {
			err = &Error{Code: "CUPS_UNAVAILABLE", Message: fmt.Sprint("printer enumeration failed: ", value)}
		}
		b.printersMu.Lock()
		if err == nil {
			// Keep an empty result non-nil so "no printers" is cached too.
			b.printers = clonePrinters(list)
			b.printersAt = time.Now()
		}
		b.refreshErr = err
		b.refreshing = false
		b.refreshDone = nil
		close(done)
		b.printersMu.Unlock()
	}()
	return b.enumerate(ctx)
}

func (b *cupsBackend) enumerate(ctx context.Context) ([]Printer, error) {
	type result struct {
		out string
		err error
	}
	// `-e`, `-d` and `-v` are independent; run all three together so a slow CUPS
	// daemon does not multiply the health-path timeout (M13). On an early return
	// cancel and drain the siblings so no lpstat subprocess or goroutine leaks
	// (and tests cannot race on package globals).
	enumCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	runAsync := func(args ...string) <-chan result {
		ch := make(chan result, 1)
		go func() {
			out, err := cupsRun(enumCtx, "lpstat", args...)
			ch <- result{out: out, err: err}
		}()
		return ch
	}
	namesCh := runAsync("-e")
	defaultCh := runAsync("-d")
	deviceCh := runAsync("-v")
	namesResult := <-namesCh
	if namesResult.err != nil {
		cancel()
		<-defaultCh
		<-deviceCh
		return nil, &Error{Code: "CUPS_UNAVAILABLE", Message: namesResult.err.Error()}
	}
	names := parseQueueNames(namesResult.out)
	if len(names) == 0 {
		cancel()
		<-defaultCh
		<-deviceCh
		return []Printer{}, nil
	}
	defaultResult := <-defaultCh
	deviceResult := <-deviceCh
	defaultName := ""
	if defaultResult.err == nil {
		defaultName = parseDefaultQueue(defaultResult.out)
	}
	devices := map[string]string{}
	if deviceResult.err == nil {
		devices = parseDevices(deviceResult.out)
	}
	printers := make([]Printer, 0, len(names))
	for _, name := range names {
		printers = append(printers, Printer{
			Name:      name,
			Port:      devices[name],
			IsDefault: name == defaultName,
		})
	}
	return printers, nil
}

func (b *cupsBackend) Print(ctx context.Context, job *Job) (string, error) {
	if job == nil {
		return "", &Error{Code: "SPOOL_ERROR", Message: "no job"}
	}
	if !ValidPrinterName(job.Printer) {
		return "", &Error{Code: "UNKNOWN_PRINTER", Message: "no valid printer name"}
	}
	pages := job.Pages
	sizes := job.PageSizes
	if len(pages) == 0 {
		pages = [][]byte{job.Data}
		sizes = [][2]int{{job.ImageWidth, job.ImageHeight}}
	}
	job.Data = nil

	ext := ".bin"
	var imageHeight, imageWidth int
	if job.Encoding == "png" {
		ext = ".png"
		// The manager validates every page's IHDR centrally; direct backend
		// callers still get the guard here before `lp` spawns filters (L11).
		for i, page := range pages {
			var width, height int
			if i < len(sizes) {
				width, height = sizes[i][0], sizes[i][1]
			}
			if !validImageSize(width, height) {
				var err error
				width, height, err = ImageConfig(page)
				if err != nil {
					return "", err
				}
			}
			if i == 0 {
				imageWidth, imageHeight = width, height
			}
		}
	}

	copies := job.Copies
	if copies < 1 {
		copies = 1
	}
	var stdinData []byte
	useStdin := false
	paths := make([]string, 0, len(pages))
	if len(pages) == 1 && job.Mode == "raw" {
		// A single raw payload goes straight to `lp` stdin instead of a temp file (L5).
		useStdin = true
		stdinData = pages[0]
		pages[0] = nil
		if copies > 1 {
			// Some raw/IPP backends ignore `-n` with `-o raw`; repeat the bytes in
			// the input stream like windows.go does for raw spool jobs.
			repeated := make([]byte, 0, len(stdinData)*copies)
			for copyIndex := 0; copyIndex < copies; copyIndex++ {
				repeated = append(repeated, stdinData...)
			}
			stdinData = repeated
			copies = 1
		}
	} else {
		for i := range pages {
			file, err := os.CreateTemp("", "bikri-print-*"+ext)
			if err != nil {
				return "", &Error{Code: "SPOOL_ERROR", Message: err.Error()}
			}
			path := file.Name()
			defer os.Remove(path)
			data := pages[i]
			if job.Mode == "raw" && copies > 1 {
				data = bytes.Repeat(data, copies)
				copies = 1
			}
			if _, err := file.Write(data); err != nil {
				file.Close()
				return "", &Error{Code: "SPOOL_ERROR", Message: err.Error()}
			}
			if err := file.Close(); err != nil {
				return "", &Error{Code: "SPOOL_ERROR", Message: err.Error()}
			}
			// `lp` reads the temp file, not our byte slice; release each page as written.
			pages[i] = nil
			paths = append(paths, path)
		}
	}

	args := []string{
		"-d", job.Printer,
		"-n", fmt.Sprintf("%d", copies),
		"-t", "Bikri " + job.ID,
	}
	if job.Mode == "raw" {
		args = append(args, "-o", "raw")
	} else {
		if job.WidthDots <= 0 {
			job.WidthDots = imageWidth
		}
		args = append(args, cupsDriverArgs(*job, imageHeight)...)
	}
	// `--` ends options: a file name or queue that begins with `-` can never be
	// interpreted as another lp flag. Passing every page after `--` keeps a
	// multi-page A4 document in one CUPS job. Stdin jobs pass no file argument.
	if !useStdin {
		args = append(args, "--")
		args = append(args, paths...)
	}
	var (
		out string
		err error
	)
	if useStdin {
		out, err = runInput(ctx, stdinData, "lp", args...)
	} else {
		out, err = run(ctx, "lp", args...)
	}
	if err != nil {
		return "", &Error{Code: "SPOOL_ERROR", Message: err.Error()}
	}
	// Never fall back to the client-supplied id: `cancel` would later run against
	// that value and could interpret it as an option (e.g. `-a` cancels every job).
	// An unparsed id is uncancelable but the job has still been spooled.
	return parseRequestID(out), nil
}

// cupsDriverArgs keeps a rendered receipt at its real dot size. CUPS `scaling`
// is page-relative: `-o scaling=100` stretches or shrinks the PNG to the whole
// media (an A4 queue blew a 58 mm receipt across the sheet, and a tall receipt
// was squeezed onto one thermal page). `natural-scaling=100` keeps one image
// pixel at the requested ppi, and a custom media height lets the driver feed the
// whole receipt instead of fitting it to a shorter page.
func cupsDriverArgs(job Job, heightDots int) []string {
	// A4 pages are already one rendered sheet. Let CUPS fit that sheet to the
	// PPD's imageable area; `natural-scaling=100` at a ppi that keeps the exact
	// 297 mm height overflows the smaller printable width/height and tiles the
	// invoice across 2–4 physical sheets on ordinary office printers.
	if job.PaperMM == 210 {
		return []string{"-o", "fit-to-page", "-o", "media=iso_a4_210x297mm"}
	}
	ppi, media, ok := driverGeometry(job.WidthDots, heightDots, job.PaperMM)
	if !ok {
		return []string{"-o", "natural-scaling=100"}
	}
	return []string{
		"-o", "natural-scaling=100",
		"-o", fmt.Sprintf("ppi=%d", ppi),
		"-o", "media=" + media,
	}
}

// driverGeometry derives the image resolution and page length. The PNG is the
// printable head width (576 dots for 80 mm paper, 384 for 58 mm), which spans
// 72 mm / 48 mm of imageable width, so the printable width fixes the ppi. The
// media keeps the full physical roll width. Unknown or implausible values fall
// back to 203 dpi, the common thermal head.
func driverGeometry(widthDots, heightDots, paperMm int) (ppi int, media string, ok bool) {
	if widthDots < 1 || heightDots < 1 {
		return 0, "", false
	}
	if paperMm == 210 {
		ppi = int(math.Round(float64(widthDots) * 25.4 / 210))
		if ppi < 50 || ppi > 600 {
			ppi = 150
		}
		// 1754 px at 150 ppi is 297.01 mm, which can spill one row onto a
		// second sheet. Raise the ppi just enough to keep the page height at
		// or below the exact A4 media height.
		heightPPI := int(math.Ceil(float64(heightDots) * 25.4 / 297))
		if heightPPI > ppi {
			ppi = heightPPI
		}
		return ppi, "iso_a4_210x297mm", true
	}
	if paperMm != 58 && paperMm != 80 {
		paperMm = 80
	}
	printableMm := 72
	if paperMm == 58 {
		printableMm = 48
	}
	ppi = int(math.Round(float64(widthDots) * 25.4 / float64(printableMm)))
	if ppi < 50 || ppi > 600 {
		ppi = 203
	}
	heightMM := int(math.Round(float64(heightDots) * 25.4 / float64(ppi)))
	if heightMM < 10 {
		heightMM = 10
	}
	if heightMM > 2000 {
		heightMM = 2000
	}
	return ppi, fmt.Sprintf("Custom.%dx%dmm", paperMm, heightMM), true
}

func (b *cupsBackend) Status(ctx context.Context, printer, spoolID string) (Status, error) {
	if !ValidPrinterName(printer) {
		return Status{State: "failed", Error: "UNKNOWN_PRINTER"}, nil
	}
	if spoolID == "" {
		// The spool succeeded but CUPS did not print a request id; there is nothing
		// to poll, so treat the job as accepted instead of leaving it "printing".
		return Status{State: "done"}, nil
	}
	active, err := run(ctx, "lpstat", "-W", "not-completed", "-o", printer)
	if err != nil {
		return Status{}, &Error{Code: "CUPS_UNAVAILABLE", Message: err.Error()}
	}
	if containsJob(active, spoolID) {
		// A disabled queue or a fault reason (paper out, offline) would otherwise
		// keep the till polling a job that cannot finish until the 30 s timeout.
		if queue, err := run(ctx, "lpstat", "-p", printer); err == nil {
			if code, detail := queueFault(queue); code != "" {
				return Status{State: "failed", Error: code, Detail: detail}, nil
			}
		}
		return Status{State: "printing"}, nil
	}
	// CUPS removes completed jobs from the short listing after a while. If the
	// job is no longer active, treat it as done rather than leaving the till
	// waiting forever; a failed job normally remains active with a reason.
	// (Polling `lpstat -W completed` only to ignore its answer was a wasted
	// subprocess on every finished job.)
	return Status{State: "done"}, nil
}

func (b *cupsBackend) Cancel(ctx context.Context, printer, spoolID string) error {
	if !ValidPrinterName(printer) || !spoolIDPattern.MatchString(spoolID) {
		return &Error{Code: "CANCEL_FAILED", Message: "invalid printer or job id"}
	}
	// OpenPrinting and Apple CUPS both reject `cancel -- <id>` ("unknown option
	// '-'"), so the validated id is passed directly. spoolIDPattern guarantees
	// it cannot be parsed as an option.
	if _, err := run(ctx, "cancel", spoolID); err != nil {
		return &Error{Code: "CANCEL_FAILED", Message: err.Error()}
	}
	return nil
}

// queueFault maps the textual `lpstat -p` state to the same codes the spooler
// status uses, so the until UI can say "load paper" instead of timing out.
// CUPS documents the reasons in free text ("printer X disabled since … - out of
// paper"), and localized output is avoided by the forced C locale in run().
func queueFault(out string) (code, detail string) {
	lower := strings.ToLower(out)
	detail = strings.TrimSpace(out)
	switch {
	case strings.Contains(lower, "out of paper"),
		strings.Contains(lower, "media-empty"),
		strings.Contains(lower, "paper-empty"),
		strings.Contains(lower, "media-jam"):
		return "PAPER_OUT", detail
	case strings.Contains(lower, "offline"),
		strings.Contains(lower, "off-line"),
		strings.Contains(lower, "disabled"):
		return "PRINTER_OFFLINE", detail
	}
	return "", ""
}

// cupsEnv forces the C locale so lp/lpstat output is parseable on non-English
// desktops. Replacing an inherited LC_ALL/LANG avoids duplicate variables where
// libc would otherwise keep the first (localized) value.
func cupsEnv(env []string) []string {
	out := make([]string, 0, len(env)+2)
	for _, entry := range env {
		if strings.HasPrefix(entry, "LC_ALL=") || strings.HasPrefix(entry, "LANG=") {
			continue
		}
		out = append(out, entry)
	}
	return append(out, "LC_ALL=C", "LANG=C")
}

var (
	cupsEnvOnce  sync.Once
	cupsEnvCache []string
)

// The process environment does not change while the agent runs.
func cachedCupsEnv() []string {
	cupsEnvOnce.Do(func() { cupsEnvCache = cupsEnv(os.Environ()) })
	return cupsEnvCache
}

// cupsRun is a seam for tests that need to observe enumeration concurrency and
// failures without a real CUPS daemon.
var cupsRun = run

func run(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = cachedCupsEnv()
	out, err := cmd.CombinedOutput()
	if err != nil {
		text := strings.TrimSpace(string(out))
		if text == "" {
			text = err.Error()
		}
		return "", fmt.Errorf("%s %s: %s", name, strings.Join(args, " "), text)
	}
	return string(out), nil
}

func runInput(
	ctx context.Context,
	input []byte,
	name string,
	args ...string,
) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = cachedCupsEnv()
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.CombinedOutput()
	if err != nil {
		text := strings.TrimSpace(string(out))
		if text == "" {
			text = err.Error()
		}
		return "", fmt.Errorf("%s %s: %s", name, strings.Join(args, " "), text)
	}
	return string(out), nil
}

func parseQueueNames(out string) []string {
	var names []string
	for _, line := range strings.Split(out, "\n") {
		if name := strings.TrimSpace(line); name != "" {
			names = append(names, name)
		}
	}
	return names
}

func parseDefaultQueue(out string) string {
	const marker = "system default destination:"
	for _, line := range strings.Split(out, "\n") {
		if at := strings.Index(line, marker); at >= 0 {
			return strings.TrimSpace(line[at+len(marker):])
		}
	}
	return ""
}

func parseDevices(out string) map[string]string {
	devices := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "device for ") {
			continue
		}
		rest := strings.TrimPrefix(line, "device for ")
		at := strings.Index(rest, ":")
		if at < 0 {
			continue
		}
		devices[strings.TrimSpace(rest[:at])] = strings.TrimSpace(rest[at+1:])
	}
	return devices
}

func parseRequestID(out string) string {
	match := requestIDPattern.FindStringSubmatch(out)
	if len(match) == 2 {
		return match[1]
	}
	return ""
}

func containsJob(out, spoolID string) bool {
	for _, field := range strings.Fields(out) {
		if field == spoolID {
			return true
		}
	}
	return false
}
