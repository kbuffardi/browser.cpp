export async function findMatchingExtensionId(targetInfos, getManifestName) {
  for (const target of targetInfos) {
    if (!target.url?.startsWith('chrome-extension://') ||
      (!['service_worker', 'background_page'].includes(target.type) &&
        !/\/service[-_]worker\.js/.test(target.url))) continue;
    const id = target.url.match(/^chrome-extension:\/\/([a-p]{32})(?:\/|$)/)?.[1];
    if (!id) continue;
    try {
      if (await getManifestName(target) === 'browser.cpp') return id;
    } catch {
      // The target may disappear before its manifest can be read.
    }
  }
  return null;
}
