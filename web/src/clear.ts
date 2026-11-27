export type Area = { left: number; top: number; right: number; bottom: number };

/**
 * The part of the map, in window pixels, that the details panel leaves in view: left of the panel, or above it when it
 * is the drawer of a narrow window. The whole map when the panel is closed, and null before the map is drawn.
 */
export function clearArea(): Area | null {
  const map = document.querySelector(".react-flow")?.getBoundingClientRect();
  if (!map) return null;
  const panel = document.querySelector(".details")?.getBoundingClientRect();
  if (!panel) return map;
  const drawer = panel.left <= map.left;
  return {
    left: map.left,
    top: map.top,
    right: drawer ? map.right : panel.left,
    bottom: drawer ? Math.min(panel.top, map.bottom) : map.bottom,
  };
}
