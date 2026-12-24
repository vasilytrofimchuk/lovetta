// A link to a chat tapped outside the app (a letter) opens that chat here (#1577).
export function chatPathFromLink(link) {
  try {
    const url = new URL(link)
    const match = url.pathname.match(/^\/my(\/chat\/[0-9a-f-]{36})\/?$/i)
    return url.hostname === 'lovetta.ai' && match ? match[1] : null
  } catch {
    return null
  }
}

let listening = false

export async function setupAppLinks(navigate) {
  if (listening) return
  listening = true
  try {
    const { App } = await import('@capacitor/app')
    const open = (link) => {
      const path = chatPathFromLink(link)
      if (path) navigate(path)
    }
    App.addListener('appUrlOpen', ({ url }) => open(url))
    // The app was closed: the link that started it.
    const launch = await App.getLaunchUrl()
    if (launch?.url) open(launch.url)
  } catch {}
}
