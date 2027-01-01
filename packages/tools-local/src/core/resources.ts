import { pathToFileURL } from 'node:url';
import type { ObservedResource } from '@agent-core/tools';
import { validateResourceScope } from '@agent-core/tools';

export const FILES_SCOPE = 'files';
export const PROCESSES_SCOPE = 'processes';
export const PATCH_JOURNAL_SCOPE = 'files/internal/patch-journal';

// .agent-core is reserved in every local root, so host and workspace
// paths with the same suffix cannot share a resource identity.
export function fileScope(path = ''): string {
  return scoped(path.startsWith('/') ? 'files/.agent-core/host' : FILES_SCOPE, path);
}
/** Selection reads ancestor ignore files as well as the requested subtree. */
export function fileSelectionScopes(relativePath: string, respectGitIgnore: boolean): string[] {
  // A host subtree may contain the workspace itself. Include the shared
  // read scope and retain the explicit target for sensitive-path checks.
  if (relativePath.startsWith('/')) return [fileScope(relativePath), FILES_SCOPE];
  const scopes = [fileScope(relativePath)];
  if (respectGitIgnore && relativePath !== '.') {
    const segments = relativePath.split('/');
    segments.pop();
    for (;;) {
      scopes.push(fileScope([...segments, '.gitignore'].join('/')));
      if (segments.length === 0) break;
      segments.pop();
    }
  }
  return scopes;
}
export function processScope(processId = ''): string { return scoped(PROCESSES_SCOPE, processId); }
export function rootedFileResource(path: string, options: Omit<ObservedResource, 'uri'> = {}): ObservedResource {
  if (path.startsWith('/')) return { uri: pathToFileURL(path).href, ...options };
  const clean = path.replaceAll('\\', '/').replace(/^\.?\/+/u, '').replace(/\/+$/u, '');
  return { uri: clean.length === 0 || clean === '.' ? 'rooted-file:///' : `rooted-file:///${clean}`, ...options };
}

function scoped(parent: string, child: string): string {
  const clean = child.replaceAll('\\', '/').replace(/^\.?\/+/u, '').replace(/\/+$/u, '');
  return clean.length === 0 || clean === '.' ? parent : validateResourceScope(`${parent}/${clean}`);
}
