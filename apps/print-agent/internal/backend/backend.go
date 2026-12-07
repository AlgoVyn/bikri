// Package backend defines the OS printing interface used by the Bikri print agent.
//
// The agent deliberately talks to the operating system's print queue rather than
// replacing a driver: raw ESC/POS goes through the spooler/CUPS port, and the
// compatibility path sends a rendered image through the installed driver.
package backend

import (
	"context"
	"strings"
)

// ValidPrinterName rejects names that could be parsed as command-line options
// or that carry control characters. A printer must still match an enumerated
// queue; this only blocks unsafe values before they reach an OS backend.
func ValidPrinterName(name string) bool {
	if name == "" || len(name) > 256 || strings.HasPrefix(name, "-") {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// Printer is one installed OS print queue.
type Printer struct {
	Name      string `json:"name"`
	Driver    string `json:"driver,omitempty"`
	Port      string `json:"port,omitempty"`
	IsDefault bool   `json:"isDefault"`
	// SupportsRaw is nil until the agent has observed a raw job on this queue.
	SupportsRaw *bool `json:"supportsRaw,omitempty"`
}

// Job is one print request. Data is the already-decoded document.
type Job struct {
	ID        string
	Printer   string
	Mode      string // "raw" or "driver"
	PaperMM   int
	WidthDots int
	Copies    int
	Encoding  string // "escpos" or "png"
	Data      []byte
	// Pages holds decoded multi-page PNG payloads (driver/png mode) submitted
	// as a single OS print document (H2). Single-page jobs use Data.
	Pages [][]byte
	// ImageWidth/ImageHeight are the PNG dimensions the agent already validated
	// centrally. Driver backends use them instead of decoding the IHDR again
	// (L11), and the backend may set Data to nil once it has read the document.
	ImageWidth  int
	ImageHeight int
	// PageSizes holds the validated (width, height) dimensions for each entry in Pages.
	PageSizes [][2]int
}

// Status is the OS-reported state of a submitted job.
type Status struct {
	State  string `json:"state"`
	Error  string `json:"error,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// Error is an agent-visible backend failure.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Backend is implemented per operating system.
type Backend interface {
	ListPrinters(ctx context.Context) ([]Printer, error)
	// Print receives a pointer so a driver backend can release the encoded
	// payload as soon as it has decoded it (M17.3).
	Print(ctx context.Context, job *Job) (spoolID string, err error)
	Status(ctx context.Context, printer, spoolID string) (Status, error)
	Cancel(ctx context.Context, printer, spoolID string) error
}
