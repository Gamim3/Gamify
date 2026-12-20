import type { CSSProperties } from "react";
import type { LookbackVisualTier } from "../lib/seasonalRecap";

interface LookbackSceneLayerProps {
  tier: LookbackVisualTier;
  /** Compact mode uses fewer, softer elements for Mix cards vs full Banners/Modals */
  compact?: boolean;
}

function SnowflakeSvg({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="text-sky-100">
      <g stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <line x1="12" y1="2" x2="12" y2="22" />
        <line x1="3.34" y1="7" x2="20.66" y2="17" />
        <line x1="20.66" y1="7" x2="3.34" y2="17" />
        <path d="M9.5 4.5 L12 7 L14.5 4.5" />
        <path d="M9.5 19.5 L12 17 L14.5 19.5" />
        <path d="M4.5 10.5 L7.5 9.5 L6.5 6.5" />
        <path d="M19.5 13.5 L16.5 14.5 L17.5 17.5" />
      </g>
    </svg>
  );
}

function FlowerSvg({ size, color }: { size: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <g fill={color} opacity="0.9">
        <ellipse cx="12" cy="6.5" rx="3" ry="4.5" />
        <ellipse cx="12" cy="17.5" rx="3" ry="4.5" />
        <ellipse cx="6.5" cy="12" rx="4.5" ry="3" />
        <ellipse cx="17.5" cy="12" rx="4.5" ry="3" />
      </g>
      <circle cx="12" cy="12" r="2.4" fill="#fef08a" />
    </svg>
  );
}

function LeafSvg({ size, color }: { size: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path
        d="M19 4C12 4 6 8.5 5 17c4.5 1 11-1.5 13.5-8.5C19.2 6.6 19.2 5.2 19 4Z"
        fill={color}
        opacity="0.88"
      />
      <path d="M5 17C8.5 13.5 12.5 10.5 17 7" stroke="#fef3c7" strokeWidth="1.2" strokeLinecap="round" opacity="0.65" />
    </svg>
  );
}

function FireworkBurstSvg({ size, color1, color2 }: { size: number; color1: string; color2: string }) {
  const rays = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];
  return (
    <svg width={size} height={size} viewBox="0 0 80 80" fill="none">
      {rays.map((deg, i) => {
        const rad = (deg * Math.PI) / 180;
        const inner = i % 2 === 0 ? 14 : 18;
        const outer = i % 2 === 0 ? 35 : 29;
        const x1 = 40 + Math.cos(rad) * inner;
        const y1 = 40 + Math.sin(rad) * inner;
        const x2 = 40 + Math.cos(rad) * outer;
        const y2 = 40 + Math.sin(rad) * outer;
        const stroke = i % 2 === 0 ? color1 : color2;
        return (
          <g key={deg}>
            <line
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke={stroke}
              strokeWidth={i % 2 === 0 ? "2" : "1.4"}
              strokeLinecap="round"
            />
            <circle cx={x2} cy={y2} r={i % 2 === 0 ? "2" : "1.3"} fill={stroke} />
          </g>
        );
      })}
      <circle cx="40" cy="40" r="3" fill="#ffffff" opacity="0.9" />
    </svg>
  );
}

function DiscoBallSvg({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <defs>
        <radialGradient id="lbDiscoGrad" cx="35%" cy="30%" r="65%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
          <stop offset="45%" stopColor="#e879f9" stopOpacity="0.55" />
          <stop offset="100%" stopColor="#312e81" stopOpacity="0.85" />
        </radialGradient>
      </defs>
      {/* Hanging stem */}
      <line x1="32" y1="0" x2="32" y2="10" stroke="rgba(255,255,255,0.45)" strokeWidth="1.5" />
      {/* Sphere */}
      <circle cx="32" cy="36" r="24" fill="url(#lbDiscoGrad)" stroke="rgba(255,255,255,0.45)" strokeWidth="1.2" />
      {/* Facet grid */}
      <ellipse cx="32" cy="36" rx="24" ry="8" stroke="rgba(255,255,255,0.32)" strokeWidth="0.9" />
      <ellipse cx="32" cy="36" rx="22" ry="16" stroke="rgba(255,255,255,0.26)" strokeWidth="0.9" />
      <ellipse cx="32" cy="36" rx="9" ry="24" stroke="rgba(255,255,255,0.32)" strokeWidth="0.9" />
      <ellipse cx="32" cy="36" rx="17" ry="23" stroke="rgba(255,255,255,0.24)" strokeWidth="0.9" />
      <line x1="32" y1="12" x2="32" y2="60" stroke="rgba(255,255,255,0.32)" strokeWidth="0.9" />
      {/* Specular sparkle glints */}
      <circle cx="24" cy="26" r="2.2" fill="#ffffff" />
      <circle cx="40" cy="32" r="1.7" fill="#fef08a" />
      <circle cx="28" cy="44" r="1.5" fill="#f0abfc" />
    </svg>
  );
}

function BeachVolleyballSvg({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none">
      <circle cx="24" cy="24" r="20" fill="rgba(255,255,255,0.16)" stroke="rgba(254,240,138,0.65)" strokeWidth="1.6" />
      {/* Classic curved volleyball / beachball panel seams */}
      <path d="M8 14 C18 18, 26 28, 30 42" stroke="rgba(251,146,60,0.75)" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M18 5 C20 17, 29 25, 43 27" stroke="rgba(56,189,248,0.75)" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M6 29 C16 26, 26 17, 34 7" stroke="rgba(251,113,133,0.75)" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="17" cy="15" r="3" fill="rgba(255,255,255,0.35)" />
    </svg>
  );
}

export function LookbackSceneLayer({ tier, compact = false }: LookbackSceneLayerProps) {
  // Q1 Winter: Depth-of-field blurred & crisp falling snowflakes
  if (tier === "q1") {
    const flakes = compact
      ? [
          { left: "14%", size: 12, blur: "blur-[1.5px]", op: 0.4, dur: "8.5s", delay: "-2s", sway: "10px" },
          { left: "42%", size: 15, blur: "", op: 0.65, dur: "6.8s", delay: "-4.2s", sway: "-12px" },
          { left: "68%", size: 11, blur: "blur-[2px]", op: 0.35, dur: "9.4s", delay: "-1s", sway: "8px" },
          { left: "86%", size: 14, blur: "blur-[0.5px]", op: 0.55, dur: "7.5s", delay: "-5.5s", sway: "-10px" },
        ]
      : [
          { left: "10%", size: 11, blur: "blur-[2.2px]", op: 0.35, dur: "10.5s", delay: "-1.5s", sway: "12px" },
          { left: "22%", size: 16, blur: "", op: 0.72, dur: "7.4s", delay: "-3.8s", sway: "-16px" },
          { left: "34%", size: 13, blur: "blur-[1.4px]", op: 0.45, dur: "9.2s", delay: "-6.1s", sway: "14px" },
          { left: "44%", size: 19, blur: "", op: 0.78, dur: "6.8s", delay: "-0.8s", sway: "-14px" },
          { left: "53%", size: 10, blur: "blur-[2.4px]", op: 0.32, dur: "11.2s", delay: "-4.5s", sway: "10px" },
          { left: "62%", size: 15, blur: "blur-[0.8px]", op: 0.6, dur: "8.1s", delay: "-2.4s", sway: "-18px" },
          { left: "72%", size: 18, blur: "", op: 0.72, dur: "7.2s", delay: "-5.2s", sway: "16px" },
          { left: "83%", size: 12, blur: "blur-[1.8px]", op: 0.42, dur: "9.8s", delay: "-7.0s", sway: "-12px" },
          { left: "92%", size: 15, blur: "blur-[0.5px]", op: 0.62, dur: "7.9s", delay: "-3.1s", sway: "14px" },
        ];

    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {flakes.map((f, idx) => (
          <div
            key={idx}
            className={`lb-snow-fall absolute -top-4 ${f.blur}`}
            style={
              {
                left: f.left,
                "--lb-dur": f.dur,
                "--lb-delay": f.delay,
                "--lb-sway": f.sway,
                "--lb-op": f.op,
              } as CSSProperties
            }
          >
            <SnowflakeSvg size={f.size} />
          </div>
        ))}
      </div>
    );
  }

  // Q2 Spring: Diagonal shimmering raindrops + drifting flower blossoms
  if (tier === "q2") {
    const drops = compact
      ? [
          { left: "20%", h: 16, dur: "2.2s", delay: "-0.4s", op: 0.35 },
          { left: "48%", h: 20, dur: "1.9s", delay: "-1.1s", op: 0.42 },
          { left: "76%", h: 15, dur: "2.4s", delay: "-0.8s", op: 0.32 },
        ]
      : [
          { left: "14%", h: 18, dur: "2.3s", delay: "-0.3s", op: 0.36 },
          { left: "28%", h: 24, dur: "1.9s", delay: "-1.2s", op: 0.46 },
          { left: "41%", h: 16, dur: "2.5s", delay: "-0.7s", op: 0.32 },
          { left: "54%", h: 22, dur: "2.0s", delay: "-1.6s", op: 0.45 },
          { left: "66%", h: 19, dur: "2.2s", delay: "-0.5s", op: 0.38 },
          { left: "78%", h: 24, dur: "1.8s", delay: "-1.4s", op: 0.46 },
          { left: "89%", h: 17, dur: "2.4s", delay: "-0.9s", op: 0.34 },
        ];

    const flowers = compact
      ? [
          { left: "28%", size: 15, color: "#f9a8d4", blur: "blur-[1px]", op: 0.55, dur: "8.2s", delay: "-2s" },
          { left: "64%", size: 17, color: "#a7f3d0", blur: "", op: 0.65, dur: "7.4s", delay: "-5s" },
        ]
      : [
          { left: "18%", size: 15, color: "#fbcfe8", blur: "blur-[1.6px]", op: 0.48, dur: "9.5s", delay: "-1.4s" },
          { left: "36%", size: 19, color: "#f9a8d4", blur: "", op: 0.78, dur: "7.8s", delay: "-4.2s" },
          { left: "52%", size: 14, color: "#a7f3d0", blur: "blur-[1.4px]", op: 0.5, dur: "9.0s", delay: "-6.5s" },
          { left: "65%", size: 20, color: "#fda4af", blur: "", op: 0.74, dur: "8.1s", delay: "-2.3s" },
          { left: "80%", size: 16, color: "#fde68a", blur: "blur-[0.8px]", op: 0.62, dur: "8.6s", delay: "-5.4s" },
        ];

    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {drops.map((d, idx) => (
          <span
            key={`rain-${idx}`}
            className="lb-rain-fall absolute -top-6 w-[1.5px] rounded-full bg-gradient-to-b from-transparent via-emerald-200/80 to-sky-100/90"
            style={
              {
                left: d.left,
                height: `${d.h}px`,
                "--lb-dur": d.dur,
                "--lb-delay": d.delay,
                "--lb-op": d.op,
              } as CSSProperties
            }
          />
        ))}
        {flowers.map((fl, idx) => (
          <div
            key={`fl-${idx}`}
            className={`lb-petal-drift absolute -top-4 ${fl.blur}`}
            style={
              {
                left: fl.left,
                "--lb-dur": fl.dur,
                "--lb-delay": fl.delay,
                "--lb-op": fl.op,
              } as CSSProperties
            }
          >
            <FlowerSvg size={fl.size} color={fl.color} />
          </div>
        ))}
      </div>
    );
  }

  // Q3 Summer: Rotating golden sunburst, gentle ocean waves & bouncing beach volleyball
  if (tier === "q3") {
    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {/* Rotating golden sunburst */}
        <div
          className={`lb-sun-spin absolute ${
            compact ? "-right-10 -top-10 h-28 w-28 opacity-45" : "-top-16 right-[18%] h-44 w-44 opacity-55"
          }`}
        >
          <svg viewBox="0 0 120 120" fill="none" className="h-full w-full">
            <circle cx="60" cy="60" r="22" fill="rgba(253,224,71,0.45)" />
            {[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map((deg) => {
              const rad = (deg * Math.PI) / 180;
              return (
                <line
                  key={deg}
                  x1={60 + Math.cos(rad) * 28}
                  y1={60 + Math.sin(rad) * 28}
                  x2={60 + Math.cos(rad) * 52}
                  y2={60 + Math.sin(rad) * 52}
                  stroke="rgba(253,224,71,0.55)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                />
              );
            })}
          </svg>
        </div>

        {/* Playfully arcing frosted beach / volleyball */}
        <div
          className={`lb-ball-bounce absolute ${
            compact ? "bottom-3 right-14 opacity-55" : "bottom-4 left-[52%] opacity-70"
          }`}
        >
          <BeachVolleyballSvg size={compact ? 26 : 36} />
        </div>

        {/* Soft translucent beach / ocean waves along bottom edge */}
        <svg
          viewBox="0 0 600 48"
          preserveAspectRatio="none"
          className="lb-wave-shift absolute -bottom-1 left-0 h-8 w-[112%] opacity-45"
        >
          <path
            d="M0 26 Q 75 8, 150 24 T 300 22 T 450 26 T 600 20 L 600 48 L 0 48 Z"
            fill="rgba(56, 189, 248, 0.25)"
          />
          <path
            d="M0 32 Q 90 18, 180 30 T 360 28 T 540 32 T 600 26 L 600 48 L 0 48 Z"
            fill="rgba(253, 224, 71, 0.16)"
          />
        </svg>
      </div>
    );
  }

  // Q4 Autumn: Warm drifting autumn leaves
  if (tier === "q4") {
    const leaves = compact
      ? [
          { left: "24%", size: 15, color: "#fb923c", blur: "blur-[1px]", op: 0.55, dur: "8.5s", delay: "-1.5s" },
          { left: "70%", size: 17, color: "#f87171", blur: "", op: 0.65, dur: "7.8s", delay: "-4.5s" },
        ]
      : [
          { left: "16%", size: 16, color: "#fb923c", blur: "blur-[1.5px]", op: 0.5, dur: "9.4s", delay: "-1s" },
          { left: "38%", size: 20, color: "#f59e0b", blur: "", op: 0.76, dur: "8.0s", delay: "-3.8s" },
          { left: "58%", size: 15, color: "#fb7185", blur: "blur-[1px]", op: 0.58, dur: "8.8s", delay: "-6.1s" },
          { left: "78%", size: 19, color: "#fdba74", blur: "", op: 0.72, dur: "7.6s", delay: "-2.2s" },
        ];

    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        {leaves.map((lf, idx) => (
          <div
            key={idx}
            className={`lb-petal-drift absolute -top-4 ${lf.blur}`}
            style={
              {
                left: lf.left,
                "--lb-dur": lf.dur,
                "--lb-delay": lf.delay,
                "--lb-op": lf.op,
              } as CSSProperties
            }
          >
            <LeafSvg size={lf.size} color={lf.color} />
          </div>
        ))}
      </div>
    );
  }

  // Yearly Lookback Finale: Fireworks bursts + hanging faceted disco ball + rising music notes
  const fireworks = compact
    ? [
        { left: "18%", top: "10%", size: 48, c1: "#fde047", c2: "#f0abfc", dur: "4.6s", delay: "-0.8s" },
        { left: "66%", top: "14%", size: 42, c1: "#38bdf8", c2: "#fb7185", dur: "5.2s", delay: "-2.7s" },
      ]
    : [
        { left: "34%", top: "6%", size: 68, c1: "#fde047", c2: "#e879f9", dur: "4.4s", delay: "-0.6s" },
        { left: "50%", top: "24%", size: 54, c1: "#38bdf8", c2: "#f472b6", dur: "5.0s", delay: "-2.4s" },
        { left: "64%", top: "4%", size: 64, c1: "#c084fc", c2: "#fbbf24", dur: "4.8s", delay: "-3.6s" },
      ];

  const notes = compact
    ? [
        { left: "38%", top: "62%", sym: "♪", dur: "4.8s", delay: "-1.2s", color: "text-fuchsia-200" },
        { left: "78%", top: "68%", sym: "♫", dur: "5.4s", delay: "-3.1s", color: "text-amber-200" },
      ]
    : [
        { left: "30%", top: "68%", sym: "♪", dur: "4.8s", delay: "-0.7s", color: "text-amber-200" },
        { left: "44%", top: "74%", sym: "♫", dur: "5.4s", delay: "-2.3s", color: "text-fuchsia-200" },
        { left: "58%", top: "64%", sym: "♪", dur: "4.6s", delay: "-3.8s", color: "text-sky-200" },
        { left: "71%", top: "72%", sym: "♫", dur: "5.2s", delay: "-1.5s", color: "text-violet-200" },
      ];

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      {/* Hanging faceted disco ball */}
      <div
        className={`lb-disco-spin absolute top-0 ${
          compact ? "right-10 opacity-55" : "left-[46%] opacity-70"
        }`}
      >
        <DiscoBallSvg size={compact ? 38 : 54} />
      </div>

      {/* Blooming fireworks */}
      {fireworks.map((fw, idx) => (
        <div
          key={`fw-${idx}`}
          className="lb-firework-burst absolute"
          style={
            {
              left: fw.left,
              top: fw.top,
              "--lb-dur": fw.dur,
              "--lb-delay": fw.delay,
            } as CSSProperties
          }
        >
          <FireworkBurstSvg size={fw.size} color1={fw.c1} color2={fw.c2} />
        </div>
      ))}

      {/* Rising music notes */}
      {notes.map((n, idx) => (
        <span
          key={`note-${idx}`}
          className={`lb-note-float absolute select-none text-base font-bold drop-shadow-[0_0_8px_rgba(255,255,255,0.55)] ${n.color}`}
          style={
            {
              left: n.left,
              top: n.top,
              "--lb-dur": n.dur,
              "--lb-delay": n.delay,
              "--lb-op": compact ? 0.65 : 0.82,
            } as CSSProperties
          }
        >
          {n.sym}
        </span>
      ))}
    </div>
  );
}
