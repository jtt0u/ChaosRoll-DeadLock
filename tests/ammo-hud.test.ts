import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('../src/client/panorama/scripts/chaos_roll_match_stats.js', import.meta.url), 'utf8')

test('crosshair reserves both ammo columns for large magazines without overriding live shots', () => {
  const view = runInNewContext(script + '\n;ChaosRollMatchStats', { ChaosRollNativeAbilities: true })
  const label = (width: string) => ({ style: { width }, text: '', IsValid: () => true })
  const current = label('32px')
  const maximum = label('50px')
  const hud = {
    FindChildTraverse: () => null,
    FindChildrenWithClassTraverse: (name: string) =>
      name === 'weapon_ammo' ? [current] : name === 'weapon_ammo_max' ? [maximum] : [],
  }
  function render(count: string, capacity: number) {
    current.text = count
    view.render({ get: (key: string) => key === 'heroStats' ? JSON.stringify({ Ammo: capacity }) : '' }, hud)
    assert.equal(current.text, count)
    assert.equal(maximum.text, ' / ' + capacity)
    return [current.style.width, maximum.style.width]
  }
  assert.deepEqual(render('999', 999), ['32px', '50px'])
  const wide = render('1000', 1000)
  assert.deepEqual(wide, ['48px', '66px'])
  assert.deepEqual(render('2,975', 2976), wide)
  current.text = '998'
  view.refresh(hud)
  assert.equal(current.text, '998')
  assert.deepEqual(render('0', 2976), wide)
  assert.deepEqual(render('1001', 999), wide)
  assert.deepEqual(render('12345', 12345), ['64px', '82px'])
  assert.deepEqual(render('40', 40), ['32px', '50px'])
  render('2976', 2976)
  view.clear()
  assert.deepEqual([current.style.width, maximum.style.width], ['32px', '50px'])
  assert.equal(current.text, '2976')
})
