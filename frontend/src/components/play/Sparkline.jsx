import React from "react";

export default function Sparkline({ points = [], width = 44, height = 14 }) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const nums = points.map(Number).filter((n) => Number.isFinite(n));
  if (nums.length < 2) return null;

  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const stepX = width / Math.max(1, nums.length - 1);

  const coords = nums
    .map((v, i) => {
      const x = (i * stepX).toFixed(1);
      const y = (height - 2 - ((v - min) / span) * (height - 4)).toFixed(1);
      return `${x},${y}`;
    })
    .join(" ");

  const trendingUp = nums[nums.length - 1] > nums[0];
  const strokeColor = trendingUp ? "var(--atlas-sem-success, #16a34a)" : "var(--atlas-text-muted, #94a3b8)";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="inline-block shrink-0 align-middle"
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke={strokeColor}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={coords}
      />
    </svg>
  );
}
