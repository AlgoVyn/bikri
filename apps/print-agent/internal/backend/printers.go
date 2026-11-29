package backend

// clonePrinters copies the cached list. A nil cache stays nil so a cold-cache
// waiter can report the enumeration error; an explicitly empty list stays
// non-nil so the JSON/HTTP layer returns [] rather than null.
func clonePrinters(src []Printer) []Printer {
	if src == nil {
		return nil
	}
	out := make([]Printer, len(src))
	copy(out, src)
	return out
}
