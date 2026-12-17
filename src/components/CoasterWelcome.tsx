import { useEffect, useState } from 'react'
import MailingListSignup from './MailingListSignup'
import Wordmark from './Wordmark'
import './CoasterWelcome.css'

const timeZone = 'America/Los_Angeles'
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
})
const dateLabel = new Intl.DateTimeFormat('en-US', {
  timeZone, weekday: 'short', month: 'short', day: 'numeric',
})

function localParts(date: Date) {
  return Object.fromEntries(clock.formatToParts(date).map(p => [p.type, Number(p.value)]))
}

export function nextGame(now: Date) {
  const local = localParts(now)
  const day = Date.UTC(local.year, local.month - 1, local.day)
  let offset = (4 - new Date(day).getUTCDay() + 7) % 7
  if (offset === 0 && local.hour >= 17) offset = 7
  // Friday 00:00 UTC is Thursday 4 or 5 PM Pacific. Check the target week's offset.
  const midnight = day + (offset + 1) * 86400000
  const start = new Date(midnight + (17 - localParts(new Date(midnight)).hour) * 3600000)
  const end = new Date(start.getTime() + 2 * 60 * 60 * 1000)
  return { start, end, caption: (offset === 0 ? 'Today' : dateLabel.format(start)) + ' · 5–7 PM Pacific' }
}

function stamp(d: Date) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z')
}

type GameTime = ReturnType<typeof nextGame>
const title = 'Tapped In! Live Trivia'
const instructions = 'Scan the coaster to join the game. https://tappedin.lol/'

function googleCalendar({ start, end }: GameTime) {
  const params = new URLSearchParams({
    action: 'TEMPLATE', text: title, details: instructions,
    dates: stamp(start) + '/' + stamp(end), stz: timeZone, etz: timeZone,
  })
  const web = 'https://calendar.google.com/calendar/r/eventedit?' + params
  // Android Chrome can hand a direct, user-tapped intent link to Google Calendar.
  // Keep the same event in the fallback if no app accepts the template.
  const app = 'intent://www.google.com/calendar/render?' + params.toString().replace(/\+/g, '%20')
    + '#Intent;scheme=https;package=com.google.android.calendar;action=android.intent.action.VIEW;'
    + 'S.browser_fallback_url=' + encodeURIComponent(web) + ';end'
  return { web, app }
}

function downloadCalendar(game: GameTime) {
  const start = stamp(game.start)
  const event = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tapped In//Trivia//EN',
    'BEGIN:VEVENT', 'UID:trivia-' + start + '@tappedin.lol', 'DTSTAMP:' + stamp(new Date()),
    'DTSTART:' + start, 'DTEND:' + stamp(game.end), 'SUMMARY:' + title,
    'DESCRIPTION:' + instructions, 'URL:https://tappedin.lol/',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n')
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([event], { type: 'text/calendar;charset=utf-8' }))
  link.download = 'Tapped In - Thursday Trivia.ics'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

function PracticeClue() {
  const [step, setStep] = useState<'ready' | 'typing' | 'correct' | 'reveal'>('ready')
  const [answer, setAnswer] = useState('')
  return (
    <section>
      <div><b className="ti-label">Try a clue</b><small>Word play · 400 pts</small></div>
      <h2>What five-letter word becomes shorter when you add two letters to it?</h2>
      {step === 'ready' ? <>
        <button className="ti-buzzer ti-live" onClick={() => setStep('typing')}>TAP IN!</button>
        <small>Just for practice. No timer.</small>
      </> : step === 'typing' ? <>
        <form onSubmit={e => {
          e.preventDefault()
          setStep(/^(what is |what’s |what's )?short[?.!]*$/i.test(answer.trim()) ? 'correct' : 'reveal')
        }}>
          <input autoFocus aria-label="Your answer" placeholder="Your answer" autoComplete="off"
            maxLength={60} value={answer} onChange={e => setAnswer(e.target.value)} required />
          <button className="primary">Check</button>
        </form>
        <button className="link" onClick={() => setStep('reveal')}>Show answer</button>
      </> : <div className="outcome" role="status">
        <strong>{step === 'correct' ? 'You got it! Short.' : 'The answer is “short.”'}</strong>
        <p>Add “er” to “short” and you get “shorter.”</p>
        <button className="link" onClick={() => { setAnswer(''); setStep('ready') }}>Try the buzzer again</button>
      </div>}
    </section>
  )
}

export default function CoasterWelcome() {
  const [game, setGame] = useState(() => nextGame(new Date()))
  const [signup, setSignup] = useState(false)
  const android = /Android/i.test(navigator.userAgent)
  const calendar = googleCalendar(game)
  useEffect(() => {
    const refresh = () => {
      const next = nextGame(new Date())
      setGame(prev => prev.caption === next.caption && prev.start.getTime() === next.start.getTime() ? prev : next)
    }
    const timer = window.setInterval(refresh, 15000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  return (
    <main className="coaster">
      <header><Wordmark /><span>No live game</span></header>
      <p className="weekly">Every Thursday at 5 PM Pacific</p>
      <h1>Think you can beat the room?</h1>
      <p>Tapped In! is live trivia. Play solo or team up with your table. Your phone is your buzzer.</p>
      <PracticeClue />
      <div className="signup">
        <p className="date">{game.caption}</p>
        <h3>Join the next game</h3>
        <p>Scan this coaster again on game night. No app to download.</p>
        <a className="primary" href={android ? calendar.app : calendar.web}
          target={android ? undefined : '_blank'} rel="noopener noreferrer">
          Open in Google Calendar
        </a>
        <details className="calendar-options">
          <summary>{android ? 'More calendar options' : 'Other calendars'}</summary>
          {android && <a className="link" href={calendar.web} target="_blank" rel="noopener noreferrer">
            Open Google Calendar in browser
          </a>}
          <p>For Apple Calendar, Outlook, or another calendar, open the file to review and save the event.</p>
          <button className="link" onClick={() => downloadCalendar(game)}>Download calendar file (.ics)</button>
        </details>
        {!signup ? <button className="link" onClick={() => setSignup(true)}>Get trivia updates by email</button>
          : <MailingListSignup style={{ margin: '12px auto 0', maxWidth: 'none' }} />}
      </div>
      <details>
        <summary>How does game night work?</summary>
        <ol>
          <li>Scan the code. Pick a nickname and join your table or play solo.</li>
          <li>Listen to the host read the clue. Wait for the red buzzer, then tap and type your answer.</li>
          <li>Get it right to earn points and pick the next clue. A wrong answer costs points.</li>
        </ol>
      </details>
      <p className="note">Waiting for the host? Team options appear here when the lobby opens.</p>
    </main>
  )
}
