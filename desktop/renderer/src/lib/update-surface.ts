// Whether a surface on screen already shows the update's own status with its install button (the
// Help menu's check dialog, the Updates settings page). The top toast repeats that news, so the
// page skips it while one of them is visible. A counter, not a boolean: the settings page can be
// open behind the dialog.

let visible = 0;

export function showUpdateSurface(): void {
  visible += 1;
}

export function hideUpdateSurface(): void {
  visible = Math.max(0, visible - 1);
}

export function updateSurfaceVisible(): boolean {
  return visible > 0;
}
