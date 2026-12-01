import { getValues, updateValues, batchUpdateValues, appendValues, deleteRowAndWriteNumbers, esRangoInexistente, ensureSheetExists } from './sheetsClient'
import {
  SHEET_MOVIMIENTOS, SHEET_BALANCE, SHEET_SNAPSHOTS, HEADERS,
  MESES, BALANCE_COL_GANANCIA_MES, BALANCE_COL_SALDO, COTIZACION_CRYPTO_USD,
  calcularDeltas, type PayloadOperacion
} from './logic'

interface HistoricoGanancia { mes: string, ganancia: number, saldo: number | null, origen: string }

/**
 * Lee TODA la hoja Movimientos (A2:L) en una sola llamada.
 * Solo devuelve [] si la hoja NO existe. Cualquier otro error (429 de cuota,
 * timeout, red) se propaga: antes se tragaba y el caller seguía con filas=[],
 * lo que generaba filas con saldo = solo el delta, o deletes sin recalcular.
 */
async function leerMovimientosCompleto(): Promise<any[][]> {
  try {
    return await getValues(`${SHEET_MOVIMIENTOS}!A2:L`)
  } catch (err) {
    if (esRangoInexistente(err)) return []
    throw err
  }
}

/**
 * Convierte una celda a número. Acepta números (lo normal con UNFORMATTED_VALUE)
 * y texto cargado a mano en formato es-AR ("1.234,56") o en-US ("1234.56").
 */
export function aNumero(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  const s = String(v ?? '').trim().replace(/\s|\$/g, '')
  if (s === '') return 0
  const esMilesAR = /^-?\d{1,3}(\.\d{3})+$/.test(s) // "1.000" = mil, no 1
  const normalizado = (s.includes(',') || esMilesAR) ? s.replace(/\./g, '').replace(',', '.') : s
  const n = Number(normalizado)
  return Number.isFinite(n) ? n : 0
}

/**
 * Fuente de verdad: los saldos GUARDADOS en J:L (pueden tener ajustes hechos a
 * mano en el Sheet que no figuran como delta). Si una fila tiene J:L vacío, se
 * completa con el saldo anterior + su delta.
 */
function saldosGuardados(filas: any[][]): number[][] {
  let prev = [0, 0, 0]
  return filas.map(fila => {
    prev = [0, 1, 2].map(k => {
      const v = fila[9 + k]
      return (v === undefined || v === '') ? prev[k] + aNumero(fila[6 + k]) : aNumero(v)
    })
    return prev
  })
}

/**
 * Aplica una diferencia de deltas a los saldos guardados desde la fila `desde`
 * (índice 0-based) en adelante, sin recalcular desde cero: así se respetan los
 * ajustes manuales de J:L.
 */
function correrSaldos(saldos: number[][], desde: number, dif: number[]): number[][] {
  return saldos.map((s, i) => i < desde ? s : s.map((v, k) => v + dif[k]))
}

function deltasDe(fila: any[]): number[] {
  return [aNumero(fila[6]), aNumero(fila[7]), aNumero(fila[8])]
}

function saldoFinal(filas: any[][]): [number, number, number] {
  const s = saldosGuardados(filas)
  const u = s[s.length - 1]
  return u ? [u[0], u[1], u[2]] : [0, 0, 0]
}

function esFilaSaldoInicial(filas: any[][]): boolean {
  return filas.length > 0 && filas[0][1] === 'Saldo Inicial'
}

export async function registrarOperacion(payload: PayloadOperacion) {
  const calc = calcularDeltas(payload)
  const fecha = new Date().toISOString()

  const filas = await leerMovimientosCompleto()
  if (filas.length === 0) {
    await ensureSheetExists(SHEET_MOVIMIENTOS, HEADERS)
  }

  const [saldoPesosAnterior, saldoDolaresAnterior, saldoCryptoAnterior] = saldoFinal(filas)

  const saldoPesos = saldoPesosAnterior + calc.deltaPesos
  const saldoDolares = saldoDolaresAnterior + calc.deltaDolares
  const saldoCrypto = saldoCryptoAnterior + calc.deltaCrypto

  await appendValues(SHEET_MOVIMIENTOS, [
    fecha, payload.operacion, payload.detalle || '', calc.cantidad, calc.tc || '', calc.monedaGuardada,
    calc.deltaPesos || '', calc.deltaDolares || '', calc.deltaCrypto || '',
    saldoPesos, saldoDolares, saldoCrypto
  ])

  return { ok: true, mensaje: 'Cargado.', saldoPesos, saldoDolares, saldoCrypto }
}

export async function getResumen() {
  const filas = await leerMovimientosCompleto()
  if (filas.length === 0) {
    return { saldoPesos: 0, saldoDolares: 0, saldoCrypto: 0, tieneSaldoInicial: false }
  }
  const [saldoPesos, saldoDolares, saldoCrypto] = saldoFinal(filas)
  return {
    saldoPesos,
    saldoDolares,
    saldoCrypto,
    tieneSaldoInicial: esFilaSaldoInicial(filas)
  }
}

export async function setSaldoInicial(pesos: number, dolares: number, crypto: number) {
  const filas = await leerMovimientosCompleto()
  if (filas.length === 0) {
    await ensureSheetExists(SHEET_MOVIMIENTOS, HEADERS)
  }

  const yaTieneSaldoInicial = esFilaSaldoInicial(filas)
  const yaTieneMovimientos = filas.length > (yaTieneSaldoInicial ? 1 : 0)

  if (yaTieneMovimientos) {
    throw new Error('Ya cargaste movimientos reales, no se puede modificar el saldo inicial desde acá.')
  }

  const fecha = new Date().toISOString()
  const fila = [fecha, 'Saldo Inicial', 'Saldo inicial', '', '', 'Ambos', pesos, dolares, crypto, pesos, dolares, crypto]
  await updateValues(`${SHEET_MOVIMIENTOS}!A2:L2`, [fila])

  return { ok: true, saldoPesos: pesos, saldoDolares: dolares, saldoCrypto: crypto }
}

export async function getMovimientosRecientes(limite = 20) {
  const filas = await leerMovimientosCompleto()
  if (filas.length === 0) return []

  const saltarPrimera = esFilaSaldoInicial(filas)
  const datos = saltarPrimera ? filas.slice(1) : filas
  const offsetFila = saltarPrimera ? 3 : 2 // fila real (1-indexada) de datos[0]

  const resultado: any[] = []
  for (let i = datos.length - 1; i >= 0; i--) {
    const fila = datos[i]
    resultado.push({
      rowIndex: offsetFila + i,
      fecha: fila[0],
      operacion: fila[1],
      detalle: fila[2],
      cantidad: fila[3],
      tc: fila[4],
      moneda: fila[5],
      deltaPesos: fila[6],
      deltaDolares: fila[7],
      deltaCrypto: fila[8]
    })
    if (resultado.length >= limite) break
  }
  return resultado
}

/**
 * Si el cliente mandó la Fecha que tenía guardada para esta fila, verifica que
 * siga siendo la misma antes de tocarla. El número de fila físico (rowIndex) no
 * es un id estable: si otro movimiento se borró/editó entre que el cliente listó
 * el historial y esta acción, las filas siguientes se corrieron y rowIndex puede
 * apuntar a un movimiento distinto del que el usuario ve en pantalla. Sin este
 * chequeo esa situación pisaba en silencio los datos de la fila equivocada.
 */
function verificarFilaVigente(filas: any[][], idx: number, fechaEsperada?: string) {
  if (fechaEsperada && String(filas[idx]?.[0]) !== String(fechaEsperada)) {
    throw new Error('Este movimiento cambió de posición (se editó o borró otro registro mientras tanto). Refrescá el historial e intentá de nuevo.')
  }
}

export async function eliminarMovimiento(rowIndex: number, fechaEsperada?: string) {
  const filas = await leerMovimientosCompleto()
  if (esFilaSaldoInicial(filas) && rowIndex === 2) {
    throw new Error('El saldo inicial no se borra desde acá.')
  }
  const idx = rowIndex - 2
  if (idx < 0 || idx >= filas.length) {
    throw new Error('Movimiento no encontrado.')
  }
  verificarFilaVigente(filas, idx, fechaEsperada)
  // Las filas siguientes pierden el delta borrado; las anteriores quedan igual.
  const borrado = deltasDe(filas[idx])
  const saldos = correrSaldos(saldosGuardados(filas), idx + 1, borrado.map(v => -v))
  const restantes = saldos.filter((_, i) => i !== idx)
  // Borrado + saldos corridos en una sola batchUpdate atómica.
  await deleteRowAndWriteNumbers(SHEET_MOVIMIENTOS, rowIndex, 2, 9, restantes)
  return { ok: true }
}

/**
 * Sobrescribe directamente los deltas (Pesos/Dolares/Crypto) de una fila, sin pasar
 * por calcularDeltas. Se usa para correcciones puntuales que no encajan en el flujo
 * normal de operación. No toca Fecha/Tipo/Detalle/Cantidad/TC/Moneda.
 *
 * Escribe los deltas nuevos y los saldos recalculados en UNA sola llamada batch:
 * si se hiciera en dos pasos (escribir deltas, después leer todo de nuevo y
 * recalcular saldos por separado) una falla a mitad de camino deja los deltas
 * actualizados pero los saldos desincronizados con ellos.
 */
export async function ajustarDeltas(rowIndex: number, deltaPesos: number, deltaDolares: number, deltaCrypto: number, fechaEsperada?: string) {
  const filas = await leerMovimientosCompleto()
  if (esFilaSaldoInicial(filas) && rowIndex === 2) {
    throw new Error('El saldo inicial se edita desde la pestaña Saldo inicial.')
  }

  const idx = rowIndex - 2
  if (idx < 0 || idx >= filas.length) {
    throw new Error('Movimiento no encontrado.')
  }
  verificarFilaVigente(filas, idx, fechaEsperada)
  const anterior = deltasDe(filas[idx])
  const nuevos = [deltaPesos, deltaDolares, deltaCrypto].map(v => Number(v) || 0)
  const saldos = correrSaldos(saldosGuardados(filas), idx, nuevos.map((v, k) => v - anterior[k]))

  await batchUpdateValues([
    { range: `${SHEET_MOVIMIENTOS}!G${rowIndex}:I${rowIndex}`, values: [[deltaPesos || '', deltaDolares || '', deltaCrypto || '']] },
    { range: `${SHEET_MOVIMIENTOS}!J2:L${1 + saldos.length}`, values: saldos }
  ])

  return await getResumen()
}

/**
 * Igual que ajustarDeltas: escribe la fila editada y los saldos recalculados de
 * TODAS las filas en una sola llamada batch, para que una falla a mitad de camino
 * no deje la fila editada actualizada pero los saldos (propios y de las filas
 * siguientes, que dependen del acumulado) desincronizados.
 */
export async function editarMovimiento(rowIndex: number, payload: PayloadOperacion, fechaEsperada?: string) {
  const filas = await leerMovimientosCompleto()
  if (esFilaSaldoInicial(filas) && rowIndex === 2) {
    throw new Error('El saldo inicial se edita desde la pestaña Saldo inicial.')
  }

  const idx = rowIndex - 2
  if (idx < 0 || idx >= filas.length) {
    throw new Error('Movimiento no encontrado.')
  }
  verificarFilaVigente(filas, idx, fechaEsperada)

  const calc = calcularDeltas(payload)
  const fechaOriginal = filas[idx][0]
  const anterior = deltasDe(filas[idx])
  const saldosPrevios = saldosGuardados(filas)

  filas[idx] = [
    fechaOriginal, payload.operacion, payload.detalle || '', calc.cantidad, calc.tc || '',
    calc.monedaGuardada, calc.deltaPesos || '', calc.deltaDolares || '', calc.deltaCrypto || ''
  ]

  const dif = deltasDe(filas[idx]).map((v, k) => v - anterior[k])
  const saldos = correrSaldos(saldosPrevios, idx, dif)

  await batchUpdateValues([
    { range: `${SHEET_MOVIMIENTOS}!A${rowIndex}:I${rowIndex}`, values: [filas[idx]] },
    { range: `${SHEET_MOVIMIENTOS}!J2:L${1 + saldos.length}`, values: saldos }
  ])

  return { ok: true }
}

/**
 * Histórico de Ganancia/Pérdida mensual leído de la hoja Balance vieja (columna K),
 * en UNA sola llamada en vez de una llamada por mes.
 * Solo lectura, nunca se escribe ahí.
 */
export async function getHistoricoGanancias(): Promise<HistoricoGanancia[]> {
  const colK = String.fromCharCode(64 + BALANCE_COL_GANANCIA_MES) // K
  const colH = String.fromCharCode(64 + BALANCE_COL_SALDO) // H
  const primeraFila = 4
  const ultimaFilaPosible = primeraFila + 4 * (MESES.length - 1) // hasta Diciembre

  let valoresK: any[][] = [], valoresH: any[][] = []
  try {
    valoresK = await getValues(`${SHEET_BALANCE}!${colK}${primeraFila}:${colK}${ultimaFilaPosible}`)
    valoresH = await getValues(`${SHEET_BALANCE}!${colH}${primeraFila}:${colH}${ultimaFilaPosible}`)
  } catch {
    return []
  }

  const resultado: HistoricoGanancia[] = []
  for (let i = 0; i < MESES.length; i++) {
    const indiceRelativo = i * 4 // fila (i+1)*4, offset desde primeraFila=4
    const ganancia = valoresK[indiceRelativo]?.[0]
    if (ganancia === undefined || ganancia === '') break // primer mes sin cerrar en Balance: de acá en más lo cubren Snapshots/mes en curso

    const saldo = valoresH[indiceRelativo]?.[0]
    resultado.push({
      mes: MESES[i],
      ganancia: Number(ganancia),
      saldo: (saldo !== undefined && saldo !== '') ? Number(saldo) : null,
      origen: 'Balance'
    })
  }
  return resultado
}

/**
 * Lee toda la hoja Snapshots de una vez (si existe) y devuelve tanto el último
 * valor guardado como la suma de ganancias del año en curso, para no repetir
 * la misma lectura dos veces.
 *
 * `mesesCubiertosPorBalance` y `ultimoValorBalance` vienen de getHistoricoGanancias:
 * son los meses que YA están cerrados "a mano" en la hoja Balance (dinámico, lo que
 * esté cargado ahí). Un snapshot para uno de esos meses se descarta acá para no
 * mostrarlo duplicado ni contar su ganancia dos veces — Balance manda sobre
 * Snapshots para esos meses. Si no queda ningún snapshot relevante, se usa el
 * saldo del último mes cerrado en Balance como punto de partida.
 */
async function leerSnapshots(mesesCubiertosPorBalance: Set<string>, ultimoValorBalance: number | null): Promise<{ ultimoValor: number | null, sumaAnioActual: number, lista: { mes: string, anio: number, valorTotalUSD: number, ganancia: number | null }[] }> {
  let filas: any[][] = []
  try {
    filas = await getValues(`${SHEET_SNAPSHOTS}!A2:E`)
  } catch {
    filas = []
  }

  const anioActual = new Date().getFullYear()
  const filasRelevantes = filas.filter(fila => {
    const mes = String(fila[1] || '').toUpperCase()
    const anio = Number(fila[2])
    return !(anio === anioActual && mesesCubiertosPorBalance.has(mes))
  })

  if (filasRelevantes.length === 0) {
    return { ultimoValor: ultimoValorBalance, sumaAnioActual: 0, lista: [] }
  }

  let sumaAnioActual = 0
  const lista: { mes: string, anio: number, valorTotalUSD: number, ganancia: number | null }[] = []

  for (const fila of filasRelevantes) {
    const anio = Number(fila[2])
    const ganancia = fila[4]
    if (anio === anioActual && ganancia !== undefined && ganancia !== '') {
      sumaAnioActual += Number(ganancia) || 0
    }
    lista.push({
      mes: fila[1],
      anio,
      valorTotalUSD: Number(fila[3]) || 0,
      ganancia: (ganancia !== undefined && ganancia !== '') ? Number(ganancia) : null
    })
  }

  const ultimaFila = filasRelevantes[filasRelevantes.length - 1]
  const ultimoValor = Number(ultimaFila[3]) || 0

  return { ultimoValor, sumaAnioActual, lista }
}


export async function getResumenExtendido(tcDolar: number) {
  const base = await getResumen()
  const tc = Number(tcDolar) || 0

  const valorPesosUSD = tc > 0 ? base.saldoPesos / tc : 0
  const valorDolaresUSD = base.saldoDolares
  const valorCryptoUSD = base.saldoCrypto * COTIZACION_CRYPTO_USD
  const totalUSD = valorPesosUSD + valorDolaresUSD + valorCryptoUSD

  const porcentajes = totalUSD > 0 ? {
    pesos: (valorPesosUSD / totalUSD) * 100,
    dolares: (valorDolaresUSD / totalUSD) * 100,
    crypto: (valorCryptoUSD / totalUSD) * 100
  } : { pesos: 0, dolares: 0, crypto: 0 }

  const { historicoGanancias, ultimoValor, sumaAnioActual, snapshots, mesAbierto } = await leerCierres()
  const totalHistorico = historicoGanancias.reduce((acc, h) => acc + (Number(h.ganancia) || 0), 0)

  const mesEnCurso = (mesAbierto && ultimoValor !== null) ? {
    mes: mesAbierto.mes,
    ganancia: totalUSD - ultimoValor,
    saldo: totalUSD
  } : null

  return {
    saldoPesos: base.saldoPesos,
    saldoDolares: base.saldoDolares,
    saldoCrypto: base.saldoCrypto,
    tieneSaldoInicial: base.tieneSaldoInicial,
    valorTotalUSD: totalUSD,
    porcentajes,
    historicoGanancias,
    mesEnCurso,
    snapshots,
    gananciaAnualTotal: totalHistorico + sumaAnioActual + (mesEnCurso ? mesEnCurso.ganancia : 0)
  }
}

/** Mes y año actuales en hora de Argentina (el server corre en UTC). */
function mesAnioActualAR(): { mesIdx: number, anio: number } {
  const partes = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: 'numeric' }).formatToParts(new Date())
  const get = (t: string) => Number(partes.find(p => p.type === t)?.value)
  return { mesIdx: get('month') - 1, anio: get('year') }
}

/**
 * Lee Balance + Snapshots una sola vez y determina qué mes está abierto:
 * el mes anterior si todavía no se cerró (ej. cerrar Noviembre el 1/12),
 * si no el mes actual. null si ambos ya están cerrados.
 */
async function leerCierres() {
  const historicoGanancias = await getHistoricoGanancias()
  const mesesCubiertosPorBalance = new Set(historicoGanancias.map(h => h.mes))
  const ultimoValorBalance = historicoGanancias.length > 0 ? historicoGanancias[historicoGanancias.length - 1].saldo : null
  const { ultimoValor, sumaAnioActual, lista: snapshots } = await leerSnapshots(mesesCubiertosPorBalance, ultimoValorBalance)

  const { mesIdx, anio } = mesAnioActualAR()
  const estaCerrado = (idx: number, a: number) =>
    (a === anio && mesesCubiertosPorBalance.has(MESES[idx])) ||
    snapshots.some(s => String(s.mes).toUpperCase() === MESES[idx] && s.anio === a)

  const prevIdx = (mesIdx + 11) % 12
  const prevAnio = mesIdx === 0 ? anio - 1 : anio
  let mesAbierto: { mes: string, anio: number } | null = null
  if (!estaCerrado(prevIdx, prevAnio)) mesAbierto = { mes: MESES[prevIdx], anio: prevAnio }
  else if (!estaCerrado(mesIdx, anio)) mesAbierto = { mes: MESES[mesIdx], anio }

  return { historicoGanancias, ultimoValor, sumaAnioActual, snapshots, mesAbierto }
}

export async function cerrarMes(tcDolar: number) {
  const resumen = await getResumenExtendido(tcDolar)
  const { ultimoValor, mesAbierto } = await leerCierres()
  if (!mesAbierto) throw new Error('El mes anterior y el actual ya están cerrados.')

  await ensureSheetExists(SHEET_SNAPSHOTS, ['Fecha', 'Mes', 'Año', 'Valor Total USD', 'Ganancia vs mes anterior'])
  const ganancia = ultimoValor !== null ? resumen.valorTotalUSD - ultimoValor : null
  await appendValues(SHEET_SNAPSHOTS, [new Date().toISOString(), mesAbierto.mes, mesAbierto.anio, resumen.valorTotalUSD, ganancia])

  return { ok: true, valorTotalUSD: resumen.valorTotalUSD, ganancia, mes: mesAbierto.mes }
}
