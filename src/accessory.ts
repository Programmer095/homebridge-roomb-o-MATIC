import type { API, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge'

import type { LocalRobot } from 'dorita980'

import { join } from 'node:path'

import dorita980 from 'dorita980'

import {
  applyCleaningPasses,
  cleanModeFromNumber,
  matterRoomAreas,
  RUN_MODE_CLEANING,
  RUN_MODE_IDLE,
  startMission,
} from './mission.js'
import { HistoryFile, MissionTracker } from './missionHistory.js'
import { buildMatterDefinition, phaseIsCleaning, phaseToOperational } from './matterVacuum.js'
import { publicSerial, safeError } from './redact.js'
import { withTimeout } from './timeout.js'
import { sanitizeDevice } from './discoveryPlan.js'
import type { CleanMode, DeviceConfig } from './settings.js'

const MATTER_PUSH_TIMEOUT_MS = 10_000

export type RobotFactory = (
  blid: string,
  password: string,
  ip: string,
  onError: (error: unknown) => void,
) => LocalRobot

export interface MatterBridge {
  uuid?: { generate: (value: string) => string }
  deviceTypes?: { RoboticVacuumCleaner?: unknown }
  updateAccessoryState?: (uuid: string, cluster: string, attributes: Record<string, unknown>) => Promise<void>
}

function defaultRobotFactory(blid: string, password: string, ip: string, onError: (error: unknown) => void): LocalRobot {
  return new dorita980.Local(blid, password, ip, 2, { onError })
}

export interface RobotIdentity {
  firmwareRevision?: string
  model?: string
}

export class RoombaAccessory {
  private readonly robot: LocalRobot
  private readonly vacuumService: Service
  private readonly dockService: Service
  private readonly batteryService: Service
  private readonly binSensorService: Service
  private statePollInterval?: ReturnType<typeof setInterval>
  private cleanMode: CleanMode
  private selectedRoomIds: string[]
  readonly matterUuid?: string

  constructor(
    private readonly log: Logging,
    private readonly api: API,
    private readonly accessory: PlatformAccessory,
    private device: DeviceConfig,
    options?: { robotFactory?: RobotFactory, matter?: MatterBridge, historyPath?: string | false },
  ) {
    this.device = sanitizeDevice(device)
    const { blid, robotpwd, ipaddress, name } = this.device
    const factory = options?.robotFactory ?? defaultRobotFactory
    this.robot = factory(blid, robotpwd, ipaddress, (error) => {
      this.log.error(`${this.device.name}: local connection error — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
    })
    this.cleanMode = this.device.cleanMode ?? 'automatic'
    this.selectedRoomIds = (this.device.rooms ?? []).filter(room => room.selected).map(room => room.id)
    const matter = options?.matter
    this.matter = matter
    const matterSeed = publicSerial(blid)
    this.matterUuid = matter?.uuid?.generate(matterSeed) ?? this.api.hap.uuid.generate(matterSeed)

    this.vacuumService = this.service(this.api.hap.Service.Fan, name, 'vacuum')
    this.vacuumService
      .getCharacteristic(this.api.hap.Characteristic.On)
      .onSet(value => this.handleActiveSet(value))

    this.dockService = this.service(this.api.hap.Service.Switch, `${name} Dock`, 'dock')
    this.dockService
      .getCharacteristic(this.api.hap.Characteristic.On)
      .onSet(value => this.handleDockSet(value))

    this.batteryService = this.service(this.api.hap.Service.Battery, name, 'battery')
    this.binSensorService = this.service(this.api.hap.Service.ContactSensor, `${name} Bin`, 'bin')

    if (typeof this.robot.getRobotState === 'function') {
      this.log.info(`${this.device.name}: Advanced state polling enabled.`)
      const historyPath = options?.historyPath ?? this.defaultHistoryPath(matterSeed)
      if (historyPath) {
        this.history = new HistoryFile(historyPath, error => this.historyFailed(error))
        this.log.info(`${this.device.name}: Recording missions and battery to ${historyPath}`)
      }
      this.robot.on?.('state', (state) => {
        if (state && typeof state === 'object') {
          void this.queueState(state as Record<string, unknown>)
        }
      })
      void this.fetchHybridState()
      this.statePollInterval = setInterval(() => {
        void this.fetchHybridState()
      }, 60_000)
    }
    else if (typeof this.robot.getStatus === 'function') {
      this.log.info(`${this.device.name}: Legacy state polling enabled.`)
      void this.fetchLegacyState()
      this.statePollInterval = setInterval(() => {
        void this.fetchLegacyState()
      }, 60_000)
    }
    else {
      this.log.warn(`${this.device.name}: No state polling supported on this model.`)
    }
    this.statePollInterval?.unref?.()
  }

  private matter?: MatterBridge
  private pollInFlight = false
  private lastTileState?: string
  private pendingState?: Record<string, unknown>
  private draining?: Promise<void>
  private reported: RobotIdentity = {}
  private history?: HistoryFile
  private readonly missions = new MissionTracker()
  private historyWarned = false

  private defaultHistoryPath(serial: string): string | undefined {
    const storage = this.api.user?.storagePath?.()
    return storage ? join(storage, 'roomb-o-matic', `${serial}-history.jsonl`) : undefined
  }

  private historyFailed(error: unknown): void {
    if (!this.historyWarned) {
      this.historyWarned = true
      this.log.warn(`${this.device.name}: Could not write mission history — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
    }
  }

  private service(type: any, name: string, subtype: string): Service {
    return this.accessory.getServiceById(type, subtype) ?? this.accessory.addService(type, name, subtype)
  }

  async handleActiveSet(value: CharacteristicValue): Promise<void> {
    try {
      if (value) {
        this.log.info(`${this.device.name}: Starting cleaning`)
        await this.startSelectedClean()
      }
      else {
        this.log.info(`${this.device.name}: Stopping cleaning`)
        await this.robot.stop()
      }
    }
    catch (error) {
      this.log.error(`${this.device.name}: Vacuum command failed — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
      throw error
    }
  }

  async handleDockSet(value: CharacteristicValue): Promise<void> {
    try {
      if (value) {
        this.log.info(`${this.device.name}: Sending to dock`)
        await this.robot.dock()
      }
    }
    catch (error) {
      this.log.error(`${this.device.name}: Dock command failed — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
      throw error
    }
  }

  async startSelectedClean(): Promise<'rooms' | 'everywhere'> {
    const result = await startMission(this.robot, {
      mode: this.cleanMode,
      pmapId: this.device.pmapId,
      userPmapvId: this.device.userPmapvId,
      rooms: this.device.rooms ?? [],
      selectedRoomIds: this.selectedRoomIds,
    })
    if (result === 'rooms') {
      this.log.info(`${this.device.name}: Started a room mission`)
    }
    return result
  }

  async setCleanMode(mode: CleanMode): Promise<void> {
    this.cleanMode = mode
    await applyCleaningPasses(this.robot, mode)
  }

  async fetchHybridState(): Promise<void> {
    if (!this.robot.getRobotState || this.pollInFlight) {
      return
    }
    this.pollInFlight = true
    let state: Record<string, unknown>
    try {
      // Wait only for fields every local robot publishes. `bin` is optional;
      // dorita980 blocks forever when a requested field never arrives.
      state = await withTimeout(
        this.robot.getRobotState(['batPct', 'cleanMissionStatus']),
        15_000,
        'Timed out waiting for robot state',
      )
    }
    catch (error) {
      this.log.error(`${this.device.name}: Hybrid state fetch failed — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
      return
    }
    finally {
      this.pollInFlight = false
    }
    await this.queueState(state)
  }

  // Each report is the robot's full state, so only the newest one waiting behind a push needs applying.
  private queueState(state: Record<string, unknown>): Promise<void> {
    if (this.history) {
      void this.history.append(this.missions.observe(state, new Date()))
    }
    this.pendingState = state
    this.draining ??= this.drainStates()
    return this.draining
  }

  private async drainStates(): Promise<void> {
    try {
      while (this.pendingState) {
        const state = this.pendingState
        this.pendingState = undefined
        await this.applyHybridState(state).catch(() => undefined)
      }
    }
    finally {
      this.draining = undefined
    }
  }

  async applyHybridState(state: Record<string, unknown>): Promise<void> {
    this.recordIdentity(state)
    if (state.batPct === undefined || state.cleanMissionStatus === undefined) {
      return
    }
    const battery = numberOrZero(state.batPct)
    const mission = state.cleanMissionStatus as { phase?: string } | undefined
    const phase = mission?.phase
    const docked = phase === 'charge'
    const charging = docked && battery < 100
    const bin = state.bin as { full?: boolean } | undefined
    const binFull = Boolean(bin?.full ?? false)
    // The robot reports pose and timers several times a second while cleaning.
    const tileState = JSON.stringify([battery, charging, binFull, phase])
    if (tileState === this.lastTileState) {
      return
    }
    this.updateCharacteristics(battery, charging, binFull)
    this.syncFan(phaseIsCleaning(phase))
    if (await this.pushMatter(battery, charging, phase)) {
      this.lastTileState = tileState
    }
  }

  async readIdentity(timeoutMs = 10_000): Promise<void> {
    if (!this.robot.getRobotState || (this.device.softwareVer && this.device.model)) {
      return
    }
    try {
      const state = await withTimeout(
        this.robot.getRobotState(['softwareVer', 'sku']),
        timeoutMs,
        'Timed out waiting for robot firmware',
      )
      this.recordIdentity(state)
    }
    catch (error) {
      this.log.debug(`${this.device.name}: Robot did not report firmware — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
    }
  }

  private recordIdentity(state: Record<string, unknown>): void {
    if (typeof state.softwareVer === 'string' && state.softwareVer) {
      this.reported.firmwareRevision = state.softwareVer
    }
    if (typeof state.sku === 'string' && state.sku) {
      this.reported.model = state.sku
    }
  }

  async fetchLegacyState(): Promise<void> {
    if (!this.robot.getStatus) {
      return
    }
    try {
      const state = await this.robot.getStatus()
      const battery = numberOrZero(state.battery)
      const reportedCharging = Boolean(state.charging)
      const charging = reportedCharging && battery < 100
      const binFull = Boolean(state.binFull ?? false)
      this.updateCharacteristics(battery, charging, binFull)
      await this.pushMatter(battery, charging, reportedCharging ? 'charge' : undefined)
    }
    catch (error) {
      this.log.error(`${this.device.name}: Legacy state fetch failed — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
    }
  }

  updateCharacteristics(battery: number, charging: boolean, binFull: boolean): void {
    this.batteryService.setCharacteristic(this.api.hap.Characteristic.BatteryLevel, battery)
    this.batteryService.setCharacteristic(
      this.api.hap.Characteristic.ChargingState,
      charging
        ? this.api.hap.Characteristic.ChargingState.CHARGING
        : this.api.hap.Characteristic.ChargingState.NOT_CHARGING,
    )
    const lowBattery = this.api.hap.Characteristic.StatusLowBattery
    if (lowBattery) {
      this.batteryService.setCharacteristic(
        lowBattery,
        battery <= 20 ? lowBattery.BATTERY_LEVEL_LOW : lowBattery.BATTERY_LEVEL_NORMAL,
      )
    }
    this.binSensorService.setCharacteristic(
      this.api.hap.Characteristic.ContactSensorState,
      binFull
        ? this.api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
        : this.api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED,
    )
  }

  buildMatterDefinition(deviceType: unknown, previous: RobotIdentity = {}): ReturnType<typeof buildMatterDefinition> | undefined {
    if (!this.matterUuid) {
      return undefined
    }
    return buildMatterDefinition({
      uuid: this.matterUuid,
      name: this.device.name,
      serialNumber: publicSerial(this.device.blid),
      deviceType,
      model: this.device.model || this.reported.model || previous.model,
      firmwareRevision: this.device.softwareVer || this.reported.firmwareRevision || previous.firmwareRevision,
      cleanMode: this.cleanMode,
      rooms: this.device.rooms ?? [],
      selectedRoomIds: this.selectedRoomIds,
      handlers: {
        changeCleanMode: async (request) => {
          const mode = cleanModeFromNumber(request.newMode ?? -1)
          if (!mode) {
            throw new Error('Unsupported clean mode')
          }
          this.log.info(`${this.device.name}: Clean mode ${mode}`)
          await this.setCleanMode(mode)
        },
        changeRunMode: async (request) => {
          if (request.newMode === RUN_MODE_CLEANING) {
            await this.startSelectedClean()
            return
          }
          if (request.newMode === RUN_MODE_IDLE) {
            await this.robot.stop()
            return
          }
          throw new Error('Unsupported run mode')
        },
        selectAreas: async (request) => {
          const areas = matterRoomAreas(this.device.rooms ?? [])
          const requested = request.newAreas ?? []
          const roomIds: string[] = []
          for (const areaId of requested) {
            const area = areas.find(candidate => candidate.areaId === areaId)
            if (!area) {
              throw new Error('Unknown room selection')
            }
            roomIds.push(area.roomId)
          }
          this.selectedRoomIds = roomIds
          this.log.info(`${this.device.name}: Selected ${roomIds.length} room(s)`)
        },
        pause: async () => {
          if (this.robot.pause) {
            await this.robot.pause()
            return
          }
          await this.robot.stop()
        },
        resume: async () => {
          await this.startSelectedClean()
        },
        goHome: async () => {
          this.log.info(`${this.device.name}: Sending to dock`)
          await this.robot.dock()
        },
        identify: async () => {
          if (this.robot.find) {
            this.log.info(`${this.device.name}: Playing locate tone`)
            await this.robot.find()
          }
        },
      },
    })
  }

  dispose(): void {
    if (this.statePollInterval) {
      clearInterval(this.statePollInterval)
      this.statePollInterval = undefined
    }
    try {
      this.robot.end?.()
    }
    catch {
      // Disconnect errors are not actionable here.
    }
  }

  private syncFan(cleaning: boolean): void {
    const service = this.vacuumService as Service & {
      updateCharacteristic?: (characteristic: unknown, value: CharacteristicValue) => void
    }
    if (service.updateCharacteristic) {
      service.updateCharacteristic(this.api.hap.Characteristic.On, cleaning)
      return
    }
    service.setCharacteristic(this.api.hap.Characteristic.On, cleaning)
  }

  private async pushMatter(battery: number, charging: boolean, phase: string | undefined): Promise<boolean> {
    if (!this.matter?.updateAccessoryState || !this.matterUuid) {
      return true
    }
    const percent = Math.max(0, Math.min(200, Math.round(battery * 2)))
    try {
      const matter = this.matter
      const uuid = this.matterUuid
      const push = (cluster: string, attributes: Record<string, unknown>) =>
        withTimeout(matter.updateAccessoryState!(uuid, cluster, attributes), MATTER_PUSH_TIMEOUT_MS, `Timed out pushing Matter ${cluster}`)
      await push('powerSource', {
        batPercentRemaining: percent,
        batChargeLevel: battery <= 15 ? 1 : 0,
      })
      await push('rvcOperationalState', {
        operationalState: phaseToOperational(phase, charging),
      })
      await push('rvcRunMode', {
        currentMode: phaseIsCleaning(phase) ? RUN_MODE_CLEANING : RUN_MODE_IDLE,
      })
      return true
    }
    catch (error) {
      this.log.error(`${this.device.name}: Matter state update failed — ${safeError(error, [this.device.robotpwd, this.device.blid])}`)
      return false
    }
  }
}

function numberOrZero(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) {
    return 0
  }
  return Math.max(0, Math.min(100, Math.round(parsed)))
}
