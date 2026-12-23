const scope = new URL(self.registration.scope)
// Existing registrations may still request this script with an older build in the URL.
const build = 1798007790658
const prefix = `kundali-kit-offline:${scope.pathname}:`
const cacheName = prefix + build
const manifestUrl = new URL('offline-assets.json', scope)
const indexUrl = new URL('index.html', scope)

async function storedBuilds() {
  return (await caches.keys()).filter(name => name.startsWith(prefix))
    .map(name => Number(name.slice(prefix.length))).sort((a, b) => b - a)
}

async function prepareOffline() {
  if (await caches.match(manifestUrl, { cacheName })) return

  const releaseUrl = new URL(manifestUrl)
  releaseUrl.searchParams.set('build', String(build))
  const response = await fetch(releaseUrl, { cache: 'no-store' })
  if (!response.ok) throw new Error('Offline asset list could not be loaded')
  const { buildTime, assets } = await response.clone().json()
  if (!build || buildTime !== build) throw new Error('Offline asset list belongs to a different build')
  const cache = await caches.open(cacheName)

  const previous = await Promise.all((await storedBuilds()).filter(version => version < build).map(async version => {
    const cache = await caches.open(prefix + version)
    const manifest = await cache.match(manifestUrl)
    return manifest ? { cache, assets: (await manifest.json()).assets } : null
  }))

  const results = await Promise.allSettled(Object.entries(assets).map(async ([name, integrity]) => {
    const url = new URL(name, scope)
    const existing = previous.find(release => release?.assets[name] === integrity)
    const cached = await existing?.cache.match(url)
    const file = cached ?? await fetch(url, { integrity }).catch(() => {
      const freshUrl = new URL(url)
      freshUrl.searchParams.set('build', String(build))
      return fetch(freshUrl, { integrity, cache: 'no-store' })
    })
    if (!file.ok) throw new Error(`Offline asset could not be loaded: ${name}`)
    await cache.put(url, file)
  }))
  if (results.some(result => result.status === 'rejected')) {
    await caches.delete(cacheName)
    throw new Error('Offline setup did not finish')
  }
  await cache.put(manifestUrl, response)
}

self.addEventListener('install', event => event.waitUntil(prepareOffline().then(() => self.skipWaiting())))

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Keep the previous release for tabs that still hold an older app shell.
    const older = (await storedBuilds()).filter(version => version < build)
    await Promise.all(older.slice(1).map(version => caches.delete(prefix + version)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', event => {
  if (event.data === 'activate-update') event.waitUntil(self.skipWaiting())
})

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return
  if (url.pathname === new URL('version.json', scope).pathname || url.pathname === manifestUrl.pathname) return

  event.respondWith((async () => {
    const cache = await caches.open(cacheName)
    if (url.pathname.startsWith(`${scope.pathname}assets/`)) {
      const cached = await cache.match(request)
      if (cached) return cached
      for (const version of (await storedBuilds()).filter(version => version < build)) {
        const older = await caches.match(request, { cacheName: prefix + version })
        if (older) return older
      }
      return fetch(request)
    }

    // HTML and publicly named assets can change at the same URL between releases.
    const navigation = request.mode === 'navigate' && (url.pathname === scope.pathname || url.pathname === indexUrl.pathname)
    const response = await fetch(request, { cache: 'no-cache' }).catch(() => undefined)
    if (response?.ok) return response
    return await cache.match(navigation ? indexUrl : request) ?? response ?? Response.error()
  })())
})
