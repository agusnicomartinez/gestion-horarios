import { useEffect, useMemo, useState } from 'react'
import { db } from '../../lib/db'
import type {
  Category,
  DayRequest,
  Department,
  Employee,
  GlobalSettings,
  RequestType,
} from '../../types/database'
import { eachDayInMonth, fromISO, toISO } from '../../lib/dates'
import { addDays, format } from 'date-fns'

interface ModalState {
  employeeId: string
  start: string
  end: string
  type: RequestType
  existingId?: string
}

function typeShort(t: RequestType): string {
  switch (t) {
    case 'vacation': return 'V'
    case 'personal': return 'P'
    case 'holiday': return 'F'
    case 'sick': return 'B'
  }
}

type ViewMode = 'single' | 'all'

/** Selector value format: 'dept:<id>' for whole department, 'cat:<id>' for one category. */
type ScopeValue = string

export default function Calendar() {
  const [allEmployees, setAllEmployees] = useState<Employee[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [scope, setScope] = useState<ScopeValue>('')
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [view, setView] = useState<ViewMode>('single')
  const [year, setYear] = useState(new Date().getFullYear())
  const [requests, setRequests] = useState<DayRequest[]>([])
  const [settings, setSettings] = useState<GlobalSettings | null>(null)
  const [modal, setModal] = useState<ModalState | null>(null)
  const [busy, setBusy] = useState(false)

  async function reload() {
    const emps = (await db.employees.list()).filter((e) => e.active)
    setAllEmployees(emps)
    const ds = await db.departments.list()
    const cs = await db.categories.list()
    setDepartments(ds)
    setCategories(cs)
    if (!scope && ds.length > 0) setScope(`dept:${ds[0].id}`)
    setRequests(await db.dayRequests.list())
    setSettings(await db.settings.get())
  }

  const employees = useMemo(() => {
    if (!scope) return [] as Employee[]
    const [kind, id] = scope.split(':')
    if (kind === 'cat') {
      return allEmployees.filter((e) => e.category_id === id)
    }
    // dept: include all categories in that department
    const catIds = new Set(
      categories.filter((c) => c.department_id === id).map((c) => c.id),
    )
    return allEmployees.filter((e) => e.category_id && catIds.has(e.category_id))
  }, [allEmployees, categories, scope])

  // Reset employeeId when employees set changes (e.g., switched dept)
  useEffect(() => {
    if (employees.length === 0) {
      setEmployeeId(null)
      return
    }
    if (!employeeId || !employees.some((e) => e.id === employeeId)) {
      setEmployeeId(employees[0].id)
    }
  }, [employees])

  useEffect(() => {
    reload()
  }, [])

  const dayMap = useMemo(() => {
    const m = new Map<string, { reqId: string; type: RequestType; start: string; end: string }>()
    if (!employeeId) return m
    for (const r of requests) {
      if (r.employee_id !== employeeId) continue
      if (r.status !== 'approved') continue
      let cur = fromISO(r.start_date)
      const endDate = fromISO(r.end_date)
      while (cur <= endDate) {
        m.set(toISO(cur), {
          reqId: r.id,
          type: r.type,
          start: r.start_date,
          end: r.end_date,
        })
        cur = addDays(cur, 1)
      }
    }
    return m
  }, [requests, employeeId])

  function onCellClick(dateISO: string) {
    if (!employeeId) return
    onCellClickForEmployee(employeeId, dateISO)
  }

  function onCellClickForEmployee(empId: string, dateISO: string) {
    const req = requests.find(
      (r) =>
        r.employee_id === empId &&
        r.status === 'approved' &&
        dateISO >= r.start_date &&
        dateISO <= r.end_date,
    )
    if (req) {
      setModal({
        employeeId: empId,
        start: req.start_date,
        end: req.end_date,
        type: req.type,
        existingId: req.id,
      })
    } else {
      setModal({ employeeId: empId, start: dateISO, end: dateISO, type: 'vacation' })
    }
  }

  function annualLimitFor(type: RequestType): number | null {
    if (!settings) return null
    switch (type) {
      case 'vacation': return settings.vacation_days_per_year ?? null
      case 'personal': return settings.personal_days_per_year ?? null
      case 'holiday': return settings.holiday_days_per_year ?? null
      case 'sick': return null
    }
  }

  function countDaysInYear(startISO: string, endISO: string, year: number): number {
    const yearStart = `${year}-01-01`
    const yearEnd = `${year}-12-31`
    const s = startISO > yearStart ? startISO : yearStart
    const e = endISO < yearEnd ? endISO : yearEnd
    if (e < s) return 0
    return Math.round((fromISO(e).getTime() - fromISO(s).getTime()) / 86400000) + 1
  }

  /** Devuelve mensaje de error si la nueva solicitud excede el límite anual
   *  del convenio para alguno de los años que abarca; null si es válida. */
  function validateAnnualLimit(
    empId: string,
    type: RequestType,
    startISO: string,
    endISO: string,
    excludeReqId?: string,
  ): string | null {
    const limit = annualLimitFor(type)
    if (limit == null) return null
    const years = new Set<number>()
    for (let y = Number(startISO.slice(0, 4)); y <= Number(endISO.slice(0, 4)); y++) {
      years.add(y)
    }
    for (const y of years) {
      let used = 0
      for (const r of requests) {
        if (r.employee_id !== empId) continue
        if (r.status !== 'approved') continue
        if (r.type !== type) continue
        if (excludeReqId && r.id === excludeReqId) continue
        used += countDaysInYear(r.start_date, r.end_date, y)
      }
      const nuevos = countDaysInYear(startISO, endISO, y)
      const total = used + nuevos
      if (total > limit) {
        const label = type === 'vacation' ? 'vacaciones'
          : type === 'personal' ? 'días personales'
          : 'festivos'
        return `Excede el límite del convenio: ${total} ${label} en ${y} (máximo ${limit}). ` +
          `Ya hay ${used} aprobado(s), esta solicitud agrega ${nuevos}.`
      }
    }
    return null
  }

  async function onSave() {
    if (!modal) return
    if (modal.end < modal.start) {
      alert('La fecha "Hasta" debe ser igual o posterior a "Desde".')
      return
    }
    const err = validateAnnualLimit(
      modal.employeeId,
      modal.type,
      modal.start,
      modal.end,
      modal.existingId,
    )
    if (err) {
      alert(err)
      return
    }
    setBusy(true)
    try {
      if (modal.existingId) {
        await db.dayRequests.update(modal.existingId, {
          type: modal.type,
          start_date: modal.start,
          end_date: modal.end,
          target_month: modal.start.slice(0, 7) + '-01',
        })
      } else {
        const overlaps = requests.filter(
          (r) =>
            r.employee_id === modal.employeeId &&
            r.status === 'approved' &&
            r.start_date <= modal.end &&
            r.end_date >= modal.start,
        )
        if (overlaps.length > 0) {
          const ok = confirm(
            `Hay ${overlaps.length} solicitud(es) que se solapan con este rango. ¿Reemplazarlas?`,
          )
          if (!ok) {
            setBusy(false)
            return
          }
          for (const c of overlaps) await db.dayRequests.remove(c.id)
        }
        await db.dayRequests.insert({
          employee_id: modal.employeeId,
          type: modal.type,
          start_date: modal.start,
          end_date: modal.end,
          status: 'approved',
          target_month: modal.start.slice(0, 7) + '-01',
        })
      }
      setModal(null)
      await reload()
    } finally {
      setBusy(false)
    }
  }

  async function onDelete() {
    if (!modal?.existingId) return
    if (!confirm('Borrar esta solicitud?')) return
    setBusy(true)
    try {
      await db.dayRequests.remove(modal.existingId)
      setModal(null)
      await reload()
    } finally {
      setBusy(false)
    }
  }

  function onAddRange() {
    if (!employeeId) return
    const today = toISO(new Date(year, 0, 1))
    setModal({ employeeId, start: today, end: today, type: 'vacation' })
  }

  return (
    <section>
      <header className="section-head">
        <h1>Calendario anual</h1>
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
          <input
            type="number"
            min={2024}
            max={2030}
            value={year}
            onChange={(e) => setYear(+e.target.value)}
          />
          <div className="toggle">
            <button
              className={view === 'single' ? 'active' : ''}
              onClick={() => setView('single')}
            >
              Por empleado
            </button>
            <button
              className={view === 'all' ? 'active' : ''}
              onClick={() => setView('all')}
            >
              Ver todos
            </button>
          </div>
          {view === 'single' && employeeId && <button onClick={onAddRange}>+ Nueva solicitud</button>}
        </div>
      </header>

      {view === 'single' && (
        <div className="employee-picker">
          {employees.map((e) => (
            <button
              key={e.id}
              onClick={() => setEmployeeId(e.id)}
              className={`pick ${e.id === employeeId ? 'active' : ''}`}
            >
              {e.full_name}
            </button>
          ))}
        </div>
      )}

      <p className="muted small">
        {view === 'single'
          ? 'Tocá un día para abrir el editor (un rango de 1 día por defecto). Para cargar varios días seguidos, ajustá la fecha "Hasta" en el modal.'
          : 'Vista global de todos los empleados. Tocá una celda para editar la solicitud del empleado correspondiente.'}
      </p>

      <div className="legend">
        <span className="legend-chip cell-vacation">V</span> Vacaciones
        <span className="legend-chip cell-personal">P</span> Personal
        <span className="legend-chip cell-holiday">F</span> Festivo
        <span className="legend-chip cell-sick">B</span> Baja médica
      </div>

      {view === 'single' && employeeId && (
        <div className="year-grid">
          {Array.from({ length: 12 }, (_, m) => (
            <MiniCalendar
              key={m}
              year={year}
              month={m}
              dayMap={dayMap}
              onCellClick={onCellClick}
            />
          ))}
        </div>
      )}

      {view === 'all' && (
        <div className="global-year">
          {Array.from({ length: 12 }, (_, m) => (
            <GlobalMonth
              key={m}
              year={year}
              month={m}
              employees={employees}
              requests={requests}
              onCellClick={onCellClickForEmployee}
            />
          ))}
        </div>
      )}

      {modal && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>{modal.existingId ? 'Editar solicitud' : 'Nueva solicitud'}</h2>
            <label>
              Tipo
              <select
                value={modal.type}
                onChange={(e) => setModal({ ...modal, type: e.target.value as RequestType })}
              >
                <option value="vacation">Vacaciones</option>
                <option value="personal">Personal</option>
                <option value="holiday">Festivo</option>
                <option value="sick">Baja médica</option>
              </select>
            </label>
            <label>
              Desde
              <input
                type="date"
                value={modal.start}
                onChange={(e) => setModal({ ...modal, start: e.target.value })}
              />
            </label>
            <label>
              Hasta
              <input
                type="date"
                value={modal.end}
                onChange={(e) => setModal({ ...modal, end: e.target.value })}
              />
            </label>
            <div className="actions">
              {modal.existingId && (
                <button className="link danger" onClick={onDelete} disabled={busy}>
                  Borrar
                </button>
              )}
              <button className="link" onClick={() => setModal(null)} disabled={busy}>
                Cancelar
              </button>
              <button onClick={onSave} disabled={busy}>
                {busy ? 'Guardando...' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function GlobalMonth({
  year,
  month,
  employees,
  requests,
  onCellClick,
}: {
  year: number
  month: number
  employees: Employee[]
  requests: DayRequest[]
  onCellClick: (empId: string, dateISO: string) => void
}) {
  const days = eachDayInMonth(new Date(year, month, 1))
  const byEmpDay = useMemo(() => {
    const m = new Map<string, RequestType>()
    for (const r of requests) {
      if (r.status !== 'approved') continue
      let cur = fromISO(r.start_date)
      const end = fromISO(r.end_date)
      while (cur <= end) {
        m.set(`${r.employee_id}|${toISO(cur)}`, r.type)
        cur = addDays(cur, 1)
      }
    }
    return m
  }, [requests])

  return (
    <div className="global-month">
      <h3>{format(new Date(year, month, 1), 'MMMM yyyy')}</h3>
      <div className="global-table-wrap">
        <table className="global-table">
          <thead>
            <tr>
              <th className="sticky-col">Empleado</th>
              {days.map((d) => {
                const wk = d.getDay() === 0 || d.getDay() === 6
                return (
                  <th key={toISO(d)} className={wk ? 'weekend' : ''}>
                    <div>{d.getDate()}</div>
                    <div className="dow">{['D', 'L', 'M', 'X', 'J', 'V', 'S'][d.getDay()]}</div>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => (
              <tr key={e.id}>
                <td className="sticky-col">{e.full_name}</td>
                {days.map((d) => {
                  const dISO = toISO(d)
                  const t = byEmpDay.get(`${e.id}|${dISO}`)
                  const cls = t ? `cell cell-${t}` : 'cell'
                  const label = t ? typeShort(t) : ''
                  return (
                    <td key={dISO} className={cls} onClick={() => onCellClick(e.id, dISO)}>
                      {label}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function MiniCalendar({
  year,
  month,
  dayMap,
  onCellClick,
}: {
  year: number
  month: number
  dayMap: Map<string, { type: RequestType; start: string; end: string }>
  onCellClick: (dateISO: string) => void
}) {
  const days = eachDayInMonth(new Date(year, month, 1))
  const offset = (days[0].getDay() + 6) % 7
  const cells: (Date | null)[] = Array(offset).fill(null).concat(days)
  while (cells.length % 7 !== 0) cells.push(null)
  const weeks: (Date | null)[][] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))

  return (
    <div className="mini-cal">
      <h3>{format(new Date(year, month, 1), 'MMMM yyyy')}</h3>
      <table>
        <thead>
          <tr>
            {['L', 'M', 'X', 'J', 'V', 'S', 'D'].map((d) => (
              <th key={d}>{d}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week, i) => (
            <tr key={i}>
              {week.map((d, j) => {
                if (!d) return <td key={j}></td>
                const dISO = toISO(d)
                const cell = dayMap.get(dISO)
                const cls = cell ? `cell cell-${cell.type}` : 'cell'
                const label = cell ? typeShort(cell.type) : d.getDate()
                return (
                  <td key={j} className={cls} onClick={() => onCellClick(dISO)} title={dISO}>
                    {label}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
