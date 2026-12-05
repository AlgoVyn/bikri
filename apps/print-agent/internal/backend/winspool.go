package backend

import "math"

// errorInsufficientBuffer is returned by EnumPrintersW/GetDefaultPrinterW when
// the caller's buffer is too small (or NULL) and the needed size is filled in.
const errorInsufficientBuffer = 122

// acceptDefaultPrinterBuffer reports whether a GetDefaultPrinterW length query
// produced a usable buffer size. The NULL-buffer call always returns FALSE with
// ERROR_INSUFFICIENT_BUFFER while filling `needed`; treating every FALSE as a
// failure made the default printer invisible on every Windows machine.
func acceptDefaultPrinterBuffer(r1 uintptr, errno uint32, needed uint32) bool {
	if needed == 0 {
		return false
	}
	if r1 != 0 {
		return true
	}
	return errno == errorInsufficientBuffer
}

// GDI device-capability indices, map mode and raster op used by the Windows
// image path.
const (
	gdiLogPixelsX     = 88
	gdiLogPixelsY     = 90
	gdiHorzRes        = 8
	gdiVertRes        = 10
	gdiPhysicalWidth  = 110
	gdiPhysicalHeight = 111
	gdiMMText         = 1
	gdiHalftone       = 4
)

// DEVMODE fields and values used to select A4 portrait on a Windows queue.
const (
	dmOrientationField = 0x00000001
	dmPaperSizeField   = 0x00000002
	dmInBuffer         = 0x00000008
	dmOutBuffer        = 0x00000002
	dmOrientPortrait   = 1
	dmPaperA4          = 9
)

// devModeW is the fixed part of DEVMODEW (wingdi.h). The driver may append
// private bytes after it; callers allocate DocumentPropertiesW's reported size
// and only read/write these fields.
type devModeW struct {
	DeviceName       [32]uint16
	SpecVersion      uint16
	DriverVersion    uint16
	Size             uint16
	DriverExtra      uint16
	Fields           uint32
	Orientation      int16
	PaperSize        int16
	PaperLength      int16
	PaperWidth       int16
	Scale            int16
	Copies           int16
	DefaultSource    int16
	PrintQuality     int16
	Color            int16
	Duplex           int16
	YResolution      int16
	TTOption         int16
	Collate          int16
	FormName         [32]uint16
	LogPixels        uint16
	BitsPerPel       uint32
	PelsWidth        uint32
	PelsHeight       uint32
	DisplayFlags     uint32
	DisplayFrequency uint32
	ICMMethod        uint32
	ICMIntent        uint32
	MediaType        uint32
	DitherType       uint32
	Reserved1        uint32
	Reserved2        uint32
	PanningWidth     uint32
	PanningHeight    uint32
}

// gdiRect is a destination rectangle in device pixels.
type gdiRect struct {
	X      int
	Y      int
	Width  int
	Height int
}

// gdiFitRect centres an image inside the printable area without cropping or
// changing its aspect ratio. A4 documents are already one page; fitting them
// here avoids the thermal band split that used to cut a page at VERTRES.
func gdiFitRect(
	width, height, areaWidth, areaHeight, dpiX, dpiY int,
) gdiRect {
	if width < 1 || height < 1 || areaWidth < 1 || areaHeight < 1 {
		return gdiRect{}
	}
	// A driver that reports only one axis would otherwise turn the image into a
	// sliver (600×1 dpi). Fall back to square pixels when either axis is unusable.
	if dpiX <= 0 || dpiY <= 0 {
		dpiX, dpiY = 1, 1
	}
	// Device pixels are not necessarily square. Convert both dimensions into
	// physical units before choosing the scale, then back to device pixels.
	scale := math.Min(
		float64(areaWidth)/(float64(width)*float64(dpiX)),
		float64(areaHeight)/(float64(height)*float64(dpiY)),
	)
	outWidth := int(math.Round(float64(width) * scale * float64(dpiX)))
	outHeight := int(math.Round(float64(height) * scale * float64(dpiY)))
	if outWidth < 1 {
		outWidth = 1
	}
	if outHeight < 1 {
		outHeight = 1
	}
	outWidth = min(outWidth, areaWidth)
	outHeight = min(outHeight, areaHeight)
	return gdiRect{
		X:      (areaWidth - outWidth) / 2,
		Y:      (areaHeight - outHeight) / 2,
		Width:  outWidth,
		Height: outHeight,
	}
}

// gdiTargetSize converts the source bitmap into device pixels. The image path
// draws in MM_TEXT, where one unit is one printer pixel, so sending a 576-dot
// receipt 1:1 produced a 24 mm strip on a 600 dpi driver. Use the physical paper
// width and the driver's real resolution instead, never wider than the printable
// area the driver reports, and preserve the aspect ratio.
func gdiTargetSize(width, height, paperMm, dpiX, dpiY, horizRes int) (int, int) {
	if width < 1 || height < 1 {
		return 0, 0
	}
	if dpiX <= 0 {
		dpiX = dpiY
	}
	targetWidth := width
	if paperMm > 0 && dpiX > 0 {
		targetWidth = int(math.Round(float64(dpiX) * float64(paperMm) / 25.4))
	}
	if horizRes > 0 && targetWidth > horizRes {
		targetWidth = horizRes
	}
	if targetWidth < 1 {
		targetWidth = width
	}
	// Keep the physical aspect ratio when the driver's X and Y DPI differ.
	scaleY := 1.0
	if dpiX > 0 && dpiY > 0 {
		scaleY = float64(dpiY) / float64(dpiX)
	}
	targetHeight := int(
		math.Round(float64(height) * float64(targetWidth) / float64(width) * scaleY),
	)
	if targetHeight < 1 {
		targetHeight = 1
	}
	return targetWidth, targetHeight
}

// gdiBand is one printed page: the contiguous slice of the source bitmap it
// carries and the height in device pixels it occupies on the page.
type gdiBand struct {
	SrcTop     int
	SrcHeight  int
	DestHeight int
}

// gdiBands splits a source bitmap into page-high bands. StretchDIBits clips a
// DIB taller than the driver's VERTRES, so a long receipt is printed as several
// pages; the source rows must form a contiguous, gap-free partition or the
// receipt prints out of order and loses scanlines at the seams.
//
// GDI measures ySrc from the bottom of a DIB even when biHeight is negative, so
// every band is drawn from its own top-down DIB with ySrc = 0 instead of slicing
// one full-height DIB.
//
// The boundaries are computed in int64 so a large receipt cannot overflow, and
// each band is non-empty: when an extreme upscale maps a page to less than one
// source row, the page grows until it covers a row instead of emitting an
// invalid zero-height DIB.
func gdiBands(height, destHeight, pageHeight int) []gdiBand {
	if height < 1 || destHeight < 1 || pageHeight < 1 {
		return nil
	}
	if pageHeight > destHeight {
		pageHeight = destHeight
	}
	bands := make([]gdiBand, 0, (destHeight+pageHeight-1)/pageHeight)
	srcTop := 0
	for destTop := 0; destTop < destHeight; {
		if srcTop >= height {
			// Defensive: never emit an empty band. Absorb the remaining device
			// rows in the last page so the total still equals destHeight.
			bands[len(bands)-1].DestHeight += destHeight - destTop
			break
		}
		bandTop := destTop
		var srcBottom int
		for {
			destTop += min(pageHeight, destHeight-destTop)
			srcBottom = int(int64(destTop) * int64(height) / int64(destHeight))
			if srcBottom > srcTop || destTop >= destHeight {
				break
			}
		}
		if srcBottom <= srcTop {
			srcBottom = srcTop + 1
		}
		srcBottom = min(srcBottom, height)
		bands = append(bands, gdiBand{
			SrcTop:     srcTop,
			SrcHeight:  srcBottom - srcTop,
			DestHeight: destTop - bandTop,
		})
		srcTop = srcBottom
	}
	return bands
}
