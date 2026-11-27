import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface MissionRecord {
  type: 'mission'
  startedAt: string
  endedAt: string
  wallMinutes: number
  robotMinutes?: number
  batteryStart: number
  batteryEnd: number
  batteryLow: number
  recharged: boolean
  joinedMidMission: boolean
  cycle?: string
  initiator?: string
  lastPhase?: string
  endPhase?: string
  error?: number
  missionNumber?: number
}

export interface CountersRecord {
  type: 'counters'
  at: string
  battery?: number
  batteryType?: string
  runHours?: number
  runMinutes?: number
  missions?: number
  missionsOk?: number
  missionsFailed?: number
  averageMissionMinutes?: number
  chargesAvailable?: number
  estimatedCapacity?: number
}

export type HistoryRecord = MissionRecord | CountersRecord

interface OpenMission {
  startedAt: Date
  batteryStart: number
  batteryLow: number
  recharged: boolean
  joinedMidMission: boolean
  cycle?: string
  initiator?: string
  lastPhase?: string
  robotMinutes?: number
  error?: number
  missionNumber?: number
}

interface MissionStatus {
  cycle?: unknown
  phase?: unknown
  mssnM?: unknown
  error?: unknown
  initiator?: unknown
  nMssn?: unknown
}

export class MissionTracker {
  private open?: OpenMission
  private seen = false
  private lastCountersDay?: string

  observe(state: Record<string, unknown>, now: Date): HistoryRecord[] {
    const records: HistoryRecord[] = []
    const counters = this.counters(state, now)
    if (counters) {
      records.push(counters)
    }
    const status = state.cleanMissionStatus as MissionStatus | undefined
    const battery = finite(state.batPct)
    const cycle = text(status?.cycle)
    if (!status || battery === undefined || cycle === undefined) {
      return records
    }
    const phase = text(status.phase)
    const firstLook = !this.seen
    this.seen = true

    if (cycle === 'none') {
      if (this.open) {
        records.push(this.close(this.open, now, battery, phase))
        this.open = undefined
      }
      return records
    }

    if (!this.open) {
      this.open = {
        startedAt: now,
        batteryStart: battery,
        batteryLow: battery,
        recharged: false,
        joinedMidMission: firstLook,
      }
    }
    const open = this.open
    open.batteryLow = Math.min(open.batteryLow, battery)
    open.cycle = cycle
    open.initiator = text(status.initiator) ?? open.initiator
    open.missionNumber = finite(status.nMssn) ?? open.missionNumber
    if (phase === 'charge') {
      open.recharged = true
    }
    else if (phase) {
      open.lastPhase = phase
    }
    const minutes = finite(status.mssnM)
    if (minutes !== undefined && minutes > 0) {
      open.robotMinutes = minutes
    }
    const error = finite(status.error)
    if (error) {
      open.error = error
    }
    return records
  }

  private close(open: OpenMission, now: Date, battery: number, endPhase: string | undefined): MissionRecord {
    return {
      type: 'mission',
      startedAt: open.startedAt.toISOString(),
      endedAt: now.toISOString(),
      wallMinutes: Math.round((now.getTime() - open.startedAt.getTime()) / 6000) / 10,
      robotMinutes: open.robotMinutes,
      batteryStart: open.batteryStart,
      batteryEnd: battery,
      batteryLow: Math.min(open.batteryLow, battery),
      recharged: open.recharged,
      joinedMidMission: open.joinedMidMission,
      cycle: open.cycle,
      initiator: open.initiator,
      lastPhase: open.lastPhase,
      endPhase,
      error: open.error,
      missionNumber: open.missionNumber,
    }
  }

  private counters(state: Record<string, unknown>, now: Date): CountersRecord | undefined {
    const run = record(state.bbrun)
    const missions = record(state.bbmssn)
    // The robot reports its counters before its battery on connect; a snapshot without the battery is not worth keeping.
    if ((!run && !missions) || finite(state.batPct) === undefined) {
      return undefined
    }
    const day = localDay(now)
    if (day === this.lastCountersDay) {
      return undefined
    }
    this.lastCountersDay = day
    const charge = record(state.bbchg3)
    return {
      type: 'counters',
      at: now.toISOString(),
      battery: finite(state.batPct),
      batteryType: text(state.batteryType),
      runHours: finite(run?.hr),
      runMinutes: finite(run?.min),
      missions: finite(missions?.nMssn),
      missionsOk: finite(missions?.nMssnOk),
      missionsFailed: finite(missions?.nMssnF),
      averageMissionMinutes: finite(missions?.aMssnM),
      chargesAvailable: finite(charge?.nAvail),
      estimatedCapacity: finite(charge?.estCap),
    }
  }
}

export class HistoryFile {
  private chain: Promise<void> = Promise.resolve()

  constructor(
    readonly path: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  append(records: HistoryRecord[]): Promise<void> {
    if (records.length === 0) {
      return this.chain
    }
    const lines = records.map(entry => `${JSON.stringify(entry)}\n`).join('')
    this.chain = this.chain
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true })
        await appendFile(this.path, lines, 'utf8')
      })
      .catch(this.onError)
    return this.chain
  }
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}
