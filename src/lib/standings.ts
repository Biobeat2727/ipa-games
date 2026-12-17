/** Competition places, e.g. 1, 1, 3. Display only, independent of turn order. */
export function placesByScore(scores: number[]) {
  const places = new Map<number, number>()
  scores.slice().sort((a, b) => b - a).forEach((score, i) => {
    if (!places.has(score)) places.set(score, i + 1)
  })
  return (score: number) => places.get(score)!
}

export function placeLabel(place: number) {
  return ['🥇', '🥈', '🥉'][place - 1] ?? '#' + place
}
