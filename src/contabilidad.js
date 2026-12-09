/**
 * Contabilidad. Pedido de Sebastián del 09-12-2026.
 *
 * La pantalla (public/contabilidad.html) la abre el permiso `facturacion`, el
 * mismo de Cobranza. Muestra lo que dice el Sistema Contable de GLOBSEG SPA:
 * el resumen para gerencia (banco, próximo cobro, ingresos contra gastos,
 * combustible y mantención), el flujo de caja con su proyección, el balance,
 * el estado de resultados, los deudores y los proveedores.
 *
 * Las cifras no se guardan acá: se leen del Sistema Contable al abrir, con su
 * API de solo lectura (https://api.sistemacontable.cl/v1). La credencial es un
 * token del Sistema Contable que vive como secreto del Worker, SC_API_TOKEN,
 * nunca en el código ni en el navegador. La empresa (43) va en wrangler.jsonc.
 * Ver COMO-ACTIVAR-CONTABILIDAD.md.
 *
 * Lo único que se guarda en la base es lo que la oficina decide en el flujo de
 * caja: qué cuenta es gasto fijo y cuál variable, y las provisiones escritas a
 * mano. Va en la tabla `contabilidad_config` (una fila por clave). Mientras la
 * migración no esté aplicada, la pantalla funciona igual y lo guarda en el
 * navegador de cada uno, y lo dice.
 *
 * El Sistema Contable admite 120 consultas por minuto. Abrir la pantalla
 * cuesta unas 17, así que la respuesta se guarda 10 minutos en la caché del
 * Worker: varias personas mirando a la vez no lo agotan. «Actualizar» se
 * salta la caché.
 */

import { buscar, primero, insertar, actualizar, anotar } from './datos.js';

/** Un problema con el Sistema Contable, con el mensaje ya escrito para quien
 *  lo lee en pantalla. No es ErrorDatos: ese dice «la base de datos rechazó»,
 *  y acá la base no tiene nada que ver. */
export class ErrorContable extends Error {
  constructor(mensaje, status = 502) { super(mensaje); this.status = status; }
}

export const MIGRACION = '20261209170000_contabilidad_config.sql';
const BASE_DEFECTO = 'https://api.sistemacontable.cl/v1';
const CACHE_SEGUNDOS = 600;

/** Hoy en Chile: después de las 21:00 la fecha UTC ya es mañana. */
const hoyChile = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());

const ultimoDia = (ym) => new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
const sumarMes = (ym, k) => {
  let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + k;
  while (m > 12) { m -= 12; y++; }
  while (m < 1) { m += 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
};

export const configurada = (env) => !!(env.SC_API_TOKEN && String(env.SC_API_TOKEN).trim());
const empresaDe = (env) => Number(env.SC_EMPRESA) || 43;

/** Una consulta al Sistema Contable. Un 429 se espera una vez y se reintenta. */
async function sc(env, ruta, params = {}) {
  const base = String(env.SC_API_URL || BASE_DEFECTO).replace(/\/+$/, '');
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
  const url = `${base}/empresas/${empresaDe(env)}${ruta}${qs.toString() ? '?' + qs : ''}`;
  for (let intento = 0; intento < 2; intento++) {
    const r = await fetch(url, {
      headers: { authorization: 'Bearer ' + String(env.SC_API_TOKEN).trim(), accept: 'application/json' },
    });
    if (r.status === 429 && intento === 0) {
      const espera = Math.min(Number(r.headers.get('retry-after')) || 2, 6);
      await new Promise((ok) => setTimeout(ok, espera * 1000));
      continue;
    }
    const texto = await r.text();
    let datos = null;
    try { datos = texto ? JSON.parse(texto) : null; } catch { datos = null; }
    if (r.status === 401 || r.status === 403) {
      throw new ErrorContable('El Sistema Contable rechazó el token (SC_API_TOKEN): puede haber vencido o no tener acceso a la empresa.', 502);
    }
    if (r.status === 429) throw new ErrorContable('El Sistema Contable pidió esperar: hubo muchas consultas seguidas. Intente en un minuto.', 503);
    if (!r.ok) throw new ErrorContable(`El Sistema Contable respondió ${r.status}${datos?.error ? ': ' + datos.error : ''}`, 502);
    return datos;
  }
  throw new ErrorContable('El Sistema Contable no respondió', 502);
}

/**
 * Las listas vienen dentro de un objeto con nombres que cambian por informe, y
 * la documentación de la API no los fija («una tabla: lista de filas con
 * siempre las mismas columnas»). Se acepta la lista en la raíz, bajo varios
 * nombres conocidos, o como columnas + filas de arreglos, que se arman como
 * objetos. Si nada calza, se toma la primera lista de objetos que traiga.
 */
const CONTENEDORES = ['cuentas', 'filas', 'datos', 'items', 'saldos', 'lineas', 'documentos', 'rows', 'data', 'resultado', 'tabla'];
function lista(d, ...claves) {
  if (Array.isArray(d)) return comoObjetos(d, null);
  if (!d || typeof d !== 'object') return [];
  const cols = d.columnas || d.columns || d.campos || null;
  for (const k of [...claves, ...CONTENEDORES]) {
    if (Array.isArray(d[k])) return comoObjetos(d[k], cols);
    if (d[k] && typeof d[k] === 'object' && !Array.isArray(d[k])) {
      const dentro = lista(d[k]);
      if (dentro.length) return dentro;
    }
  }
  for (const v of Object.values(d)) {
    if (Array.isArray(v) && v.length && typeof v[0] === 'object') return comoObjetos(v, cols);
  }
  return [];
}
function comoObjetos(filas, cols) {
  if (!filas.length || !Array.isArray(filas[0])) return filas;
  const nombres = (cols || []).map((c) => (typeof c === 'string' ? c : c?.nombre || c?.name || c?.campo || ''));
  return filas.map((f) => Object.fromEntries(f.map((v, i) => [nombres[i] || `c${i}`, v])));
}

/** Lee un campo de una fila sin importar mayúsculas, tildes ni guiones. */
const llave = (k) => String(k).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
function campo(fila, ...alias) {
  if (!fila || typeof fila !== 'object') return undefined;
  for (const a of alias) if (fila[a] !== undefined) return fila[a];
  const mapa = {};
  for (const k of Object.keys(fila)) mapa[llave(k)] = fila[k];
  for (const a of alias) if (mapa[llave(a)] !== undefined) return mapa[llave(a)];
  return undefined;
}
const num = (v) => {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
/** Una fila de saldos, con los nombres que use la API. */
const filaSaldo = (cu) => ({
  codigo: String(campo(cu, 'codigo', 'cuenta', 'codigoCuenta', 'cuentaCodigo', 'cod', 'numeroCuenta') ?? '').trim(),
  nombre: String(campo(cu, 'nombre', 'nombreCuenta', 'cuentaNombre', 'descripcion', 'glosa') ?? '').trim(),
  debe: num(campo(cu, 'debe', 'debitos', 'debito', 'cargos')),
  haber: num(campo(cu, 'haber', 'creditos', 'credito', 'abonos')),
  saldoFinal: num(campo(cu, 'saldoFinal', 'saldo', 'saldoActual', 'saldoCierre')),
});

/** Para el diagnóstico: la forma de una respuesta, sin ningún monto. */
function forma(d) {
  if (Array.isArray(d)) return { tipo: 'lista', largo: d.length, fila: d[0] && typeof d[0] === 'object' ? (Array.isArray(d[0]) ? 'arreglo' : Object.keys(d[0])) : typeof d[0] };
  if (d && typeof d === 'object') return { tipo: 'objeto', claves: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Array.isArray(v) ? forma(v) : (v && typeof v === 'object' ? Object.keys(v) : typeof v)])) };
  return { tipo: typeof d };
}

/** Corre las tareas de a `n` a la vez: el límite es por minuto, no por segundo,
 *  pero 17 consultas juntas desde la misma IP es justo lo que se quiere evitar. */
async function deA(n, tareas) {
  const res = new Array(tareas.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tareas.length) }, async () => {
    while (i < tareas.length) { const k = i++; res[k] = await tareas[k](); }
  }));
  return res;
}

/** Los documentos con saldo de una cuenta, uno por documento (cliente + tipo + número). */
function documentos(filas) {
  const porDoc = new Map();
  for (const f of filas) {
    const k = `${f.auxiliarCodigo}|${f.tipoReferencia}|${f.numeroReferencia}`;
    const d = porDoc.get(k) || { aux: f.auxiliarCodigo, rut: f.auxiliarRut || '', nombre: String(f.auxiliarNombre || '').trim(),
      tipo: f.nombreReferencia || '', numero: f.numeroReferencia, fecha: null, saldo: 0 };
    if (f.esDocumentoPadre && !d.fecha) d.fecha = f.fechaComprobante || null;
    if (!d.fecha && f.fechaComprobante) d.fecha = f.fechaComprobante;
    d.saldo = Number(f.saldo) || 0;            // el saldo del documento es el de su última fila
    porDoc.set(k, d);
  }
  return [...porDoc.values()].filter((d) => d.saldo !== 0);
}

/** Todo lo que la pantalla necesita, en una sola respuesta. */
export async function datos(env, { anio, refrescar } = {}) {
  const hoy = hoyChile();
  const y = Number(anio) || +hoy.slice(0, 4);
  const corte = y < +hoy.slice(0, 4) ? `${y}-12-31` : hoy;
  const cym = corte.slice(0, 7);

  const clave = new Request(`https://cache.contabilidad.local/datos/${empresaDe(env)}/${y}/${corte}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache && !refrescar) {
    const guardado = await cache.match(clave).catch(() => null);
    if (guardado) return { ...(await guardado.json()), desde_cache: true };
  }

  // Los meses del año hasta hoy, y además los tres anteriores al mes en curso
  // (en enero el promedio de la proyección necesita octubre a diciembre).
  const meses = new Set();
  for (let m = 1; m <= +cym.slice(5, 7); m++) meses.add(`${y}-${String(m).padStart(2, '0')}`);
  for (let k = 1; k <= 3; k++) meses.add(sumarMes(cym, -k));
  const lm = [...meses].sort();

  const tareas = [
    ...lm.map((m) => () => sc(env, '/saldos', { desde: `${m}-01`, hasta: m === cym ? corte : `${m}-${ultimoDia(m)}` })),
    () => sc(env, '/saldos', { desde: `${y}-01-01`, hasta: corte }),
    () => sc(env, '/estado-resultados', { periodo: y, fechaCorte: corte }),
    () => sc(env, '/analisis-auxiliares', { cuenta: '110501', fechaCorte: corte, soloConSaldo: 'true' }),
    () => sc(env, '/analisis-auxiliares', { cuenta: '210701', fechaCorte: corte, soloConSaldo: 'true' }),
  ];
  const r = await deA(4, tareas);
  const n = lm.length;

  const mov = {}, banco = {}, caja = {}, nombres = {};
  let bancoAnt = null, cajaAnt = null;
  lm.forEach((m, i) => {
    const cuentas = lista(r[i], 'cuentas', 'filas');
    const fila = {};
    let b = null, c = null;
    for (const cru of cuentas) {
      const cu = filaSaldo(cru), cod = cu.codigo;
      if (cod === '110102') b = cu.saldoFinal;
      if (cod === '110101') c = cu.saldoFinal;
      if (!/^[45]\d+$/.test(cod)) continue;
      const v = cod[0] === '4' ? cu.haber - cu.debe : -(cu.debe - cu.haber);
      if (v) fila[cod] = v;
      nombres[cod] = cu.nombre;
    }
    mov[m] = fila;
    // Un mes sin movimientos en el banco no lo trae: su saldo es el del mes anterior.
    banco[m] = b ?? bancoAnt ?? 0; caja[m] = c ?? cajaAnt ?? 0;
    bancoAnt = banco[m]; cajaAnt = caja[m];
  });

  const anual = lista(r[n], 'cuentas', 'filas').map(filaSaldo)
    .map((cu) => ({ c: cu.codigo, n: cu.nombre, s: cu.saldoFinal }))
    .filter((x) => /^\d+$/.test(x.c) && x.s !== 0);

  const er = lista(r[n + 1], 'filas', 'lineas');

  const out = {
    empresa: r[n]?.empresa || { id: empresaDe(env) },
    anio: y, corte, generado: new Date().toISOString(),
    mov, banco, caja, nombres,
    balance: anual,
    er,
    deudores: documentos(lista(r[n + 2], 'filas', 'documentos')),
    proveedores: documentos(lista(r[n + 3], 'filas', 'documentos')),
  };
  // Si los saldos llegaron y no se pudo leer ninguna cuenta, la API cambió de
  // forma: se devuelve cómo vino (solo nombres de campos, ningún monto) para
  // poder corregir la lectura, y no se guarda en caché.
  if (!anual.length) {
    out.diagnostico = { saldos_anual: forma(r[n]), saldos_mes: forma(r[n - 1]) };
    return out;
  }
  if (cache) {
    await cache.put(clave, new Response(JSON.stringify(out), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_SEGUNDOS}` },
    })).catch(() => {});
  }
  return out;
}

// ---------------------------------------------------------------- lo que decide la oficina
export async function tablaLista(env) {
  try {
    await buscar(env, 'contabilidad_config?select=clave&limit=1');
    return true;
  } catch {
    return false;
  }
}

const TIPOS = ['F', 'V', 'X'];
const TIPOS_PROV = ['F', 'V', 'I'];

/** Lo que llega del navegador se revisa entero: códigos, tipos, montos y largos. */
function limpiarFlujo(c) {
  const clasificacion = {};
  for (const [k, v] of Object.entries(c?.clasificacion || {})) {
    if (/^\d{4,10}$/.test(k) && TIPOS.includes(v)) clasificacion[k] = v;
  }
  const provisiones = [];
  for (const x of Array.isArray(c?.provisiones) ? c.provisiones.slice(0, 300) : []) {
    const monto = Math.round(Number(x?.monto));
    if (!(monto > 0) || monto > 1e12) continue;
    if (!/^\d{4}-\d{2}$/.test(String(x?.mes || ''))) continue;
    const p = {
      id: String(x.id || '').replace(/[^\w-]/g, '').slice(0, 40) || ('p' + Date.now().toString(36)),
      nombre: String(x.nombre || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      mes: x.mes, monto, rep: x.rep === true,
    };
    if (x.cuenta && /^\d{4,10}$/.test(String(x.cuenta))) p.cuenta = String(x.cuenta);
    else if (TIPOS_PROV.includes(x.tipo)) p.tipo = x.tipo;
    else continue;
    provisiones.push(p);
  }
  return { clasificacion, provisiones };
}

export async function leerFlujo(env) {
  const f = await primero(env, 'contabilidad_config?select=valor,actualizado_por,actualizado_en&clave=eq.flujo');
  const v = limpiarFlujo(f?.valor || {});
  return { ...v, actualizado_por: f?.actualizado_por || null, actualizado_en: f?.actualizado_en || null };
}

export async function guardarFlujo(env, quien, cuerpo) {
  const valor = limpiarFlujo(cuerpo);
  const campos = { valor, actualizado_por: quien, actualizado_en: new Date().toISOString() };
  const hechos = await actualizar(env, 'contabilidad_config?clave=eq.flujo', campos);
  if (!Array.isArray(hechos) || !hechos.length) await insertar(env, 'contabilidad_config', { clave: 'flujo', ...campos });
  await anotar(env, quien, 'contabilidad', null, 'flujo_caja',
    `${Object.keys(valor.clasificacion).length} cuentas reclasificadas, ${valor.provisiones.length} provisiones`);
  return valor;
}
