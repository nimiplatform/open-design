// Names of the in-app destinations that non-UI surfaces send users to.
//
// The daemon's provider errors and the agent's system prompt both tell users
// where to go and fix something ("configure it in Settings → …"). Those strings
// are written far away from the screens they name, so they drift: an error kept
// pointing at a section called "Media" long after the nav item was renamed, and
// users hunting for it found nothing (V0.19.1 acceptance bug recvre8FrTE2Oa).
//
// Every such destination must be spelled here, once, and every producer must
// read it from here rather than inlining its own guess. Use the English
// label of the surface that owns the destination, including the Nimi shell.
// `e2e/tests/settings-nav-copy.test.ts` resolves the labels the UI ACTUALLY
// RENDERS as navigation and fails the build when a constant names something
// unreachable.
//
// That gate deliberately checks the rendered navigation rather than the i18n
// dictionary. A key can survive in the dictionary long after nothing renders
// it — which is exactly how `Settings → External MCP` stayed in the prompt
// after external MCP moved out of Settings entirely.
//
// These are English labels. A localized client renders the same destination
// under its own translation, so a destination quoted to the user in another
// language should be the translation of this label, not this literal.

/** Format a path such as `Integrations → MCP`. */
export function destinationPath(...segments: readonly string[]): string {
  return segments.join(' → ');
}

/** The Nimi button opens the model selections for each media capability. */
export const SETTINGS_MEDIA_PROVIDERS_PATH = destinationPath('Nimi', 'AI Models');

/** The top-level Integrations view — `entry.navIntegrations`. NOT a Settings section. */
export const INTEGRATIONS = 'Integrations';

/** The Integrations tab that adds/reconnects external MCP servers — `integrations.tabLabel.mcp`. */
export const INTEGRATIONS_MCP = 'MCP';

/**
 * `Integrations → MCP` — where a user reconnects an external MCP server.
 *
 * NOT under Settings. `McpClientSection` still has a Settings render block, but
 * it lost its sidebar nav item and is now reachable there only through an
 * `initialSection` deep link, so telling a user to open "Settings → External
 * MCP" sends them somewhere they cannot navigate to.
 */
export const INTEGRATIONS_MCP_PATH = destinationPath(INTEGRATIONS, INTEGRATIONS_MCP);
