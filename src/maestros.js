/**
 * Clientes y proveedores (Registros). Lo pidió Sebastián el 07-12-2026.
 *
 * Una sola lógica para las dos hojas: lo único que cambia es la tabla. El
 * resto —qué se guarda, cómo se revisa el RUT, la importación desde el sistema
 * contable— es igual, y tenerlo dos veces haría que tarde o temprano se
 * separaran.
 *
 *  · El RUT se guarda con puntos y guión (12.345.678-9) y no se repite: se
 *    compara sin puntos, sin guión y con la K mayúscula (src/rut.js), y la
 *    base lo ataja además con un índice único por si dos personas crean el
 *    mismo cliente a la vez.
 *  · No se borra: se desactiva. Un cliente tiene servicios, instalaciones y
 *    órdenes de compra colgando, y borrarlo dejaría esas filas huérfanas.
 *  · Importar es «crear o completar»: si el RUT (o el nombre, cuando la fila
 *    no trae RUT) ya está, se rellenan los datos que faltan sin pisar lo que
 *    alguien ya corrigió a mano en el panel.
 *
 * Lo abre el permiso `maestros`. La nota de venta además crea clientes con
 * `crearDesdeNota`, para lo que basta tener facturación.
 */

import { buscar, primero, insertar, actualizar, anotar, ErrorDatos } from './datos.js';
import { normalizarRut, dvCorrecto, formatearRut } from './rut.js';

export const MIGRACION = '20261207200000_clientes_proveedores.sql';

export const TIPOS = {
  clientes:    { tabla: 'clientes',    uno: 'cliente',   entidad: 'cliente' },
  proveedores: { tabla: 'proveedores', uno: 'proveedor', entidad: 'proveedor' },
};

const CAMPOS = ['nombre', 'rut', 'giro', 'contacto', 'telefono', 'email', 'condicion_pago'];
const MAX_IMPORTAR = 3000;

export async function tablaLista(env) {
  try {
    await buscar(env, 'proveedores?select=id&limit=1');
    await buscar(env, 'clientes?select=giro,condicion_pago&limit=1');
    return true;
  } catch {
    return false;
  }
}

const texto = (v, max = 200) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const claveNombre = (s) => sinTildes(s).toLowerCase().replace(/\s+/g, ' ').trim();

/** Revisa y limpia un registro. `parcial` deja pasar campos ausentes (para editar). */
function revisar(c, { parcial = false } = {}) {
  const v = {};
  for (const k of CAMPOS) {
    if (parcial && !(k in c)) continue;
    v[k] = texto(c[k], k === 'nombre' || k === 'giro' ? 200 : 120);
  }
  if (!parcial || 'nombre' in c) {
    if (!v.nombre) return { error: 'Falta la razón social' };
  }
  if (v.rut) {
    const r = normalizarRut(v.rut);
    if (!r) return { error: `«${v.rut}» no tiene forma de RUT` };
    if (!dvCorrecto(r)) return { error: `El RUT ${formatearRut(r)} no es válido: revise el dígito verificador` };
    v.rut = formatearRut(r);
  }
  if (v.email) {
    v.email = v.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) return { error: `El correo «${v.email}» no es válido` };
  }
  return { valores: v };
}

/** Un choque con los índices únicos llega de la base como 23505. */
function repetido(e, uno) {
  if (e instanceof ErrorDatos && e.detalle?.code === '23505') {
    const enRut = /rut/i.test(e.detalle?.message || '') || /rut/i.test(e.detalle?.details || '');
    return { error: enRut ? `Ya hay un ${uno} con ese RUT` : `Ya hay un ${uno} con esa razón social`, status: 409 };
  }
  throw e;
}

export async function listar(env, tipo) {
  const { tabla } = TIPOS[tipo];
  const filas = await buscar(env, `${tabla}?select=*&order=nombre.asc&limit=5000`);
  return { registros: filas };
}

async function buscarDuplicado(env, tabla, v, distintoDe = null) {
  const todos = await buscar(env, `${tabla}?select=id,nombre,rut`);
  const r = v.rut ? normalizarRut(v.rut) : null;
  return todos.find((x) => x.id !== distintoDe && (
    (r && normalizarRut(x.rut) === r) || (v.nombre && claveNombre(x.nombre) === claveNombre(v.nombre))));
}

export async function crear(env, quien, tipo, c, origen = 'panel') {
  const { tabla, uno, entidad } = TIPOS[tipo];
  const r = revisar(c);
  if (r.error) return { error: r.error, status: 400 };
  const dup = await buscarDuplicado(env, tabla, r.valores);
  if (dup) {
    return { error: `Ya está en el registro: ${dup.nombre}${dup.rut ? ' · ' + dup.rut : ''}`, status: 409, existente: dup };
  }
  let creado;
  try {
    [creado] = await insertar(env, tabla, { ...r.valores, activo: true, creado_por: quien, origen });
  } catch (e) {
    return repetido(e, uno);
  }
  await anotar(env, quien, entidad, creado.id, `creó un ${uno}`,
    [creado.nombre, creado.rut].filter(Boolean).join(' · '));
  return { registro: creado };
}

export async function editar(env, quien, tipo, id, c) {
  const { tabla, uno, entidad } = TIPOS[tipo];
  const actual = await primero(env, `${tabla}?select=*&id=eq.${id}`);
  if (!actual) return { error: `Ese ${uno} no está en el registro`, status: 404 };
  const r = revisar(c, { parcial: true });
  if (r.error) return { error: r.error, status: 400 };
  const cambios = { ...r.valores };
  if (typeof c.activo === 'boolean') cambios.activo = c.activo;
  if (!Object.keys(cambios).length) return { registro: actual };
  const dup = await buscarDuplicado(env, tabla, { ...actual, ...cambios }, id);
  if (dup) return { error: `Ya está en el registro: ${dup.nombre}${dup.rut ? ' · ' + dup.rut : ''}`, status: 409 };
  try {
    await actualizar(env, `${tabla}?id=eq.${id}`, { ...cambios, actualizado_en: new Date().toISOString() });
  } catch (e) {
    return repetido(e, uno);
  }
  const que = 'activo' in cambios && Object.keys(cambios).length === 1
    ? (cambios.activo ? `reactivó un ${uno}` : `desactivó un ${uno}`)
    : `corrigió un ${uno}`;
  await anotar(env, quien, entidad, id, que, actual.nombre);
  return { registro: await primero(env, `${tabla}?select=*&id=eq.${id}`) };
}

/**
 * Carga una lista (la del sistema contable, o cualquier planilla) de una vez.
 * Cada fila: crear si no está, completar lo que falta si ya está. Devuelve
 * cuántas se crearon, cuántas se completaron, cuántas ya estaban iguales y
 * cuáles no se pudieron cargar y por qué, para mostrarlas en la pantalla.
 */
export async function importar(env, quien, tipo, filas) {
  const { tabla, uno, entidad } = TIPOS[tipo];
  if (!Array.isArray(filas) || !filas.length) return { error: 'La lista llegó vacía', status: 400 };
  if (filas.length > MAX_IMPORTAR) return { error: `Son más de ${MAX_IMPORTAR} filas: divídala en partes`, status: 413 };

  const existentes = await buscar(env, `${tabla}?select=*`);
  const porRut = new Map(), porNombre = new Map();
  const indexar = (x) => {
    const r = normalizarRut(x.rut);
    if (r) porRut.set(r, x);
    porNombre.set(claveNombre(x.nombre), x);
  };
  existentes.forEach(indexar);

  const resultado = { creados: 0, completados: 0, iguales: 0, errores: [] };
  const nuevos = [];
  for (let i = 0; i < filas.length; i++) {
    const r = revisar(filas[i] || {});
    if (r.error) { resultado.errores.push({ fila: i + 1, nombre: texto(filas[i]?.nombre) || '', error: r.error }); continue; }
    const v = r.valores;
    const ya = (v.rut && porRut.get(normalizarRut(v.rut))) || porNombre.get(claveNombre(v.nombre));
    if (ya) {
      // Solo se rellena lo vacío: lo que alguien ya corrigió en el panel manda.
      const faltan = {};
      for (const k of CAMPOS) if (k !== 'nombre' && v[k] && !ya[k]) faltan[k] = v[k];
      if (!Object.keys(faltan).length) { resultado.iguales++; continue; }
      if (ya.id) {
        try {
          await actualizar(env, `${tabla}?id=eq.${ya.id}`, { ...faltan, actualizado_en: new Date().toISOString() });
        } catch (e) {
          const m = repetido(e, uno);
          resultado.errores.push({ fila: i + 1, nombre: v.nombre, error: m.error });
          continue;
        }
      }
      Object.assign(ya, faltan);
      indexar(ya);
      resultado.completados++;
      continue;
    }
    const fila = { ...v, activo: true, creado_por: quien, origen: 'importado' };
    nuevos.push(fila);
    indexar(fila);   // una fila repetida más abajo en la misma lista no se crea dos veces
  }

  // De a 200 para no mandar un cuerpo enorme; si un grupo choca, se reintenta fila por fila.
  for (let i = 0; i < nuevos.length; i += 200) {
    const grupo = nuevos.slice(i, i + 200);
    try {
      await insertar(env, tabla, grupo);
      resultado.creados += grupo.length;
    } catch (e) {
      if (!(e instanceof ErrorDatos)) throw e;
      for (const fila of grupo) {
        try { await insertar(env, tabla, fila); resultado.creados++; }
        catch (e2) {
          const m = e2 instanceof ErrorDatos && e2.detalle?.code === '23505' ? repetido(e2, uno).error : (e2.message || 'Error');
          resultado.errores.push({ fila: null, nombre: fila.nombre, error: m });
        }
      }
    }
  }

  await anotar(env, quien, entidad, null, `importó ${tipo}`,
    `${resultado.creados} nuevos · ${resultado.completados} completados · ${resultado.errores.length} con error`);
  return resultado;
}

/**
 * La nota de venta crea al cliente si no está. Busca por RUT; si lo encuentra
 * sin RUT por nombre, se lo pone. Devuelve el cliente para que la nota quede
 * ligada a él.
 */
export async function crearDesdeNota(env, quien, c) {
  const r = revisar(c);
  if (r.error) return { error: r.error, status: 400 };
  if (!r.valores.rut) return { error: 'Falta el RUT del cliente', status: 400 };
  const dup = await buscarDuplicado(env, 'clientes', r.valores);
  if (dup) {
    if (!dup.rut) {
      await actualizar(env, `clientes?id=eq.${dup.id}`, { rut: r.valores.rut, actualizado_en: new Date().toISOString() });
      await anotar(env, quien, 'cliente', dup.id, 'le puso el RUT a un cliente desde una nota de venta', `${dup.nombre} · ${r.valores.rut}`);
    }
    return { registro: await primero(env, `clientes?select=*&id=eq.${dup.id}`), creado: false };
  }
  const res = await crear(env, quien, 'clientes', r.valores, 'nota_venta');
  return res.error ? res : { ...res, creado: true };
}
