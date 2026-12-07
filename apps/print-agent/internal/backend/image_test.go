package backend

import (
	"image"
	"image/color"
	"image/draw"
	"testing"
)

func referenceBGRA(img image.Image) []byte {
	bounds := img.Bounds()
	rgba := image.NewRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	draw.Draw(rgba, rgba.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(rgba, rgba.Bounds(), img, bounds.Min, draw.Over)
	for i := 0; i+3 < len(rgba.Pix); i += 4 {
		rgba.Pix[i], rgba.Pix[i+2] = rgba.Pix[i+2], rgba.Pix[i]
	}
	return rgba.Pix
}

func assertBGRAWithin1(t *testing.T, got, want []byte) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("len(got) = %d, want %d", len(got), len(want))
	}
	for i := range want {
		diff := int(got[i]) - int(want[i])
		if diff < -1 || diff > 1 {
			t.Fatalf("byte[%d] = %d, want %d", i, got[i], want[i])
		}
	}
}

func TestImageToBGRAConvertsNRGBAInPlaceOverWhite(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 3, 1))
	img.SetNRGBA(0, 0, color.NRGBA{R: 12, G: 34, B: 56, A: 255})
	img.SetNRGBA(1, 0, color.NRGBA{R: 200, G: 10, B: 20, A: 0})
	img.SetNRGBA(2, 0, color.NRGBA{R: 50, G: 100, B: 150, A: 128})

	clone := image.NewNRGBA(img.Bounds())
	copy(clone.Pix, img.Pix)
	want := referenceBGRA(clone)

	bits, w, h := imageToBGRA(img)
	if w != 3 || h != 1 {
		t.Fatalf("size = %dx%d, want 3x1", w, h)
	}
	if &bits[0] != &img.Pix[0] {
		t.Fatal("expected *image.NRGBA fast path to reuse backing slice in place")
	}
	assertBGRAWithin1(t, bits, want)
}

func TestImageToBGRAConvertsOpaqueRGBAInPlace(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 2, 1))
	img.SetRGBA(0, 0, color.RGBA{R: 10, G: 20, B: 30, A: 255})
	img.SetRGBA(1, 0, color.RGBA{R: 40, G: 50, B: 60, A: 255})

	clone := image.NewRGBA(img.Bounds())
	copy(clone.Pix, img.Pix)
	want := referenceBGRA(clone)

	bits, w, h := imageToBGRA(img)
	if w != 2 || h != 1 {
		t.Fatalf("size = %dx%d, want 2x1", w, h)
	}
	if &bits[0] != &img.Pix[0] {
		t.Fatal("expected opaque *image.RGBA fast path to reuse backing slice in place")
	}
	assertBGRAWithin1(t, bits, want)
}

func TestImageToBGRAPalettedFallback(t *testing.T) {
	palette := color.Palette{
		color.NRGBA{R: 0, G: 0, B: 0, A: 0},
		color.NRGBA{R: 17, G: 34, B: 51, A: 255},
	}
	img := image.NewPaletted(image.Rect(0, 0, 2, 1), palette)
	img.SetColorIndex(0, 0, 0)
	img.SetColorIndex(1, 0, 1)

	want := referenceBGRA(img)
	bits, w, h := imageToBGRA(img)
	if w != 2 || h != 1 {
		t.Fatalf("size = %dx%d, want 2x1", w, h)
	}
	assertBGRAWithin1(t, bits, want)
}
