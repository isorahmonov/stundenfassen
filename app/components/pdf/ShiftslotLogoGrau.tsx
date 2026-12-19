import { Svg, Rect } from "@react-pdf/renderer"

const GRAY = "#9a9a9a"

export function ShiftslotLogoGrau({ size = 14 }: { size?: number }) {
  const w = Math.round(size * (822 / 616))
  return (
    <Svg viewBox="202 204 822 616" width={w} height={size}>
      <Rect x="202" y="204" width="620" height="130" rx="65" fill={GRAY} />
      <Rect x="202" y="366" width="620" height="130" rx="65" fill={GRAY} />
      <Rect x="202" y="528" width="620" height="130" rx="65" fill="none" stroke={GRAY} strokeWidth="12" strokeDasharray="20 11" />
      <Rect x="862" y="528" width="300" height="130" rx="65" fill={GRAY} />
      <Rect x="202" y="690" width="620" height="130" rx="65" fill={GRAY} />
    </Svg>
  )
}
