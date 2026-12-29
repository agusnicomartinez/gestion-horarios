import { useEffect, useMemo, useRef, useState } from 'react'
import {
  RefreshCw,
  CheckCircle2,
  FileText,
  Share2,
  MoreHorizontal,
  Sparkles,
} from 'lucide-react'
import { db } from '../../lib/db'
import PeaksStrip from '../../components/PeaksStrip'
import {
  carryOverFromEntries,
  generateSchedule,
  type Violation,
} from '../../lib/schedule'
import { eachDayInMonth, fromISO, monthKey, nextMonth, toISO } from '../../lib/dates'
import type {
  Category,
  CoverageOverride,
  DayRequest,
  Department,
  Employee,
  PublicHoliday,
  Schedule,
  ScheduleEntry,
  Shift,
} from '../../types/database'
import { format } from 'date-fns'

function shiftTitle(s: Shift): string {
  switch (s) {
    case 'morning': return 'Mañana'
    case 'afternoon': return 'Tarde'
    case 'night': return 'Noche'
    case 'partido': return 'Partido'
    case 'vacation': return 'Vacaciones'
    case 'holiday': return 'Festivo'
    case 'personal': return 'Día personal'
    case 'sick': return 'Baja médica'
    default: return 'Libre'
  }
}

function shiftAllowedFor(
  emp: Employee,
  shift: 'morning' | 'afternoon' | 'night' | 'partido',
): boolean {
  return (emp.shifts ?? ['morning', 'afternoon']).includes(shift)
}

const SHIFT_LETTER: Record<Shift, string> = {
  off: 'L',
  morning: 'M',
  afternoon: 'T',
  night: 'N',
  partido: 'P',
  vacation: 'V',
  holiday: 'F',
  personal: 'DP',
  sick: 'B',
}

const CELL_OPTIONS: Shift[] = [
  'off',
  'morning',
  'afternoon',
  'night',
  'partido',
  'vacation',
  'holiday',
  'personal',
  'sick',
]

export default function SupervisorSchedule() {
  const [targetMonth, setTargetMonth] = useState<string>(monthKey(nextMonth(new Date())))
  const [departments, setDepartments] = useState<Department[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [scope, setScope] = useState<string>('')
  const [employees, setEmployees] = useState<Employee[]>([])
  const [schedule, setSchedule] = useState<Schedule | null>(null)
  const [entries, setEntries] = useState<ScheduleEntry[]>([])
  const [violations, setViolations] = useState<Violation[]>([])
  const [requests, setRequests] = useState<DayRequest[]>([])
  const [holidays, setHolidays] = useState<PublicHoliday[]>([])
  const [overrides, setOverrides] = useState<CoverageOverride[]>([])
  const [busy, setBusy] = useState(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [regenFromOpen, setRegenFromOpen] = useState(false)
  const [regenFromDate, setRegenFromDate] = useState<string>('')
  const [editingCell, setEditingCell] = useState<{
    employeeId: string
    date: string
    shift: Shift
  } | null>(null)
  const overflowRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!overflowOpen) return
    function onClick(e: MouseEvent) {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setOverflowOpen(false)
      }
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [overflowOpen])

  async function reload() {
    const [emps, schedulesAll, requestsAll, holidaysAll, deptsAll, catsAll, ovsAll] =
      await Promise.all([
        db.employees.list(),
        db.schedules.list(),
        db.dayRequests.list(),
        db.publicHolidays.list(),
        db.departments.list(),
        db.categories.list(),
        db.coverageOverrides.list(),
      ])
    setOverrides(ovsAll)
    setDepartments(deptsAll)
    setCategories(catsAll)
    let currentScope = scope
    if (!currentScope && deptsAll.length > 0) {
      currentScope = `dept:${deptsAll[0].id}`
      setScope(currentScope)
    }
    const [kind, id] = currentScope.split(':')
    let dept = ''
    let scopedCatIds: string[] = []
    if (kind === 'cat') {
      const cat = catsAll.find((c) => c.id === id)
      dept = cat?.department_id ?? ''
      scopedCatIds = cat ? [cat.id] : []
    } else if (kind === 'dept') {
      dept = id
      scopedCatIds = catsAll.filter((c) => c.department_id === id).map((c) => c.id)
    }
    const active = emps.filter((e) => e.active && e.category_id && scopedCatIds.includes(e.category_id))
    setEmployees(active)
    setRequests(requestsAll)
    setHolidays(holidaysAll)
    const sch =
      dept ? schedulesAll.find((s) => s.month === targetMonth && s.department_id === dept) ?? null : null
    setSchedule(sch)
    if (sch) {
      const allEntries = await db.scheduleEntries.list()
      // When scoped to a single category, only show entries of that category's employees.
      const empIds = new Set(active.map((e) => e.id))
      setEntries(allEntries.filter((e) => e.schedule_id === sch.id && empIds.has(e.employee_id)))
    } else {
      setEntries([])
    }
  }

  useEffect(() => {
    reload()
  }, [targetMonth, scope])

  // Derived values used across handlers and rendering.
  const scopeKind = scope.split(':')[0] as '' | 'dept' | 'cat'
  const scopeIdValue = scope.split(':')[1] ?? ''
  const departmentId = useMemo(() => {
    if (scopeKind === 'cat') {
      return categories.find((c) => c.id === scopeIdValue)?.department_id ?? ''
    }
    if (scopeKind === 'dept') return scopeIdValue
    return ''
  }, [scopeKind, scopeIdValue, categories])
  const scopedCategoryIds = useMemo(() => {
    if (scopeKind === 'cat') return new Set<string>(scopeIdValue ? [scopeIdValue] : [])
    if (scopeKind === 'dept') {
      return new Set(
        categories.filter((c) => c.department_id === scopeIdValue).map((c) => c.id),
      )
    }
    return new Set<string>()
  }, [scopeKind, scopeIdValue, categories])
  // Categories the user can pick when creating a pico — always all in the
  // current department, even if scope is a single category.
  const peakFormCategories = useMemo(
    () => categories.filter((c) => c.department_id === departmentId),
    [categories, departmentId],
  )

  async function onGenerate(fromDate?: string) {
    setBusy(true)
    setViolations([])
    const partial = !!fromDate
    try {
      let sch = schedule
      let manualEntries: ScheduleEntry[] = []
      let preservedEntries: ScheduleEntry[] = []
      if (!sch) {
        sch = await db.schedules.insert({
          month: targetMonth,
          department_id: departmentId || null,
          status: 'draft',
          created_at: new Date().toISOString(),
        })
      } else {
        // Preserve cells the supervisor manually edited. Request-sourced
        // entries are regenerated from the current approval state so that
        // toggling a request to rejected (or approving a new one) is
        // reflected on the next regenerate. When scoped to a single
        // category, only the entries of that category's employees are
        // wiped — entries of other categories in the same department are
        // left untouched. Para regeneración parcial sólo se borran y
        // regeneran los días desde fromDate en adelante; se preserva el
        // estado publicado anterior a esa fecha.
        const scopedEmpIds = new Set(employees.map((e) => e.id))
        const existing = (await db.scheduleEntries.list()).filter(
          (e) => e.schedule_id === sch!.id && scopedEmpIds.has(e.employee_id),
        )
        if (partial) {
          preservedEntries = existing.filter((e) => e.date < fromDate!)
          manualEntries = existing.filter(
            (e) => e.source === 'manual' && e.date >= fromDate!,
          )
          await db.scheduleEntries.removeWhere(
            (e) =>
              e.schedule_id === sch!.id &&
              scopedEmpIds.has(e.employee_id) &&
              e.date >= fromDate!,
          )
          // En parcial no cambiamos el status — se mantiene publicado.
        } else {
          manualEntries = existing.filter((e) => e.source === 'manual')
          await db.scheduleEntries.removeWhere(
            (e) => e.schedule_id === sch!.id && scopedEmpIds.has(e.employee_id),
          )
          sch = await db.schedules.update(sch.id, { status: 'draft', published_at: null })
        }
      }

      const prevMonthDate = new Date(fromISO(targetMonth))
      prevMonthDate.setMonth(prevMonthDate.getMonth() - 1)
      const prevMonthISO = monthKey(prevMonthDate)
      const allEntries = await db.scheduleEntries.list()
      const prevSchedules = (await db.schedules.list()).filter((s) => s.month === prevMonthISO)
      const prevEntries = allEntries.filter((e) =>
        prevSchedules.some((s) => s.id === e.schedule_id),
      )

      const settings = await db.settings.get()
      // Match any approved request whose date range overlaps the schedule
      // month, restricted to the current department's employees.
      const monthStart = targetMonth
      const monthEnd = toISO(new Date(fromISO(targetMonth).getFullYear(), fromISO(targetMonth).getMonth() + 1, 0))
      const empIds = new Set(employees.map((e) => e.id))
      const allApproved = requests.filter(
        (r) =>
          empIds.has(r.employee_id) &&
          r.status === 'approved' &&
          r.start_date <= monthEnd &&
          r.end_date >= monthStart,
      )

      // Festivos ya disfrutados en el año en curso (hasta antes del
      // mes que se está generando) por empleado, sumando entries de
      // schedules publicados. Se usa para repartir equitativamente los
      // festivos trabajados entre meses.
      const year = fromISO(targetMonth).getFullYear()
      const yearStart = `${year}-01-01`
      const publishedScheduleIds = new Set(
        (await db.schedules.list())
          .filter((s) => s.status === 'published')
          .map((s) => s.id),
      )
      const holidayDatesThisYearBefore = new Set(
        holidays
          .filter((h) => h.date >= yearStart && h.date < targetMonth)
          .map((h) => h.date),
      )
      const holidayStatsByEmp: Record<string, number> = {}
      for (const emp of employees) holidayStatsByEmp[emp.id] = 0
      for (const en of allEntries) {
        if (!publishedScheduleIds.has(en.schedule_id)) continue
        if (!holidayDatesThisYearBefore.has(en.date)) continue
        if (holidayStatsByEmp[en.employee_id] === undefined) continue
        const worked = en.shift === 'morning' || en.shift === 'afternoon'
          || en.shift === 'night' || en.shift === 'partido'
        if (!worked) holidayStatsByEmp[en.employee_id] += 1
      }

      // Festivos anuales que a cada empleado todavía le quedan por tomar.
      // Base: settings.holiday_days_per_year. Descuentos: F ya asignados
      // en schedules publicados del año (excluyendo el mes a generar) +
      // F aprobados como request para cualquier fecha del año. El
      // algoritmo puede usar este colchón para evitar violar reglas
      // duras (max_rest / short-stretch).
      const yearEnd = `${year}-12-31`
      const holidaysUsedByEmp: Record<string, number> = {}
      for (const emp of employees) holidaysUsedByEmp[emp.id] = 0
      for (const en of allEntries) {
        if (!publishedScheduleIds.has(en.schedule_id)) continue
        if (en.date < yearStart || en.date > yearEnd) continue
        if (en.date >= monthStart && en.date <= monthEnd) continue
        if (holidaysUsedByEmp[en.employee_id] === undefined) continue
        if (en.shift === 'holiday') holidaysUsedByEmp[en.employee_id] += 1
      }
      for (const r of requests) {
        if (holidaysUsedByEmp[r.employee_id] === undefined) continue
        if (r.status !== 'approved' && r.status !== 'pending') continue
        if (r.type !== 'holiday') continue
        if (!r.start_date.startsWith(`${year}-`)) continue
        // Evitar doble contar el mes actual (ya está en allEntries si
        // hay un schedule publicado de este mes; si no, el request va
        // al algoritmo como off-request y no consume budget).
        if (r.start_date >= monthStart && r.end_date <= monthEnd) continue
        const days = (new Date(r.end_date).getTime() - new Date(r.start_date).getTime()) / 86400000 + 1
        holidaysUsedByEmp[r.employee_id] += Math.max(0, Math.floor(days))
      }
      const holidaysBudgetByEmp: Record<string, number> = {}
      for (const emp of employees) {
        holidaysBudgetByEmp[emp.id] = Math.max(
          0,
          settings.holiday_days_per_year - (holidaysUsedByEmp[emp.id] ?? 0),
        )
      }

      // Acumulado anual por turno para el balance con gatillo: cuenta
      // morning/afternoon/night/partido ya asignados en lo que va del año,
      // excluyendo el mes que vamos a generar. Incluye drafts porque son
      // lo que el usuario ve en pantalla; si no, el balance se re-arranca
      // de cero cada regeneración y un polivalente puede acumular todas
      // las tardes al cierre del año.
      const shiftHistoryByEmp: Record<string, Partial<Record<'morning'|'afternoon'|'night'|'partido', number>>> = {}
      const priorAnnualWorkDaysByEmp: Record<string, number> = {}
      for (const emp of employees) {
        shiftHistoryByEmp[emp.id] = {}
        priorAnnualWorkDaysByEmp[emp.id] = 0
      }
      for (const en of allEntries) {
        if (en.date < yearStart || en.date > yearEnd) continue
        if (en.date >= monthStart && en.date <= monthEnd) continue
        if (shiftHistoryByEmp[en.employee_id] === undefined) continue
        if (en.shift === 'morning' || en.shift === 'afternoon' ||
            en.shift === 'night' || en.shift === 'partido') {
          const h = shiftHistoryByEmp[en.employee_id]
          h[en.shift] = (h[en.shift] ?? 0) + 1
          priorAnnualWorkDaysByEmp[en.employee_id] += 1
        }
      }

      // Run the generator once per category so each one uses its own
      // coverage config (M/T/N/P). Merge the resulting entries. When
      // the user scoped the view to a single category, only that one
      // gets regenerated.
      const catsInDept = categories.filter(
        (c) => c.department_id === departmentId && scopedCategoryIds.has(c.id),
      )
      const generatedEntries: Omit<ScheduleEntry, 'id' | 'schedule_id'>[] = []
      const allViolations: Violation[] = []
      for (const cat of catsInDept) {
        const catEmployees = employees.filter((e) => e.category_id === cat.id)
        if (catEmployees.length === 0) continue
        const catEmpIds = new Set(catEmployees.map((e) => e.id))
        const catApproved = allApproved.filter((r) => catEmpIds.has(r.employee_id))
        const catOverrides = overrides.filter((o) => o.category_id === cat.id)
        // Para regen parcial: carry viene de las entries preservadas de
        // este mes (hasta fromDate-1); también contamos días trabajados
        // y WO ya cumplidos para los empleados de esta categoría.
        let carryOver: ReturnType<typeof carryOverFromEntries>
        let priorWorkCountsByEmp: Record<string, number> | undefined
        let priorWeekendOffEmps: string[] | undefined
        if (partial) {
          const catPreserved = preservedEntries.filter((e) =>
            catEmpIds.has(e.employee_id),
          )
          carryOver = carryOverFromEntries(catPreserved, fromDate!)
          // Contar días trabajados previos (para budget deviation).
          priorWorkCountsByEmp = {}
          for (const emp of catEmployees) priorWorkCountsByEmp[emp.id] = 0
          for (const en of catPreserved) {
            if (en.shift === 'morning' || en.shift === 'afternoon' ||
                en.shift === 'night' || en.shift === 'partido') {
              priorWorkCountsByEmp[en.employee_id] =
                (priorWorkCountsByEmp[en.employee_id] ?? 0) + 1
            }
          }
          // Detectar empleados con WO completo (sat+sun L) en días previos.
          const offSet = new Set<string>()
          for (const en of catPreserved) {
            const isOff = en.shift === 'off' || en.shift === 'vacation' ||
                          en.shift === 'personal' || en.shift === 'holiday' ||
                          en.shift === 'sick'
            if (isOff) offSet.add(`${en.employee_id}|${en.date}`)
          }
          priorWeekendOffEmps = []
          for (const emp of catEmployees) {
            // Recorrer días preservados buscando sat+sun off consecutivos.
            const dates = catPreserved
              .filter((e) => e.employee_id === emp.id)
              .map((e) => e.date)
              .sort()
            for (const d of dates) {
              const date = new Date(d)
              if (date.getDay() !== 6) continue // sábado
              const next = new Date(date)
              next.setDate(next.getDate() + 1)
              const nextIso = toISO(next)
              if (offSet.has(`${emp.id}|${d}`) && offSet.has(`${emp.id}|${nextIso}`)) {
                priorWeekendOffEmps.push(emp.id)
                break
              }
            }
          }
        } else {
          carryOver = carryOverFromEntries(prevEntries, targetMonth)
        }
        const result = generateSchedule({
          monthISO: targetMonth,
          employees: catEmployees,
          approvedRequests: catApproved,
          holidays,
          carryOver,
          annualWorkHours: settings.annual_work_hours,
          annualNonWorkingDays:
            (settings.vacation_days_per_year ?? 0) +
            (settings.personal_days_per_year ?? 0) +
            (settings.holiday_days_per_year ?? 0),
          coverage: cat.coverage,
          coverageOverrides: catOverrides,
          convention: settings.convention,
          workingDays: cat.working_days ?? 'all',
          holidayStatsByEmp,
          holidaysBudgetByEmp,
          shiftHistoryByEmp,
          priorAnnualWorkDaysByEmp,
          partialFromDate: partial ? fromDate : undefined,
          priorWorkCountsByEmp,
          priorWeekendOffEmps,
        })
        generatedEntries.push(...result.entries)
        allViolations.push(...result.violations)
      }

      // Overwrite auto picks with the preserved manual cells (if any).
      const manualMap = new Map<string, ScheduleEntry>()
      for (const m of manualEntries) {
        manualMap.set(`${m.employee_id}|${m.date}`, m)
      }
      const finalEntries = generatedEntries.map((e) => {
        const m = manualMap.get(`${e.employee_id}|${e.date}`)
        if (m) return { ...e, shift: m.shift, source: m.source }
        return e
      })

      await db.scheduleEntries.insertMany(
        finalEntries.map((e) => ({ ...e, schedule_id: sch!.id })),
      )
      setViolations(allViolations)
      await reload()
    } catch (err) {
      console.error('Generate failed:', err)
      alert(`Error al generar el cronograma: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  async function onPublish() {
    if (!schedule) return
    if (!confirm('Publicar este cronograma?')) return
    await db.schedules.update(schedule.id, {
      status: 'published',
      published_at: new Date().toISOString(),
    })
    reload()
  }

  async function onUnpublish() {
    if (!schedule) return
    await db.schedules.update(schedule.id, { status: 'draft', published_at: null })
    reload()
  }

  async function buildPdf() {
    const dept = departments.find((d) => d.id === departmentId)
    const { buildSchedulePdf } = await import('../../lib/exportPdf')
    return buildSchedulePdf({
      monthISO: targetMonth,
      departmentName: dept?.name ?? 'Cronograma',
      employees,
      categories,
      entries,
    })
  }

  async function onDownloadPdf() {
    if (!schedule) return
    const { downloadPdf } = await import('../../lib/exportPdf')
    downloadPdf(await buildPdf())
  }

  async function onSharePdf() {
    if (!schedule) return
    const dept = departments.find((d) => d.id === departmentId)
    const monthLabel = targetMonth.slice(0, 7)
    const text = `Cronograma — ${dept?.name ?? ''} — ${monthLabel}`
    const { sharePdf } = await import('../../lib/exportPdf')
    const pdf = await buildPdf()
    const result = await sharePdf(pdf, text)
    if (result === 'downloaded') {
      const ok = confirm(
        'Tu navegador no permite compartir archivos directamente. El PDF se descargó.\n\n¿Querés abrir WhatsApp Web o tu cliente de mail con un mensaje sugerido? (después adjuntás el PDF a mano)',
      )
      if (ok) {
        const choice = prompt('Escribí "wa" para WhatsApp o "mail" para email', 'wa')
        if (choice === 'wa') {
          window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank')
        } else if (choice === 'mail') {
          window.open(`mailto:?subject=${encodeURIComponent(text)}&body=${encodeURIComponent(text + '\n\n(Adjuntá el PDF descargado)')}`, '_blank')
        }
      }
    }
  }

  async function onClear() {
    if (!schedule) return
    if (!confirm(`Borrar el cronograma de ${targetMonth.slice(0, 7)}? Esta acción no se puede deshacer.`)) return
    setBusy(true)
    try {
      await db.scheduleEntries.removeWhere((e) => e.schedule_id === schedule.id)
      await db.schedules.remove(schedule.id)
      setViolations([])
      await reload()
    } catch (err) {
      console.error('Clear failed:', err)
      alert(`Error al borrar: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  async function onCellChange(employeeId: string, date: string, shift: Shift) {
    if (!schedule) return
    const existing = entries.find((e) => e.employee_id === employeeId && e.date === date)
    const previousShift: Shift = existing?.shift ?? 'off'
    if (existing) {
      await db.scheduleEntries.update(existing.id, { shift, source: 'manual' })
    } else {
      await db.scheduleEntries.insert({
        schedule_id: schedule.id,
        employee_id: employeeId,
        date,
        shift,
        source: 'manual',
      })
    }

    // Auto-cover when marking sick on a previously-working cell that has
    // no other coverage that day for the same shift.
    if (
      shift === 'sick' &&
      (previousShift === 'morning' ||
        previousShift === 'afternoon' ||
        previousShift === 'night' ||
        previousShift === 'partido')
    ) {
      const sameShiftOthers = entries.filter(
        (e) => e.date === date && e.employee_id !== employeeId && e.shift === previousShift,
      )
      if (sameShiftOthers.length === 0) {
        const dayEntries = entries.filter((e) => e.date === date)
        const replacement = employees.find((emp) => {
          if (emp.id === employeeId) return false
          if (!shiftAllowedFor(emp, previousShift)) return false
          const myEntry = dayEntries.find((de) => de.employee_id === emp.id)
          if (!myEntry) return true
          // Only replace someone who was off — don't override another shift,
          // vacation, holiday, personal, or another sick.
          return myEntry.shift === 'off'
        })
        if (replacement) {
          const repEntry = entries.find(
            (e) => e.employee_id === replacement.id && e.date === date,
          )
          if (repEntry) {
            await db.scheduleEntries.update(repEntry.id, {
              shift: previousShift,
              source: 'manual',
            })
          } else {
            await db.scheduleEntries.insert({
              schedule_id: schedule.id,
              employee_id: replacement.id,
              date,
              shift: previousShift,
              source: 'manual',
            })
          }
          alert(
            `Turno de ${shiftTitle(previousShift).toLowerCase()} cubierto por ${replacement.full_name}`,
          )
        } else {
          alert(
            `Sin reemplazo disponible para el turno de ${shiftTitle(previousShift).toLowerCase()} del ${date} — asignalo a mano.`,
          )
        }
      }
    }
    reload()
  }

  const days = useMemo(() => eachDayInMonth(fromISO(targetMonth)), [targetMonth])
  const entryMap = useMemo(() => {
    const m = new Map<string, ScheduleEntry>()
    entries.forEach((e) => m.set(`${e.employee_id}|${e.date}`, e))
    return m
  }, [entries])
  const holidayDates = useMemo(() => new Set(holidays.map((h) => h.date)), [holidays])

  return (
    <section>
      <header className="section-head">
        <h1>Cronograma</h1>
        <div className="actions">
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            {departments.length === 0 && <option value="">— sin departamentos —</option>}
            {departments.map((d) => {
              const deptCats = categories.filter((c) => c.department_id === d.id)
              return (
                <optgroup key={d.id} label={d.name}>
                  <option value={`dept:${d.id}`}>{d.name} (todas)</option>
                  {deptCats.map((c) => (
                    <option key={c.id} value={`cat:${c.id}`}>
                      &nbsp;&nbsp;↳ {c.name}
                    </option>
                  ))}
                </optgroup>
              )
            })}
          </select>
          <select
            value={targetMonth.slice(5, 7)}
            onChange={(e) => {
              setTargetMonth(`${targetMonth.slice(0, 4)}-${e.target.value}-01`)
            }}
          >
            {[
              ['01', 'Enero'],
              ['02', 'Febrero'],
              ['03', 'Marzo'],
              ['04', 'Abril'],
              ['05', 'Mayo'],
              ['06', 'Junio'],
              ['07', 'Julio'],
              ['08', 'Agosto'],
              ['09', 'Septiembre'],
              ['10', 'Octubre'],
              ['11', 'Noviembre'],
              ['12', 'Diciembre'],
            ].map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
          <input
            type="number"
            min={2000}
            max={2100}
            step={1}
            value={targetMonth.slice(0, 4)}
            onChange={(e) => {
              const y = (e.target.value || '').padStart(4, '0')
              setTargetMonth(`${y}-${targetMonth.slice(5, 7)}-01`)
            }}
            style={{ width: 90 }}
          />
        </div>
      </header>

      {departmentId && (
        <PeaksStrip
          monthISO={targetMonth}
          formCategories={peakFormCategories}
          scopedCategoryIds={scopedCategoryIds}
          overrides={overrides}
          allCategories={categories}
          onChange={reload}
        />
      )}

      {regenFromOpen && schedule && (
        <div className="regen-from-panel">
          <div className="regen-from-row">
            <strong>Regenerar desde:</strong>
            <input
              type="date"
              value={regenFromDate}
              min={targetMonth}
              max={toISO(
                new Date(
                  fromISO(targetMonth).getFullYear(),
                  fromISO(targetMonth).getMonth() + 1,
                  0,
                ),
              )}
              onChange={(e) => setRegenFromDate(e.target.value)}
            />
            <button
              disabled={busy || !regenFromDate}
              onClick={async () => {
                setRegenFromOpen(false)
                await onGenerate(regenFromDate)
              }}
            >
              Confirmar
            </button>
            <button className="ghost" onClick={() => setRegenFromOpen(false)}>
              Cancelar
            </button>
          </div>
          <div className="regen-from-hint">
            Se mantendrán los días anteriores al corte y se generarán de nuevo los
            días desde esa fecha, tomando en cuenta las solicitudes aprobadas.
          </div>
        </div>
      )}

      <div className="action-bar">
        <div className="action-bar-left">
          <button onClick={() => onGenerate()} disabled={busy || employees.length === 0}>
            {schedule ? <RefreshCw size={16} /> : <Sparkles size={16} />}
            {busy ? 'Generando…' : schedule ? 'Regenerar' : 'Generar propuesta'}
          </button>
          {schedule && schedule.status === 'draft' && (
            <button className="secondary" onClick={onPublish}>
              <CheckCircle2 size={16} /> Publicar
            </button>
          )}
          {schedule && (
            <span className={`badge status-${schedule.status}`}>
              {schedule.status === 'published' ? 'Publicado' : 'Borrador'}
            </span>
          )}
        </div>
        {schedule && (
          <div className="action-bar-right">
            <button className="ghost" onClick={onDownloadPdf} title="Descargar PDF">
              <FileText size={16} /> <span className="action-label">PDF</span>
            </button>
            <button className="ghost" onClick={onSharePdf} title="Compartir">
              <Share2 size={16} /> <span className="action-label">Compartir</span>
            </button>
            <div className="overflow-wrap" ref={overflowRef}>
              <button
                className="ghost icon-only"
                onClick={() => setOverflowOpen((v) => !v)}
                aria-label="Más opciones"
              >
                <MoreHorizontal size={18} />
              </button>
              {overflowOpen && (
                <div className="overflow-menu" role="menu">
                  {schedule.status === 'published' && (
                    <>
                      <button
                        className="ghost"
                        onClick={() => {
                          setOverflowOpen(false)
                          // Default fecha = hoy si cae en el mes, sino primer día.
                          const today = toISO(new Date())
                          const monthStart = targetMonth
                          const monthEnd = toISO(
                            new Date(
                              fromISO(targetMonth).getFullYear(),
                              fromISO(targetMonth).getMonth() + 1,
                              0,
                            ),
                          )
                          const def =
                            today >= monthStart && today <= monthEnd ? today : monthStart
                          setRegenFromDate(def)
                          setRegenFromOpen(true)
                        }}
                        disabled={busy}
                      >
                        Regenerar desde fecha…
                      </button>
                      <button
                        className="ghost"
                        onClick={() => {
                          setOverflowOpen(false)
                          onUnpublish()
                        }}
                      >
                        Despublicar
                      </button>
                    </>
                  )}
                  <button
                    className="ghost danger"
                    onClick={() => {
                      setOverflowOpen(false)
                      onClear()
                    }}
                    disabled={busy}
                  >
                    Borrar cronograma
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {employees.length === 0 && (
        <p className="muted">Cargá empleados activos antes de generar el cronograma.</p>
      )}

      {schedule && (
        <>
          {violations.length > 0 && (
            <div className="card violations">
              <h3>Avisos ({violations.length})</h3>
              <ul>
                {violations.map((v, i) => (
                  <li key={i}>{v.detail}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="grid-scroll">
            <table className="grid">
              <thead>
                <tr>
                  <th className="sticky-col">Empleado</th>
                  {days.map((d) => {
                    const dISO = toISO(d)
                    const dayOverrides = overrides.filter(
                      (o) =>
                        dISO >= o.start_date &&
                        dISO <= o.end_date &&
                        scopedCategoryIds.has(o.category_id),
                    )
                    const tooltip = dayOverrides
                      .map((o) => {
                        const cat = categories.find((c) => c.id === o.category_id)?.name ?? ''
                        const sLabel = { morning: 'M', afternoon: 'T', night: 'N', partido: 'P' }[o.shift]
                        const range =
                          o.min !== null && o.max !== null
                            ? `${o.min}-${o.max}`
                            : o.min !== null
                              ? `mín ${o.min}`
                              : o.max !== null
                                ? `máx ${o.max}`
                                : ''
                        return `${cat} ${sLabel} ${range}${o.notes ? ` — ${o.notes}` : ''}`
                      })
                      .join('\n')
                    return (
                      <th
                        key={dISO}
                        className={[
                          holidayDates.has(dISO) ? 'holiday' : '',
                          d.getDay() === 0 || d.getDay() === 6 ? 'weekend' : '',
                          dayOverrides.length > 0 ? 'has-peak' : '',
                        ].join(' ')}
                        title={tooltip || undefined}
                      >
                        <div>{format(d, 'd')}</div>
                        <div className="dow">{['D','L','M','X','J','V','S'][d.getDay()]}</div>
                        {dayOverrides.length > 0 && <div className="peak-dot" aria-hidden>•</div>}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {[...employees].sort((a, b) => {
                  const ca = categories.find((c) => c.id === a.category_id)?.name ?? ''
                  const cb = categories.find((c) => c.id === b.category_id)?.name ?? ''
                  if (ca !== cb) return ca.localeCompare(cb)
                  return a.full_name.localeCompare(b.full_name)
                }).map((e) => (
                  <tr key={e.id}>
                    <td className="sticky-col">
                      <div>{e.full_name}</div>
                      <div className="muted small">
                        {categories.find((c) => c.id === e.category_id)?.name ?? '—'}
                      </div>
                    </td>
                    {days.map((d) => {
                      const dISO = toISO(d)
                      const entry = entryMap.get(`${e.id}|${dISO}`)
                      const shift: Shift = entry?.shift ?? 'off'
                      return (
                        <td key={dISO} className={`shift-cell shift-${shift}`}>
                          <button
                            className="cell-btn"
                            title={shiftTitle(shift)}
                            onClick={() =>
                              setEditingCell({ employeeId: e.id, date: dISO, shift })
                            }
                          >
                            {SHIFT_LETTER[shift]}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {editingCell && (() => {
        const emp = employees.find((x) => x.id === editingCell.employeeId)
        const dateLabel = format(fromISO(editingCell.date), 'EEEE d MMM')
        const close = () => setEditingCell(null)
        return (
          <div className="modal-backdrop" onClick={close}>
            <div className="modal cell-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="cell-sheet-head">
                <div>
                  <strong>{emp?.full_name ?? '—'}</strong>
                  <div className="muted small" style={{ textTransform: 'capitalize' }}>
                    {dateLabel}
                  </div>
                </div>
                <button className="ghost icon-only" onClick={close}>✕</button>
              </div>
              <div className="cell-grid">
                {CELL_OPTIONS.map((s) => (
                  <button
                    key={s}
                    className={`cell-chip shift-${s} ${s === editingCell.shift ? 'active' : ''}`}
                    onClick={async () => {
                      await onCellChange(editingCell.employeeId, editingCell.date, s)
                      close()
                    }}
                  >
                    <span className="cell-chip-letter">{SHIFT_LETTER[s]}</span>
                    <span className="cell-chip-label">{shiftTitle(s)}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )
      })()}
    </section>
  )
}
