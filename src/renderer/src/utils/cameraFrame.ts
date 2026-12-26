/** Fit the entire video, including the corners, inside the camera viewport. */
export function cameraFrame(
  sourceWidth: number, sourceHeight: number,
  width: number, height: number,
  radians: number, round: boolean
) {
  const c = Math.abs(Math.cos(radians))
  const s = Math.abs(Math.sin(radians))
  const rotatedWidth = c * sourceWidth + s * sourceHeight
  const rotatedHeight = s * sourceWidth + c * sourceHeight
  // Rotation preserves the diagonal. Leave 1% clearance at the round bezel.
  const scale = round
    ? Math.min(1, 0.99 * Math.min(width, height) / Math.hypot(sourceWidth, sourceHeight))
    : Math.min(1, width / rotatedWidth, height / rotatedHeight)

  // Keep the guides upright and inside the image even after roll calibration.
  const guideScale = Math.min(
    sourceWidth / (c * rotatedWidth + s * rotatedHeight),
    sourceHeight / (s * rotatedWidth + c * rotatedHeight)
  ) * scale
  return {
    drawWidth: sourceWidth * scale,
    drawHeight: sourceHeight * scale,
    guideWidth: rotatedWidth * guideScale,
    guideHeight: rotatedHeight * guideScale
  }
}
