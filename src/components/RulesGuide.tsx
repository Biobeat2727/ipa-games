import { FIRST_ROUND } from '../lib/rounds'
import Wordmark from './Wordmark'
import { PlayerSeal, InitialSeal } from './GameSeal'
import './RulesGuide.css'

const sampleClue = 'How many strings does a standard guitar have?'

// Keep the order stable across host, projector and phones. Only the index is broadcast.
export const cues = [
  {
    example: 'team',
    title: 'Welcome to Tapped In!',
    line: 'Play solo or team up. Every phone is a buzzer.',
    note: 'Hello friends and welcome to Tapped In! The Jeopardy-style trivia game where the power is in your hands! I will tell you, it’s a lot easier to tap in first with a team. So go solo at your own risk.',
  },
  {
    example: 'wait',
    title: 'Listen first',
    line: 'You’ll see the category and value while I read. Early taps can lock out your whole team.',
    note: 'Let’s say you picked Sound Check for 400. While I read, all you’ll see is the category and point amount. How many strings does a standard guitar have?',
  },
  {
    example: 'buzz',
    title: 'Red means go',
    line: 'When the clue appears and the buzzer turns red, tap once.',
    note: 'Now you can see the question and tap in. Keep your thumbs ready, but wait for red or you can lock your team out.',
  },
  {
    example: 'type',
    title: 'You’ve got 15 seconds',
    line: 'Anyone on your team can type. The first answer you submit counts.',
    note: 'So if I tap in, anybody on my team can type in “six” and hit submit. We’ve got 15 seconds, and our first answer counts.',
  },
  {
    example: 'score',
    title: 'Make it count',
    line: '“Cheers!” means a tie. All tied teams can score. The first to submit a correct answer picks next.',
    note: 'Get it right, you’re up 400 and you pick next. Get it wrong, you lose 400. So pick your moment to shoot your shot. Now, if you see “Cheers!” on your phone, you tapped in at almost the same time as another team. You can all get the points, but whoever gets the right answer in first picks next.',
  },
  {
    example: 'double',
    title: 'A hidden surprise',
    line: 'Only the player or team that picks a Double Tap gets to answer.',
    note: 'There are three hidden Double Taps per round. If you happen to pick one, only your team gets to answer. You also get to wager your points, so make sure it’s a category you’re comfortable with before you wager it all. Fair warning, you will be peer pressured by the other players.',
  },
  {
    example: 'final',
    title: 'Make it to Final Tap',
    line: 'Finish Round 3 above zero to play the final clue.',
    note: 'You’ve got to be in the positive at the end of Round 3 to play for the win in Final Tap. All right, friends, let’s see your categories!',
  },
] as const

type Example = typeof cues[number]['example']

function RuleExample({ kind }: { kind: Example }) {
  switch (kind) {
    case 'team':
      return <>
        <div className="rg-choice"><PlayerSeal />With a team</div>
        <div className="rg-choice"><PlayerSeal solo />On my own</div>
      </>
    case 'wait':
    case 'buzz':
      return <>
        <div className="rg-clue">
          {kind === 'wait'
            ? <><span className="ti-label">Category</span><b className="ti-stage-heading">Sound Check</b><strong>$400</strong></>
            : <><span className="ti-label">Sound Check · $400</span><b>{sampleClue}</b></>}
        </div>
        <div className={kind === 'wait' ? 'ti-buzzer ti-waiting' : 'ti-buzzer ti-live'}>
          {kind === 'wait' ? 'WAIT' : 'TAP IN!'}
        </div>
      </>
    case 'type':
      return <>
        <div className="rg-clock"><span>You’re in! Type fast!</span><b>15</b></div>
        <div className="rg-track" />
        <div className="rg-answer">Six<span /></div>
        <div className="rg-send btn-beer">Submit Response</div>
      </>
    case 'score':
      return <>
        <div className="ti-label">Sound Check · $400</div>
        <div className="rg-result text-green-400"><b>✓ Correct!</b><strong>+400</strong></div>
        <div className="rg-result text-red-400"><b>✕ Wrong!</b><strong>−400</strong></div>
      </>
    case 'double':
      return <>
        <strong className="rg-double">DOUBLE TAP!</strong>
        <div className="rg-choice"><InitialSeal name="Night Owls" /><div><span className="ti-label">Your pick</span>Night Owls</div></div>
      </>
    case 'final':
      return <>
        <div className="ti-label">End of Round 3</div>
        <div className="rg-result"><b>Night Owls</b><strong>1,200</strong></div>
        <div className="rg-result"><b>Quiz Cats</b><strong>400</strong></div>
        <div className="rg-result rg-out"><b>Odd Ducks</b><strong>0</strong></div>
      </>
  }
}

export function PlayerRules({ step, projector = false }: { step: number; projector?: boolean }) {
  const cue = cues[step]
  if (!cue) return null
  return (
    <main className={'rg bar-bg' + (projector ? ' rg-wide' : '')}>
      <div className="rg-layout">
        <section aria-live="polite" aria-atomic="true">
          <Wordmark className="rg-brand" />
          <p className="ti-label">How to play · {step + 1} / {cues.length}</p>
          <div aria-hidden="true" className="rg-progress">
            {cues.map((item, index) => (
              <span key={item.example} className={index <= step ? 'bg-amber-400' : 'bg-gray-700'} />
            ))}
          </div>
          <h1 className="ti-title">{cue.title}</h1>
          <p className="rg-line">{cue.line}</p>
        </section>
        {/* Visual examples have no buttons, inputs, timer or game handlers. */}
        <div className="rg-demo" aria-hidden="true">
          <div className="rg-caption">Example</div>
          <div className={'rg-panel ' + (cue.example === 'double' ? 'dt-bg' : '')}>
            <RuleExample kind={cue.example} />
          </div>
        </div>
      </div>
    </main>
  )
}


export function rulesStep(event: { round: number; guideStep?: unknown; done?: boolean; revealed_ids: string[] }) {
  const step = event.guideStep
  return !event.done && event.round === FIRST_ROUND && event.revealed_ids?.length === 0 &&
    typeof step === 'number' && Number.isInteger(step) && step >= 0 && step < cues.length ? step : -1
}

export function RulesGuide({ step, onChange }: { step: number; onChange: (step: number) => void }) {
  const cue = cues[step]
  const button = 'rounded-xl border border-amber-300/50 text-amber-200 px-4 py-3 font-bold'
  return (
    <section className="mb-4">
      {!cue ? (
        <button className={button + ' w-full'} onClick={() => onChange(0)}>Show rules on projector and phones</button>
      ) : (
        <div className="glass-card rounded-2xl p-4">
          <p className="ti-label mb-2">{step + 1} / {cues.length} · {cue.title}</p>
          <p className="ti-title text-2xl">{cue.line}</p>
          <p className="ti-label mt-5">Read aloud</p>
          <p className="my-3 text-gray-300">{cue.note}</p>
          <div className="flex flex-wrap gap-2">
            {step > 0 && <button className={button} onClick={() => onChange(step - 1)}>Back</button>}
            <button className={button} onClick={() => onChange(-1)}>{step === cues.length - 1 ? 'End rules · Back to categories' : 'End rules'}</button>
            {step < cues.length - 1 && <button className="btn-beer flex-1 rounded-xl px-4 py-3 font-black" onClick={() => onChange(step + 1)}>Next</button>}
          </div>
        </div>
      )}
    </section>
  )
}
