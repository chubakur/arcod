// A custom ui names a directory of static files inside the project. The same
// lexical rule is used by check and by build, so a path that check calls clean
// cannot quietly point outside the project when the build copies it.
export function uiAssetsPathProblem(value: string): string | null {
  const path = String(value ?? '').trim();
  if (!path) return 'assets directory is empty';
  if (path.startsWith('/') || path.includes('\\')) {
    return 'assets must be a relative path inside the project, for example "web" or "frontend/dist"';
  }
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return 'assets path cannot contain empty, "." or ".." segments';
  }
  return null;
}

// Generated web files own these names in the build context. A custom page that
// ships one would be overwritten (or overwrite the proxy config) silently.
export function uiAssetsReservedFile(name: string): boolean {
  return name === 'nginx.conf' || name === 'Dockerfile' || name === '.dockerignore';
}
