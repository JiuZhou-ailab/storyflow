// input: Desktop shell split-pane geometry requirements
// output: Shared gap, edge, width, sash, and motion constants
// pos: Single geometry contract for the continuous app workbench

/** Structural panes share one separator instead of carrying card gaps. */
export const PANEL_GAP = 0

/** The native window owns the outer edge. */
export const PANEL_EDGE_INSET = 0

/** Minimum width for any content panel */
export const PANEL_MIN_WIDTH = 440

/** Minimum width for the chat content panel when the right workspace is open. */
export const WRITING_ASSISTANT_MIN_WIDTH = 400

/** Unified right workspace shell sizing contract (shared by projects and conversations). */
export const RIGHT_WORKSPACE_MIN_WIDTH = 320
/**
 * Default outer width gives 1440×900 project writing a docked document + right directory
 * pair (460 + 220 = 680) while keeping chat at 520px (>500px). At 1280×800 the outer-total
 * yield policy automatically folds the directory into a right-edge drawer (460px doc, 580px chat).
 */
export const RIGHT_WORKSPACE_DEFAULT_WIDTH = 680
export const RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH = 640

/** The workspace directory stays narrower than the document surface. */
export const WORKSPACE_DIRECTORY_MIN_WIDTH = 220
export const WORKSPACE_DIRECTORY_MAX_WIDTH = 460
export const WORKSPACE_DIRECTORY_DEFAULT_WIDTH = WORKSPACE_DIRECTORY_MIN_WIDTH

/**
 * Shared resize sash geometry.
 *
 * Keep all seams (sidebar, navigator/content, panel/panel) aligned by deriving
 * offsets from these constants instead of hardcoded pixel literals.
 */
export const PANEL_SASH_HIT_WIDTH = 8
export const PANEL_SASH_LINE_WIDTH = 1

/** Half-width helper for centering sash containers on seam coordinates. */
export const PANEL_SASH_HALF_HIT_WIDTH = PANEL_SASH_HIT_WIDTH / 2

/** Shared no-bounce motion for panel visibility changes. */
export const PANEL_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 38,
  mass: 0.9,
}

/** Horizontal travel keeps panel visibility changes spatial rather than fade-only. */
export const PANEL_SLIDE_OFFSET = 20
