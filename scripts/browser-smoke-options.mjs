export function browserFeatureArgs(target, env) {
  if (target !== 'brave' || env.BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS !== '1') return [];
  return ['--enable-features=FileSystemAccessAPI'];
}
