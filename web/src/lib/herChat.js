import api from './api'

// After paying he goes straight to her chat, where her greeting is waiting (#1476).
export async function openHerChat(navigate) {
  try {
    const { data } = await api.get('/api/companions')
    const latest = [...(data?.companions || [])].sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0))[0]
    if (latest) return navigate(`/chat/${latest.id}`)
  } catch {}
  navigate('/')
}
