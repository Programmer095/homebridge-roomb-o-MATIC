import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { HistoryFile, MissionTracker } from './missionHistory.js'
import type { CountersRecord, MissionRecord } from './missionHistory.js'

const docked = { batPct: 100, cleanMissionStatus: { cycle: 'none', phase: 'charge', mssnM: 0, nMssn: 1172 } }
const counters = {
  batteryType: 'lith',
  bbrun: { hr: 519, min: 17 },
  bbmssn: { nMssn: 1172, nMssnOk: 337, nMssnF: 835, aMssnM: 13 },
  bbchg3: { nAvail: 3322, estCap: 0 },
}

function at(minutes: number): Date {
  return new Date(Date.UTC(2026, 10, 27, 14, minutes))
}

function running(batPct: number, phase: string, mssnM: number, extra: Record<string, unknown> = {}) {
  return { batPct, cleanMissionStatus: { cycle: 'clean', phase, mssnM, nMssn: 1173, initiator: 'localApp', error: 0, ...extra } }
}

function missions(records: unknown[]): MissionRecord[] {
  return records.filter((entry): entry is MissionRecord => (entry as { type: string }).type === 'mission')
}

describe('mission history', () => {
  it('records one mission from start to the return to idle with battery start, end, and low', () => {
    const tracker = new MissionTracker()
    const out = [
      ...tracker.observe(docked, at(0)),
      ...tracker.observe(running(100, 'run', 0), at(1)),
      ...tracker.observe(running(71, 'run', 30), at(31)),
      ...tracker.observe(running(64, 'hmPostMsn', 37), at(38)),
      ...tracker.observe({ batPct: 63, cleanMissionStatus: { cycle: 'none', phase: 'charge', mssnM: 0 } }, at(40)),
    ]
    expect(missions(out)).toEqual([{
      type: 'mission',
      startedAt: at(1).toISOString(),
      endedAt: at(40).toISOString(),
      wallMinutes: 39,
      robotMinutes: 37,
      batteryStart: 100,
      batteryEnd: 63,
      batteryLow: 63,
      recharged: false,
      joinedMidMission: false,
      cycle: 'clean',
      initiator: 'localApp',
      lastPhase: 'hmPostMsn',
      endPhase: 'charge',
      error: undefined,
      missionNumber: 1173,
    }])
  })

  it('writes nothing while the robot sits on the dock', () => {
    const tracker = new MissionTracker()
    expect(missions([
      ...tracker.observe(docked, at(0)),
      ...tracker.observe({ ...docked, batPct: 99 }, at(5)),
    ])).toEqual([])
  })

  it('marks a mission that recharged partway so its drain is not read as one discharge', () => {
    const tracker = new MissionTracker()
    tracker.observe(docked, at(0))
    tracker.observe(running(100, 'run', 0), at(1))
    tracker.observe(running(12, 'hmMidMsn', 50), at(51))
    tracker.observe(running(40, 'charge', 50), at(80))
    tracker.observe(running(90, 'run', 55), at(140))
    const [mission] = missions(tracker.observe({ batPct: 70, cleanMissionStatus: { cycle: 'none', phase: 'charge' } }, at(170)))
    expect(mission.recharged).toBe(true)
    expect(mission.batteryLow).toBe(12)
    expect(mission.lastPhase).toBe('run')
  })

  it('marks a mission already under way when Homebridge started', () => {
    const tracker = new MissionTracker()
    tracker.observe(running(80, 'run', 10), at(0))
    const [mission] = missions(tracker.observe({ batPct: 60, cleanMissionStatus: { cycle: 'none', phase: 'stop' } }, at(20)))
    expect(mission.joinedMidMission).toBe(true)
    expect(mission.endPhase).toBe('stop')
  })

  it('keeps the error a stuck robot reported', () => {
    const tracker = new MissionTracker()
    tracker.observe(docked, at(0))
    tracker.observe(running(90, 'stuck', 5, { error: 7 }), at(6))
    tracker.observe(running(89, 'stuck', 0, { error: 0 }), at(7))
    const [mission] = missions(tracker.observe({ batPct: 88, cleanMissionStatus: { cycle: 'none', phase: 'stop' } }, at(9)))
    expect(mission.error).toBe(7)
    expect(mission.robotMinutes).toBe(5)
    expect(mission.lastPhase).toBe('stuck')
  })

  it('waits for the battery level before taking the counters snapshot', () => {
    const tracker = new MissionTracker()
    expect(tracker.observe({ ...counters }, at(0))).toEqual([])
    expect(tracker.observe({ ...docked, ...counters }, at(1))).toMatchObject([{ type: 'counters', battery: 100, batteryType: 'lith' }])
  })

  it('snapshots the lifetime counters once per day', () => {
    const tracker = new MissionTracker()
    const first = tracker.observe({ ...docked, ...counters }, at(0))
    const sameDay = tracker.observe({ ...docked, ...counters }, at(30))
    const nextDay = tracker.observe({ ...docked, ...counters }, new Date(at(0).getTime() + 24 * 3600_000))
    expect(first).toEqual([{
      type: 'counters',
      at: at(0).toISOString(),
      battery: 100,
      batteryType: 'lith',
      runHours: 519,
      runMinutes: 17,
      missions: 1172,
      missionsOk: 337,
      missionsFailed: 835,
      averageMissionMinutes: 13,
      chargesAvailable: 3322,
      estimatedCapacity: 0,
    } satisfies CountersRecord])
    expect(sameDay).toEqual([])
    expect(nextDay).toHaveLength(1)
  })

  it('appends records as JSON lines, creating the folder, and keeps going after a failed write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roomba-history-'))
    try {
      const errors: unknown[] = []
      const path = join(dir, 'nested', 'history.jsonl')
      const file = new HistoryFile(path, error => errors.push(error))
      await file.append([{ type: 'counters', at: 'a' }])
      await file.append([])
      await file.append([{ type: 'counters', at: 'b' }, { type: 'counters', at: 'c' }])
      const lines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line).at)
      expect(lines).toEqual(['a', 'b', 'c'])

      const flaky = new HistoryFile(join(dir, 'blocked', 'history.jsonl'), error => errors.push(error))
      await writeFile(join(dir, 'blocked'), 'a file where the folder should be')
      await flaky.append([{ type: 'counters', at: 'lost' }])
      expect(errors).toHaveLength(1)
      await rm(join(dir, 'blocked'))
      await flaky.append([{ type: 'counters', at: 'kept' }])
      expect((await readFile(join(dir, 'blocked', 'history.jsonl'), 'utf8')).trim()).toContain('"kept"')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
