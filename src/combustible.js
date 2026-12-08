/**
 * Combustible (Flota). Lo pidió Sebastián el 08-12-2026.
 *
 * Las cargas de la tarjeta Copec Empresa, para ver el gasto por camioneta, por
 * chofer y por mes, y cuánto varió contra el año anterior.
 *
 *  · De dónde salen: Copec no publica una API, así que se importa el informe
 *    de transacciones que se descarga del portal Copec Empresa (Excel o CSV).
 *    La pantalla reconoce las columnas por su nombre y lee las fechas y los
 *    montos en el formato chileno; acá llegan ya como número y fecha ISO, y se
 *    revisan de nuevo porque el navegador no es de fiar.
 *  · No se duplica: cada carga lleva una huella (el número de transacción si
 *    viene, si no patente + minuto + litros + monto) con índice único en la
 *    base. Importar el mismo mes dos veces deja lo mismo.
 *  · La tarjeta se guarda solo con sus últimos cuatro dígitos.
 *  · El chofer: si la carga no lo trae, se le atribuye al chofer habitual de
 *    la camioneta (tabla `vehiculos`). Eso lo resuelve la pantalla al sumar,
 *    no se escribe en la carga, para que cambiar el chofer habitual no deje
 *    mal el historial importado con nombre.
 *
 * Lo abre el permiso `flota`.
 */

import { buscar, primero, insertar, insertarSinDuplicar, actualizar, borrar, anotar } from './datos.js';

export const MIGRACION = '20261208180000_combustible.sql';
const MAX_IMPORTAR = 5000;

export async function tablaLista(env) {
  try {
    await buscar(env, 'combustible_cargas?select=id&limit=1');
    await buscar(env, 'vehiculos?select=id&limit=1');
    return true;
  } catch {
    return false;
  }
}

const texto = (v, max = 120) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

/** BC-DF 12, bcdf12, BCDF-12 → BCDF12. */
export const normalizarPatente = (p) => {
  const s = String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s || null;
};

const numero = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/** Revisa una carga. Devuelve { valores } o { error }. */
export function revisar(c) {
  const fecha = new Date(c.fecha);
  if (!c.fecha || Number.isNaN(fecha.getTime())) return { error: 'Falta la fecha o no se entiende' };
  const anio = fecha.getUTCFullYear();
  if (anio < 2000 || fecha.getTime() > Date.now() + 2 * 86400e3) return { error: 'La fecha está fuera de rango' };

  const monto = numero(c.monto);
  if (monto === null || Number.isNaN(monto) || monto <= 0) return { error: 'Falta el monto o no es un número' };
  if (monto > 5_000_000) return { error: 'El monto es demasiado alto para una carga: revise la columna' };

  const litros = numero(c.litros);
  if (Number.isNaN(litros) || (litros !== null && (litros < 0 || litros > 2000))) {
    return { error: 'Los litros no son un número válido' };
  }
  const odometro = numero(c.odometro);
  const patente = normalizarPatente(c.patente);
  if (patente && (patente.length < 4 || patente.length > 8)) return { error: `«${c.patente}» no parece una patente` };

  const tarjeta = String(c.tarjeta ?? '').replace(/\D/g, '').slice(-4) || null;
  const documento = texto(c.documento, 60);
  const v = {
    fecha: fecha.toISOString(),
    patente,
    chofer: texto(c.chofer, 120),
    litros: litros === null ? null : Math.round(litros * 100) / 100,
    monto: Math.round(monto),
    precio_litro: litros ? Math.round((monto / litros) * 100) / 100 : null,
    producto: texto(c.producto, 60),
    estacion: texto(c.estacion, 160),
    odometro: odometro === null || Number.isNaN(odometro) ? null : Math.round(odometro),
    tarjeta,
    documento,
  };
  v.huella = documento
    ? `doc:${documento.toUpperCase()}`
    : `h:${patente || '-'}|${v.fecha.slice(0, 16)}|${v.litros ?? '-'}|${v.monto}`;
  return { valores: v };
}

/** Las cargas desde el 1 de enero del año anterior: lo que hace falta para
 *  comparar este año contra el pasado. */
export async function listar(env, { desde } = {}) {
  const hoy = new Date();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(desde || '') ? desde : `${hoy.getUTCFullYear() - 1}-01-01`;
  const [cargas, vehiculos] = await Promise.all([
    buscar(env, `combustible_cargas?select=id,fecha,patente,chofer,litros,monto,precio_litro,producto,estacion,odometro,tarjeta,documento,origen&fecha=gte.${d}&order=fecha.desc&limit=20000`),
    buscar(env, 'vehiculos?select=*&order=patente.asc'),
  ]);
  return { desde: d, cargas, vehiculos };
}

/** Da de alta las patentes que aparezcan por primera vez. */
async function altaPatentes(env, quien, patentes) {
  const nuevas = [...new Set(patentes.filter(Boolean))];
  if (!nuevas.length) return 0;
  const r = await insertarSinDuplicar(env, 'vehiculos',
    nuevas.map((patente) => ({ patente, activo: true, creado_por: quien })), 'patente');
  return Array.isArray(r) ? r.length : 0;
}

export async function importar(env, quien, filas) {
  if (!Array.isArray(filas) || !filas.length) return { error: 'No llegaron filas', status: 400 };
  if (filas.length > MAX_IMPORTAR) {
    return { error: `Son ${filas.length} filas; el máximo por vez es ${MAX_IMPORTAR}. Importe por meses.`, status: 400 };
  }
  const errores = [], buenas = [], vistas = new Set();
  let repetidasEnArchivo = 0;
  filas.forEach((f, i) => {
    const r = revisar(f);
    if (r.error) { errores.push({ fila: f.fila ?? i + 1, error: r.error }); return; }
    if (vistas.has(r.valores.huella)) { repetidasEnArchivo++; return; }
    vistas.add(r.valores.huella);
    buenas.push({ ...r.valores, origen: 'importado', creado_por: quien });
  });

  let creadas = 0;
  for (let i = 0; i < buenas.length; i += 500) {
    const r = await insertarSinDuplicar(env, 'combustible_cargas', buenas.slice(i, i + 500), 'huella');
    creadas += Array.isArray(r) ? r.length : 0;
  }
  const vehiculosNuevos = await altaPatentes(env, quien, buenas.map((b) => b.patente));
  const yaEstaban = buenas.length - creadas + repetidasEnArchivo;
  if (creadas) {
    await anotar(env, quien, 'combustible', null, 'importó cargas de combustible',
      `${creadas} nuevas, ${yaEstaban} ya estaban${errores.length ? `, ${errores.length} con error` : ''}`);
  }
  return { creadas, ya_estaban: yaEstaban, errores, vehiculos_nuevos: vehiculosNuevos };
}

export async function crear(env, quien, c) {
  const r = revisar(c);
  if (r.error) return { error: r.error, status: 400 };
  const [hecha] = await insertarSinDuplicar(env, 'combustible_cargas',
    [{ ...r.valores, origen: 'panel', creado_por: quien }], 'huella');
  if (!hecha) return { error: 'Esa carga ya está registrada', status: 409 };
  await altaPatentes(env, quien, [hecha.patente]);
  await anotar(env, quien, 'combustible', hecha.id, 'registró una carga de combustible',
    [hecha.patente, `$${hecha.monto.toLocaleString('es-CL')}`].filter(Boolean).join(' · '));
  return { carga: hecha };
}

export async function quitar(env, quien, id) {
  const c = await primero(env, `combustible_cargas?select=id,patente,monto,fecha&id=eq.${id}`);
  if (!c) return { error: 'Esa carga no está', status: 404 };
  await borrar(env, `combustible_cargas?id=eq.${id}`);
  await anotar(env, quien, 'combustible', id, 'borró una carga de combustible',
    [c.patente, c.fecha.slice(0, 10), `$${c.monto.toLocaleString('es-CL')}`].filter(Boolean).join(' · '));
  return { ok: true };
}

/** Crea o corrige una camioneta: descripción y chofer habitual. */
export async function guardarVehiculo(env, quien, c) {
  const patente = normalizarPatente(c.patente);
  if (!patente || patente.length < 4 || patente.length > 8) return { error: 'Falta la patente o no es válida', status: 400 };
  const v = {
    descripcion: texto(c.descripcion, 120),
    chofer: texto(c.chofer, 120),
    activo: c.activo === undefined ? true : !!c.activo,
  };
  const actual = await primero(env, `vehiculos?select=id&patente=eq.${patente}`);
  let fila;
  if (actual) {
    [fila] = await actualizar(env, `vehiculos?id=eq.${actual.id}`, { ...v, actualizado_en: new Date().toISOString() });
  } else {
    [fila] = await insertar(env, 'vehiculos', { patente, ...v, creado_por: quien });
  }
  await anotar(env, quien, 'vehiculo', fila.id, actual ? 'corrigió una camioneta' : 'agregó una camioneta',
    [patente, v.descripcion, v.chofer && `chofer ${v.chofer}`].filter(Boolean).join(' · '));
  return { vehiculo: fila };
}
