export const NEUTRAL_PICTURE = { brightness: 100, contrast: 100, saturation: 100 }
export type CameraPicture = typeof NEUTRAL_PICTURE

export const PICTURE_RANGES = {
  brightness: { min: 50, max: 150, label: 'Brightness' },
  contrast: { min: 50, max: 150, label: 'Contrast' },
  saturation: { min: 0, max: 200, label: 'Color' }
}

// Existing dashboards have no picture settings. Treat a missing or malformed
// field as neutral, while preserving an intentional zero for monochrome.
export function cameraPicture(saved?: Partial<CameraPicture>): CameraPicture {
  const result = { ...NEUTRAL_PICTURE }
  for (const key of Object.keys(result) as Array<keyof CameraPicture>) {
    const value = saved?.[key]
    const { min, max } = PICTURE_RANGES[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = Math.min(max, Math.max(min, Math.round(value / 5) * 5))
    }
  }
  return result
}

export function pictureFilter({ brightness, contrast, saturation }: CameraPicture): string {
  if (brightness === 100 && contrast === 100 && saturation === 100) return 'none'
  return `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturation}%)`
}
