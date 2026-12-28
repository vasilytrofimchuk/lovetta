// The team writes first to someone who hit a bug but never asked (tracker docs/support-open.md, cards #1572, #1579).
// The «fixed» message itself comes through /api/support-reply-webhook.
const { getPool } = require('./db');
const { unsubscribeHeaders } = require('./email');

// Only an address that reaches a person: store sign-ins carry made-up ones
const MADE_UP = /@(apple|facebook|telegram)\.[a-z]+\.(ai|app|direct)$/i;

// No «last seen» column: the last thing the person did themselves (signed in, wrote)
const CHAT = `SELECT sc.id, sc.user_id, u.marketing_unsubscribed, sc.unread_by_user, GREATEST(
    (SELECT MAX(created_at) FROM refresh_tokens WHERE user_id = sc.user_id),
    (SELECT MAX(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = sc.user_id AND m.role = 'user'),
    (SELECT MAX(m.created_at) FROM support_messages m JOIN support_chats c ON c.id = m.chat_id WHERE c.user_id = sc.user_id AND m.sender_type = 'user')
  ) AS last_seen_at
  FROM support_chats sc JOIN users u ON u.id = sc.user_id
  WHERE sc.id = $1 AND u.deleted_at IS NULL AND u.blocked_at IS NULL`;

async function supportOpen(req, res) {
  const token = (req.get('X-Tracker-Token') || '').trim();
  if (!token || token !== (process.env.TRACKER_TOKEN || '').trim()) return res.status(401).json({ error: 'Unauthorized' });
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'DB not configured' });
  try {
    if (req.body?.chatId !== undefined) {
      const chatId = String(req.body.chatId);
      if (!/^\d{1,9}$/.test(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
      const { rows: [chat] } = await pool.query(CHAT, [chatId]);
      if (!chat) return res.status(404).json({ error: 'Chat not found' });
      // A letter to somebody who never wrote to us goes out with these headers, and not at all once they unsubscribed (tracker #1928)
      return res.json({ chatId: String(chat.id), unread: chat.unread_by_user, lastSeenAt: chat.last_seen_at,
        unsubscribed: !!chat.marketing_unsubscribed, mailHeaders: unsubscribeHeaders(chat.user_id) });
    }
    const userId = String(req.body?.userId || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return res.status(400).json({ error: 'userId required' });
    const { rows: [user] } = await pool.query('SELECT email, real_email, email_disabled FROM users WHERE id = $1 AND deleted_at IS NULL AND blocked_at IS NULL', [userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });
    let { rows: [chat] } = await pool.query(
      `SELECT id FROM support_chats WHERE user_id = $1 AND status != 'resolved' ORDER BY created_at DESC LIMIT 1`, [userId]);
    if (!chat) ({ rows: [chat] } = await pool.query(`INSERT INTO support_chats (user_id, status) VALUES ($1, 'waiting') RETURNING id`, [userId]));
    const email = [user.real_email, user.email_disabled ? null : user.email].find((e) => e && !MADE_UP.test(e));
    res.json({ chatId: String(chat.id), email: email || null });
  } catch (err) {
    console.error('[support-open] error:', err.message);
    res.status(500).json({ error: err.message });
  }
}

module.exports = { supportOpen };
