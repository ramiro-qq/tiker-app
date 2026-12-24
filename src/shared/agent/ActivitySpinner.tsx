// Keep the SVG and track stationary, moving only the dash around the circle.
export function ActivitySpinner() {
  return (
    <svg
      className="tz-spin"
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
    >
      <circle cx="8" cy="8" r="6" opacity=".2" />
      <circle
        cx="8"
        cy="8"
        r="6"
        strokeLinecap="round"
        strokeDasharray="24 13.699112"
      />
    </svg>
  );
}
