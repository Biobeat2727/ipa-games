import { useState } from 'react'
import { supabase } from '../lib/supabase'

const MAX_LEN = 2000

/** Post-game feedback box on the player results screen: thoughts or bug reports
 *  go straight to the `feedback` table (supabase/add_feedback.sql), which only
 *  the host can read. Collapsed until tapped so it never competes with the
 *  podium, and it confirms delivery once sent. */
export default function FeedbackForm({
  roomId,
  teamId,
  teamName,
}: {
  roomId?: string | null
  teamId?: string | null
  teamName?: string | null
}) {
  const [open, setOpen]       = useState(false)
  const [kind, setKind]       = useState<'thoughts' | 'bug'>('thoughts')
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent]       = useState(false)
  const [error, setError]     = useState('')

  async function handleSend() {
    const body = message.trim()
    if (!body || sending) return
    setSending(true)
    setError('')
    try {
      const { error: insertError } = await supabase.from('feedback').insert({
        room_id: roomId ?? null,
        team_id: teamId ?? null,
        team_name: teamName ?? null,
        kind,
        message: body.slice(0, MAX_LEN),
      })
      if (insertError) throw insertError
      setSent(true)
    } catch {
      setError("Couldn't send that. Check your connection and try again.")
    } finally {
      setSending(false)
    }
  }

  if (sent) return <p role="status">Feedback sent ✓</p>

  return (
    <>
      <button type="button" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z"/></svg>
        Feedback
      </button>
      {open && <div className="w-full glass-card rounded-2xl px-4 py-4 text-left">
        <div className="flex gap-2 mb-3">
          {([['thoughts', 'Thoughts'], ['bug', 'Report a bug']] as const).map(([value, label]) => (
            <button
              key={value}
              aria-pressed={kind === value}
              onClick={() => setKind(value)}
              className={`flex-1 rounded-xl px-3 py-2 text-base font-bold transition-colors ${
                kind === value ? 'bg-amber-400 text-amber-950' : 'bg-white/5 text-gray-400'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <textarea
          aria-label="Feedback for the host"
          autoFocus
          rows={3}
          maxLength={MAX_LEN}
          placeholder={kind === 'bug' ? 'What went wrong?' : 'How was trivia tonight?'}
          value={message}
          onChange={e => { setMessage(e.target.value); if (error) setError('') }}
          className="w-full bg-white/5 border border-white/10 text-white rounded-xl px-3 py-2 outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent placeholder:text-gray-400 resize-none text-base mb-3"
        />
        {error && <p role="alert" className="text-red-400 text-base mb-2">{error}</p>}
        <div className="flex gap-2">
          <button
            onClick={() => { setOpen(false); setError('') }}
            className="px-3 py-2.5 rounded-xl text-base font-semibold text-gray-300 hover:text-white transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSend}
            disabled={!message.trim() || sending}
            className="btn-beer flex-1 py-2.5 rounded-xl font-black text-base"
          >
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>}
    </>
  )
}
