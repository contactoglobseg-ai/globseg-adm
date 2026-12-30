/**
 * Turnos extra de los guardias (30-12-2026, pedido de José Garrido).
 *
 * José los anotaba en papel. Acá registra cada turno extra con el guardia, la
 * fecha, la instalación y lo que se le paga, y ve el mes ordenado: la lista,
 * el resumen por guardia y el total, que descarga en Excel para la
 * liquidación. No se calcula nada del sueldo: el monto lo pone él.
 *
 * Solo las cuentas de TURNOS_EXTRA_USUARIOS (José y Joaquín) registran, quitan
 * y ven. No cuelga de un módulo de permisos porque es plata que decide la
 * gerencia y no se reparte por rol.
 */
import { buscar, primero, insertar, borrar, anotar } from './datos.js';

export const MIGRACION = '20261230160000_turnos_extra.sql';
export const MONTO_MAXIMO = 2000000;

const enLista = (lista, usuario) =>
  String(lista || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());
/** Registran y quitan: TURNOS_EXTRA_USUARIOS (José y Joaquín). */
export const puedeRegistrar = (env, usuario) => enLista(env.TURNOS_EXTRA_USUARIOS, usuario);
/** Ven sin tocar: TURNOS_EXTRA_VEN (Sebastián y Victor, desde el 30-12-2026). */
export const puede = (env, usuario) =>
  puedeRegistrar(env, usuario) || enLista(env.TURNOS_EXTRA_VEN, usuario);

export async function tablaLista(env) {
  try { await buscar(env, 'turnos_extra?select=id&limit=1'); return true; } catch { return false; }
}

const esFecha = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
function mesValido(texto) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(texto || ''));
  if (!m) return null;
  const a = Number(m[1]), mes = Number(m[2]);
  if (a < 2020 || a > 2100 || mes < 1 || mes > 12) return null;
  return { desde: `${m[1]}-${m[2]}-01`, hasta: new Date(Date.UTC(a, mes, 0)).toISOString().slice(0, 10) };
}
export const mesDeHoy = () =>
  new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7);

/** El mes pedido: los turnos, el resumen por guardia y lo que el formulario
 *  necesita (guardias activos e instalaciones). */
export async function delMes(env, mes) {
  const r = mesValido(mes);
  if (!r) return { error: 'Mes inválido', status: 400 };
  const [filas, gente, inst] = await Promise.all([
    buscar(env, 'turnos_extra?select=id,trabajador_id,instalacion_id,fecha,monto,registrado_por,creado_en,'
      + 'trabajadores(nombre,rut),instalaciones(nombre)'
      + `&fecha=gte.${r.desde}&fecha=lte.${r.hasta}&order=fecha.desc,id.desc`),
    buscar(env, 'trabajadores?select=id,nombre,rut,instalacion_id&activo=eq.true&order=nombre.asc'),
    buscar(env, 'instalaciones?select=id,nombre&order=nombre.asc'),
  ]);
  const turnos = filas.map((f) => ({
    id: f.id, trabajador_id: f.trabajador_id, instalacion_id: f.instalacion_id, fecha: f.fecha,
    monto: f.monto, registrado_por: f.registrado_por, creado_en: f.creado_en,
    trabajador: f.trabajadores?.nombre || '—', rut: f.trabajadores?.rut || '',
    instalacion: f.instalaciones?.nombre || '—',
  }));
  const porGuardia = new Map();
  for (const t of turnos) {
    const g = porGuardia.get(t.trabajador_id) || { trabajador_id: t.trabajador_id, trabajador: t.trabajador, rut: t.rut, turnos: 0, total: 0 };
    g.turnos += 1; g.total += t.monto;
    porGuardia.set(t.trabajador_id, g);
  }
  const resumen = [...porGuardia.values()].sort((a, b) => a.trabajador.localeCompare(b.trabajador, 'es'));
  return {
    mes, turnos, resumen,
    total: turnos.reduce((s, t) => s + t.monto, 0),
    trabajadores: gente, instalaciones: inst,
  };
}

export async function registrar(env, quien, cuerpo) {
  const trabajadorId = Number(cuerpo?.trabajador_id);
  const instalacionId = Number(cuerpo?.instalacion_id);
  const fecha = String(cuerpo?.fecha || '');
  const monto = Number(cuerpo?.monto);
  if (!Number.isInteger(trabajadorId) || trabajadorId <= 0) return { error: 'Elija el guardia', status: 400 };
  if (!Number.isInteger(instalacionId) || instalacionId <= 0) return { error: 'Elija la instalación', status: 400 };
  if (!esFecha(fecha)) return { error: 'Falta la fecha del turno', status: 400 };
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  if (fecha > hoy) return { error: 'La fecha es posterior a hoy: el turno extra se registra cuando ya se hizo', status: 400 };
  if (fecha < '2025-01-01') return { error: 'Revise la fecha', status: 400 };
  if (!Number.isInteger(monto) || monto <= 0) return { error: 'El monto tiene que ser un número entero mayor que cero', status: 400 };
  if (monto > MONTO_MAXIMO) return { error: 'Revise el monto: parece demasiado alto para un turno', status: 400 };

  const [t, i] = await Promise.all([
    primero(env, `trabajadores?select=id,nombre,activo&id=eq.${trabajadorId}`),
    primero(env, `instalaciones?select=id,nombre&id=eq.${instalacionId}`),
  ]);
  if (!t) return { error: 'No existe ese guardia', status: 404 };
  if (!t.activo) return { error: `${t.nombre} está desactivado en adm`, status: 400 };
  if (!i) return { error: 'No existe esa instalación', status: 404 };

  // El mismo guardia con otro turno extra ese día casi siempre es un doble
  // registro. Se avisa y, si de verdad fueron dos, se confirma.
  if (!cuerpo?.confirmar) {
    const ya = await buscar(env, `turnos_extra?select=id&trabajador_id=eq.${trabajadorId}&fecha=eq.${fecha}`);
    if (ya.length) {
      return { error: `${t.nombre} ya tiene un turno extra registrado el ${fecha.split('-').reverse().join('-')}.`,
               status: 409, duplicado: true };
    }
  }
  const [fila] = await insertar(env, 'turnos_extra', {
    trabajador_id: trabajadorId, instalacion_id: instalacionId, fecha, monto, registrado_por: quien,
  });
  await anotar(env, quien, 'turno_extra', fila.id, 'registró turno extra',
    `${t.nombre} · ${i.nombre} · ${fecha} · $${monto.toLocaleString('es-CL')}`);
  return { ok: true, turno: fila };
}

export async function quitar(env, quien, id) {
  const f = await primero(env, `turnos_extra?select=id,fecha,monto,trabajadores(nombre),instalaciones(nombre)&id=eq.${id}`);
  if (!f) return { error: 'Ese turno extra ya no existe', status: 404 };
  await borrar(env, `turnos_extra?id=eq.${id}`);
  await anotar(env, quien, 'turno_extra', id, 'quitó turno extra',
    `${f.trabajadores?.nombre || ''} · ${f.instalaciones?.nombre || ''} · ${f.fecha} · $${Number(f.monto).toLocaleString('es-CL')}`);
  return { ok: true };
}
