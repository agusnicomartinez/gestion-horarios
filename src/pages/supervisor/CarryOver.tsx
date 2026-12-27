import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { db } from '../../lib/db'
import type {
  Employee,
  Schedule,
  ScheduleEntry,
  Shift,
} from '../../types/database'
import { addDays, fromISO, toISO } from '../../lib/dates'
import { format } from 'date-fns'
import { es } from 'date-fns/locale'

/** Últimos N días del mes previo que el algoritmo lee para calcular
 *  carry-over (max_consecutive_work_days + rest_after_max_stretch = 10
 *  cubre todos los patrones posibles). */
const DAYS_TO_LOAD = 10

const SHIFT_OPTIONS: { value: Shift; label: string }[] = [
  { value: 'off', label: 'L (libre)' },
  { value: 'morning', label: 'M (mañana)' },
  { value: 'afternoon', label: 'T (tarde)' },
  { value: 'night', label: 'N (noche)' },
  { value: 'partido', label: 'P (partido)' },
  { value: 'vacation', label: 'V (vacaciones)' },
  { value: 'holiday', label: 'F (festivo)' },
  { value: 'personal', label: 'DP (día personal)' },
  { value: 'sick', label: 'B (baja)' },
]

function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`
}

function defaultPrevMonth(): string {
  const now = new Date()
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  return monthKey(prev)
}

/** Devuelve los últimos DAYS_TO_LOAD días del mes (ISO). */
function lastDaysOfMonth(monthISO: string): string[] {
  const d = fromISO(monthISO)
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0)
  const out: string[] = []
  for (let i = DAYS_TO_LOAD - 1; i >= 0; i--) {
    out.push(toISO(addDays(lastDay, -i)))
  }
  return out
}

export default function CarryOver() {
  const navigate = useNavigate()
  const [monthISO, setMonthISO] = useState<string>(defaultPrevMonth())
  const [employees, setEmployees] = useState<Employee[]>([])
  const [grid, setGrid] = useState<Record<string, Record<string, Shift>>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const days = useMemo(() => lastDaysOfMonth(monthISO), [monthISO])

  async function reload() {
    setLoading(true)
    setMessage(null)
    const emps = await db.employees.list()
    emps.sort((a, b) => a.full_name.localeCompare(b.full_name))
    setEmployees(emps)

    // Pre-llenar con entries ya existentes del schedule de ese mes
    // (si el supervisor ya cargó antes).
    const existing = await db.schedules.list()
    const target = existing.find((s) => s.month === monthISO)
    const entries = target
      ? (await db.scheduleEntries.list()).filter((e) => e.schedule_id === target.id)
      : []
    const next: Record<string, Record<string, Shift>> = {}
    for (const emp of emps) {
      next[emp.id] = {}
      for (const d of days) {
        const en = entries.find((x) => x.employee_id === emp.id && x.date === d)
        next[emp.id][d] = (en?.shift as Shift) ?? 'off'
      }
    }
    setGrid(next)
    setLoading(false)
  }

  useEffect(() => {
    void reload()
    // reload cuando cambie el mes también
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthISO])

  function setCell(empId: string, date: string, shift: Shift) {
    setGrid((prev) => ({
      ...prev,
      [empId]: { ...prev[empId], [date]: shift },
    }))
  }

  async function onSave() {
    setSaving(true)
    setMessage(null)
    try {
      // 1. Localizar / crear el schedule del mes.
      let sch: Schedule | undefined = (await db.schedules.list()).find(
        (s) => s.month === monthISO,
      )
      if (!sch) {
        sch = await db.schedules.insert({
          month: monthISO,
          department_id: null,
          status: 'published',
          published_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        })
      } else {
        sch = await db.schedules.update(sch.id, {
          status: 'published',
          published_at: sch.published_at ?? new Date().toISOString(),
        })
      }
      // 2. Borrar los entries previos de los días cargados para los empleados
      // que SÍ aparecen en la grid (dejamos intactos los de otros días/emps).
      const empIds = new Set(employees.map((e) => e.id))
      const daySet = new Set(days)
      await db.scheduleEntries.removeWhere(
        (e) =>
          e.schedule_id === sch!.id &&
          empIds.has(e.employee_id) &&
          daySet.has(e.date),
      )
      // 3. Insertar los nuevos entries. Si el empleado tiene TODAS las celdas
      // en 'off' lo tratamos como "no participó" (no guardamos nada → el
      // algoritmo lo trata como carry fresh).
      const toInsert: Omit<ScheduleEntry, 'id'>[] = []
      for (const emp of employees) {
        const row = grid[emp.id] ?? {}
        const allOff = days.every((d) => (row[d] ?? 'off') === 'off')
        if (allOff) continue
        for (const d of days) {
          toInsert.push({
            schedule_id: sch!.id,
            employee_id: emp.id,
            date: d,
            shift: row[d] ?? 'off',
            source: 'manual',
          })
        }
      }
      if (toInsert.length > 0) {
        await db.scheduleEntries.insertMany(toInsert)
      }
      setMessage(`Carry-over guardado para ${format(fromISO(monthISO), 'MMMM yyyy', { locale: es })}.`)
    } catch (err) {
      console.error(err)
      setMessage(`Error: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section>
      <h1>Carga inicial / Carry-over</h1>
      <p className="muted">
        Cargá los últimos {DAYS_TO_LOAD} días del mes previo al primer mes que
        vayas a generar. El algoritmo los usa para continuar los ciclos y
        descansos de cada empleado. Si un empleado no trabajó ese mes (es nuevo
        o estuvo fuera), dejalo todo en "L": se guarda como sin historial.
      </p>

      <div className="card form" style={{ marginBottom: 16 }}>
        <label>
          Mes del que vas a cargar los últimos {DAYS_TO_LOAD} días
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              value={monthISO.slice(5, 7)}
              onChange={(e) => {
                setMonthISO(`${monthISO.slice(0, 4)}-${e.target.value}-01`)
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
              value={monthISO.slice(0, 4)}
              onChange={(e) => {
                const y = e.target.value.padStart(4, '0')
                setMonthISO(`${y}-${monthISO.slice(5, 7)}-01`)
              }}
              style={{ width: 90 }}
            />
          </div>
          <span className="muted small">
            Ejemplo: si vas a arrancar generando enero 2027, acá elegí
            diciembre 2026.
          </span>
        </label>
        <div className="actions">
          <button type="button" onClick={() => navigate('/supervisor/settings')}>
            Volver a Ajustes
          </button>
          <button type="button" onClick={onSave} disabled={saving || loading}>
            {saving ? 'Guardando…' : 'Guardar carry-over'}
          </button>
        </div>
      </div>

      {message && <div className="card">{message}</div>}

      {loading ? (
        <p>Cargando empleados…</p>
      ) : employees.length === 0 ? (
        <p className="muted">No hay empleados cargados aún. Agregalos primero en Empleados.</p>
      ) : (
        <div className="card" style={{ overflowX: 'auto' }}>
          <table className="bounds-table">
            <thead>
              <tr>
                <th>Empleado</th>
                {days.map((d) => (
                  <th key={d} style={{ textAlign: 'center' }}>
                    <div>{d.slice(-2)}</div>
                    <div className="muted small">
                      {format(fromISO(d), 'EEE', { locale: es })[0].toUpperCase()}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {employees.map((emp) => (
                <tr key={emp.id}>
                  <td style={{ whiteSpace: 'nowrap' }}>{emp.full_name}</td>
                  {days.map((d) => (
                    <td key={d}>
                      <select
                        value={grid[emp.id]?.[d] ?? 'off'}
                        onChange={(ev) => setCell(emp.id, d, ev.target.value as Shift)}
                      >
                        {SHIFT_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label.split(' ')[0]}
                          </option>
                        ))}
                      </select>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small" style={{ marginTop: 8 }}>
            Códigos: L=libre, M=mañana, T=tarde, N=noche, P=partido, V=vacaciones,
            F=festivo, DP=día personal, B=baja.
          </p>
        </div>
      )}
    </section>
  )
}
