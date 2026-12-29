// Names under /my/chat/ that letters use for other pages: the apps catch only that path (#1577).
export const LINK_PAGES = { open: '/', plans: '/pricing', account: '/profile' }

// A link tapped outside the app (a letter) opens its page here (#1577).
export function chatPathFromLink(link) {
  try {
    const url = new URL(link)
    const match = url.pathname.match(/^\/my(\/chat\/[0-9a-f-]{36})\/?$/i)
    if (url.hostname !== 'lovetta.ai') return null
    const page = url.pathname.match(/^\/my\/chat\/(open|plans|account)\/?$/i)
    return match ? match[1] : page ? LINK_PAGES[page[1].toLowerCase()] : null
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
