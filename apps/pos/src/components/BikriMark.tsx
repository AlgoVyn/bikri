/**
 * The Bikri mark (D-216, refined in D-406): an open two-page ledger with three entry lines cut
 * into the left page, three ascending sales bars cut into the right page, and a turquoise total
 * line beneath. Decorative beside the wordmark. All cutouts are true compound-path holes so they
 * show whatever surface is behind the mark. Drawn from the small-size master (wider spine, bolder
 * cuts and heavier total line) because the UI shows it at 24-40 px.
 *
 * `tone="auto"` follows the theme (navy book on light surfaces, near-white in dark mode);
 * `tone="reversed"` is for the always-navy rail and brand panels.
 */
export function BikriMark({
  className = 'size-7',
  tone = 'auto',
}: {
  className?: string;
  tone?: 'auto' | 'reversed';
}) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 -4 128 128.4"
      className={`${className} shrink-0`}
      data-testid="bikri-mark"
    >
      <path
        className={tone === 'reversed' ? 'fill-rail-ink' : 'fill-brand-mark'}
        fillRule="evenodd"
        d="M72.74 9.55 116.74 0.13C118.51 -0.25 120.36 0.19 121.77 1.33C123.18 2.47 124 4.18 124 5.99V81.72C124 84.55 122.03 87 119.26 87.59L75.26 97.01C73.49 97.39 71.64 96.95 70.23 95.82C68.82 94.68 68 92.97 68 91.15V15.42C68 12.59 69.97 10.15 72.74 9.55ZM77.8 59.4V73.1A4.4 4.4 0 0 0 86.6 73.1V59.4A4.4 4.4 0 0 0 77.8 59.4ZM91.6 44V70.2A4.4 4.4 0 0 0 100.4 70.2V44A4.4 4.4 0 0 0 91.6 44ZM105.4 28V67.2A4.4 4.4 0 0 0 114.2 67.2V28A4.4 4.4 0 0 0 105.4 28ZM11.26 0.13 55.26 9.55C58.03 10.15 60 12.59 60 15.42V91.15C60 92.97 59.18 94.68 57.77 95.82C56.36 96.95 54.51 97.39 52.74 97.01L8.74 87.59C5.97 87 4 84.55 4 81.72V5.99C4 4.18 4.82 2.47 6.23 1.33C7.64 0.19 9.49 -0.25 11.26 0.13ZM48.27 29.02L17.27 22.38A3.7 3.7 0 0 0 15.73 29.62L46.73 36.25A3.7 3.7 0 0 0 48.27 29.02ZM48.27 49.02L17.27 42.38A3.7 3.7 0 0 0 15.73 49.62L46.73 56.25A3.7 3.7 0 0 0 48.27 49.02ZM38.77 66.98L17.27 62.38A3.7 3.7 0 0 0 15.73 69.62L37.23 74.22A3.7 3.7 0 0 0 38.77 66.98Z"
      />
      <path
        className="fill-accent"
        d="M6.23 95.05 63.79 107.38C63.93 107.41 64.07 107.41 64.21 107.38L121.77 95.05C123.29 94.73 124.88 95.11 126.09 96.08C127.29 97.06 128 98.53 128 100.08V101.46C128 104.53 125.86 107.17 122.86 107.81L64.21 120.38C64.07 120.41 63.93 120.41 63.79 120.38L5.14 107.81C2.14 107.17 0 104.53 0 101.46V100.08C0 98.53 0.71 97.06 1.91 96.08C3.12 95.11 4.71 94.73 6.23 95.05Z"
      />
    </svg>
  );
}
