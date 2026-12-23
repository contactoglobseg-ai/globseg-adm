/**
 * Liquidaciones de sueldo: las del ERP, repartidas a cada guardia.
 *
 * Pedido de la gerencia el 23-12-2026. Las liquidaciones **no se calculan
 * acá**: las calcula el Sistema Contable, que es el libro oficial, y lo que
 * entra a adm es el PDF que ese sistema imprime. Recalcularlas en dos lados
 * sería tener dos versiones del sueldo de una persona, y el día que no calcen
 * el guardia vería una liquidación distinta de la que se declaró.
 *
 * El flujo:
 *  1. RRHH descarga del ERP las liquidaciones del mes, todas en un PDF (o una
 *     por archivo) y las sube en Personas → Liquidaciones.
 *  2. La pantalla lee cada hoja **en el navegador**, encuentra el RUT del
 *     trabajador y el mes, separa las hojas de cada uno y muestra el resumen
 *     antes de guardar. Acá solo llega, por cada persona, su PDF ya separado.
 *  3. El guardia la ve en asistencia → «Mis liquidaciones» y firma que la
 *     recibió, con la misma regla que cualquier firma de la app.
 *
 * Una liquidación por persona y por mes. Si se vuelve a subir el mes, la
 * nueva reemplaza a la anterior y la recepción se borra: lo que el guardia
 * firmó fue otro papel.
 *
 * El permiso es `remuneraciones`, no `rrhh`: hay sueldo adentro, y desde el
 * 03-11-2026 las fichas y los sueldos son puertas distintas.
 */
import { buscar, primero, insertar, actualizar, borrar, anotar } from './datos.js';
import * as arch from './archivos.js';
import { revisarImagen } from './documentos.js';
import { ipDe, huellaDe } from './limite.js';

export const MIGRACION = '20261223170000_liquidaciones.sql';

/** Quién sube y quita (LIQUIDACIONES_SUBEN en wrangler.jsonc): Joaquín, desde
 *  el 23-12-2026. Los demás con permiso de sueldos solo miran. */
export const puedeSubir = (env, usuario) =>
  String(env.LIQUIDACIONES_SUBEN || '').split(',')
    .map((u) => u.trim().toLowerCase()).filter(Boolean)
    .includes(String(usuario || '').toLowerCase());
export const avisoMigracion = () =>
  `Falta aplicar la migración ${MIGRACION} en Supabase para usar las liquidaciones.`;

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
  'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const nombreMes = (periodo) => {
  const [a, m] = String(periodo).split('-').map(Number);
  return `${MESES[m - 1] || '?'} ${a}`;
};

/** «2026-11» → «2026-11-01», o null si no es un mes. */
export function mesValido(texto) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(texto || ''));
  if (!m) return null;
  const a = Number(m[1]), mes = Number(m[2]);
  if (a < 2020 || a > 2100 || mes < 1 || mes > 12) return null;
  return `${m[1]}-${m[2]}-01`;
}

export async function tablaLista(env) {
  try { await buscar(env, 'liquidaciones?select=id&limit=1'); return true; } catch { return false; }
}

const COLUMNAS = 'id,trabajador_id,periodo,archivo_bytes,paginas,liquido,subido_por,subido_en,'
  + 'visto_en,recibido_en';

/**
 * Lo de un mes para la pantalla de RRHH: quién tiene su liquidación, quién
 * la vio y quién firmó, y los activos que no tienen. Van también los meses
 * cargados, para el selector, y la lista de trabajadores con su RUT, que es
 * con lo que la pantalla reconoce cada hoja.
 */
export async function delMes(env, periodo) {
  const [filas, gente, meses] = await Promise.all([
    buscar(env, `liquidaciones?select=${COLUMNAS},trabajadores(nombre,rut,activo)`
      + `&periodo=eq.${periodo}&order=trabajador_id.asc`),
    buscar(env, 'trabajadores?select=id,nombre,rut,activo&order=nombre.asc'),
    buscar(env, 'liquidaciones?select=periodo&order=periodo.desc'),
  ]);
  const conLiq = new Set(filas.map((f) => f.trabajador_id));
  return {
    periodo: periodo.slice(0, 7),
    liquidaciones: filas.map((f) => ({
      ...f, periodo: f.periodo.slice(0, 7),
      nombre: f.trabajadores?.nombre || '—', rut: f.trabajadores?.rut || null, trabajadores: undefined,
    })).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    sin_liquidacion: gente.filter((t) => t.activo && !conLiq.has(t.id))
      .map((t) => ({ id: t.id, nombre: t.nombre, rut: t.rut })),
    meses: [...new Set(meses.map((m) => m.periodo.slice(0, 7)))],
    trabajadores: gente.map((t) => ({ id: t.id, nombre: t.nombre, rut: t.rut, activo: t.activo })),
  };
}

/**
 * Guarda la liquidación de una persona para un mes. Si ya había una, la
 * reemplaza y borra la recepción: el guardia firmó un papel que ya no está.
 */
export async function guardar(env, quien, { trabajadorId, periodo, bytes, liquido, paginas }) {
  const t = await primero(env, `trabajadores?select=id,nombre,rut&id=eq.${trabajadorId}`);
  if (!t) return { error: 'Ese trabajador no está en el registro', status: 404 };
  const reconocido = arch.reconocer(bytes);
  if (!reconocido || reconocido.tipo !== 'application/pdf') {
    return { error: 'La liquidación tiene que ser un PDF', status: 415 };
  }
  const ruta = `liquidaciones/${periodo.slice(0, 7)}/${t.id}-${crypto.randomUUID()}.pdf`;
  await arch.subir(env, ruta, bytes, 'application/pdf');

  const antes = await primero(env,
    `liquidaciones?select=id,archivo_ruta,recibido_en&trabajador_id=eq.${t.id}&periodo=eq.${periodo}`);
  const datos = {
    archivo_ruta: ruta, archivo_bytes: bytes.length,
    paginas: Number.isFinite(paginas) && paginas > 0 ? paginas : null,
    liquido: Number.isFinite(liquido) && liquido >= 0 ? Math.round(liquido) : null,
    subido_por: quien, subido_en: new Date().toISOString(),
    visto_en: null, recibido_en: null, recibido_firma: null, recibido_huella: null, recibido_agente: null,
  };
  let fila;
  try {
    if (antes) {
      [fila] = await actualizar(env, `liquidaciones?id=eq.${antes.id}`, datos);
    } else {
      [fila] = await insertar(env, 'liquidaciones', { trabajador_id: t.id, periodo, ...datos });
    }
  } catch (e) {
    await arch.borrar(env, ruta).catch(() => {});
    throw e;
  }
  if (antes?.archivo_ruta) await arch.borrar(env, antes.archivo_ruta).catch(() => {});
  await anotar(env, quien, 'liquidacion', fila?.id ?? null,
    antes ? 'reemplazó una liquidación' : 'cargó una liquidación',
    `${t.nombre} · ${nombreMes(periodo)}${antes?.recibido_en ? ' · tenía la recepción firmada' : ''}`);
  await cerrarTarea(env, quien, periodo.slice(0, 7));
  return { ok: true, id: fila?.id, reemplazo: Boolean(antes) };
}

export async function quitar(env, quien, id) {
  const f = await primero(env, `liquidaciones?select=id,archivo_ruta,periodo,trabajadores(nombre)&id=eq.${id}`);
  if (!f) return { error: 'Esa liquidación no está en el registro', status: 404 };
  await borrar(env, `liquidaciones?id=eq.${id}`);
  await arch.borrar(env, f.archivo_ruta).catch(() => {});
  await anotar(env, quien, 'liquidacion', id, 'quitó una liquidación',
    `${f.trabajadores?.nombre || ''} · ${nombreMes(f.periodo)}`);
  return { ok: true };
}

export async function fila(env, id) {
  return primero(env, `liquidaciones?select=id,trabajador_id,periodo,archivo_ruta,visto_en,`
    + `trabajadores(nombre,rut)&id=eq.${id}`);
}

/* ------------------------------------------------------- el recordatorio */
/*
 * Pedido de Joaquín el 23-12-2026: que algo le recuerde subirlas a comienzo
 * de cada mes. Son dos cosas, las dos solas:
 *  · En su Inicio, un aviso «Faltan las liquidaciones de …» desde el día 1
 *    hasta que las sube. No hay que marcar nada: se va cuando están.
 *  · Una tarea en «Mis tareas», que crea la pasada diaria (el cron de las
 *    8:00) si el mes anterior no está cargado, y que se cierra sola cuando
 *    se suben.
 */

/** El mes anterior al de hoy en Chile, como «2026-11». */
export function mesAnterior(ahora = new Date()) {
  const [a, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit' })
    .format(ahora).split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 2, 1));
  return d.toISOString().slice(0, 7);
}
const tituloTarea = (mes) => `Subir las liquidaciones de ${nombreMes(mes + '-01')}`;

/** ¿Falta subir el mes anterior? Solo para quien las sube. */
export async function pendiente(env, usuario) {
  if (!puedeSubir(env, usuario)) return { aplica: false };
  const mes = mesAnterior();
  const una = await primero(env, `liquidaciones?select=id&periodo=eq.${mes}-01`);
  return { aplica: true, mes, mes_nombre: nombreMes(mes + '-01'), falta: !una };
}

/** Cierra la tarea del mes, si hay una pendiente: las liquidaciones ya están. */
async function cerrarTarea(env, usuario, mes) {
  await actualizar(env, `tareas?para_usuario=eq.${encodeURIComponent(usuario)}`
    + `&titulo=eq.${encodeURIComponent(tituloTarea(mes))}&estado=eq.pendiente`, {
    estado: 'hecha', nota_cierre: 'Las liquidaciones ya están cargadas en adm.',
    cerrada_por: usuario, cerrada_en: new Date().toISOString(),
  }).catch(() => {});
}

/** La pasada diaria: crea la tarea si falta el mes, o la cierra si ya está. */
export async function recordar(env) {
  if (!(await tablaLista(env))) return { ok: false, motivo: 'sin migración' };
  const mes = mesAnterior();
  const quienes = String(env.LIQUIDACIONES_SUBEN || '').split(',').map((u) => u.trim()).filter(Boolean);
  const hay = await primero(env, `liquidaciones?select=id&periodo=eq.${mes}-01`);
  const hechas = [];
  for (const u of quienes) {
    if (hay) { await cerrarTarea(env, u, mes); continue; }
    const ya = await primero(env, `tareas?select=id&para_usuario=eq.${encodeURIComponent(u)}`
      + `&titulo=eq.${encodeURIComponent(tituloTarea(mes))}`);
    if (ya) continue;
    // Se la «pide» a sí mismo: es un recordatorio, y así no sale correo.
    await insertar(env, 'tareas', {
      titulo: tituloTarea(mes), para_usuario: u, pedida_por: u, prioridad: 'normal', estado: 'pendiente',
      detalle: 'Descargue del Sistema Contable las liquidaciones del mes y súbalas en '
        + 'Personas → Liquidaciones. Esta tarea se cierra sola cuando estén cargadas.',
    });
    await anotar(env, 'adm', 'tarea', null, 'recordó subir las liquidaciones', `${u} · ${nombreMes(mes + '-01')}`);
    hechas.push(u);
  }
  return { ok: true, mes, ya_cargadas: Boolean(hay), tareas: hechas };
}

/* ----------------------------------------------------------- el guardia */

/** Las del guardia, de la más nueva a la más vieja. */
export async function deGuardia(env, trabajadorId) {
  const filas = await buscar(env, `liquidaciones?select=id,periodo,paginas,liquido,subido_en,`
    + `visto_en,recibido_en&trabajador_id=eq.${trabajadorId}&order=periodo.desc&limit=24`);
  return filas.map((f) => ({ ...f, periodo: f.periodo.slice(0, 7), mes: nombreMes(f.periodo) }));
}

/** La primera vez que la abre queda anotado: «la vio» vale aunque no firme. */
export async function marcarVista(env, f) {
  if (f.visto_en) return;
  await actualizar(env, `liquidaciones?id=eq.${f.id}`, { visto_en: new Date().toISOString() })
    .catch(() => {});
}

/**
 * «Declaro haber revisado y recibido…»: el texto viene impreso en la
 * liquidación, y esto es la firma de esa línea. Misma regla que las demás
 * firmas de la app: trazo, confirmación de que la leyó, huella y navegador.
 */
export async function recibir(env, request, trabajador, id, cuerpo) {
  const f = await primero(env, `liquidaciones?select=id,trabajador_id,periodo,recibido_en&id=eq.${id}`);
  if (!f || f.trabajador_id !== trabajador.id) return { error: 'Esa liquidación no existe', status: 404 };
  if (f.recibido_en) return { error: 'Ya firmó la recepción de esta liquidación', status: 409 };
  const img = revisarImagen(cuerpo?.imagen);
  if (img.error) return { error: img.error, status: 400 };
  if (cuerpo?.leido !== true) return { error: 'Falta confirmar que revisó la liquidación', status: 400 };
  let huella = null;
  try { huella = await huellaDe(ipDe(request), env); } catch { /* no impide firmar */ }
  const ahora = new Date().toISOString();
  await actualizar(env, `liquidaciones?id=eq.${f.id}`, {
    recibido_en: ahora, recibido_firma: img.imagen, recibido_huella: huella,
    recibido_agente: (request.headers.get('user-agent') || '').slice(0, 300) || null,
    visto_en: ahora,
  });
  await anotar(env, trabajador.usuario, 'liquidacion', f.id, 'firmó la recepción de su liquidación',
    `${trabajador.nombre} · ${nombreMes(f.periodo)}`);
  return { ok: true, recibido_en: ahora };
}
