/** @jest-environment jsdom */
/**
 * The game on the open view, while walking: pick a role, follow the clock and
 * the objectives, then read what the run cost each role and play it again.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { bindWalkGame, WalkGamePlay, type WalkGame } from '@permitzip/bim-kernel'
import { MutinyThemeProvider, mutinyDarkTheme, mutinyDefaultTheme } from '@permitzip/bim-ui'
import type { ModelViewer3D, WalkGameView } from '@permitzip/bim-viewer-3d'
import { clockText, walkedText, WalkGameHud } from '../src/editor/WalkGameHud'

const at = (x: number) => ({ x, y: 0, z: 0 })
const start = (x: number) => ({ x, y: 0 })
const game: WalkGame = {
  version: 1, title: 'Dinner <img src=x onerror=alert(1)>', intro: 'Get it out hot.', timeLimitSeconds: 90,
  bindings: { places: { door: start(0), range: start(5000), table: start(10_000), line: { ...start(2500), radiusMm: 300 } } },
  counters: [{ id: 'plates', label: 'Plates' }, { id: 'quiet' }],
  roles: [{ id: 'chef', name: 'Chef', start: 'door' }, { id: 'server', name: 'Server', start: 'door', speedMmPerSec: 1000 }, { id: 'host', name: 'Host', start: 'door', npc: true }],
  objectives: [
    { id: 'pan', label: 'Heat the pan', role: 'chef', kind: 'reach', at: 'range', points: 10 },
    { id: 'plate', label: 'Plate up', role: 'chef', kind: 'reach', at: 'door', points: 5, after: ['pan'] },
    { id: 'serve', label: 'Take it out', role: 'server', kind: 'reach', at: 'table', after: ['plate'], withinSeconds: 1 },
  ],
  penalties: [{ id: 'line', label: 'Crossed the line', points: 3, when: [{ kind: 'enter', place: 'line' }] }],
}

/** The viewer's half, on the kernel's own rules: the chef stands where the test says. */
function playing(missing: readonly string[] = [], said: WalkGameView['said'] = []) {
  let report: (view: WalkGameView | null) => void = () => {}
  let play: WalkGamePlay | null = null
  let role: string | null = null
  const show = () => play && report({ status: play.status(), role, lastPenalty: play.status().penalties[0]?.times ? { label: 'Crossed the line', points: 3 } : null, said })
  const begin = jest.fn((as: string | null) => {
    role = as
    play = new WalkGamePlay(game, bindWalkGame(game, {}), { people: as === null ? [] : [as] })
    show()
  })
  const dispose = jest.fn()
  const viewer = { startWalkGame: (_game: WalkGame, to: typeof report) => { report = to; return { missing, begin, end: () => report(null), dispose } } }
  const step = (seconds: number, x: number) => act(() => { play?.step(seconds, new Map([['chef', at(x)]])); show() })
  return { viewer: viewer as unknown as ModelViewer3D, begin, dispose, step }
}

const hud = (viewer: ModelViewer3D, theme = mutinyDefaultTheme) => render(
  <MutinyThemeProvider theme={theme}><WalkGameHud viewer={viewer} game={game} units="metric" /></MutinyThemeProvider>,
)

it.each([['light', mutinyDefaultTheme], ['dark', mutinyDarkTheme]])('plays a role from the picker to the summary and again (%s)', (_name, theme) => {
  const exit = jest.fn()
  document.exitPointerLock = exit
  const { viewer, begin, dispose, step } = playing()
  const { container, unmount } = hud(viewer, theme)
  // What a saved game says is text.
  expect(screen.getByText(game.title)).toBeTruthy()
  expect(container.querySelector('img')).toBeNull()
  expect(container.querySelector('[data-slot][style]')).toBeNull()
  expect(screen.getByText(/3 things to do in 1:30/)).toBeTruthy()

  // Nobody can take a role only an NPC plays.
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Play Chef', 'Play Server', 'Watch'])
  fireEvent.click(screen.getByRole('button', { name: 'Play Chef' }))
  expect(begin).toHaveBeenLastCalledWith('chef')
  expect(screen.getByText('You are the Chef · 0 of 2 done')).toBeTruthy()
  expect(within(screen.getByRole('list', { name: 'To do now' })).getAllByRole('listitem').map((i) => i.textContent)).toEqual(['Heat the pan'])
  expect(screen.getByRole('timer').textContent).toBe('1:30')
  step(5, 2500)
  expect(screen.getByRole('status').textContent).toBe('−3 · Crossed the line')
  expect(screen.getByTestId('walk-game-score').textContent).toBe('-3 pts')
  step(5, 5000)
  expect(screen.getByText('Plate up')).toBeTruthy()
  step(5, 2500)
  step(5, 0)
  expect(screen.getByText('All yours are done. Waiting for the others.')).toBeTruthy()
  expect(exit).not.toHaveBeenCalled()
  for (let i = 0; i < 120; i++) step(0.1, 0)

  const summary = screen.getByTestId('walk-game-summary')
  expect(exit).toHaveBeenCalledTimes(1)
  expect(summary.textContent).toContain('9 points in 0:30 · 1 late')
  expect(summary.textContent).toContain('Crossed the line: 2 × −3')
  expect(within(summary).getAllByRole('row').map((row) => [...row.children].map((c) => c.textContent))).toEqual([
    ['Role', 'Done', 'Walked', 'Walking', 'Working', 'Waiting'],
    ['Chef', '2 of 2', '8 m', '0:15', '0:00', '0:10'],
    ['Server (NPC)', '1 of 1', '10 m', '0:10', '0:00', '0:20'],
    ['Host (NPC)', '0 of 0', '0 m', '0:00', '0:00', '0:30'],
  ])
  fireEvent.click(screen.getByRole('button', { name: 'Play again' }))
  expect(begin).toHaveBeenCalledTimes(2)
  expect(begin).toHaveBeenLastCalledWith('chef')
  fireEvent.click(screen.getByRole('button', { name: 'Stop game' }))
  fireEvent.click(screen.getByRole('button', { name: 'Watch' }))
  expect(begin).toHaveBeenLastCalledWith(null)
  expect(screen.getByText('Watching everyone · 0 of 3 done')).toBeTruthy()
  unmount()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('names what a game lacks before it starts', () => {
  hud(playing(['part "plate"', 'place "pass"']).viewer)
  expect(screen.getByRole('alert').textContent).toContain('This model has nothing for part "plate", place "pass".')
})

it.each([['light', mutinyDefaultTheme], ['dark', mutinyDarkTheme]])('shows labelled counters and what people say, as text (%s)', (_name, theme) => {
  const line = 'Order up <img src=x onerror=alert(1)>'
  const { container } = hud(playing([], [{ key: 1, text: line, from: 'Host' }, { key: 2, text: 'Doors open', from: null }]).viewer, theme)
  fireEvent.click(screen.getByRole('button', { name: 'Play Chef' }))
  expect(screen.getByTestId('walk-game-counters').textContent).toBe('Plates0')
  expect([...screen.getByRole('log').children].map((p) => p.textContent)).toEqual([`Host: ${line}`, 'Doors open'])
  expect(container.querySelector('img')).toBeNull()
})

it('prints times and distances short', () => {
  expect([0, 7.9, 60, 750].map(clockText)).toEqual(['0:00', '0:07', '1:00', '12:30'])
  expect(walkedText(214_400, 'metric')).toBe('214 m')
  expect(walkedText(30_480, 'imperial')).toBe('100 ft')
})
