/**
 * Vacaciones que pide el guardia y aprueba la gerencia.
 *
 * Lo pidió la gerencia en diciembre de 2026. Hasta ahora el guardia pedía las
 * vacaciones de palabra o por WhatsApp, y el saldo lo llevaba José en una
 * libreta.
 *
 * No hay tabla nueva: una solicitud es una fila de `ausencias` de tipo
 * `feriado` con estado `solicitada`. Al aprobarla pasa a `aprobada`, y desde
 * ahí la cuentan solas la ficha, el saldo de feriado y el finiquito.
 *
 * El ciclo:
 *
 *   1. El guardia entra a asistencia con su cuenta, ve cuántos días le quedan
 *      y elige desde y hasta. Tiene que pedirlas con 30 días de anticipación
 *      como mínimo, y no puede pedir más días de los que tiene.
 *   2. José o Joaquín (VACACIONES_APRUEBAN en wrangler.jsonc) las aprueban o
 *      las rechazan en Personas → Vacaciones. Si las rechazan, dicen por qué.
 *   3. El guardia ve la respuesta en asistencia. Mientras esté pendiente, puede
 *      retirarla.
 *   4. Aprobadas, esos días el guardia no se puede poner en la planilla de
 *      turnos.
 *
 * **Qué saldo ve el guardia.** El que lleva la gerencia: 15 días hábiles por
 * cada año cumplido (art. 67), menos lo que ya se tomó. Lo que se va ganando
 * del año en curso existe —es el feriado proporcional, y lo paga el
 * finiquito— pero todavía no se puede pedir, así que se muestra aparte.
 * `saldoFeriado` de rrhh.js sigue siendo el que cuenta mes a mes, que es el
 * que necesita el finiquito; esto no lo reemplaza.
 */

import { buscar, primero, insertar, actualizar, anotar } from './datos.js';
import { sumarDias, sumarMeses } from './fechas.js';
import { diasHabiles, diasCorridos, feriadosEnRango, mesesEntre } from './feriados.js';

export const MIGRACION = '20261214180000_vacaciones.sql';
export const ANTICIPACION_DIAS = 30;
/** Un rango más largo que esto es un error de fecha, no unas vacaciones. */
const MAX_CORRIDOS = 60;
const TIPOS = ['feriado', 'feriado_progresivo'];

/** La fecha de hoy en Chile. A las 22:00 en Santiago ya es mañana en UTC. */
export const hoyChile = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());

const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));

export const fechaCorta = (iso) => (iso ? iso.split('-').reverse().join('-') : '');

const limpio = (v, max = 300) => {
  const t = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  return t ? t.slice(0, max) : null;
};

export const puedeAprobar = (env, usuario) =>
  String(env.VACACIONES_APRUEBAN || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());

/** Si la migración de este módulo está aplicada. */
export async function tablaLista(env) {
  try {
    await buscar(env, 'ausencias?select=id,origen,resuelta_en&limit=1');
    return true;
  } catch {
    return false;
  }
}

export const avisoMigracion = () => `Falta aplicar la migración ${MIGRACION} en Supabase `
  + 'para pedir vacaciones desde asistencia.';

// ------------------------------------------------------------------ el saldo
/**
 * Los días que el trabajador puede pedir hoy.
 *
 *  - Con un saldo de arranque cargado (`feriado_saldo_inicial` al
 *    `feriado_saldo_al`), se parte de ese número y se suman los años que se
 *    cumplan **después** de esa fecha. El saldo de arranque ya incluye el año
 *    cumplido ese mismo día.
 *  - Sin saldo de arranque, se cuentan los años cumplidos desde el ingreso.
 *  - Se restan las vacaciones aprobadas desde ese punto de partida, y aparte
 *    las que están pedidas y esperando respuesta, para que no se pidan dos
 *    veces los mismos días.
 */
export function disponible(t, ausencias, hoy = hoyChile()) {
  const ingreso = t.fecha_ingreso;
  if (!ingreso || ingreso > hoy) {
    return { sin_fecha_ingreso: !ingreso, ganado: 0, tomado: 0, pendiente: 0, disponible: 0,
             proporcional: 0, proximo_anio: null, dias_por_anio: 15 };
  }
  const conCorte = t.feriado_saldo_al && t.feriado_saldo_al >= ingreso;
  const desde = conCorte ? t.feriado_saldo_al : ingreso;
  const inicial = conCorte ? (Number(t.feriado_saldo_inicial) || 0) : 0;

  const aniosEmpresa = mesesEntre(ingreso, hoy) / 12;
  const aniosTotales = aniosEmpresa + Math.min(Number(t.anios_previos) || 0, 10);
  const progresivo = aniosTotales >= 10 ? Math.floor((aniosTotales - 10) / 3) : 0;
  const diasPorAnio = 15 + progresivo;

  // Aniversarios cumplidos después del punto de partida y hasta hoy.
  let aniversarios = 0;
  let k = 1;
  let ultimo = null;
  for (;;) {
    const a = sumarMeses(ingreso, 12 * k);
    if (a > hoy) break;
    if (a > desde) aniversarios++;
    ultimo = a;
    k++;
    if (k > 80) break;
  }
  const proximo = sumarMeses(ingreso, 12 * k);
  const ganado = inicial + aniversarios * diasPorAnio;

  const suma = (estado) => (ausencias || [])
    .filter((a) => TIPOS.includes(a.tipo) && a.estado === estado && a.desde >= desde)
    .reduce((s, a) => s + (Number(a.dias_habiles) || 0), 0);
  const tomado = suma('aprobada');
  const pendiente = suma('solicitada');

  // Lo ganado del año que corre: se ve, no se pide.
  const base = ultimo && ultimo > desde ? ultimo : desde;
  const proporcional = (mesesEntre(base, hoy) / 12) * diasPorAnio;

  const r = (n) => Math.round(n * 100) / 100;
  return {
    desde,
    saldo_inicial: inicial,
    dias_por_anio: diasPorAnio,
    ganado: r(ganado),
    tomado: r(tomado),
    pendiente: r(pendiente),
    disponible: r(ganado - tomado - pendiente),
    proporcional: r(proporcional),
    proximo_anio: proximo,
  };
}

const ausenciasDe = (env, trabajadorId) => buscar(env,
  'ausencias?select=id,tipo,desde,hasta,dias_habiles,dias_corridos,estado,motivo,'
  + 'nota_resolucion,aprobada_por,resuelta_en,origen,creado_en'
  + `&trabajador_id=eq.${Number(trabajadorId)}&order=desde.desc`);

// --------------------------------------------------------- lado del guardia
/** Lo que el guardia ve en su pantalla de vacaciones. */
export async function estadoGuardia(env, trabajador) {
  const ausencias = await ausenciasDe(env, trabajador.id);
  const hoy = hoyChile();
  return {
    saldo: disponible(trabajador, ausencias, hoy),
    minimo_desde: sumarDias(hoy, ANTICIPACION_DIAS),
    anticipacion: ANTICIPACION_DIAS,
    solicitudes: ausencias.filter((a) => TIPOS.includes(a.tipo)).slice(0, 20).map((a) => ({
      id: a.id, desde: a.desde, hasta: a.hasta, dias_habiles: Number(a.dias_habiles) || 0,
      estado: a.estado, nota: a.motivo, nota_resolucion: a.nota_resolucion,
      resuelta_en: a.resuelta_en,
    })),
  };
}

/** Cuántos días hábiles son, antes de pedirlas. No escribe nada. */
export function calcular(desde, hasta) {
  if (!esFecha(desde) || !esFecha(hasta) || hasta < desde) return null;
  return {
    dias_habiles: diasHabiles(desde, hasta),
    dias_corridos: diasCorridos(desde, hasta),
    feriados: feriadosEnRango(desde, hasta),
  };
}

export async function solicitar(env, trabajador, cuerpo) {
  const desde = String(cuerpo?.desde || '');
  const hasta = String(cuerpo?.hasta || '');
  if (!esFecha(desde) || !esFecha(hasta)) return { error: 'Elija desde qué día y hasta qué día', status: 400 };
  if (hasta < desde) return { error: 'El último día es anterior al primero', status: 400 };

  const hoy = hoyChile();
  const minimo = sumarDias(hoy, ANTICIPACION_DIAS);
  if (desde < minimo) {
    return { error: `Las vacaciones se piden con ${ANTICIPACION_DIAS} días de anticipación. `
                    + `Lo más pronto que puede empezar es el ${fechaCorta(minimo)}.`, status: 400 };
  }
  const corridos = diasCorridos(desde, hasta);
  if (corridos > MAX_CORRIDOS) {
    return { error: `Son ${corridos} días seguidos. Revise las fechas.`, status: 400 };
  }
  const habiles = diasHabiles(desde, hasta);
  if (!habiles) return { error: 'En esas fechas no hay ningún día hábil', status: 400 };

  const ausencias = await ausenciasDe(env, trabajador.id);
  const choque = ausencias.find((a) => ['solicitada', 'aprobada'].includes(a.estado)
    && a.desde <= hasta && a.hasta >= desde);
  if (choque) {
    return { error: `Ya tiene ${choque.estado === 'aprobada' ? 'aprobado' : 'pedido'} algo del `
                    + `${fechaCorta(choque.desde)} al ${fechaCorta(choque.hasta)}.`, status: 409 };
  }
  const saldo = disponible(trabajador, ausencias, hoy);
  if (habiles > saldo.disponible) {
    return { error: `Son ${habiles} días hábiles y le quedan ${saldo.disponible}`
                    + (saldo.pendiente ? ` (sin contar ${saldo.pendiente} que ya pidió)` : '')
                    + '.', status: 400 };
  }

  const [fila] = await insertar(env, 'ausencias', {
    trabajador_id: trabajador.id,
    tipo: 'feriado',
    desde, hasta,
    dias_habiles: habiles,
    dias_corridos: corridos,
    motivo: limpio(cuerpo?.nota, 300),
    estado: 'solicitada',
    con_goce: true,
    origen: 'asistencia',
    creado_por: trabajador.usuario || String(trabajador.id),
  });
  await anotar(env, trabajador.usuario || String(trabajador.id), 'ausencia', fila.id,
    'pidió vacaciones', `${trabajador.nombre} · ${fechaCorta(desde)} al ${fechaCorta(hasta)}`
    + ` · ${habiles} días hábiles`);
  return { ok: true, solicitud: fila };
}

/** El guardia retira una que todavía no le contestan. */
export async function retirar(env, trabajador, id) {
  const a = await primero(env, `ausencias?select=*&id=eq.${Number(id)}`);
  if (!a || a.trabajador_id !== trabajador.id) return { error: 'Esa solicitud no existe', status: 404 };
  if (a.estado !== 'solicitada') {
    return { error: 'Esa solicitud ya tiene respuesta. Si necesita cambiarla, hable con la gerencia.',
             status: 409 };
  }
  await actualizar(env, `ausencias?id=eq.${a.id}`,
    { estado: 'anulada', resuelta_en: new Date().toISOString(), nota_resolucion: 'La retiró el trabajador' });
  await anotar(env, trabajador.usuario || String(trabajador.id), 'ausencia', a.id,
    'retiró su solicitud de vacaciones', `${trabajador.nombre} · ${fechaCorta(a.desde)} al ${fechaCorta(a.hasta)}`);
  return { ok: true };
}

// ------------------------------------------------------- lado de la gerencia
/**
 * Lo que ve Personas → Vacaciones: lo pendiente, lo resuelto en los últimos
 * meses y cuánto le queda a cada guardia activo.
 */
export async function panel(env, usuario) {
  const hoy = hoyChile();
  const [gente, ausencias] = await Promise.all([
    buscar(env, 'trabajadores?select=id,nombre,rut,cargo,fecha_ingreso,feriado_saldo_inicial,'
      + 'feriado_saldo_al,anios_previos,instalaciones(nombre)&activo=is.true&order=nombre.asc'),
    buscar(env, 'ausencias?select=id,trabajador_id,tipo,desde,hasta,dias_habiles,dias_corridos,'
      + 'estado,motivo,nota_resolucion,aprobada_por,resuelta_en,origen,creado_en'
      + `&tipo=in.(${TIPOS.join(',')})&order=desde.asc`),
  ]);
  const porId = new Map(gente.map((t) => [t.id, t]));
  const deCada = new Map();
  for (const a of ausencias) {
    if (!deCada.has(a.trabajador_id)) deCada.set(a.trabajador_id, []);
    deCada.get(a.trabajador_id).push(a);
  }
  const fila = (a) => {
    const t = porId.get(a.trabajador_id);
    return { ...a, dias_habiles: Number(a.dias_habiles) || 0, trabajador: t?.nombre || '—',
             instalacion: t?.instalaciones?.nombre || null,
             saldo: t ? disponible(t, deCada.get(t.id), hoy) : null };
  };
  const hace = sumarDias(hoy, -120);
  return {
    puede_aprobar: puedeAprobar(env, usuario),
    hoy,
    pendientes: ausencias.filter((a) => a.estado === 'solicitada').map(fila),
    resueltas: ausencias.filter((a) => a.estado !== 'solicitada'
      && (a.resuelta_en ? a.resuelta_en.slice(0, 10) >= hace : a.hasta >= hace))
      .map(fila).reverse().slice(0, 60),
    saldos: gente.map((t) => ({
      id: t.id, nombre: t.nombre, cargo: t.cargo, instalacion: t.instalaciones?.nombre || null,
      fecha_ingreso: t.fecha_ingreso,
      ...disponible(t, deCada.get(t.id) || [], hoy),
      de_vacaciones: (deCada.get(t.id) || []).some((a) => a.estado === 'aprobada'
        && a.desde <= hoy && a.hasta >= hoy),
    })),
  };
}

/** Aprobar o rechazar. Solo José y Joaquín. */
export async function resolver(env, quien, id, cuerpo) {
  if (!puedeAprobar(env, quien)) {
    return { error: 'Las vacaciones las aprueba la gerencia (José o Joaquín)', status: 403 };
  }
  const decision = cuerpo?.decision;
  if (!['aprobar', 'rechazar'].includes(decision)) return { error: 'Falta aprobar o rechazar', status: 400 };
  const a = await primero(env, `ausencias?select=*,trabajadores(*)&id=eq.${Number(id)}`);
  if (!a || !TIPOS.includes(a.tipo)) return { error: 'Esa solicitud no existe', status: 404 };
  if (a.estado !== 'solicitada') {
    return { error: `Esa solicitud ya está ${a.estado === 'anulada' ? 'retirada' : a.estado}`, status: 409 };
  }
  const nota = limpio(cuerpo?.nota, 300);
  if (decision === 'rechazar' && !nota) {
    return { error: 'Escriba por qué se rechaza: es lo que va a leer el guardia', status: 400 };
  }

  if (decision === 'aprobar') {
    // Otra aprobada en las mismas fechas, cargada a mano desde RRHH mientras
    // esta esperaba: se avisa en vez de dejar dos.
    const choque = await primero(env, `ausencias?select=id,desde,hasta&trabajador_id=eq.${a.trabajador_id}`
      + `&estado=eq.aprobada&id=neq.${a.id}&desde=lte.${a.hasta}&hasta=gte.${a.desde}`);
    if (choque) {
      return { error: `Ya tiene una ausencia aprobada del ${fechaCorta(choque.desde)} al `
                      + `${fechaCorta(choque.hasta)}. Revísela antes.`, status: 409 };
    }
  }

  await actualizar(env, `ausencias?id=eq.${a.id}`, {
    estado: decision === 'aprobar' ? 'aprobada' : 'rechazada',
    aprobada_por: quien,
    resuelta_en: new Date().toISOString(),
    nota_resolucion: nota,
  });

  // Si ya estaba puesto en la planilla esos días, se dice: no se le saca solo,
  // porque alguien tiene que cubrir ese turno y eso lo decide quien arma la
  // planilla.
  let enPlanilla = [];
  if (decision === 'aprobar') {
    try {
      enPlanilla = await buscar(env, `planilla_turnos?select=fecha,turno,instalaciones(nombre)`
        + `&trabajador_id=eq.${a.trabajador_id}&fecha=gte.${a.desde}&fecha=lte.${a.hasta}&order=fecha.asc`);
    } catch { /* sin planilla no hay nada que avisar */ }
  }

  await anotar(env, quien, 'ausencia', a.id,
    decision === 'aprobar' ? 'aprobó vacaciones' : 'rechazó vacaciones',
    `${a.trabajadores?.nombre || ''} · ${fechaCorta(a.desde)} al ${fechaCorta(a.hasta)}`
    + ` · ${Number(a.dias_habiles) || 0} días hábiles${nota ? ' · ' + nota : ''}`);
  return {
    ok: true,
    estado: decision === 'aprobar' ? 'aprobada' : 'rechazada',
    en_planilla: enPlanilla.map((p) => ({ fecha: p.fecha, turno: p.turno,
                                          instalacion: p.instalaciones?.nombre || null })),
  };
}

/** Para la planilla: la vacación aprobada que cubre ese día, si la hay. */
export async function deVacaciones(env, trabajadorId, fecha) {
  try {
    return await primero(env, `ausencias?select=id,desde,hasta&trabajador_id=eq.${Number(trabajadorId)}`
      + `&tipo=in.(${TIPOS.join(',')})&estado=eq.aprobada&desde=lte.${fecha}&hasta=gte.${fecha}`);
  } catch {
    return null;
  }
}

/** Las vacaciones aprobadas que tocan una semana, para pintarlas en la planilla. */
export async function enSemana(env, lunes, domingo) {
  try {
    return await buscar(env, 'ausencias?select=trabajador_id,desde,hasta'
      + `&tipo=in.(${TIPOS.join(',')})&estado=eq.aprobada&desde=lte.${domingo}&hasta=gte.${lunes}`);
  } catch {
    return [];
  }
}
