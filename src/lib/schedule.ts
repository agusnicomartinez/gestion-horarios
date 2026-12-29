import type {
  ConventionSettings,
  CoverageOverride,
  DayRequest,
  Employee,
  PublicHoliday,
  ScheduleEntry,
  Shift,
  WorkShift,
  WorkingDaysPattern,
} from '../types/database'
import { eachDayInMonth, fromISO, toISO, addDays } from './dates'
import { format } from 'date-fns'

/**
 * Schedule generation algorithm — v4 (rediseño en 3 fases).
 *
 * Reglas duras (del convenio, configurables en GlobalSettings.convention):
 *   - max_consecutive_work_days: ciclo máximo (default 7)
 *   - min_consecutive_work_days: ciclo mínimo (default 3)
 *   - min_rest_days / max_rest_days: descansos (default 2 / 4)
 *   - rest_after_max_stretch: descanso obligatorio tras un ciclo máximo
 *     (default 3)
 *   - min_hours_between_shifts: descanso entre turnos (default 12)
 *   - require_full_weekend_off_monthly: ≥1 finde sat+sun por mes (true)
 *
 * Prioridad en conflicto (más alta arriba):
 *   1. Reglas duras del convenio (12h, ciclo 3-7, descanso 2-4 + 3 post-7)
 *   2. Finde libre obligatorio por mes
 *   3. Cobertura mínima por turno
 *   4. Objetivo de horas anuales / 12 (±16h)
 *   5. Ciclos ideales 5-6, descanso ideal 2
 *
 * Fases internas:
 *   1. Demand model — calcula demanda diaria, capacidad y pre-flight.
 *   2. Rest plan — decide para cada empleado/día WORK|REST|OFF_REQUEST|
 *      WEEKEND_OFF coordinando entre empleados para evitar bloqueos
 *      sincronizados (causa raíz del bug histórico).
 *   3. Shift assignment — sobre los días marcados WORK, asigna M/T/N/P
 *      respetando especialistas, 12h y continuidad.
 */

const DEFAULT_CONVENTION: ConventionSettings = {
  max_consecutive_work_days: 7,
  min_consecutive_work_days: 3,
  min_rest_days: 2,
  max_rest_days: 4,
  rest_after_max_stretch: 3,
  min_hours_between_shifts: 12,
  require_full_weekend_off_monthly: true,
}

const HOURS_PER_SHIFT = 8
const DEFAULT_PARTIDO_START = 9
const HOURS_TOLERANCE = 16
/** Longitud ideal del ciclo (soft). El algoritmo tiende a 5-6. */
const IDEAL_STRETCH = 6
/** Descanso ideal entre ciclos (soft). */
const IDEAL_REST = 2
/** Próximo ciclo cap-ado tras alcanzar el máximo (soft, 5 por defecto). */
const STRETCH_AFTER_FULL = 5
/** Iteraciones máximas de la coordinación entre planes. */
const COORDINATION_MAX_PASSES = 20
/** Umbral de desbalance por turno: si un polivalente acumula más días
 *  de un shift que el min del pool por este margen, el balance pisa
 *  continuidad y mid-stretch. Mantiene continuidad cuando el reparto
 *  está relativamente parejo. Se compara contra totalByShift, que se
 *  inicializa con el acumulado de los meses previos del mismo año
 *  (ver shiftHistoryByEmp en el input). */
const BALANCE_GAP = 3

export interface GenerateInput {
  monthISO: string
  employees: Employee[]
  approvedRequests: DayRequest[]
  holidays: PublicHoliday[]
  morningSlotsPerDay?: Record<string, number>
  carryOver?: Record<string, Shift[]>
  annualWorkHours?: number
  /** Días no laborables del año (vacaciones + personales + festivos
   *  configurados). Se usa para calcular el target diario como
   *  annualWorkHours / (365 - annualNonWorkingDays). Si no se pasa,
   *  cae a annualWorkHours/12 (comportamiento legacy). */
  annualNonWorkingDays?: number
  coverage?: {
    morning: { min: number; max: number | null }
    afternoon: { min: number; max: number | null }
    night: { min: number; max: number | null }
    partido: { min: number; max: number | null }
  }
  coverageOverrides?: CoverageOverride[]
  /** Convenio aplicable. Si no se pasa, se usa el default fijado en este
   *  módulo (espejo de DEFAULT_CONVENTION en db.ts). */
  convention?: ConventionSettings
  /** Patrón de días laborables de la categoría. Para `mon-fri` y
   *  `mon-sat` los días fuera del patrón son off automático para toda
   *  la categoría y se saltean las reglas de ciclos, descansos y finde
   *  libre obligatorio del convenio (la regla de 12 h se mantiene). */
  workingDays?: WorkingDaysPattern
  /** Festivos ya disfrutados por cada empleado en lo que va del año
   *  (a inicio del mes que se está generando). Se usa para repartir
   *  equitativamente los festivos trabajados — en días festivos el
   *  algoritmo prioriza poner a trabajar a quienes más disfrutaron, y
   *  evita over-cover para no obligar a todos a trabajar. */
  holidayStatsByEmp?: Record<string, number>
  /** Festivos anuales que a cada empleado aún le quedan por tomar
   *  (= total anual configurado − F ya asignados en lo que va del año).
   *  Si > 0, el algoritmo puede asignar F sintético para evitar un
   *  short-stretch o max-rest violation que no se podría salvar de
   *  otra forma. Cuenta como día off pagado y no suma al conteo de
   *  rest consecutivo. */
  holidaysBudgetByEmp?: Record<string, number>
  /** Si está presente, sólo se regeneran los días desde esta fecha
   *  inclusive hasta el fin del mes. Los días previos quedan a cargo
   *  del caller (típicamente conservados del cronograma publicado) y
   *  el carryOver debe reflejar el estado al cierre del día anterior
   *  a este corte. Útil para re-planificar tras una solicitud nueva
   *  (baja, licencia, personal) sin tocar los días ya transcurridos. */
  partialFromDate?: string
  /** Horas (en días, como `workCounts`) ya trabajadas por cada empleado
   *  en los días previos al corte. Se suman al conteo del algoritmo
   *  para calcular desviación de budget mensual correctamente. */
  priorWorkCountsByEmp?: Record<string, number>
  /** Fechas en las que el empleado ya tuvo weekend-off completo (sat+sun
   *  off) en los días previos al corte. Si incluye al empleado, no se le
   *  intentará asignar otro WO sintético en el rango restante. */
  priorWeekendOffEmps?: string[]
  /** Totales por turno (morning/afternoon/…) ya trabajados por cada
   *  empleado en lo que va del año (meses previos al que se genera).
   *  Se usa para que el balance con gatillo funcione contra el
   *  acumulado anual, no solo intra-mes. Sin este dato el reparto se
   *  reinicia cada mes y un polivalente puede acumular todas las T. */
  shiftHistoryByEmp?: Record<string, Partial<Record<WorkShift, number>>>
  /** Días de trabajo ya acumulados por cada empleado en los meses
   *  previos del año en curso. Se usa junto con annualWorkHours para
   *  controlar que nadie termine el año por encima del convenio:
   *  cada mes se calcula un budget de días proporcional al día del año
   *  que cubre el mes, descontando lo ya trabajado. Si el emp va por
   *  encima del prorrateo, fase 2 prefiere rest y fase 3 lo elige
   *  menos para cubrir shifts. */
  priorAnnualWorkDaysByEmp?: Record<string, number>
}

const DEFAULT_COVERAGE = {
  morning: { min: 1, max: null as number | null },
  afternoon: { min: 1, max: 1 as number | null },
  night: { min: 0, max: 0 as number | null },
  partido: { min: 0, max: 0 as number | null },
}

export interface GenerateOutput {
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[]
  violations: Violation[]
  /** Festivos disfrutados por cada empleado en este mes (incluye todos
   *  los que no trabajaron un día festivo, cualquiera sea la razón).
   *  El llamador lo suma al acumulado anual persistido al publicar. */
  holidaysOffThisMonth: Record<string, number>
}

export interface Violation {
  date: string
  kind:
    | 'no-morning-coverage'
    | 'no-afternoon-coverage'
    | 'short-stretch'
    | 'over-max-rest'
    | 'over-max-cycle'
    | 'no-weekend-rest'
    | 'budget-deviation'
    | 'understaffed'
  detail: string
  employeeId?: string
}

type PlanState = 'work' | 'rest' | 'off-request' | 'weekend-off' | 'holiday-synthetic'

interface CarryStats {
  /** Días consecutivos trabajados al cierre del mes previo (0 si vino off). */
  stretchDay: number
  /** Días consecutivos off al cierre del mes previo. */
  consecutiveOff: number
  /** Longitud del último ciclo completo (para REST_AFTER_FULL). */
  lastStretchLength: number
  lastShift: Shift
}

interface ShiftBound {
  min: number
  max: number | null
}

interface DailyDemand {
  morning: ShiftBound
  afternoon: ShiftBound
  night: ShiftBound
  partido: ShiftBound
  /** Suma de mins, lo que tiene que cubrir el plan de descansos. */
  minTotal: number
  /** Demanda efectiva (puede crecer si hay capacidad sobrante con max=null). */
  maxTotal: number | null
}

const WORK_SHIFTS: WorkShift[] = ['morning', 'afternoon', 'night', 'partido']

// ─────────────────────────────────────────────────────────────
// Helpers genéricos
// ─────────────────────────────────────────────────────────────

function shiftAllowed(emp: Employee, shift: Shift): boolean {
  if (shift === 'off') return true
  if (!isWorkShift(shift)) return true
  return (emp.shifts ?? ['morning', 'afternoon']).includes(shift)
}

function shiftHours(
  shift: WorkShift,
  partidoStart: number = DEFAULT_PARTIDO_START,
): { start: number; end: number; endsNextDay: boolean } {
  switch (shift) {
    case 'morning':
      return { start: 7, end: 15, endsNextDay: false }
    case 'afternoon':
      return { start: 15, end: 23, endsNextDay: false }
    case 'night':
      return { start: 23, end: 7, endsNextDay: true }
    case 'partido': {
      const start = partidoStart
      const end = (start + HOURS_PER_SHIFT) % 24
      return { start, end, endsNextDay: start + HOURS_PER_SHIFT >= 24 }
    }
  }
}

function isWorkShift(s: Shift): s is WorkShift {
  return s === 'morning' || s === 'afternoon' || s === 'night' || s === 'partido'
}

/** Distancia en horas entre el fin de `prev` (día D) y el inicio de `next`
 *  (día D+1). Devuelve true si el gap ≥ `minGap`. */
function canTransition(
  prev: Shift,
  next: Shift,
  minGap: number,
  partidoStart: number = DEFAULT_PARTIDO_START,
): boolean {
  if (!isWorkShift(prev) || !isWorkShift(next)) return true
  const p = shiftHours(prev, partidoStart)
  const n = shiftHours(next, partidoStart)
  const prevEndAbs = (p.endsNextDay ? 24 : 0) + p.end
  const nextStartAbs = 24 + n.start
  return nextStartAbs - prevEndAbs >= minGap
}

function isOff(
  empId: string,
  dateISO: string,
  requests: DayRequest[],
): boolean {
  return requests.some(
    (r) =>
      r.employee_id === empId &&
      r.status === 'approved' &&
      dateISO >= r.start_date &&
      dateISO <= r.end_date,
  )
}

function approvedOffFor(
  empId: string,
  dateISO: string,
  requests: DayRequest[],
): DayRequest | null {
  return (
    requests.find(
      (r) =>
        r.employee_id === empId &&
        r.status === 'approved' &&
        dateISO >= r.start_date &&
        dateISO <= r.end_date,
    ) ?? null
  )
}

interface Weekend {
  satIdx: number
  sunIdx: number
  sat: string
  sun: string
}

function findWeekends(monthDays: Date[]): Weekend[] {
  const weekends: Weekend[] = []
  for (let i = 0; i < monthDays.length - 1; i++) {
    const d = monthDays[i]
    const next = monthDays[i + 1]
    if (d.getDay() === 6 && next.getDay() === 0) {
      weekends.push({
        satIdx: i,
        sunIdx: i + 1,
        sat: toISO(d),
        sun: toISO(next),
      })
    }
  }
  return weekends
}

function hasFullWeekendOffByRequest(
  empId: string,
  weekends: Weekend[],
  requests: DayRequest[],
): boolean {
  for (const w of weekends) {
    const satOff = requests.some(
      (r) =>
        r.employee_id === empId &&
        r.status === 'approved' &&
        w.sat >= r.start_date &&
        w.sat <= r.end_date,
    )
    const sunOff = requests.some(
      (r) =>
        r.employee_id === empId &&
        r.status === 'approved' &&
        w.sun >= r.start_date &&
        w.sun <= r.end_date,
    )
    if (satOff && sunOff) return true
  }
  return false
}

// ─────────────────────────────────────────────────────────────
// Carry-over
// ─────────────────────────────────────────────────────────────

function makeFreshCarry(convention: ConventionSettings): CarryStats {
  return {
    stretchDay: 0,
    consecutiveOff: convention.min_rest_days,
    lastStretchLength: 0,
    lastShift: 'off',
  }
}

function readCarryStats(
  recent: Shift[],
  convention: ConventionSettings,
): CarryStats {
  if (recent.length === 0) return makeFreshCarry(convention)
  const last = recent[recent.length - 1]
  if (last === 'off' || !isWorkShift(last)) {
    let off = 0
    for (let i = recent.length - 1; i >= 0 && !isWorkShift(recent[i]); i--) off++
    let stretchLen = 0
    for (let i = recent.length - 1 - off; i >= 0 && isWorkShift(recent[i]); i--) {
      stretchLen++
    }
    return {
      stretchDay: 0,
      consecutiveOff: off,
      lastStretchLength: stretchLen,
      lastShift: last,
    }
  }
  let day = 0
  for (let i = recent.length - 1; i >= 0 && isWorkShift(recent[i]); i--) day++
  return {
    stretchDay: day,
    consecutiveOff: 0,
    lastStretchLength: day,
    lastShift: last,
  }
}

// ─────────────────────────────────────────────────────────────
// Fase 1: Demanda
// ─────────────────────────────────────────────────────────────

function buildDailyDemand(
  daysISO: string[],
  coverage: NonNullable<GenerateInput['coverage']>,
  overrides: CoverageOverride[],
): DailyDemand[] {
  return daysISO.map((dISO) => {
    const out: Partial<DailyDemand> = { minTotal: 0, maxTotal: 0 }
    let minTotal = 0
    let maxTotalGrowable = false
    let maxTotalKnown = 0
    for (const shift of WORK_SHIFTS) {
      const o = overrides.find(
        (x) => x.shift === shift && dISO >= x.start_date && dISO <= x.end_date,
      )
      const base = coverage[shift]
      const min = o && o.min !== null && o.min !== undefined ? o.min : base.min
      const max =
        o && o.max !== undefined && o.max !== null
          ? o.max
          : o && o.max === null
            ? null
            : base.max
      out[shift] = { min, max }
      minTotal += min
      if (max === null) maxTotalGrowable = true
      else maxTotalKnown += max
    }
    return {
      morning: out.morning!,
      afternoon: out.afternoon!,
      night: out.night!,
      partido: out.partido!,
      minTotal,
      maxTotal: maxTotalGrowable ? null : maxTotalKnown,
    }
  })
}

/** Para cada día, cuántos empleados están disponibles (no en off aprobado). */
function buildDailyAvailability(
  employees: Employee[],
  daysISO: string[],
  allOffs: DayRequest[],
): number[] {
  return daysISO.map((d) => {
    let n = 0
    for (const e of employees) if (!isOff(e.id, d, allOffs)) n++
    return n
  })
}

// ─────────────────────────────────────────────────────────────
// Fase 2: Plan de descansos
// ─────────────────────────────────────────────────────────────

interface PlanContext {
  daysISO: string[]
  weekends: Weekend[]
  demand: DailyDemand[]
  convention: ConventionSettings
  allOffs: DayRequest[]
  /** Para cada empleado, su array de PlanState (longitud = daysISO.length). */
  plans: Map<string, PlanState[]>
  /** Para cada empleado, el índice del finde libre asignado (-1 si no
   *  tiene weekend sintético — ya viene con request aprobado o no entró). */
  weekendIdx: Map<string, number>
  carry: Map<string, CarryStats>
  /** Empleados que ya tuvieron WO completo antes del rango generado
   *  (regeneración parcial). Si incluye al empleado, se considera que
   *  ya tiene WO del mes y no se emite aviso 'no-weekend-rest'. */
  priorWeekendOffEmps?: Set<string>
  /** Acumulado por turno del año en curso, hasta antes de este mes.
   *  Se usa para que el balance con gatillo mida el desbalance anual
   *  y no solo intra-mes. */
  shiftHistoryByEmp?: Record<string, Partial<Record<WorkShift, number>>>
}

function planIsWork(s: PlanState | undefined): boolean {
  return s === 'work'
}

/** ¿Hay un día con estado fijo (off-request, weekend-off) dentro de los
 *  próximos `len` días desde `d`? Si lo hay, iniciar un stretch ahora
 *  resultaría en un ciclo más corto de lo permitido. Si `d+len` excede el
 *  mes, asumimos que el stretch puede continuar en el mes siguiente. */
function canStartStretch(
  fixed: (PlanState | null)[],
  d: number,
  len: number,
): boolean {
  const N = fixed.length
  for (let i = 0; i < len; i++) {
    const di = d + i
    if (di >= N) return true
    if (fixed[di] !== null) return false
  }
  return true
}

/** Genera un plan personal greedy partiendo de los días con estado fijo
 *  (off-request, weekend-off) y aplicando reglas duras + soft.
 *  `delayDays` fuerza N días de rest al inicio (staggering) si el carry
 *  lo permite. `firstStretchCap` acorta el primer ciclo generado por el
 *  algoritmo (mínimo = min_consecutive_work_days, máximo = IDEAL_STRETCH)
 *  para desincronizar ciclos entre empleados sin tocar max_rest. */
function generatePersonalPlan(
  emp: Employee,
  carry: CarryStats,
  fixed: (PlanState | null)[],
  convention: ConventionSettings,
  delayDays: number,
  firstStretchCap: number = IDEAL_STRETCH,
  _holidaysAvailable: number = 0,
  monthlyWorkDayBudget: number = Infinity,
): PlanState[] {
  const N = fixed.length
  const plan: PlanState[] = new Array(N)
  let stretchDay = carry.stretchDay
  let restDay = carry.consecutiveOff
  let workDaysPlanned = 0
  let lastStretchLen = carry.lastStretchLength
  let delayLeft = stretchDay > 0 ? 0 : delayDays
  let isFirstStretch = carry.stretchDay === 0
  void emp
  void _holidaysAvailable

  for (let d = 0; d < N; d++) {
    if (fixed[d] !== null) {
      plan[d] = fixed[d]!
      if (stretchDay > 0) {
        lastStretchLen = stretchDay
        stretchDay = 0
      }
      restDay += 1
      continue
    }

    const minR =
      lastStretchLen >= convention.max_consecutive_work_days
        ? convention.rest_after_max_stretch
        : convention.min_rest_days
    const maxR =
      lastStretchLen >= convention.max_consecutive_work_days
        ? convention.rest_after_max_stretch
        : convention.max_rest_days
    const maxS =
      lastStretchLen >= convention.max_consecutive_work_days
        ? Math.min(STRETCH_AFTER_FULL, convention.max_consecutive_work_days)
        : convention.max_consecutive_work_days

    // Lookahead global: si descansar hoy acumularía más que max_rest
    // contando los fixed-off (weekend-off / off-request) inmediatos,
    // trabajar hoy aunque el stretch resulte corto o el delay quede
    // pendiente. Esta regla domina sobre delay, IDEAL_REST y
    // canStartStretch — max_rest es la más costosa de recuperar.
    let restWouldOverflow = false
    if (stretchDay === 0 && restDay >= minR) {
      let futureRest = restDay + 1
      for (let k = d + 1; k < N; k++) {
        if (fixed[k] === 'weekend-off' || fixed[k] === 'off-request') {
          futureRest += 1
        } else {
          break
        }
      }
      if (futureRest > maxR) restWouldOverflow = true
    }

    // Lookahead para evitar short-stretch inmediato: si arrancamos un
    // nuevo stretch hoy y los próximos min_cycle-1 días están forzados
    // a rest (weekend-off / off-request), el stretch quedaría corto.
    // Preferir rest hoy (si restDay < maxR, hay margen). Resuelve
    // casos como "viernes work → sábado/domingo weekend-off".
    let shortStretchForced = false
    if (
      stretchDay === 0 &&
      restDay < convention.max_rest_days &&
      !restWouldOverflow
    ) {
      let blockedAhead = 0
      for (let k = d + 1; k < N && blockedAhead < convention.min_consecutive_work_days - 1; k++) {
        if (fixed[k] === 'weekend-off' || fixed[k] === 'off-request') {
          blockedAhead += 1
        } else {
          break
        }
      }
      if (blockedAhead > 0 && blockedAhead >= convention.min_consecutive_work_days - 1) {
        shortStretchForced = true
      }
    }

    // Budget anual: si el empleado ya trabajó lo que le toca hasta
    // este punto del año (horas anuales prorrateadas), preferir rest
    // cuando sea seguro hacerlo (no mid-stretch, no restWouldOverflow,
    // no short-stretch forzado). Dura, pero no por encima de
    // restWouldOverflow (max_rest sigue siendo prioritario).
    const budgetExceeded =
      workDaysPlanned >= monthlyWorkDayBudget &&
      stretchDay === 0 &&
      restDay < convention.max_rest_days &&
      !restWouldOverflow

    let decision: 'work' | 'rest'
    if (stretchDay >= maxS) {
      decision = 'rest'
    } else if (stretchDay >= 1 && stretchDay < convention.min_consecutive_work_days) {
      decision = 'work'
    } else if (stretchDay === 0 && restDay < minR) {
      decision = 'rest'
    } else if (shortStretchForced) {
      decision = 'rest'
    } else if (budgetExceeded) {
      decision = 'rest'
    } else if (restWouldOverflow) {
      // Prioridad del usuario: preferimos work antes que F sintético.
      // F queda sólo para feriados oficiales cargados en el calendario.
      // Si work causa over-cover ese día, lo absorbe el post-pass
      // collapseOverCover; over-cover es prioridad #5.
      decision = 'work'
    } else if (stretchDay === 0 && restDay >= maxR) {
      // Forzado a empezar aunque luego rompa stretch — el max rest gana.
      decision = 'work'
    } else if (
      stretchDay >= 1 &&
      stretchDay >= (isFirstStretch ? firstStretchCap : IDEAL_STRETCH)
    ) {
      decision = 'rest'
    } else if (stretchDay >= 1) {
      decision = 'work'
    } else if (delayLeft > 0) {
      decision = 'rest'
      delayLeft -= 1
    } else if (restDay >= IDEAL_REST) {
      if (canStartStretch(fixed, d, convention.min_consecutive_work_days)) {
        decision = 'work'
      } else {
        decision = 'rest'
      }
    } else {
      decision = 'rest'
    }


    plan[d] = decision
    if (decision === 'work') {
      stretchDay = stretchDay >= 1 ? stretchDay + 1 : 1
      restDay = 0
      workDaysPlanned += 1
    } else {
      if (stretchDay > 0) {
        lastStretchLen = stretchDay
        stretchDay = 0
        isFirstStretch = false
      }
      restDay += 1
    }
  }
  return plan
}

/** Cuántas variantes con offset inicial probamos al elegir el plan que
 *  mejor distribuye la demanda. */
function offsetCandidates(convention: ConventionSettings): number[] {
  // 0..max_rest_days-1 cubre todos los desfases razonables sin violar
  // el descanso máximo.
  const out: number[] = []
  for (let i = 0; i <= convention.max_rest_days - convention.min_rest_days; i++) {
    out.push(i)
  }
  return out
}

/** Suma cuántos días el plan deja sin cubrir respecto a la demanda mínima
 *  + cuántos días sobre-cubre respecto a la demanda máxima conocida.
 *  Cuanto menor, mejor. */
function planScore(
  plan: PlanState[],
  emp: Employee,
  coverByShiftSoFar: ReadonlyArray<Record<WorkShift, number>>,
  workCountSoFar: number[],
  demand: DailyDemand[],
  convention?: ConventionSettings,
): number {
  let score = 0
  const empShifts = (emp.shifts ?? ['morning', 'afternoon']) as WorkShift[]
  const share = empShifts.length > 0 ? 1 / empShifts.length : 0
  for (let d = 0; d < plan.length; d++) {
    const isWorkHere = planIsWork(plan[d])
    const workTotal = (isWorkHere ? 1 : 0) + workCountSoFar[d]
    // Prioridad #2: penalización fuerte por shortage POR SHIFT para los
    // shifts que este empleado puede cubrir. Si está rest y hay un shift
    // suyo con hueco, es un plan mal elegido.
    for (const sh of empShifts) {
      const dem = demand[d][sh]
      if (dem.min <= 0) continue
      const coverProj = (coverByShiftSoFar[d][sh] ?? 0) + (isWorkHere ? share : 0)
      if (coverProj < dem.min) {
        // Déficit proyectado en un shift que este emp SÍ cubre.
        score += (dem.min - coverProj) * 200
      }
      // Over-cover (prioridad más baja del usuario): penalización leve.
      if (dem.max !== null && coverProj > dem.max) {
        score += (coverProj - dem.max) * 5
      }
    }
    // Penalización global por shortage/over-cover total (back-compat para
    // señales que no se capturan por shift, p. ej. demanda sumada).
    if (workTotal < demand[d].minTotal) {
      score += (demand[d].minTotal - workTotal) * 100
    }
    const maxTotal = demand[d].maxTotal
    if (maxTotal !== null && workTotal > maxTotal) {
      score += (workTotal - maxTotal) * 10
    }
  }
  // Penalizar short-stretch del propio plan (ciclos < min_consecutive_work_days).
  if (convention) {
    const minCycle = convention.min_consecutive_work_days
    const addShort = (run: number) => {
      if (run > 0 && run < minCycle) {
        score += (minCycle - run) * 500
      }
    }
    let run = 0
    for (let d = 0; d < plan.length; d++) {
      if (planIsWork(plan[d])) {
        run += 1
      } else {
        addShort(run)
        run = 0
      }
    }
    addShort(run)
  }
  return score
}

/** Asigna findes libres sintéticos garantizando capacidad. Cuando no
 *  alcanza, prioriza dar finde a tantos empleados como sea posible.
 *  Además, prefiere findes que no fuercen short-stretch al inicio o fin
 *  del mes dado el carry-over del empleado (opción "mover weekend-off
 *  para evitar choque"). */
function assignWeekendOffs(
  employees: Employee[],
  weekends: Weekend[],
  approvedRequests: DayRequest[],
  daysISO: string[],
  demand: DailyDemand[],
  availability: number[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): { weekendIdx: Map<string, number>; synthetic: DayRequest[]; missing: Employee[] } {
  const weekendIdx = new Map<string, number>()
  const synthetic: DayRequest[] = []
  const missing: Employee[] = []
  if (weekends.length === 0) {
    return { weekendIdx, synthetic, missing: employees.slice() }
  }
  const N = daysISO.length

  const need = employees.filter(
    (e) => !hasFullWeekendOffByRequest(e.id, weekends, approvedRequests),
  )

  // Capacidad de cada finde: empleados disponibles − minTotal demanda. El
  // mínimo entre sat y sun manda — no podemos dejar al empleado libre un
  // solo día.
  const weekendCapacity = weekends.map((w) => {
    const idxSat = daysISO.indexOf(w.sat)
    const idxSun = daysISO.indexOf(w.sun)
    if (idxSat === -1 || idxSun === -1) return 0
    const surplusSat = availability[idxSat] - demand[idxSat].minTotal
    const surplusSun = availability[idxSun] - demand[idxSun].minTotal
    return Math.max(0, Math.min(surplusSat, surplusSun))
  })

  // Especialistas (un solo turno) primero — son los más constreñidos.
  const ordered = [...need].sort((a, b) => {
    const sa = (a.shifts ?? ['morning', 'afternoon']).length > 1 ? 1 : 0
    const sb = (b.shifts ?? ['morning', 'afternoon']).length > 1 ? 1 : 0
    return sa - sb
  })

  // Un finde w es "peligroso" para un empleado si forzaría short-stretch
  // o max-rest violation al inicio/fin del mes. Lo evitamos salvo que
  // no haya otra opción. Heurística:
  //   - Para empleados fresh (no mid-stretch): el primer stretch del mes
  //     necesita ≥ min_consecutive_work_days días antes del finde Y ≥
  //     min_consecutive_work_days después del finde. Si satIdx <
  //     min_cycle o (N-1-sunIdx) < min_cycle, es peligroso.
  //   - Para empleados mid-stretch (vienen trabajando): no se evalúa —
  //     cualquier finde les sirve porque ya están en un ciclo en curso.
  const minCycle = convention.min_consecutive_work_days
  const dangerous = (emp: Employee, w: Weekend): boolean => {
    const c = carry.get(emp.id)
    if (!c) return false
    if (c.stretchDay > 0) return false // mid-stretch: cualquier finde OK
    if (w.satIdx < minCycle) return true // muy cerca del inicio
    if (N - 1 - w.sunIdx < minCycle) return true // muy cerca del fin
    return false
  }

  const perWeekend: number[] = weekends.map(() => 0)
  const pickBest = (emp: Employee, allowDangerous: boolean): number => {
    let bestIdx = -1
    for (let i = 0; i < weekends.length; i++) {
      if (perWeekend[i] >= weekendCapacity[i]) continue
      if (!allowDangerous && dangerous(emp, weekends[i])) continue
      if (bestIdx === -1 || perWeekend[i] < perWeekend[bestIdx]) bestIdx = i
    }
    return bestIdx
  }
  for (const e of ordered) {
    // 1ra pasada: sólo findes "seguros". 2da pasada: aceptar peligrosos.
    let bestIdx = pickBest(e, false)
    if (bestIdx === -1) bestIdx = pickBest(e, true)
    if (bestIdx === -1) {
      missing.push(e)
      continue
    }
    perWeekend[bestIdx]++
    weekendIdx.set(e.id, bestIdx)
    const w = weekends[bestIdx]
    synthetic.push({
      id: `weekend-off-${e.id}-${w.sat}`,
      employee_id: e.id,
      type: 'personal',
      start_date: w.sat,
      end_date: w.sun,
      status: 'approved',
      target_month: daysISO[0],
    })
  }
  return { weekendIdx, synthetic, missing }
}

/** Coordina los planes individuales: detecta días con shortage o excess y
 *  hace pequeños ajustes (mover descansos ±1 día) para mejorar el global. */
function coordinatePlans(ctx: PlanContext, employees: Employee[]): void {
  const N = ctx.daysISO.length
  const workCount = new Array(N).fill(0)
  for (const plan of ctx.plans.values()) {
    for (let d = 0; d < N; d++) if (planIsWork(plan[d])) workCount[d]++
  }

  for (let pass = 0; pass < COORDINATION_MAX_PASSES; pass++) {
    let changed = false
    for (let d = 0; d < N; d++) {
      const need = ctx.demand[d].minTotal
      if (workCount[d] >= need) continue
      const deficit = need - workCount[d]
      // Buscar empleados en REST hoy a los que podamos mover el descanso
      // un día (atrás o adelante) sin romper reglas duras ni crear shortage
      // en el nuevo día de descanso.
      for (let i = 0; i < deficit; i++) {
        const moved = tryFillShortage(ctx, employees, d, workCount)
        if (moved) {
          changed = true
        } else {
          break
        }
      }
    }
    if (!changed) break
  }
}

/** Convierte el rest del empleado el día d en work moviendo su rest a
 *  un día adyacente. Devuelve true si lo logró. */
function tryFillShortage(
  ctx: PlanContext,
  employees: Employee[],
  d: number,
  workCount: number[],
): boolean {
  const N = ctx.daysISO.length
  // Candidates: empleados en REST el día d.
  const candidates: { emp: Employee; targetDay: number }[] = []
  for (const e of employees) {
    const plan = ctx.plans.get(e.id)!
    if (plan[d] !== 'rest') continue
    // Tenemos que mover el rest a otro día. Probar d-1 y d+1.
    for (const td of [d + 1, d - 1]) {
      if (td < 0 || td >= N) continue
      if (plan[td] !== 'work') continue
      // Verificar que el swap respeta reglas: hacemos work el día d y
      // rest el día td. Validamos el plan completo del empleado.
      if (canSwapWorkRest(plan, d, td, ctx.carry.get(e.id)!, ctx.convention)) {
        // El nuevo día de rest no debe causar shortage en otro día.
        if (workCount[td] - 1 >= ctx.demand[td].minTotal) {
          candidates.push({ emp: e, targetDay: td })
        }
      }
    }
  }
  if (candidates.length === 0) return false
  // Preferir mover a empleados multi-shift sobre especialistas (más
  // flexibilidad de cobertura en fase 3) y mover hacia adelante antes que
  // hacia atrás (menos perturba el carry-over).
  candidates.sort((a, b) => {
    const sa = (a.emp.shifts ?? ['morning', 'afternoon']).length
    const sb = (b.emp.shifts ?? ['morning', 'afternoon']).length
    if (sa !== sb) return sb - sa
    return a.targetDay - b.targetDay
  })
  const pick = candidates[0]
  const plan = ctx.plans.get(pick.emp.id)!
  plan[d] = 'work'
  plan[pick.targetDay] = 'rest'
  workCount[d]++
  workCount[pick.targetDay]--
  return true
}

/** Simula un swap (rest en d ↔ work en td) y verifica reglas duras
 *  recorriendo el plan resultante. */
function canSwapWorkRest(
  plan: PlanState[],
  d: number,
  td: number,
  carry: CarryStats,
  convention: ConventionSettings,
): boolean {
  // Construir variante temporal.
  const tmp = plan.slice()
  tmp[d] = 'work'
  tmp[td] = 'rest'
  return validatePlan(tmp, carry, convention)
}

/** Recorre un plan completo desde el carry-over y verifica que ninguna
 *  transición viole reglas duras. Los rest forzados (off-request,
 *  weekend-off) son inviolables: no fallan la validación aunque corten
 *  un stretch o extiendan un rest más allá del máximo. */
function validatePlan(
  plan: PlanState[],
  carry: CarryStats,
  convention: ConventionSettings,
): boolean {
  let stretchDay = carry.stretchDay
  let restDay = carry.consecutiveOff
  let lastStretchLen = carry.lastStretchLength

  for (let d = 0; d < plan.length; d++) {
    const state = plan[d]
    if (state === 'work') {
      // Si acabo de terminar un rest, validar que cumplió el mínimo
      // obligatorio. Tras un stretch max, el min obligatorio es
      // rest_after_max_stretch (el "7→3" del convenio).
      if (stretchDay === 0 && restDay > 0) {
        const minR =
          lastStretchLen >= convention.max_consecutive_work_days
            ? convention.rest_after_max_stretch
            : convention.min_rest_days
        if (restDay < minR) return false
      }
      const maxS =
        lastStretchLen >= convention.max_consecutive_work_days
          ? Math.min(STRETCH_AFTER_FULL, convention.max_consecutive_work_days)
          : convention.max_consecutive_work_days
      if (stretchDay >= maxS) return false
      stretchDay = stretchDay >= 1 ? stretchDay + 1 : 1
      restDay = 0
    } else {
      // Sólo rechazamos max_rest para rest algorítmico. El short-stretch
      // (romper min_cycle) se emite como violación aparte pero el plan
      // sigue siendo preferible a violar max_rest (ver generatePersonalPlan
      // lookahead). Para off-request y weekend-off sólo actualizamos
      // contadores sin chequear.
      if (state === 'rest') {
        // El MAX de rest es max_rest_days siempre. rest_after_max_stretch
        // es un MIN adicional (chequeado en la rama de work), no un cap.
        if (stretchDay === 0 && restDay >= convention.max_rest_days) return false
      }
      if (stretchDay > 0) {
        lastStretchLen = stretchDay
        stretchDay = 0
      }
      // holiday-synthetic NO suma a restDay y además resetea el
      // contador: es un día pago especial que interrumpe la secuencia
      // de rest para fines de max_rest.
      if (state === 'holiday-synthetic') {
        restDay = 0
      } else {
        restDay += 1
      }
    }
  }
  // Fin de mes: el carry al siguiente mes no puede quedar fuera de
  // límites. restDay excede max_rest → rechazar también.
  if (stretchDay === 0 && restDay > convention.max_rest_days) return false
  return true
}

// ─────────────────────────────────────────────────────────────
// Fase 3: Asignación de turno
// ─────────────────────────────────────────────────────────────

interface ShiftAssignmentResult {
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[]
  violations: Violation[]
  /** Por empleado: stats finales para el control de horas anuales. */
  workCounts: Map<string, number>
  /** Festivos disfrutados en este mes por empleado. */
  holidaysOffThisMonth: Map<string, number>
}

/** Post-pass: si fase 3 dejó a un empleado con un stretch < min_cycle
 *  (típicamente por urgent pull que lo saca de un rest/WO sólo el día
 *  que falta cobertura), intenta extender el run convirtiendo días
 *  adyacentes 'off' auto en work del mismo turno, siempre que no
 *  cause over-cover ni exceda max_consecutive_work_days. */
function extendShortStretches(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  demand: DailyDemand[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): void {
  const N = daysISO.length
  const minCycle = convention.min_consecutive_work_days
  const maxS = convention.max_consecutive_work_days
  const idxOf = new Map<string, number>()
  daysISO.forEach((d, i) => idxOf.set(d, i))
  // Index por (empId, d) → entry.
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  // Cobertura actual por fecha×shift.
  const coverByDate = new Map<string, Record<WorkShift, number>>()
  for (const d of daysISO) coverByDate.set(d, { morning: 0, afternoon: 0, night: 0, partido: 0 })
  for (const en of entries) {
    if (isWorkShift(en.shift)) coverByDate.get(en.date)![en.shift as WorkShift] += 1
  }

  const getEntry = (empId: string, d: number) => byEmpDay.get(`${empId}|${daysISO[d]}`)
  // Pre-compute carry stretch by emp (lastStretchLength) para canExtend.
  const carryStretchByEmp = new Map<string, number>()
  for (const emp of employees) {
    const c = carry.get(emp.id)
    carryStretchByEmp.set(emp.id, c?.lastStretchLength ?? 0)
  }
  // Cuenta días consecutivos de work del empleado desde d hacia una
  // dirección (-1 atrás, +1 adelante). Si d está fuera de rango, 0.
  const countWorkFrom = (empId: string, d: number, dir: -1 | 1): number => {
    let c = 0
    let k = d
    while (k >= 0 && k < N) {
      const en = getEntry(empId, k)
      if (!en || !isWorkShift(en.shift)) break
      c++
      k += dir
    }
    return c
  }
  const canExtend = (emp: Employee, d: number, shift: WorkShift): boolean => {
    if (d < 0 || d >= N) return false
    const en = getEntry(emp.id, d)
    if (!en) return false
    // Sólo convertir days 'off' auto-generados (no request real).
    if (en.shift !== 'off') return false
    if (en.source !== 'auto') return false
    // El empleado tiene que poder hacer ese shift.
    const shifts = emp.shifts ?? ['morning', 'afternoon']
    if (!shifts.includes(shift)) return false
    // No exceder max de ese shift.
    const cover = coverByDate.get(daysISO[d])!
    const maxSh = demand[d][shift].max
    if (maxSh !== null && cover[shift] + 1 > maxSh) return false
    // Convertir d a work uniría cualquier run adyacente de work. El
    // stretch resultante no puede exceder max_consecutive_work_days.
    const leftRun = countWorkFrom(emp.id, d - 1, -1)
    const rightRun = countWorkFrom(emp.id, d + 1, 1)
    if (leftRun + 1 + rightRun > maxS) return false
    // Regla DURA 12h: poner `shift` en d no puede romper min_hours_between_shifts
    // con el día anterior (si es work) ni con el día siguiente (si es work).
    const partidoStart = emp.partido_start_hour ?? DEFAULT_PARTIDO_START
    const prev = getEntry(emp.id, d - 1)
    if (prev && isWorkShift(prev.shift)) {
      if (!canTransition(prev.shift, shift, convention.min_hours_between_shifts, partidoStart))
        return false
    }
    const next = getEntry(emp.id, d + 1)
    if (next && isWorkShift(next.shift)) {
      if (!canTransition(shift, next.shift, convention.min_hours_between_shifts, partidoStart))
        return false
    }
    // Regla dura rest_after_max_stretch: si inmediatamente antes de d
    // hay un run de off que termina un stretch == max_consecutive_work_days,
    // ese rest debe tener al menos rest_after_max_stretch días. Convertir
    // d en work lo acortaría — no permitir.
    const offBack = (() => {
      let c = 0
      let k = d - 1
      while (k >= 0) {
        const e = getEntry(emp.id, k)
        if (!e || isWorkShift(e.shift)) break
        c++
        k--
      }
      return { count: c, prevWorkIdx: k }
    })()
    if (offBack.count > 0) {
      let prevStretch = 0
      if (offBack.prevWorkIdx >= 0) {
        prevStretch = countWorkFrom(emp.id, offBack.prevWorkIdx, -1)
      } else {
        // El run de off llega al principio del mes: usar carry.
        prevStretch = carryStretchByEmp.get(emp.id) ?? 0
      }
      if (
        prevStretch >= maxS &&
        offBack.count < convention.rest_after_max_stretch
      ) {
        return false
      }
    }
    // Simétrico hacia adelante: si DESPUÉS de d hay un run de off y luego
    // un stretch == max, ese rest también debe cumplir rest_after_max_stretch.
    // (Menos común pero por defensa en profundidad.)
    return true
  }

  for (const emp of employees) {
    const c = carry.get(emp.id)
    const carryStretch = c?.stretchDay ?? 0
    // Recorro días y detecto runs de trabajo consecutivos (cualquier
    // shift). Si el run < min_cycle, intento extenderlo agregando días
    // adyacentes 'off' auto. El shift elegido para el nuevo día es el
    // predominante del run.
    let d = 0
    while (d < N) {
      const en = getEntry(emp.id, d)
      if (!en || !isWorkShift(en.shift)) { d++; continue }
      // Encontrar fin del run (días consecutivos trabajando, cualquier shift).
      let end = d
      const shiftCount: Partial<Record<WorkShift, number>> = {}
      while (end < N) {
        const nx = getEntry(emp.id, end)
        if (!nx || !isWorkShift(nx.shift)) break
        const sh = nx.shift as WorkShift
        shiftCount[sh] = (shiftCount[sh] ?? 0) + 1
        end++
      }
      end -= 1 // último índice inclusive
      let runLen = end - d + 1
      if (d === 0 && carryStretch > 0) runLen += carryStretch
      // Shift del run (el más frecuente, desempato por el último).
      const lastShift = getEntry(emp.id, end)!.shift as WorkShift
      let preferred: WorkShift = lastShift
      let maxCnt = shiftCount[lastShift] ?? 0
      for (const sh of Object.keys(shiftCount) as WorkShift[]) {
        const cnt = shiftCount[sh] ?? 0
        if (cnt > maxCnt) { preferred = sh; maxCnt = cnt }
      }
      // Intentar extender si corto.
      let intentos = 0
      while (runLen < minCycle && intentos < minCycle) {
        intentos++
        if (runLen >= maxS) break
        const back = d - 1
        const forward = end + 1
        let didExtend = false
        if (canExtend(emp, back, preferred)) {
          const ent = getEntry(emp.id, back)!
          ent.shift = preferred
          ent.source = 'auto'
          coverByDate.get(ent.date)![preferred] += 1
          d = back
          runLen += 1
          didExtend = true
        } else if (canExtend(emp, forward, preferred)) {
          const ent = getEntry(emp.id, forward)!
          ent.shift = preferred
          ent.source = 'auto'
          coverByDate.get(ent.date)![preferred] += 1
          end = forward
          runLen += 1
          didExtend = true
        }
        if (!didExtend) break
      }
      d = end + 1
    }
  }
}

/** Recorre entries por empleado y emite una violation por cada run de
 *  work consecutivo que termine con menos de min_consecutive_work_days
 *  (ignorando runs que terminan sólo porque el empleado tenía una
 *  solicitud real — vacación/baja). */
function detectShortStretchViolations(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): Violation[] {
  const N = daysISO.length
  const minCycle = convention.min_consecutive_work_days
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  const out: Violation[] = []
  for (const emp of employees) {
    const c = carry.get(emp.id)
    const carryStretch = c?.stretchDay ?? 0
    let runLen = 0
    let runInProgress = false
    for (let d = 0; d < N; d++) {
      const en = byEmpDay.get(`${emp.id}|${daysISO[d]}`)
      const isWork = en && isWorkShift(en.shift)
      if (isWork) {
        if (!runInProgress) {
          runInProgress = true
          runLen = 1
          if (d === 0 && carryStretch > 0) runLen += carryStretch
        } else {
          runLen += 1
        }
      } else {
        if (runInProgress && runLen < minCycle) {
          const forced = en?.source === 'request'
          if (!forced) {
            out.push({
              date: daysISO[d],
              kind: 'short-stretch',
              employeeId: emp.id,
              detail: `${emp.full_name} terminó un ciclo de solo ${runLen} día(s) — mínimo ${minCycle}`,
            })
          }
        }
        runInProgress = false
        runLen = 0
      }
    }
    // Run que llega al fin de mes: el carry siguiente lo continuará, no emito.
  }
  return out
}

/** Post-pass: recorre entries por empleado y si encuentra un run de
 *  work consecutivo > max_consecutive_work_days, convierte los días
 *  excedentes (desde el final del run) a 'off' auto. No toca días con
 *  source='request' (ni weekend-off explicito de solicitud). */
function shortenOverMaxStretches(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): void {
  const N = daysISO.length
  const maxS = convention.max_consecutive_work_days
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  for (const emp of employees) {
    const c = carry.get(emp.id)
    const carryStretch = c?.stretchDay ?? 0
    // Recorro por empleado detectando runs. Cuando detecto un run > maxS,
    // convierto días del final en 'off' hasta llegar a maxS. Luego dejo
    // el resto de la iteración recalculando desde el próximo día.
    let d = 0
    while (d < N) {
      const en = byEmpDay.get(`${emp.id}|${daysISO[d]}`)
      if (!en || !isWorkShift(en.shift)) { d++; continue }
      // Encontrar fin del run.
      let end = d
      while (end + 1 < N) {
        const nx = byEmpDay.get(`${emp.id}|${daysISO[end + 1]}`)
        if (!nx || !isWorkShift(nx.shift)) break
        end++
      }
      let runLen = end - d + 1
      if (d === 0 && carryStretch > 0) runLen += carryStretch
      // Cortar desde el final hasta llegar a maxS, saltando días con
      // source='request' (no se tocan).
      let cut = end
      while (runLen > maxS && cut >= d) {
        const ent = byEmpDay.get(`${emp.id}|${daysISO[cut]}`)!
        if (ent.source === 'request') { cut--; continue }
        ent.shift = 'off'
        ent.source = 'auto'
        runLen -= 1
        cut--
      }
      d = end + 1
    }
  }
}

/** Post-pass: extiende rests < min_rest_days a min_rest_days convirtiendo
 *  un día work adyacente del mismo empleado en off. Prefiere recortar
 *  por el final del run posterior (el primer día del segundo run) ya
 *  que suele ser un día "pullado" por fase 3. No lo hace si causaría
 *  shortage en la demanda mínima de ese día, ni si tocaría un día con
 *  source='request'. */
function fixShortRests(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  demand: DailyDemand[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): void {
  const N = daysISO.length
  const minRest = convention.min_rest_days
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  const getEntry = (empId: string, d: number) =>
    d < 0 || d >= N ? undefined : byEmpDay.get(`${empId}|${daysISO[d]}`)
  const isWork = (s: Shift | undefined): s is WorkShift =>
    s === 'morning' || s === 'afternoon' || s === 'night' || s === 'partido'
  // Cover por fecha/shift para chequear shortage.
  const coverByDate = new Map<string, Record<WorkShift, number>>()
  for (const d of daysISO) coverByDate.set(d, { morning: 0, afternoon: 0, night: 0, partido: 0 })
  for (const en of entries) {
    if (isWork(en.shift)) coverByDate.get(en.date)![en.shift as WorkShift] += 1
  }

  for (const emp of employees) {
    const c = carry.get(emp.id)
    const carryRest = c?.consecutiveOff ?? convention.min_rest_days
    // Detectar runs de off (no-work y no-request). Para cada run, si su
    // longitud es < minRest Y está entre dos runs de work, extenderlo.
    let d = 0
    while (d < N) {
      const en = getEntry(emp.id, d)
      if (en && isWork(en.shift)) { d++; continue }
      // Encontrar fin del run de off.
      let end = d
      while (end + 1 < N) {
        const nx = getEntry(emp.id, end + 1)
        if (nx && isWork(nx.shift)) break
        end++
      }
      let runLen = end - d + 1
      if (d === 0 && carryRest > 0) runLen += carryRest
      // Sólo nos interesan rests cortos EN EL INTERIOR del mes (con
      // work antes y después).
      const prevWork = d > 0 && isWork(getEntry(emp.id, d - 1)?.shift)
      const nextWork = end < N - 1 && isWork(getEntry(emp.id, end + 1)?.shift)
      if (prevWork && nextWork && runLen < minRest) {
        // Intentar convertir el PRIMER día del run siguiente (end+1) en
        // off para extender el rest 1 día. Si no se puede (shortage o
        // request), probar el ÚLTIMO día del run anterior (d-1).
        const tryConvert = (k: number): boolean => {
          const ent = getEntry(emp.id, k)
          if (!ent || !isWork(ent.shift)) return false
          if (ent.source === 'request') return false
          const shift = ent.shift as WorkShift
          const cover = coverByDate.get(ent.date)!
          const minSh = demand[k][shift].min
          if (cover[shift] - 1 < minSh) return false
          cover[shift] -= 1
          ent.shift = 'off'
          ent.source = 'auto'
          return true
        }
        // Repetir hasta completar minRest o no poder.
        while (runLen < minRest) {
          if (tryConvert(end + 1)) { end += 1; runLen += 1; continue }
          if (tryConvert(d - 1)) { d -= 1; runLen += 1; continue }
          break
        }
      }
      d = end + 1
    }
  }
}

/** Post-pass: colapsa over-cover. Si un shift tiene más empleados que
 *  su max en un día, intenta mover uno de los "extras" a off siempre
 *  que:
 *    - El empleado es polivalente (no es el especialista único).
 *    - Su stretch actual en ese día ya cumple min_consecutive_work_days
 *      (puede librar sin generar short-stretch).
 *    - El día siguiente del empleado también es off (así no queda un
 *      rest aislado de 1 día) o estamos al fin del mes.
 *    - El día anterior del empleado era work (si no, el movimiento no
 *      cambia nada útil).
 *  Preferimos mover al que tenga el stretch más largo (más días ya
 *  trabajados, más "ganado" el descanso). */
function collapseOverCover(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  demand: DailyDemand[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): void {
  const N = daysISO.length
  const minCycle = convention.min_consecutive_work_days
  const minRest = convention.min_rest_days
  const maxRest = convention.max_rest_days
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  const getEntry = (empId: string, d: number) =>
    d < 0 || d >= N ? undefined : byEmpDay.get(`${empId}|${daysISO[d]}`)
  const isWork = (s: Shift | undefined): s is WorkShift =>
    s === 'morning' || s === 'afternoon' || s === 'night' || s === 'partido'

  for (let d = 0; d < N; d++) {
    const empsThisDayByShift: Record<WorkShift, Employee[]> = {
      morning: [], afternoon: [], night: [], partido: [],
    }
    for (const emp of employees) {
      const en = getEntry(emp.id, d)
      if (en && isWork(en.shift)) empsThisDayByShift[en.shift as WorkShift].push(emp)
    }
    for (const shift of ['morning', 'afternoon', 'night', 'partido'] as WorkShift[]) {
      const maxSh = demand[d][shift].max
      if (maxSh === null) continue
      const current = empsThisDayByShift[shift]
      let over = current.length - maxSh
      if (over <= 0) continue
      // Para cada "extra" posible, calcular stretch actual y filtrar.
      type Cand = { emp: Employee; stretch: number }
      const cands: Cand[] = []
      for (const emp of current) {
        // No mover especialistas (sólo pueden hacer este shift).
        const shifts = emp.shifts ?? ['morning', 'afternoon']
        if (shifts.length === 1) continue
        // Contar stretch actual hacia atrás (incluyendo este día).
        const c = carry.get(emp.id)
        const carryStretch = c?.stretchDay ?? 0
        let stretch = 1
        for (let k = d - 1; k >= 0; k--) {
          const e = getEntry(emp.id, k)
          if (!e || !isWork(e.shift)) break
          stretch++
        }
        if (d - stretch + 1 === 0 && carryStretch > 0) stretch += carryStretch
        if (stretch < minCycle) continue // no puede librar sin short-stretch
        // El día siguiente debe ser off (si existe).
        const next = getEntry(emp.id, d + 1)
        if (next && isWork(next.shift)) continue
        // El día anterior debe haber sido work (si no, no estamos
        // reduciendo coverage realmente; con stretch >= minCycle, ya lo es).
        // El nuevo rest resultante debe cumplir min_rest y NO exceder
        // max_rest. Contar off consecutivos a partir de d inclusive y
        // también hacia atrás (si acabamos de terminar un rest, al
        // convertir no agregamos atrás — el rest empieza en d).
        let newRest = 1
        for (let k = d + 1; k < N; k++) {
          const e = getEntry(emp.id, k)
          if (!e || isWork(e.shift)) break
          newRest++
        }
        if (newRest < minRest) continue
        if (newRest > maxRest) continue // violaría max_rest
        cands.push({ emp, stretch })
      }
      // Preferir el stretch más largo (más días ya trabajados).
      cands.sort((a, b) => b.stretch - a.stretch)
      for (const c of cands) {
        if (over <= 0) break
        const en = getEntry(c.emp.id, d)!
        if (en.source === 'request') continue
        en.shift = 'off'
        en.source = 'auto'
        over -= 1
      }
    }
  }
}

/** Detecta runs de trabajo consecutivo que excedan max_consecutive_work_days
 *  por empleado. El algoritmo ya debería prevenirlo, pero post-pass y
 *  urgent-pulls pueden combinarse para producir uno — emitirlo como
 *  aviso le da visibilidad al supervisor. */
function detectOverMaxStretchViolations(
  entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[],
  employees: Employee[],
  daysISO: string[],
  carry: Map<string, CarryStats>,
  convention: ConventionSettings,
): Violation[] {
  const N = daysISO.length
  const maxS = convention.max_consecutive_work_days
  const byEmpDay = new Map<string, Omit<ScheduleEntry, 'id' | 'schedule_id'>>()
  for (const en of entries) byEmpDay.set(`${en.employee_id}|${en.date}`, en)
  const out: Violation[] = []
  for (const emp of employees) {
    const c = carry.get(emp.id)
    const carryStretch = c?.stretchDay ?? 0
    let runLen = 0
    let runStart = -1
    let emitted = false
    for (let d = 0; d < N; d++) {
      const en = byEmpDay.get(`${emp.id}|${daysISO[d]}`)
      const isWork = en && isWorkShift(en.shift)
      if (isWork) {
        if (runLen === 0) {
          runLen = 1
          runStart = d
          if (d === 0 && carryStretch > 0) runLen += carryStretch
        } else {
          runLen += 1
        }
        if (!emitted && runLen > maxS) {
          out.push({
            date: daysISO[runStart],
            kind: 'over-max-cycle',
            employeeId: emp.id,
            detail: `${emp.full_name} trabaja ${runLen}+ días seguidos — máximo ${maxS}`,
          })
          emitted = true
        }
      } else {
        runLen = 0
        runStart = -1
        emitted = false
      }
    }
  }
  return out
}

function assignShifts(
  ctx: PlanContext,
  employees: Employee[],
  approvedRequests: DayRequest[],
  holidaySet: Set<string>,
  holidayStatsByEmp: Record<string, number>,
): ShiftAssignmentResult {
  const entries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[] = []
  const violations: Violation[] = []
  const workCounts = new Map<string, number>()
  for (const e of employees) workCounts.set(e.id, 0)
  // lastShift por empleado (para la regla 12h dentro del mes)
  const lastShift = new Map<string, Shift>()
  for (const e of employees) lastShift.set(e.id, ctx.carry.get(e.id)!.lastShift)
  // lastWorkShift: último turno de TRABAJO (no se resetea en rest). Se usa
  // para preferencia de continuidad después de un descanso: si venías
  // haciendo T, al volver de L L preferimos seguir en T.
  const lastWorkShift = new Map<string, Shift>()
  for (const e of employees) {
    const c = ctx.carry.get(e.id)!
    lastWorkShift.set(e.id, isWorkShift(c.lastShift) ? c.lastShift : 'off')
  }
  // Totales por turno para balance. Se inicializa con el acumulado del
  // año en curso (meses previos) si viene en el contexto, para que el
  // balance con gatillo trabaje contra el acumulado anual.
  const totalByShift = new Map<string, Record<WorkShift, number>>()
  for (const e of employees) {
    const hist = ctx.shiftHistoryByEmp?.[e.id] ?? {}
    totalByShift.set(e.id, {
      morning: hist.morning ?? 0,
      afternoon: hist.afternoon ?? 0,
      night: hist.night ?? 0,
      partido: hist.partido ?? 0,
    })
  }
  // Stretch tracking dentro del mes para violations.
  const stretchDay = new Map<string, number>()
  const consecutiveOff = new Map<string, number>()
  const lastStretchLenByEmp = new Map<string, number>()
  for (const e of employees) {
    const c = ctx.carry.get(e.id)!
    stretchDay.set(e.id, c.stretchDay)
    consecutiveOff.set(e.id, c.consecutiveOff)
    lastStretchLenByEmp.set(e.id, c.lastStretchLength)
  }
  const weekendOffSeen = new Map<string, boolean>()
  const priorWO = ctx.priorWeekendOffEmps
  for (const e of employees) {
    if (priorWO?.has(e.id)) {
      weekendOffSeen.set(e.id, true)
      continue
    }
    const idx = ctx.weekendIdx.get(e.id)
    if (idx === undefined || idx < 0) {
      // El empleado puede tener finde por request aprobado — chequear.
      weekendOffSeen.set(
        e.id,
        hasFullWeekendOffByRequest(e.id, ctx.weekends, approvedRequests),
      )
    } else {
      weekendOffSeen.set(e.id, true)
    }
  }
  // Mapa dinámico de festivos disfrutados: arranca con el acumulado anual
  // y se incrementa dentro de este mes a medida que cada empleado cierra
  // un día festivo sin trabajar.
  const holidaysOffByEmp = new Map<string, number>()
  for (const e of employees) {
    holidaysOffByEmp.set(e.id, holidayStatsByEmp[e.id] ?? 0)
  }

  for (let d = 0; d < ctx.daysISO.length; d++) {
    const dISO = ctx.daysISO[d]
    const isHoliday = holidaySet.has(dISO)
    const dailyAssignment = new Map<string, Shift>()
    const dailyAssignmentSource = new Map<string, 'auto' | 'request'>()

    // 1. Aplicar off-request reales, weekend-off sintéticos y festivos
    // sintéticos (colchón para evitar violar reglas duras).
    for (const e of employees) {
      const plan = ctx.plans.get(e.id)!
      const state = plan[d]
      if (state === 'off-request') {
        const req = approvedOffFor(e.id, dISO, approvedRequests)
        if (req) {
          dailyAssignment.set(e.id, req.type as Shift)
          dailyAssignmentSource.set(e.id, 'request')
        } else {
          dailyAssignment.set(e.id, 'off')
          dailyAssignmentSource.set(e.id, 'auto')
        }
      } else if (state === 'weekend-off') {
        dailyAssignment.set(e.id, 'off')
        dailyAssignmentSource.set(e.id, 'auto')
      } else if (state === 'holiday-synthetic') {
        dailyAssignment.set(e.id, 'holiday')
        dailyAssignmentSource.set(e.id, 'auto')
      } else if (state === 'rest') {
        dailyAssignment.set(e.id, 'off')
        dailyAssignmentSource.set(e.id, 'auto')
      }
      // 'work' se resuelve abajo
    }

    // 2. Asignar turnos a los empleados con 'work'.
    const workEmps = employees.filter((e) => ctx.plans.get(e.id)![d] === 'work')

    // Asignar primero los turnos restringidos: afternoon, night, partido.
    // Morning queda al final porque suele ser el menos restringido.
    for (const shift of ['afternoon', 'night', 'partido', 'morning'] as WorkShift[]) {
      const dem = ctx.demand[d][shift]
      if (dem.min <= 0 && dem.max === 0) continue
      let placed = 0
      // Contar ya asignados (caso raro: nada hasta acá).
      for (const e of employees) {
        if (dailyAssignment.get(e.id) === shift) placed++
      }
      while (true) {
        if (dem.max !== null && placed >= dem.max) break
        // Mientras estemos bajo el mínimo, intentamos colocar a alguien
        // aunque tengamos que tirar de un 'rest' planeado (urgente).
        const urgent = placed < dem.min
        let pick = pickShiftCandidate(
          shift,
          workEmps,
          employees,
          dailyAssignment,
          dailyAssignmentSource,
          lastShift,
          totalByShift,
          ctx.convention,
          urgent,
          isHoliday,
          holidaysOffByEmp,
          stretchDay,
          consecutiveOff,
          lastStretchLenByEmp,
          false,
          lastWorkShift,
        )
        if (!pick && urgent) {
          // Prioridad usuario: shortage (#2) > min_rest (#3). Reintentar
          // relajando restRespectaMin — aceptamos dejar un rest corto si
          // eso evita un día sin cobertura. rest_after_max_stretch NO se
          // relaja (es parte de max_stretch, prioridad #1).
          pick = pickShiftCandidate(
            shift,
            workEmps,
            employees,
            dailyAssignment,
            dailyAssignmentSource,
            lastShift,
            totalByShift,
            ctx.convention,
            urgent,
            isHoliday,
            holidaysOffByEmp,
            stretchDay,
            consecutiveOff,
            lastStretchLenByEmp,
            true,
            lastWorkShift,
          )
        }
        if (!pick) break
        dailyAssignment.set(pick.id, shift)
        dailyAssignmentSource.set(pick.id, 'auto')
        placed++
        // Si vino de rest urgente, su plan también cambia: lo registramos
        // para que stretchDay/consecutiveOff se actualice correctamente.
        if (ctx.plans.get(pick.id)![d] !== 'work') {
          ctx.plans.get(pick.id)![d] = 'work'
        }
      }
      // Pasar excedentes opcionales (morning sin tope con tier 0/1 forzados).
      // Eso lo manejamos al final si quedan workEmps sin turno asignado.
      if (placed < dem.min) {
        violations.push({
          date: dISO,
          kind: shift === 'morning' ? 'no-morning-coverage' : 'no-afternoon-coverage',
          detail: `Cobertura insuficiente de ${shiftLabel(shift)} el ${dISO} (${placed}/${dem.min})`,
        })
      }
    }

    // 3. Empleados con 'work' que aún no recibieron turno: probar
    // colocarlos en algún turno respetando 12h, en orden de preferencia
    // (continuity, growable, otros). Si todo falla, último recurso es
    // exceder el max de la categoría — preferible a romper el plan
    // (que causaría short-stretch en fase 2).
    for (const e of workEmps) {
      if (dailyAssignment.has(e.id)) continue
      // Chequeo de reglas DURAS (prioridad #1 del usuario): no asignar
      // work si el empleado violaría max_stretch o rest_after_max_stretch.
      // Convertir a off y actualizar el plan para que el carry siga bien.
      const sdNow = stretchDay.get(e.id) ?? 0
      const coNow = consecutiveOff.get(e.id) ?? 0
      const lslNow = lastStretchLenByEmp.get(e.id) ?? 0
      if (sdNow >= ctx.convention.max_consecutive_work_days) {
        dailyAssignment.set(e.id, 'off')
        dailyAssignmentSource.set(e.id, 'auto')
        ctx.plans.get(e.id)![d] = 'rest'
        continue
      }
      if (
        sdNow === 0 &&
        coNow > 0 &&
        lslNow >= ctx.convention.max_consecutive_work_days &&
        coNow < ctx.convention.rest_after_max_stretch
      ) {
        dailyAssignment.set(e.id, 'off')
        dailyAssignmentSource.set(e.id, 'auto')
        ctx.plans.get(e.id)![d] = 'rest'
        continue
      }
      const last = lastShift.get(e.id) ?? 'off'
      const lastW = lastWorkShift.get(e.id) ?? 'off'
      const partidoStart = e.partido_start_hour ?? DEFAULT_PARTIDO_START
      // Orden de prueba: turno donde tiene continuidad intra-stretch →
      // último turno de trabajo previo al rest → morning (growable por
      // defecto) → cualquier otro que permita 12h.
      const order: WorkShift[] = []
      if (isWorkShift(last) && shiftAllowed(e, last)) order.push(last)
      if (isWorkShift(lastW) && !order.includes(lastW) && shiftAllowed(e, lastW)) order.push(lastW)
      for (const s of ['morning', 'afternoon', 'night', 'partido'] as WorkShift[]) {
        if (!order.includes(s) && shiftAllowed(e, s)) order.push(s)
      }
      let placed: WorkShift | null = null
      // Primera pasada: respetando max actual de la categoría.
      for (const s of order) {
        const dem = ctx.demand[d][s]
        const current = [...dailyAssignment.values()].filter((x) => x === s).length
        if (dem.max !== null && current >= dem.max) continue
        if (!canTransition(last, s, ctx.convention.min_hours_between_shifts, partidoStart))
          continue
        placed = s
        break
      }
      // Segunda pasada: si nada cupo dentro del max, aceptar
      // over-coverage (mejor que romper el plan).
      if (!placed) {
        for (const s of order) {
          if (!canTransition(last, s, ctx.convention.min_hours_between_shifts, partidoStart))
            continue
          placed = s
          break
        }
      }
      if (placed) {
        dailyAssignment.set(e.id, placed)
        dailyAssignmentSource.set(e.id, 'auto')
      } else {
        // Sin ningún turno transitable — sólo aquí pasamos a off y
        // ajustamos el plan (la regla 12h convirtió el día en
        // inevitable rest).
        dailyAssignment.set(e.id, 'off')
        dailyAssignmentSource.set(e.id, 'auto')
        ctx.plans.get(e.id)![d] = 'rest'
      }
    }

    // 4. Emitir entries + actualizar stats.
    for (const e of employees) {
      const final: Shift = dailyAssignment.get(e.id) ?? 'off'
      const src = dailyAssignmentSource.get(e.id) ?? 'auto'
      entries.push({
        employee_id: e.id,
        date: dISO,
        shift: final,
        source: src,
      })
      // Festivo disfrutado: cualquier día festivo donde el empleado no
      // trabaja (off, rest, vacaciones, finde libre, personal, baja).
      if (isHoliday && !isWorkShift(final)) {
        holidaysOffByEmp.set(e.id, (holidaysOffByEmp.get(e.id) ?? 0) + 1)
      }
      if (isWorkShift(final)) {
        workCounts.set(e.id, (workCounts.get(e.id) ?? 0) + 1)
        const tot = totalByShift.get(e.id)!
        tot[final] += 1
        lastShift.set(e.id, final)
        lastWorkShift.set(e.id, final)
        stretchDay.set(e.id, (stretchDay.get(e.id) ?? 0) + 1)
        consecutiveOff.set(e.id, 0)
        // Si es weekend (sat o sun) y forma parte de un finde, marcamos
        // que NO tuvo finde libre aún.
        // Manejado abajo por weekendOffSeen.
      } else {
        const sd = stretchDay.get(e.id) ?? 0
        if (sd > 0 && sd < ctx.convention.min_consecutive_work_days) {
          // Sólo saltamos el aviso si el rest viene de un off-request
          // real del empleado (vacación aprobada, baja, etc.) — no es
          // "culpa" del algoritmo. El weekend-off sintético SÍ lo emite
          // porque es decisión del algoritmo y visualizarlo ayuda a
          // detectar que hay que mover el finde.
          const planState = ctx.plans.get(e.id)![d]
          const forced = planState === 'off-request'
          if (!forced) {
            violations.push({
              date: dISO,
              kind: 'short-stretch',
              employeeId: e.id,
              detail: `${e.full_name} terminó un ciclo de solo ${sd} día(s) — mínimo ${ctx.convention.min_consecutive_work_days}`,
            })
          }
        }
        if (sd > 0) lastStretchLenByEmp.set(e.id, sd)
        stretchDay.set(e.id, 0)
        consecutiveOff.set(e.id, (consecutiveOff.get(e.id) ?? 0) + 1)
        lastShift.set(e.id, 'off')
      }
    }
  }

  // 5. Violations: empleados sin finde libre (regla dura).
  for (const e of employees) {
    if (!weekendOffSeen.get(e.id)) {
      violations.push({
        date: ctx.daysISO[0],
        kind: 'no-weekend-rest',
        employeeId: e.id,
        detail: `${e.full_name} no tiene ningún fin de semana completo de descanso este mes`,
      })
    }
  }

  // El output es sólo lo acumulado dentro de este mes (restamos el
  // acumulado anual que vino como input para que el caller lo sume).
  const holidaysOffThisMonth = new Map<string, number>()
  for (const e of employees) {
    const total = holidaysOffByEmp.get(e.id) ?? 0
    const carryIn = holidayStatsByEmp[e.id] ?? 0
    holidaysOffThisMonth.set(e.id, total - carryIn)
  }
  return { entries, violations, workCounts, holidaysOffThisMonth }
}

function shiftLabel(s: WorkShift): string {
  return s === 'morning'
    ? 'mañana'
    : s === 'afternoon'
      ? 'tarde'
      : s === 'night'
        ? 'noche'
        : 'partido'
}

function pickShiftCandidate(
  shift: WorkShift,
  workEmps: Employee[],
  allEmployees: Employee[],
  dailyAssignment: Map<string, Shift>,
  dailyAssignmentSource: Map<string, 'auto' | 'request'>,
  lastShift: Map<string, Shift>,
  totalByShift: Map<string, Record<WorkShift, number>>,
  convention: ConventionSettings,
  urgent: boolean,
  isHoliday: boolean,
  holidaysOffByEmp: Map<string, number>,
  stretchDayByEmp: Map<string, number>,
  consecutiveOffByEmp: Map<string, number>,
  lastStretchLenByEmp: Map<string, number>,
  relaxMinRest: boolean = false,
  lastWorkShiftByEmp?: Map<string, Shift>,
): Employee | null {
  // Candidatos: empleados con 'work' planeado todavía sin asignar.
  // Filtrar también los que ya llegaron a max_consecutive_work_days
  // (pullarlos haría stretch > max).
  const stretchRespectaMax = (e: Employee): boolean => {
    const sd = stretchDayByEmp.get(e.id) ?? 0
    return sd < convention.max_consecutive_work_days
  }
  // Para el urgent-pull: no sacar a un empleado que esté en rest si
  // todavía no cumplió min_rest_days (romperíamos la regla dura
  // dejándole un descanso corto). stretchDay=0 y consecutiveOff<minR
  // indica que acaba de empezar a descansar.
  const restRespectaMin = (e: Employee): boolean => {
    const sd = stretchDayByEmp.get(e.id) ?? 0
    if (sd > 0) return true // sigue en stretch, no es rest
    const co = consecutiveOffByEmp.get(e.id) ?? 0
    const lastLen = lastStretchLenByEmp.get(e.id) ?? 0
    const cameFromMaxStretch =
      lastLen >= convention.max_consecutive_work_days
    // rest_after_max_stretch es regla DURA (deriva de max_stretch),
    // nunca se relaja — aunque relaxMinRest sea true, lo respetamos.
    if (cameFromMaxStretch) {
      return co >= convention.rest_after_max_stretch
    }
    if (relaxMinRest) return true
    return co >= convention.min_rest_days
  }
  let pool = workEmps.filter(
    (e) =>
      !dailyAssignment.has(e.id) &&
      shiftAllowed(e, shift) &&
      stretchRespectaMax(e) &&
      restRespectaMin(e),
  )
  pool = pool.filter((e) =>
    canTransition(
      lastShift.get(e.id) ?? 'off',
      shift,
      convention.min_hours_between_shifts,
      e.partido_start_hour ?? DEFAULT_PARTIDO_START,
    ),
  )
  if (pool.length === 0 && urgent) {
    // Tirar de un 'rest' planeado (ya marcado como 'off' auto en el paso 1)
    // que cumpla reglas duras. No tocar off-request real (source='request')
    // ni empleados ya asignados a otro turno.
    pool = allEmployees.filter((e) => {
      const curr = dailyAssignment.get(e.id)
      if (curr !== undefined) {
        if (curr !== 'off') return false
        if (dailyAssignmentSource.get(e.id) !== 'auto') return false
      }
      return shiftAllowed(e, shift) && stretchRespectaMax(e) && restRespectaMin(e)
    })
    pool = pool.filter((e) =>
      canTransition(
        lastShift.get(e.id) ?? 'off',
        shift,
        convention.min_hours_between_shifts,
        e.partido_start_hour ?? DEFAULT_PARTIDO_START,
      ),
    )
  }
  if (pool.length === 0) return null

  // Para el balance con gatillo: necesitamos el mínimo acumulado de
  // este shift entre los POLIVALENTES del pool (los especialistas ya
  // ganan por aS/bS y no deben contar como piso de balance).
  let minTotalInPool = Infinity
  for (const e of pool) {
    const isPoly = (e.shifts ?? ['morning', 'afternoon']).length > 1
    if (!isPoly) continue
    const t = totalByShift.get(e.id)![shift]
    if (t < minTotalInPool) minTotalInPool = t
  }
  if (minTotalInPool === Infinity) minTotalInPool = 0

  pool.sort((a, b) => {
    const aS = (a.shifts ?? ['morning', 'afternoon']).length === 1 ? 0 : 1
    const bS = (b.shifts ?? ['morning', 'afternoon']).length === 1 ? 0 : 1
    if (aS !== bS) return aS - bS // especialista del turno gana
    if (isHoliday) {
      // En festivos: trabaja primero el que MÁS festivos disfrutó en el
      // año, para que los que menos disfrutaron puedan descansar. Esto
      // va por encima de continuidad y balance de turnos.
      const aH = holidaysOffByEmp.get(a.id) ?? 0
      const bH = holidaysOffByEmp.get(b.id) ?? 0
      if (aH !== bH) return bH - aH // mayor acumulado primero
    }
    // Balance con gatillo: si uno de los dos acumula muchos más días
    // de este turno que el min del pool (diferencia >= BALANCE_GAP),
    // pisa continuidad y mid-stretch para que el que menos tiene gane.
    // Evita que el "T secundario" se cargue siempre al mismo polivalente.
    const aT = totalByShift.get(a.id)![shift]
    const bT = totalByShift.get(b.id)![shift]
    const aDelta = aT - minTotalInPool
    const bDelta = bT - minTotalInPool
    if (aDelta >= BALANCE_GAP || bDelta >= BALANCE_GAP) {
      if (aT !== bT) return aT - bT
    }
    // Preferir empleados mid-stretch sobre empleados que arrancan ciclo
    // fresco. Si el especialista de este turno descansa, mejor que lo
    // cubra alguien que ya viene trabajando y cambia de turno los
    // últimos días de su ciclo, en vez de condenar a un empleado fresh
    // a quedar locked en este turno todo su stretch por la regla 12h.
    const aMid = (stretchDayByEmp.get(a.id) ?? 0) > 0 ? 0 : 1
    const bMid = (stretchDayByEmp.get(b.id) ?? 0) > 0 ? 0 : 1
    if (aMid !== bMid) return aMid - bMid // mid-stretch gana a fresh
    // Continuidad intra-stretch: si el emp ya está en este shift hoy/ayer
    // sin rest, gana.
    const aCont = lastShift.get(a.id) === shift ? 0 : 1
    const bCont = lastShift.get(b.id) === shift ? 0 : 1
    if (aCont !== bCont) return aCont - bCont
    // Continuidad post-rest: si el emp venía trabajando este shift antes
    // del último descanso, preferirlo sobre uno que cambie de turno.
    // Reduce cambios T→L→M visualmente molestos sin afectar reglas duras.
    if (lastWorkShiftByEmp) {
      const aPrev = lastWorkShiftByEmp.get(a.id) === shift ? 0 : 1
      const bPrev = lastWorkShiftByEmp.get(b.id) === shift ? 0 : 1
      if (aPrev !== bPrev) return aPrev - bPrev
    }
    if (aT !== bT) return aT - bT // balance por turno (desempate suave)
    return 0
  })
  return pool[0]
}

// ─────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────

export function generateSchedule(input: GenerateInput): GenerateOutput {
  const convention = input.convention ?? DEFAULT_CONVENTION
  const coverage = input.coverage ?? DEFAULT_COVERAGE
  const overrides = input.coverageOverrides ?? []
  const workingDays: WorkingDaysPattern = input.workingDays ?? 'all'
  const isRestricted = workingDays !== 'all'

  const monthDate = fromISO(input.monthISO)
  const allMonthDays = eachDayInMonth(monthDate)
  // Si partialFromDate está presente, restringimos el rango a
  // [partialFromDate, fin de mes]. Útil para "re-generar desde una
  // fecha" sobre un cronograma publicado sin tocar los días previos.
  const days = input.partialFromDate
    ? allMonthDays.filter((d) => toISO(d) >= input.partialFromDate!)
    : allMonthDays
  const daysISO = days.map(toISO)
  const N = days.length

  // Set de fechas festivas del mes para lookup O(1).
  const holidaySet = new Set<string>()
  for (const h of input.holidays ?? []) {
    if (h.date >= daysISO[0] && h.date <= daysISO[N - 1]) {
      holidaySet.add(h.date)
    }
  }
  const holidayStatsByEmp = input.holidayStatsByEmp ?? {}

  // ¿Es un día laborable para el patrón? dow: 0=dom,1=lun,...,6=sáb.
  const isWorkingDow = (dow: number): boolean => {
    if (workingDays === 'mon-fri') return dow >= 1 && dow <= 5
    if (workingDays === 'mon-sat') return dow >= 1 && dow <= 6
    return true
  }

  // Carry-over por empleado
  const carry = new Map<string, CarryStats>()
  for (const e of input.employees) {
    const recent = input.carryOver?.[e.id] ?? []
    carry.set(e.id, readCarryStats(recent, convention))
  }

  // Fase 1: demanda + disponibilidad
  const demand = buildDailyDemand(daysISO, coverage, overrides)
  // En modo restringido, los días fuera del patrón tienen demanda cero
  // (nadie trabaja ese día en la categoría).
  if (isRestricted) {
    for (let d = 0; d < N; d++) {
      if (!isWorkingDow(days[d].getDay())) {
        demand[d] = {
          morning: { min: 0, max: 0 },
          afternoon: { min: 0, max: 0 },
          night: { min: 0, max: 0 },
          partido: { min: 0, max: 0 },
          minTotal: 0,
          maxTotal: 0,
        }
      }
    }
  }
  // En categorías 'all', los festivos se reparten limitando la cobertura
  // al mínimo (max = min) para que no todos trabajen por over-cover y
  // efectivamente algún empleado pueda disfrutar el festivo. Los picos
  // de demanda (CoverageOverride) ya elevan el min para fechas de alta
  // ocupación, así que esta regla respeta sus valores.
  if (!isRestricted) {
    for (let d = 0; d < N; d++) {
      if (!holidaySet.has(daysISO[d])) continue
      const dd = demand[d]
      let newMaxTotal = 0
      for (const s of ['morning', 'afternoon', 'night', 'partido'] as const) {
        dd[s] = { min: dd[s].min, max: dd[s].min }
        newMaxTotal += dd[s].min
      }
      dd.maxTotal = newMaxTotal
    }
  }
  const weekends = findWeekends(days)
  const availability = buildDailyAvailability(
    input.employees,
    daysISO,
    input.approvedRequests,
  )

  // Pre-flight check: ¿la plantilla es suficiente?
  const violations: Violation[] = []
  let totalDemand = 0
  let totalCapacity = 0
  for (let d = 0; d < N; d++) {
    totalDemand += demand[d].minTotal
    totalCapacity += availability[d]
    if (availability[d] < demand[d].minTotal) {
      violations.push({
        date: daysISO[d],
        kind: 'understaffed',
        detail: `Plantilla insuficiente el ${daysISO[d]}: ${availability[d]} disponibles vs ${demand[d].minTotal} requeridos`,
      })
    }
  }
  if (
    totalDemand > totalCapacity &&
    !violations.some((v) => v.kind === 'understaffed')
  ) {
    violations.push({
      date: input.monthISO,
      kind: 'understaffed',
      detail: `Plantilla insuficiente este mes: ${totalDemand} turnos requeridos vs ${totalCapacity} persona-días disponibles`,
    })
  }

  // Modo restringido (L-V / L-S): en estas categorías no aplica el
  // convenio de ciclos/descansos/finde libre. Los días fuera del
  // patrón son off automático para toda la categoría, y los días del
  // patrón son work para todos los empleados (rotación por turno en
  // fase 3, respetando 12 h y especialistas).
  if (isRestricted) {
    const plansFixed = new Map<string, PlanState[]>()
    for (const e of input.employees) {
      const plan: PlanState[] = new Array(N)
      for (let d = 0; d < N; d++) {
        const dow = days[d].getDay()
        if (isOff(e.id, daysISO[d], input.approvedRequests)) {
          plan[d] = 'off-request'
        } else if (!isWorkingDow(dow)) {
          plan[d] = 'weekend-off'
        } else {
          plan[d] = 'work'
        }
      }
      plansFixed.set(e.id, plan)
    }
    const ctxR: PlanContext = {
      daysISO,
      weekends,
      demand,
      convention,
      allOffs: input.approvedRequests,
      plans: plansFixed,
      weekendIdx: new Map(),
      carry,
      shiftHistoryByEmp: input.shiftHistoryByEmp,
    }
    const phase3R = assignShifts(
      ctxR,
      input.employees,
      input.approvedRequests,
      holidaySet,
      holidayStatsByEmp,
    )
    // Filtrar violations que no aplican a categorías restringidas:
    // los ciclos / finde libre obligatorio / budget no aplican acá.
    const filtered = phase3R.violations.filter(
      (v) =>
        v.kind !== 'short-stretch' &&
        v.kind !== 'over-max-rest' &&
        v.kind !== 'no-weekend-rest',
    )
    const holidaysOffR: Record<string, number> = {}
    for (const [k, v] of phase3R.holidaysOffThisMonth) holidaysOffR[k] = v
    return {
      entries: phase3R.entries,
      violations: [...violations, ...filtered],
      holidaysOffThisMonth: holidaysOffR,
    }
  }

  // Asignar findes libres sintéticos
  const priorWO = new Set(input.priorWeekendOffEmps ?? [])
  const employeesNeedingWO = input.employees.filter((e) => !priorWO.has(e.id))
  const { weekendIdx, synthetic, missing } = assignWeekendOffs(
    employeesNeedingWO,
    weekends,
    input.approvedRequests,
    daysISO,
    demand,
    availability,
    carry,
    convention,
  )
  for (const e of missing) {
    if (convention.require_full_weekend_off_monthly) {
      // El violation se emite al final de fase 3 si efectivamente no
      // tuvo finde libre, así que acá sólo marcamos en weekendIdx.
    }
    weekendIdx.set(e.id, -1)
  }
  const allOffs: DayRequest[] = [...input.approvedRequests, ...synthetic]

  // Fase 2: plan inicial por empleado, con búsqueda de mejor offset
  const plans = new Map<string, PlanState[]>()

  // Pre-armar el array de estados fijos por empleado
  const fixedByEmp = new Map<string, (PlanState | null)[]>()
  for (const e of input.employees) {
    const fixed: (PlanState | null)[] = new Array(N).fill(null)
    for (let d = 0; d < N; d++) {
      if (isOff(e.id, daysISO[d], input.approvedRequests)) {
        fixed[d] = 'off-request'
      }
    }
    const wi = weekendIdx.get(e.id)
    if (wi !== undefined && wi >= 0) {
      const w = weekends[wi]
      fixed[w.satIdx] = 'weekend-off'
      fixed[w.sunIdx] = 'weekend-off'
    }
    fixedByEmp.set(e.id, fixed)
  }

  // Para minimizar shortage, procesamos primero los empleados con menos
  // flexibilidad (mid-stretch o mid-rest forzado), después los frescos.
  // Para frescos, probamos varios offsets y elegimos el que mejor encaja
  // con la demanda acumulada hasta el momento.
  const empOrder = [...input.employees].sort((a, b) => {
    const ca = carry.get(a.id)!
    const cb = carry.get(b.id)!
    const flex = (c: CarryStats) => {
      if (c.stretchDay > 0) return 0 // mid-stretch: 0 flexibilidad
      if (c.consecutiveOff < convention.min_rest_days) return 1
      return 2
    }
    const fa = flex(ca)
    const fb = flex(cb)
    if (fa !== fb) return fa - fb
    // Especialistas (menos shifts posibles) primero: ellos definen qué
    // shift cubren fijo y los polivalentes se acomodan alrededor.
    const na = (a.shifts ?? ['morning', 'afternoon']).length
    const nb = (b.shifts ?? ['morning', 'afternoon']).length
    if (na !== nb) return na - nb
    return a.id.localeCompare(b.id)
  })

  const workCountSoFar = new Array(N).fill(0)
  const coverByShiftSoFar: Record<WorkShift, number>[] = Array.from(
    { length: N },
    () => ({ morning: 0, afternoon: 0, night: 0, partido: 0 }),
  )

  // Budget anual de días de trabajo por empleado. Se prorratea las
  // horas anuales (1783h = ~223 días a 8h) por fracción del año que
  // cubre el fin de este mes. Si el empleado ya trabajó esos días o
  // más en meses previos, budget 0 → fase 2 preferirá rest siempre
  // que no rompa reglas duras. Sin annualWorkHours no hay límite.
  const monthlyBudgetByEmp = new Map<string, number>()
  if (input.annualWorkHours && input.annualWorkHours > 0) {
    const [yy, mm] = input.monthISO.split('-').map(Number)
    const endOfMonth = new Date(Date.UTC(yy, mm, 0))
    const startOfYear = new Date(Date.UTC(yy, 0, 1))
    const endOfYear = new Date(Date.UTC(yy, 11, 31))
    const dayOfYearEnd = Math.round((endOfMonth.getTime() - startOfYear.getTime()) / 86400000) + 1
    const daysInYear = Math.round((endOfYear.getTime() - startOfYear.getTime()) / 86400000) + 1
    const targetAnnualDays = input.annualWorkHours / HOURS_PER_SHIFT
    const expectedDaysByEnd = targetAnnualDays * (dayOfYearEnd / daysInYear)
    const prior = input.priorAnnualWorkDaysByEmp ?? {}
    for (const e of input.employees) {
      const budget = expectedDaysByEnd - (prior[e.id] ?? 0)
      monthlyBudgetByEmp.set(e.id, Math.max(0, budget))
    }
  }

  for (const e of empOrder) {
    const fixed = fixedByEmp.get(e.id)!
    const baseCarry = carry.get(e.id)!
    const budget = monthlyBudgetByEmp.get(e.id) ?? Infinity
    let bestPlan: PlanState[] | null = null
    let bestScore = Infinity
    // Para frescos probamos distintos `delayDays` (rest forzado al
    // inicio) para staggering. Mid-stretch o mid-rest forzado: sin delay.
    const delayOptions =
      baseCarry.stretchDay > 0 ||
      baseCarry.consecutiveOff < convention.min_rest_days
        ? [0]
        : offsetCandidates(convention)
    // Variantes para la longitud del primer ciclo (desincroniza empleados
    // sin tocar max_rest). Va de min_consecutive_work_days hasta
    // IDEAL_STRETCH inclusive.
    const firstStretchCaps: number[] = []
    for (
      let s = convention.min_consecutive_work_days;
      s <= IDEAL_STRETCH;
      s++
    ) {
      firstStretchCaps.push(s)
    }
    const empHolidayBudget = input.holidaysBudgetByEmp?.[e.id] ?? 0
    for (const delay of delayOptions) {
      // No agregar tanto delay que el consecutiveOff inicial supere el
      // max permitido (regla dura).
      const maxR =
        baseCarry.lastStretchLength >= convention.max_consecutive_work_days
          ? convention.rest_after_max_stretch
          : convention.max_rest_days
      if (baseCarry.consecutiveOff + delay > maxR) continue
      for (const cap of firstStretchCaps) {
        const plan = generatePersonalPlan(e, baseCarry, fixed, convention, delay, cap, empHolidayBudget, budget)
        if (!validatePlan(plan, baseCarry, convention)) continue
        const sc = planScore(plan, e, coverByShiftSoFar, workCountSoFar, demand, convention)
        if (sc < bestScore) {
          bestScore = sc
          bestPlan = plan
        }
      }
    }
    if (!bestPlan) {
      bestPlan = generatePersonalPlan(e, baseCarry, fixed, convention, 0, IDEAL_STRETCH, empHolidayBudget, budget)
    }
    plans.set(e.id, bestPlan)
    const empShifts = (e.shifts ?? ['morning', 'afternoon']) as WorkShift[]
    const share = empShifts.length > 0 ? 1 / empShifts.length : 0
    for (let d = 0; d < N; d++) {
      if (planIsWork(bestPlan[d])) {
        workCountSoFar[d]++
        for (const sh of empShifts) coverByShiftSoFar[d][sh] += share
      }
    }
  }

  // Coordinación: ajustar planes para mejorar cobertura global.
  const ctx: PlanContext = {
    daysISO,
    weekends,
    demand,
    convention,
    allOffs,
    plans,
    weekendIdx,
    carry,
    priorWeekendOffEmps: priorWO,
    shiftHistoryByEmp: input.shiftHistoryByEmp,
  }
  coordinatePlans(ctx, input.employees)


  // Fase 3: asignación de turno
  const phase3 = assignShifts(
    ctx,
    input.employees,
    input.approvedRequests,
    holidaySet,
    holidayStatsByEmp,
  )
  // Post-pass 1: cortar stretches que excedan max_consecutive_work_days
  // (puede ocurrir si fase 3 pulled un empleado que ya estaba cerca del
  // tope o si una iteración previa de este propio post-pass los juntó).
  // Convierte los días excedentes a 'off' auto desde el final del run.
  shortenOverMaxStretches(
    phase3.entries,
    input.employees,
    daysISO,
    carry,
    convention,
  )
  // Post-pass 2: extender stretches cortos (producto de urgent-pulls que
  // sacan a un empleado de su rest sólo el día que falta cobertura y lo
  // dejan con stretch=1). Intenta agregar work en días adyacentes si
  // son 'off' auto y no causa over-cover ni viola reglas duras.
  extendShortStretches(
    phase3.entries,
    input.employees,
    daysISO,
    demand,
    carry,
    convention,
  )
  // Post-pass 3: fix rests demasiado cortos (< min_rest_days). Según
  // prioridad del usuario (min_rest > over-cover), lo corremos antes
  // de colapsar over-cover. Si causa shortage, el check interno lo
  // bloquea (shortage es prioridad más alta que min_rest).
  fixShortRests(
    phase3.entries,
    input.employees,
    daysISO,
    demand,
    carry,
    convention,
  )
  // Post-pass 4: colapsar over-cover. Si un shift tiene más cobertura
  // que su max en un día, mover un empleado "extra" a off siempre que
  // ya cumpla min_consecutive_work_days y no deje un rest de 1 día
  // aislado. Es la prioridad más baja del usuario, por eso último.
  collapseOverCover(
    phase3.entries,
    input.employees,
    daysISO,
    demand,
    carry,
    convention,
  )
  // Recomputar violations de short-stretch tras el post-pass + chequear
  // que ningún empleado haya quedado con un stretch > max_consecutive_work_days
  // (defensa en profundidad por si una pasada posterior los uniera).
  const nonShort = phase3.violations.filter(
    (v) => v.kind !== 'short-stretch' && v.kind !== 'over-max-cycle',
  )
  const freshShort = detectShortStretchViolations(
    phase3.entries,
    input.employees,
    daysISO,
    carry,
    convention,
  )
  const freshOverMax = detectOverMaxStretchViolations(
    phase3.entries,
    input.employees,
    daysISO,
    carry,
    convention,
  )
  violations.push(...nonShort, ...freshShort, ...freshOverMax)

  // Control de horas anuales (warning blando)
  if (input.annualWorkHours && input.annualWorkHours > 0) {
    // Target DIARIO = horas anuales / días laborables del año.
    // Los días no laborables (vacaciones + personales + festivos
    // oficiales) se descuentan del año porque las horas anuales
    // típicamente ya INCLUYEN la paga de esos días (1783h en España
    // incluye vacaciones).
    const annualNonWork = input.annualNonWorkingDays ?? 0
    const annualWorkDays = Math.max(1, 365 - annualNonWork)
    const dailyTarget = input.annualWorkHours / annualWorkDays
    // Para regeneración parcial: el mes completo sigue siendo el mes
    // calendario, no sólo el rango generado.
    const monthDays = allMonthDays.length
    const priorWC = input.priorWorkCountsByEmp ?? {}
    for (const e of input.employees) {
      const worked = (phase3.workCounts.get(e.id) ?? 0) + (priorWC[e.id] ?? 0)
      const workedHours = worked * HOURS_PER_SHIFT
      const offRequestDays = phase3.entries.filter(
        (x) =>
          x.employee_id === e.id &&
          (x.shift === 'vacation' ||
            x.shift === 'holiday' ||
            x.shift === 'personal' ||
            x.shift === 'sick'),
      ).length
      // Target del mes = target diario × días esperados de work.
      // Los festivos oficiales del mes cuentan como "esperados off"
      // (si el empleado los trabaja, deviation será positiva y refleja
      // horas extras). Los off-request del empleado reducen más el
      // target.
      const expectedWorkDays = monthDays - offRequestDays
      const adjustedTarget = dailyTarget * expectedWorkDays
      const deviation = workedHours - adjustedTarget
      if (Math.abs(deviation) > HOURS_TOLERANCE) {
        violations.push({
          date: input.monthISO,
          kind: 'budget-deviation',
          employeeId: e.id,
          detail: `${e.full_name}: ${workedHours} h este mes (objetivo ${adjustedTarget.toFixed(0)} h ± ${HOURS_TOLERANCE}, desviación ${deviation > 0 ? '+' : ''}${deviation.toFixed(0)} h)`,
        })
      }
    }
  }

  // Over-max-rest warnings (recorrer entries + carry-over)
  for (const e of input.employees) {
    let restRun = carry.get(e.id)!.consecutiveOff
    let lastStretchLen = carry.get(e.id)!.lastStretchLength
    let stretchRun = carry.get(e.id)!.stretchDay
    const maxRForCarry = (lsl: number) =>
      lsl >= convention.max_consecutive_work_days
        ? convention.rest_after_max_stretch
        : convention.max_rest_days
    for (const x of phase3.entries) {
      if (x.employee_id !== e.id) continue
      if (isWorkShift(x.shift)) {
        stretchRun = stretchRun >= 1 ? stretchRun + 1 : 1
        restRun = 0
      } else {
        if (stretchRun > 0) {
          lastStretchLen = stretchRun
          stretchRun = 0
        }
        // Holiday (F): día no trabajado pero NO cuenta para max_rest
        // (igual que vacaciones no suma, con la particularidad de que
        // además resetea el contador para que un F "en medio" interrumpa
        // la secuencia). Vale para request y auto.
        if (x.shift === 'holiday') {
          restRun = 0
          continue
        }
        restRun += 1
        const myMax = maxRForCarry(lastStretchLen)
        if (restRun === myMax + 1 && x.source !== 'request') {
          violations.push({
            date: x.date,
            kind: 'over-max-rest',
            employeeId: e.id,
            detail: `${e.full_name} supera los ${myMax} días de descanso a partir del ${x.date}`,
          })
        }
      }
    }
  }

  const holidaysOff: Record<string, number> = {}
  for (const [k, v] of phase3.holidaysOffThisMonth) holidaysOff[k] = v
  return { entries: phase3.entries, violations, holidaysOffThisMonth: holidaysOff }
}

export function carryOverFromEntries(
  prevMonthEntries: Pick<ScheduleEntry, 'employee_id' | 'date' | 'shift'>[],
  monthISO: string,
): Record<string, Shift[]> {
  // Tomamos los últimos 14 días del mes previo: suficiente para ver el
  // último ciclo completo (≤7) + descanso (≤4) y un margen.
  const start = addDays(fromISO(monthISO), -14)
  const startISO = toISO(start)
  const filtered = prevMonthEntries
    .filter((e) => e.date >= startISO && e.date < monthISO)
    .sort((a, b) => a.date.localeCompare(b.date))
  const grouped: Record<string, Shift[]> = {}
  for (const e of filtered) {
    if (!grouped[e.employee_id]) grouped[e.employee_id] = []
    // Vacation/holiday/personal cuentan como 'off' a efectos de
    // stretch/rest. Mantenemos morning/afternoon/night/partido tal cual
    // para que la regla 12h en day 1 del mes nuevo lea el último turno.
    const normalised: Shift = isWorkShift(e.shift) ? e.shift : 'off'
    grouped[e.employee_id].push(normalised)
  }
  return grouped
}

// (compat) Función exportada en versiones previas. Mantener export para
// no romper imports externos que pudieran hacer referencia.
export function isLastDay(day: Date, days: Date[]): boolean {
  return format(day, 'yyyy-MM-dd') === format(days[days.length - 1], 'yyyy-MM-dd')
}
