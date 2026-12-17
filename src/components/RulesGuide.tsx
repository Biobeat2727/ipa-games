// Only the index travels over the room channel. Presenter notes stay off screen.
export const cues = [
  {
    title: 'Wait for the light',
    line: 'Tap once when WAIT changes to TAP IN!',
    note: 'I read the clue, then there’s a random pause. Anyone can tap. Three early taps in 1.5 seconds on one phone lock out the team.',
  },
  {
    title: 'Tap in, then type',
    line: 'Anyone can type. Your team’s first answer counts.',
    note: 'You have 15 seconds from your buzz. Anyone on the team can submit, even if a teammate tapped in. Send your answer even if you’re in line.',
  },
  {
    title: 'Cheers! means a tie',
    line: 'Every tied team can score. First correct answer picks next.',
    note: 'When Cheers! is on, teams that tap within a tenth of a second of the first buzz share the chance to score.',
  },
  {
    title: 'Right adds. Wrong subtracts.',
    line: 'Win the clue to pick next. Finish above zero for Final Tap.',
    note: 'Pick a category and value on your phone. Double Tap is just for the picking team. If nobody is above zero, the top three advance.',
  },
]

export function RulesGuide({ step, onChange }: { step: number; onChange: (step: number) => void }) {
  const cue = cues[step]
  const button = 'rounded-xl border border-amber-300/50 text-amber-200 px-4 py-3 font-bold'
  return (
    <section className="mb-4">
      {!cue ? (
        <button className={button + ' w-full'} onClick={() => onChange(0)}>Show rules on projector</button>
      ) : (
        <div className="glass-card rounded-2xl p-4">
          <p className="ti-label mb-2">{step + 1} / {cues.length} · {cue.title}</p>
          <p className="ti-title text-2xl">{cue.line}</p>
          <p className="my-3 text-gray-300">{cue.note}</p>
          <div className="flex flex-wrap gap-2">
            {step > 0 && <button className={button} onClick={() => onChange(step - 1)}>Back</button>}
            <button className={button} onClick={() => onChange(-1)}>End rules</button>
            {step < cues.length - 1 && <button className="btn-beer flex-1 rounded-xl px-4 py-3 font-black" onClick={() => onChange(step + 1)}>Next</button>}
          </div>
        </div>
      )}
    </section>
  )
}
