import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { API, Logging, PlatformAccessory, Service } from 'homebridge'

import { describe, expect, it, vi } from 'vitest'

import { RoombaAccessory, type RobotFactory } from './accessory.js'
import { RUN_MODE_CLEANING, RUN_MODE_IDLE } from './mission.js'
import { getRoombas } from './roomba.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import type { DeviceConfig } from './settings.js'

const On = { name: 'On' }
const BatteryLevel = { name: 'BatteryLevel' }
const ChargingState = { name: 'ChargingState', CHARGING: 1, NOT_CHARGING: 0 }
const ContactSensorState = { name: 'Contact', CONTACT_DETECTED: 0, CONTACT_NOT_DETECTED: 1 }
const StatusLowBattery = { name: 'StatusLowBattery', BATTERY_LEVEL_LOW: 1, BATTERY_LEVEL_NORMAL: 0 }

class FakeService {
  readonly characteristics = new Map<unknown, { value?: unknown, setHandler?: (value: unknown) => unknown, onSet: (cb: (value: unknown) => unknown) => unknown }>()

  constructor(public displayName?: string, public subtype?: string) {}

  getCharacteristic(type: unknown) {
    let characteristic = this.characteristics.get(type)
    if (!characteristic) {
      characteristic = {
        onSet: (callback) => {
          characteristic!.setHandler = callback
          return characteristic
        },
      }
      this.characteristics.set(type, characteristic)
    }
    return characteristic
  }

  setCharacteristic(type: unknown, value: unknown) {
    this.getCharacteristic(type).value = value
    return this
  }

  updateCharacteristic(type: unknown, value: unknown) {
    return this.setCharacteristic(type, value)
  }
}

function fakeApi(): API {
  const hap = {
    uuid: { generate: (value: string) => `uuid:${value}` },
    Categories: { FAN: 3 },
    Service: {
      Fan: FakeService,
      Switch: FakeService,
      Battery: FakeService,
      ContactSensor: FakeService,
    },
    Characteristic: { On, BatteryLevel, ChargingState, ContactSensorState, StatusLowBattery },
  }
  return { hap } as unknown as API
}

function fakeAccessory(): PlatformAccessory {
  const services: FakeService[] = []
  return {
    displayName: 'Roomba',
    UUID: 'uuid:test',
    context: {},
    getServiceById: (_type: unknown, subtype: string) => services.find(service => service.subtype === subtype),
    addService: (_type: new (name?: string, subtype?: string) => FakeService, name?: string, subtype?: string) => {
      const service = new FakeService(name, subtype)
      services.push(service)
      return service as unknown as Service
    },
    services,
  } as unknown as PlatformAccessory
}

function logger(): Logging & { lines: string[] } {
  const lines: string[] = []
  const write = (line: string) => {
    lines.push(line)
  }
  return {
    lines,
    info: write,
    warn: write,
    error: write,
    debug: write,
    log: write,
  } as unknown as Logging & { lines: string[] }
}

const device: DeviceConfig = {
  name: 'Hall Robot',
  blid: 'BLIDSECRET',
  robotpwd: 'PWDSECRET',
  ipaddress: '192.0.2.10',
}

describe('v1.2.1 behavior', () => {
  it('keeps the platform name existing configs already use', () => {
    expect(PLATFORM_NAME).toBe('Roomb-O-Matic')
    expect(PLUGIN_NAME).toBe('homebridge-roomb-o-matic')
  })

  it('normalizes configured robots and does not log the blid or password', async () => {
    const log = logger()
    const robots = await getRoombas([device], log)
    expect(robots).toEqual([device])
    expect(log.lines.join('\n')).not.toContain('BLIDSECRET')
    expect(log.lines.join('\n')).not.toContain('PWDSECRET')
    const mapped = await getRoombas({ one: device }, log)
    expect(mapped).toEqual([device])
  })

  it('exposes a Fan, dock switch, battery, and bin sensor and drives start, stop, and dock', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(async () => ({
        batPct: 42,
        bin: { full: true },
        cleanMissionStatus: { phase: 'charge' },
      })),
      end: vi.fn(),
    }
    const factory: RobotFactory = () => robot
    const accessory = fakeAccessory()
    const session = new RoombaAccessory(logger(), fakeApi(), accessory, device, { robotFactory: factory })
    const services = (accessory as unknown as { services: FakeService[] }).services
    expect(services.map(service => service.subtype)).toEqual(['vacuum', 'dock', 'battery', 'bin'])

    await session.handleActiveSet(true)
    await session.handleActiveSet(false)
    await session.handleDockSet(true)
    expect(robot.start).toHaveBeenCalledOnce()
    expect(robot.stop).toHaveBeenCalledOnce()
    expect(robot.dock).toHaveBeenCalledOnce()

    await session.fetchHybridState()
    expect(robot.getRobotState).toHaveBeenCalledWith(['batPct', 'cleanMissionStatus'])
    const battery = services.find(service => service.subtype === 'battery')!
    const bin = services.find(service => service.subtype === 'bin')!
    expect(battery.getCharacteristic(BatteryLevel).value).toBe(42)
    expect(battery.getCharacteristic(ChargingState).value).toBe(ChargingState.CHARGING)
    expect(battery.getCharacteristic(StatusLowBattery).value).toBe(StatusLowBattery.BATTERY_LEVEL_NORMAL)
    expect(bin.getCharacteristic(ContactSensorState).value).toBe(ContactSensorState.CONTACT_NOT_DETECTED)
    session.dispose()
  })

  it('maps selected rooms onto a cleanRoom mission', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      cleanRoom: vi.fn(async () => ({ ok: null })),
      setCleaningPassesTwo: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(async () => ({ batPct: 80, bin: { full: false }, cleanMissionStatus: { phase: 'stop' } })),
      end: vi.fn(),
    }
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), {
      ...device,
      cleanMode: 'deep',
      pmapId: 'pmap-1',
      userPmapvId: 'ver-1',
      rooms: [{ id: '5', name: 'Hall', selected: true }],
    }, { robotFactory: () => robot })
    await session.handleActiveSet(true)
    expect(robot.setCleaningPassesTwo).toHaveBeenCalledOnce()
    expect(robot.cleanRoom).toHaveBeenCalledWith({
      ordered: 1,
      pmap_id: 'pmap-1',
      user_pmapv_id: 'ver-1',
      regions: [{ region_id: '5', region_name: 'Hall', type: 'rid' }],
      twoPass: true,
      noAutoPasses: true,
    })
    expect(robot.start).not.toHaveBeenCalled()
    session.dispose()
  })

  it('reports a full robot on the charge phase as docked, not charging', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(async () => ({ batPct: 100, cleanMissionStatus: { phase: 'charge' } })),
      end: vi.fn(),
    }
    const accessory = fakeAccessory()
    const session = new RoombaAccessory(logger(), fakeApi(), accessory, device, { robotFactory: () => robot })
    const battery = (accessory as unknown as { services: FakeService[] }).services.find(service => service.subtype === 'battery')!
    await vi.waitFor(() => {
      expect(battery.getCharacteristic(ChargingState).value).toBe(ChargingState.NOT_CHARGING)
    })
    session.dispose()
  })

  it('pushes robot state as soon as the robot reports it, without waiting for the poll', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'state') {
          emitState = listener
        }
      }),
      end: vi.fn(),
    }
    const updateAccessoryState = vi.fn(async () => undefined)
    const accessory = fakeAccessory()
    const session = new RoombaAccessory(logger(), fakeApi(), accessory, device, {
      robotFactory: () => robot,
      matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
    })
    const vacuum = (accessory as unknown as { services: FakeService[] }).services.find(service => service.subtype === 'vacuum')!

    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    await vi.waitFor(() => {
      expect(vacuum.getCharacteristic(On).value).toBe(true)
    })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'hmUsrDock' } })
    await vi.waitFor(() => {
      expect(vacuum.getCharacteristic(On).value).toBe(false)
    })
    const runModes = () => updateAccessoryState.mock.calls
      .filter(call => (call as unknown[])[1] === 'rvcRunMode')
      .map(call => ((call as unknown[])[2] as { currentMode: number }).currentMode)
    await vi.waitFor(() => {
      expect(runModes()).toHaveLength(2)
    })
    expect(runModes()[0]).not.toBe(runModes()[1])
    session.dispose()
  })

  it('does not re-push Matter state when a report changes nothing the tiles show', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
        emitState = listener
      }),
      end: vi.fn(),
    }
    const updateAccessoryState = vi.fn(async () => undefined)
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, {
      robotFactory: () => robot,
      matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
    })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' }, pose: { point: { x: 1, y: 1 } } })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' }, pose: { point: { x: 2, y: 3 } } })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    const runModeCalls = () => updateAccessoryState.mock.calls.filter(call => (call as unknown[])[1] === 'rvcRunMode')
    await vi.waitFor(() => {
      expect(runModeCalls()).toHaveLength(1)
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(runModeCalls()).toHaveLength(1)
    session.dispose()
  })

  it('pushes the same state again after a failed Matter push', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
        emitState = listener
      }),
      end: vi.fn(),
    }
    let fail = true
    const updateAccessoryState = vi.fn(async () => {
      if (fail) {
        throw new Error('not ready')
      }
    })
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, {
      robotFactory: () => robot,
      matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
    })
    const runModeCalls = () => updateAccessoryState.mock.calls.filter(call => (call as unknown[])[1] === 'rvcRunMode')
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    await vi.waitFor(() => {
      expect(updateAccessoryState).toHaveBeenCalled()
    })
    fail = false
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    await vi.waitFor(() => {
      expect(runModeCalls()).toHaveLength(1)
    })
    session.dispose()
  })

  it('applies robot reports in order even when an earlier Matter push is slow', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
        emitState = listener
      }),
      end: vi.fn(),
    }
    let calls = 0
    const updateAccessoryState = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    })
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, {
      robotFactory: () => robot,
      matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
    })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'hmUsrDock' } })
    const runModes = () => updateAccessoryState.mock.calls
      .filter(call => (call as unknown[])[1] === 'rvcRunMode')
      .map(call => ((call as unknown[])[2] as { currentMode: number }).currentMode)
    await vi.waitFor(() => {
      expect(runModes()).toHaveLength(2)
    })
    expect(runModes()).toEqual([RUN_MODE_CLEANING, RUN_MODE_IDLE])
    session.dispose()
  })

  it('calls the Matter API as a method so it keeps its own this', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
        emitState = listener
      }),
      end: vi.fn(),
    }
    const pushed: string[] = []
    const matter = {
      uuid: { generate: (value: string) => `matter:${value}` },
      clusters: new Set(['powerSource', 'rvcOperationalState', 'rvcRunMode']),
      async updateAccessoryState(this: { clusters: Set<string> }, _uuid: string, cluster: string) {
        if (!this.clusters.has(cluster)) {
          throw new Error(`unknown cluster ${cluster}`)
        }
        pushed.push(cluster)
      },
    }
    const log = logger()
    const session = new RoombaAccessory(log, fakeApi(), fakeAccessory(), device, { robotFactory: () => robot, matter })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    await vi.waitFor(() => {
      expect(pushed).toEqual(['powerSource', 'rvcOperationalState', 'rvcRunMode'])
    })
    expect(log.lines.some(line => line.includes('Matter state update failed'))).toBe(false)
    session.dispose()
  })

  it('applies only the newest report that arrived while a Matter push was stalled', async () => {
    let emitState: (state: unknown) => void = () => undefined
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
        emitState = listener
      }),
      end: vi.fn(),
    }
    let release: () => void = () => undefined
    let calls = 0
    const updateAccessoryState = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
    })
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, {
      robotFactory: () => robot,
      matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
    })
    emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
    for (let battery = 79; battery > 40; battery -= 1) {
      emitState({ batPct: battery, cleanMissionStatus: { phase: battery % 2 ? 'hmUsrDock' : 'run' } })
    }
    emitState({ batPct: 40, cleanMissionStatus: { phase: 'hmUsrDock' } })
    release()
    const powerUpdates = () => updateAccessoryState.mock.calls
      .filter(call => (call as unknown[])[1] === 'powerSource')
      .map(call => ((call as unknown[])[2] as { batPercentRemaining: number }).batPercentRemaining)
    await vi.waitFor(() => {
      expect(powerUpdates()).toHaveLength(2)
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(powerUpdates()).toEqual([160, 80])
    session.dispose()
  })

  it('gives up on a Matter push that never answers and applies the next report', async () => {
    vi.useFakeTimers()
    try {
      let emitState: (state: unknown) => void = () => undefined
      const robot = {
        start: vi.fn(async () => ({ ok: null })),
        stop: vi.fn(async () => ({ ok: null })),
        dock: vi.fn(async () => ({ ok: null })),
        getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
        on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
          emitState = listener
        }),
        end: vi.fn(),
      }
      let calls = 0
      const updateAccessoryState = vi.fn(() => {
        calls += 1
        return calls === 1 ? new Promise<void>(() => undefined) : Promise.resolve()
      })
      const log = logger()
      const session = new RoombaAccessory(log, fakeApi(), fakeAccessory(), device, {
        robotFactory: () => robot,
        matter: { uuid: { generate: (value: string) => `matter:${value}` }, updateAccessoryState },
      })
      emitState({ batPct: 80, cleanMissionStatus: { phase: 'run' } })
      emitState({ batPct: 70, cleanMissionStatus: { phase: 'hmUsrDock' } })
      await vi.advanceTimersByTimeAsync(10_000)
      const runModes = updateAccessoryState.mock.calls
        .filter(call => (call as unknown[])[1] === 'rvcRunMode')
        .map(call => ((call as unknown[])[2] as { currentMode: number }).currentMode)
      expect(runModes).toEqual([RUN_MODE_IDLE])
      expect(log.lines.some(line => line.includes('Timed out pushing Matter powerSource'))).toBe(true)
      session.dispose()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('writes each finished mission to the history file from the robot reports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roomba-accessory-history-'))
    try {
      let emitState: (state: unknown) => void = () => undefined
      const robot = {
        start: vi.fn(async () => ({ ok: null })),
        stop: vi.fn(async () => ({ ok: null })),
        dock: vi.fn(async () => ({ ok: null })),
        getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
        on: vi.fn((_event: string, listener: (...args: unknown[]) => void) => {
          emitState = listener
        }),
        end: vi.fn(),
      }
      const historyPath = join(dir, 'history.jsonl')
      const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, { robotFactory: () => robot, historyPath })
      emitState({ batPct: 100, cleanMissionStatus: { cycle: 'none', phase: 'charge' }, bbrun: { hr: 519, min: 17 } })
      emitState({ batPct: 100, cleanMissionStatus: { cycle: 'clean', phase: 'run', mssnM: 0 } })
      emitState({ batPct: 70, cleanMissionStatus: { cycle: 'clean', phase: 'hmPostMsn', mssnM: 30 } })
      emitState({ batPct: 69, cleanMissionStatus: { cycle: 'none', phase: 'charge', mssnM: 0 } })
      await vi.waitFor(async () => {
        const types = (await readFile(historyPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
        expect(types.map(entry => entry.type)).toEqual(['counters', 'mission'])
        expect(types[1]).toMatchObject({ batteryStart: 100, batteryEnd: 69, robotMinutes: 30 })
      })
      session.dispose()
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports the firmware and model the robot itself publishes when config has neither', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(async () => ({
        batPct: 100,
        cleanMissionStatus: { phase: 'charge' },
        softwareVer: '3.5.62+95',
        sku: 'R671020',
      })),
      end: vi.fn(),
    }
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, { robotFactory: () => robot })
    await session.readIdentity()
    const definition = session.buildMatterDefinition({ name: 'RoboticVacuumCleaner' })!
    expect(definition.firmwareRevision).toBe('3.5.62+95')
    expect(definition.model).toBe('R671020')
    session.dispose()
  })

  it('keeps configured firmware over what the robot reports, and fills the missing model from the robot', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(async () => ({ batPct: 100, cleanMissionStatus: { phase: 'charge' }, softwareVer: '3.5.62+95', sku: 'R671020' })),
      end: vi.fn(),
    }
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), {
      ...device,
      softwareVer: '9.9.9',
    }, { robotFactory: () => robot })
    await session.readIdentity()
    const definition = session.buildMatterDefinition({ name: 'RoboticVacuumCleaner' })!
    expect(definition.firmwareRevision).toBe('9.9.9')
    expect(definition.model).toBe('R671020')
    session.dispose()
  })

  it('falls back to the previously published firmware when the robot does not answer', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getRobotState: vi.fn(() => new Promise<Record<string, unknown>>(() => undefined)),
      end: vi.fn(),
    }
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, { robotFactory: () => robot })
    await session.readIdentity(20)
    const definition = session.buildMatterDefinition({ name: 'RoboticVacuumCleaner' }, {
      firmwareRevision: '3.5.62+95',
      model: 'R671020',
    })!
    expect(definition.firmwareRevision).toBe('3.5.62+95')
    expect(definition.model).toBe('R671020')
    const unknown = session.buildMatterDefinition({ name: 'RoboticVacuumCleaner' }, { firmwareRevision: '0.0.0' })!
    expect(unknown.firmwareRevision).toBe('0.0.0')
    session.dispose()
  })

  it('rejects the HomeKit write when the robot command fails', async () => {
    const robot = {
      start: vi.fn(async () => {
        throw new Error('unreachable')
      }),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      end: vi.fn(),
    }
    const session = new RoombaAccessory(logger(), fakeApi(), fakeAccessory(), device, { robotFactory: () => robot })
    await expect(session.handleActiveSet(true)).rejects.toThrow('unreachable')
    session.dispose()
  })

  it('uses legacy getStatus when getRobotState is absent', async () => {
    const robot = {
      start: vi.fn(async () => ({ ok: null })),
      stop: vi.fn(async () => ({ ok: null })),
      dock: vi.fn(async () => ({ ok: null })),
      getStatus: vi.fn(async () => ({ battery: 15, charging: false, binFull: false })),
      end: vi.fn(),
    }
    const accessory = fakeAccessory()
    const session = new RoombaAccessory(logger(), fakeApi(), accessory, device, { robotFactory: () => robot })
    await session.fetchLegacyState()
    const services = (accessory as unknown as { services: FakeService[] }).services
    const battery = services.find(service => service.subtype === 'battery')!
    expect(battery.getCharacteristic(BatteryLevel).value).toBe(15)
    expect(battery.getCharacteristic(ChargingState).value).toBe(ChargingState.NOT_CHARGING)
    session.dispose()
  })
})
