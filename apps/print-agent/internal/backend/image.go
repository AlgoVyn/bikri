package backend

import (
	"bytes"
	"image"
	"image/draw"
	"image/png"
)

// Image dimensions accepted by the Windows GDI compatibility path. A small PNG
// can describe a huge canvas (decompression bomb); checking the IHDR before
// decoding keeps the agent inside a bounded allocation.
const (
	maxImageWidth  = 4096
	maxImageHeight = 32768
	maxImagePixels = 16_000_000
)

// validImageSize reports whether a PNG header is safe to decode and print.
func validImageSize(width, height int) bool {
	if width <= 0 || height <= 0 {
		return false
	}
	if width > maxImageWidth || height > maxImageHeight {
		return false
	}
	return int64(width)*int64(height) <= maxImagePixels
}

// ValidatePNG is the dimensions-free form of ImageConfig, kept for callers
// that only need a yes/no answer before handing the payload to the OS.
func ValidatePNG(data []byte) error {
	_, _, err := ImageConfig(data)
	return err
}

// ImageConfig checks a driver-mode payload before any backend decodes it and
// returns the IHDR dimensions. The job manager calls this centrally so CUPS and
// GDI share one limit (14 §5.2) and the backend does not decode the header a
// second time: handing an unvalidated PNG (or a decompression bomb) to the OS
// print path is not acceptable just because CUPS would decode it in a filter.
func ImageConfig(data []byte) (width, height int, err error) {
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return 0, 0, &Error{Code: "SPOOL_ERROR", Message: "invalid PNG: " + err.Error()}
	}
	if !validImageSize(config.Width, config.Height) {
		return 0, 0, &Error{Code: "SPOOL_ERROR", Message: "image dimensions are too large"}
	}
	return config.Width, config.Height, nil
}

// gdiSucceeded converts a GDI return value. GDI functions return <= 0 on
// failure (SP_ERROR/GDI_ERROR are -1), not just zero.
func gdiSucceeded(value uintptr) bool {
	return int32(value) > 0
}

// imageToBGRA converts a decoded image into a tight top-down 32-bit BGRA buffer
// composited over opaque white. Browser/canvas PNGs decode as *image.NRGBA, so
// handling both *image.RGBA and *image.NRGBA in place avoids allocating a second
// 64 MiB working bitmap on large A4 pages (H3).
func imageToBGRA(img image.Image) (bits []byte, width, height int) {
	if img == nil {
		return nil, 0, 0
	}
	bounds := img.Bounds()
	width, height = bounds.Dx(), bounds.Dy()
	if width <= 0 || height <= 0 {
		return nil, 0, 0
	}

	if src, ok := img.(*image.RGBA); ok && src.Rect.Min == (image.Point{}) && src.Stride == width*4 && src.Opaque() {
		pix := src.Pix
		for i := 0; i+3 < len(pix); i += 4 {
			pix[i], pix[i+2] = pix[i+2], pix[i]
		}
		return pix, width, height
	}

	if src, ok := img.(*image.NRGBA); ok && src.Rect.Min == (image.Point{}) && src.Stride == width*4 {
		pix := src.Pix
		for i := 0; i+3 < len(pix); i += 4 {
			a := pix[i+3]
			if a == 255 {
				pix[i], pix[i+2] = pix[i+2], pix[i]
				continue
			}
			if a == 0 {
				pix[i], pix[i+1], pix[i+2], pix[i+3] = 255, 255, 255, 255
				continue
			}
			r, g, b := uint32(pix[i]), uint32(pix[i+1]), uint32(pix[i+2])
			bg := uint32(255-a) * 255
			pix[i] = uint8((b*uint32(a) + bg + 127) / 255)
			pix[i+1] = uint8((g*uint32(a) + bg + 127) / 255)
			pix[i+2] = uint8((r*uint32(a) + bg + 127) / 255)
			pix[i+3] = 255
		}
		return pix, width, height
	}

	rgba := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(rgba, rgba.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(rgba, rgba.Bounds(), img, bounds.Min, draw.Over)
	for i := 0; i+3 < len(rgba.Pix); i += 4 {
		rgba.Pix[i], rgba.Pix[i+2] = rgba.Pix[i+2], rgba.Pix[i]
	}
	return rgba.Pix, width, height
}
