import type { ConfigChangeSet } from './topology/tenant_client.js';

/**
 * Whether a config key matches a pattern: exact (`site.banner`) or prefix (`site.*`).
 */
export function matchesConfigKeyPattern(pattern: string, key: string): boolean {
  return pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : pattern === key;
}

/**
 * Wraps a change listener so it only runs when a reloadable key matching `pattern` changed.
 */
export function filteredChangeListener(
  pattern: string,
  listener: ((change: ConfigChangeSet) => void) | undefined,
): (change: ConfigChangeSet) => void {
  if (!listener) {
    throw new TypeError('config.onChange(pattern, listener): listener is required');
  }
  return (change) => {
    if (change.reloadable.some((key) => matchesConfigKeyPattern(pattern, key))) {
      listener(change);
    }
  };
}
