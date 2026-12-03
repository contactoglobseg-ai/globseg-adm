/**
 * Órdenes de compra. Lo pidió la oficina el 03-12-2026.
 *
 * Dos listas en el mismo apartado:
 *
 *  · **Emitidas**: las que GLOBSEG le hace a un proveedor. Nacen «por
 *    aprobar», y solo las cuentas de OC_APRUEBAN (wrangler.jsonc: José y
 *    Joaquín) las aprueban o las rechazan. Una rechazada se corrige y vuelve a
 *    quedar por aprobar. Una aprobada ya no se edita: lo que se mandó al
 *    proveedor es lo que se aprobó. El número lo pone el sistema, correlativo.
 *  · **Recibidas**: las que manda un cliente para poder facturarle. No pasan
 *    por aprobación —el cliente ya la aprobó— y el número es el del cliente.
 *
 * A cada una se le adjunta su PDF y se le anotan las facturas que la cubren.
 * Una orden puede tener varias facturas, así que «por facturar» es el total
 * menos lo facturado. No se puede facturar más que el total: lo revisa este
 * archivo para dar un mensaje claro, y la base (un trigger) para que dos
 * personas a la vez no se pasen.
 *
 * La abren Joaquín, José, Sebastián y vislaj con el permiso `compras`.
 */

import { buscar, primero, insertar, actualizar, borrar, anotar, ErrorDatos } from './datos.js';
import * as arch from './archivos.js';

export const MIGRACION = '20261203150000_ordenes_compra.sql';

export async function tablaLista(env) {
  try {
    await buscar(env, 'ordenes_compra?select=id&limit=1');
    return true;
  } catch {
    return false;
  }
}

/** Quiénes aprueban las emitidas. */
export function aprobadores(env) {
  return String(env.OC_APRUEBAN || '').split(',').map((s) => s.trim()).filter(Boolean);
}
const aprueba = (env, quien) => aprobadores(env).includes(quien);

const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const texto = (v, max = 500) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const largo = (v, max = 4000) => {
  const s = String(v ?? '').replace(/\r/g, '').trim();
  return s ? s.slice(0, max) : null;
};
/** Un monto en pesos: acepta «1.234.567» o «1234567». */
const pesos = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : NaN;
  const s = String(v ?? '').replace(/[$\s.]/g, '').replace(',', '.');
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : NaN;
};
const entero = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const SELECT = 'select=*,clientes(nombre),instalaciones(nombre),oc_facturas(*)';

/** Lo que la pantalla necesita de cada orden: sus sumas ya hechas. */
function conSumas(oc) {
  const facturas = (oc.oc_facturas || []).sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  const facturado = facturas.reduce((s, f) => s + Number(f.monto), 0);
  const pagado = facturas.filter((f) => f.pagada_en).reduce((s, f) => s + Number(f.monto), 0);
  const { oc_facturas, clientes, instalaciones, archivo_ruta, ...resto } = oc;
  return {
    ...resto,
    cliente: clientes?.nombre || null,
    instalacion: instalaciones?.nombre || null,
    tiene_archivo: !!archivo_ruta,
    facturas,
    facturado,
    pagado,
    por_facturar: Number(oc.monto_total) - facturado,
  };
}

export async function listar(env, quien) {
  const [ordenes, cuentas, clientes, instalaciones] = await Promise.all([
    buscar(env, `ordenes_compra?${SELECT}&order=fecha.desc,id.desc&limit=1000`),
    buscar(env, 'usuarios?select=usuario,nombre'),
    buscar(env, 'clientes?select=id,nombre,rut&activo=is.true&order=nombre.asc'),
    buscar(env, 'instalaciones?select=id,nombre&activa=is.true&order=nombre.asc'),
  ]);
  return {
    ordenes: ordenes.map(conSumas),
    clientes,
    instalaciones: instalaciones.filter((i) => !/prueba/i.test(i.nombre || '')),
    // Para mostrar «José Garrido Huinca» y no «jgarridoh». Solo nombre y usuario.
    nombres: Object.fromEntries(cuentas.map((u) => [u.usuario, u.nombre])),
    aprobadores: aprobadores(env),
    puedo_aprobar: aprueba(env, quien),
  };
}

async function una(env, id) {
  const oc = await primero(env, `ordenes_compra?${SELECT}&id=eq.${id}`);
  return oc ? conSumas(oc) : null;
}

/** El siguiente número de las emitidas: OC-0001, OC-0002… */
async function siguienteNumero(env) {
  const filas = await buscar(env, 'ordenes_compra?select=numero&tipo=eq.emitida');
  const max = filas.reduce((m, f) => {
    const n = Number(String(f.numero).replace(/^OC-/, ''));
    return Number.isInteger(n) && n > m ? n : m;
  }, 0);
  return `OC-${String(max + 1).padStart(4, '0')}`;
}

/** Revisa y limpia lo que viene del formulario. */
async function revisar(env, tipo, c, actual = null) {
  const v = {};
  const fecha = c.fecha ?? actual?.fecha;
  if (!esFecha(fecha)) return { error: 'Falta la fecha de la orden', status: 400 };
  v.fecha = fecha;

  v.cliente_id = null;
  if (tipo === 'recibida' && entero(c.cliente_id)) {
    const cli = await primero(env, `clientes?select=id,nombre,rut&id=eq.${entero(c.cliente_id)}`);
    if (!cli) return { error: 'Ese cliente no está en el registro', status: 404 };
    v.cliente_id = cli.id;
    v.contraparte = cli.nombre;
    v.contraparte_rut = texto(c.contraparte_rut, 20) || cli.rut || null;
  } else {
    v.contraparte = texto(c.contraparte, 200);
    v.contraparte_rut = texto(c.contraparte_rut, 20);
  }
  if (!v.contraparte) {
    return { error: tipo === 'emitida' ? 'Falta el proveedor' : 'Falta el cliente', status: 400 };
  }

  if (tipo === 'recibida') {
    v.numero = texto(c.numero, 60);
    if (!v.numero) return { error: 'Falta el número de la orden del cliente', status: 400 };
  }

  v.instalacion_id = entero(c.instalacion_id);
  if (v.instalacion_id) {
    const i = await primero(env, `instalaciones?select=id&id=eq.${v.instalacion_id}`);
    if (!i) return { error: 'Esa instalación no está en el catálogo', status: 404 };
  }

  v.detalle = largo(c.detalle);
  if (tipo === 'emitida' && !v.detalle) return { error: 'Escriba qué se está comprando', status: 400 };
  v.observacion = largo(c.observacion, 2000);

  v.monto_neto = pesos(c.monto_neto);
  v.monto_total = pesos(c.monto_total);
  if (!Number.isFinite(v.monto_neto) || v.monto_neto < 0) return { error: 'Falta el monto neto', status: 400 };
  if (!Number.isFinite(v.monto_total) || v.monto_total <= 0) return { error: 'Falta el monto total', status: 400 };
  if (v.monto_total < v.monto_neto) {
    return { error: 'El total no puede ser menor que el neto', status: 400 };
  }
  if (actual && v.monto_total < actual.facturado) {
    return { error: `Ya hay $${actual.facturado.toLocaleString('es-CL')} facturados: `
                    + 'el total no puede quedar por debajo de eso', status: 409 };
  }
  return { valores: v };
}

/** Un número repetido llega de la base como violación de la clave única. */
function repetido(e, numero) {
  if (e instanceof ErrorDatos && e.detalle?.code === '23505') {
    return { error: `Ya hay una orden N° ${numero} de esa misma contraparte`, status: 409 };
  }
  throw e;
}

export async function crear(env, quien, c) {
  const tipo = c.tipo === 'recibida' ? 'recibida' : 'emitida';
  const r = await revisar(env, tipo, c);
  if (r.error) return r;
  const fila = {
    ...r.valores, tipo, creado_por: quien,
    estado: tipo === 'emitida' ? 'por_aprobar' : 'vigente',
  };
  let creada;
  // Dos emitidas creadas al mismo tiempo podrían sacar el mismo número; la
  // clave única lo ataja y se reintenta con el siguiente.
  for (let intento = 0; intento < 3; intento++) {
    if (tipo === 'emitida') fila.numero = await siguienteNumero(env);
    try {
      [creada] = await insertar(env, 'ordenes_compra', fila);
      break;
    } catch (e) {
      if (tipo === 'emitida' && e instanceof ErrorDatos && e.detalle?.code === '23505' && intento < 2) continue;
      return repetido(e, fila.numero);
    }
  }
  await anotar(env, quien, 'orden_compra', creada.id,
    tipo === 'emitida' ? 'emitió una orden de compra' : 'registró una orden de compra de cliente',
    `${creada.numero} · ${creada.contraparte} · $${Number(creada.monto_total).toLocaleString('es-CL')}`);
  return { orden: await una(env, creada.id) };
}

export async function editar(env, quien, id, c) {
  const actual = await una(env, id);
  if (!actual) return { error: 'Esa orden no está en el registro', status: 404 };
  if (actual.estado === 'anulada') return { error: 'La orden está anulada', status: 409 };
  if (actual.tipo === 'emitida' && actual.estado === 'aprobada') {
    return { error: 'Una orden aprobada ya no se edita: es la que se mandó al proveedor. '
                    + 'Si hay que cambiarla, anúlela y emita otra.', status: 409 };
  }
  const r = await revisar(env, actual.tipo, c, actual);
  if (r.error) return r;
  const cambios = { ...r.valores, actualizado_en: new Date().toISOString() };
  // Corregir una rechazada la manda de nuevo a aprobación.
  if (actual.tipo === 'emitida' && actual.estado === 'rechazada') {
    Object.assign(cambios, { estado: 'por_aprobar', motivo: null, aprobado_por: null, aprobado_en: null });
  }
  try {
    await actualizar(env, `ordenes_compra?id=eq.${id}`, cambios);
  } catch (e) {
    return repetido(e, cambios.numero || actual.numero);
  }
  await anotar(env, quien, 'orden_compra', id, 'corrigió una orden de compra',
    actual.estado === 'rechazada' ? `${actual.numero} (vuelve a aprobación)` : actual.numero);
  return { orden: await una(env, id) };
}

/** Aprobar, rechazar o anular. */
export async function cambiarEstado(env, quien, id, accion, motivo) {
  const oc = await una(env, id);
  if (!oc) return { error: 'Esa orden no está en el registro', status: 404 };
  const m = texto(motivo, 500);
  let cambios;

  if (accion === 'aprobar' || accion === 'rechazar') {
    if (oc.tipo !== 'emitida') return { error: 'Las órdenes de clientes no se aprueban acá', status: 409 };
    if (!aprueba(env, quien)) {
      return { error: 'Las órdenes de compra las aprueban José o Joaquín Garrido', status: 403 };
    }
    if (oc.estado !== 'por_aprobar') return { error: 'Esa orden no está por aprobar', status: 409 };
    if (accion === 'rechazar' && !m) return { error: 'Escriba por qué se rechaza', status: 400 };
    cambios = accion === 'aprobar'
      ? { estado: 'aprobada', aprobado_por: quien, aprobado_en: new Date().toISOString(), motivo: null }
      : { estado: 'rechazada', aprobado_por: quien, aprobado_en: new Date().toISOString(), motivo: m };
  } else if (accion === 'anular') {
    if (oc.estado === 'anulada') return { error: 'La orden ya está anulada', status: 409 };
    if (!m) return { error: 'Escriba por qué se anula', status: 400 };
    // Una aprobada ya salió hacia el proveedor: la anula quien la aprobó o el
    // otro aprobador, no cualquiera con el módulo.
    if (oc.tipo === 'emitida' && oc.estado === 'aprobada' && !aprueba(env, quien)) {
      return { error: 'Una orden aprobada la anulan José o Joaquín Garrido', status: 403 };
    }
    if (oc.facturas.length) {
      return { error: 'La orden ya tiene facturas anotadas. Quítelas primero si de verdad se anula.',
               status: 409 };
    }
    cambios = { estado: 'anulada', motivo: m };
  } else {
    return { error: 'Acción desconocida', status: 400 };
  }

  await actualizar(env, `ordenes_compra?id=eq.${id}`, { ...cambios, actualizado_en: new Date().toISOString() });
  const verbo = { aprobar: 'aprobó', rechazar: 'rechazó', anular: 'anuló' }[accion];
  await anotar(env, quien, 'orden_compra', id, `${verbo} una orden de compra`,
    [oc.numero, m].filter(Boolean).join(' · '));
  return { orden: await una(env, id) };
}

// ------------------------------------------------------------------ facturas
export async function agregarFactura(env, quien, id, c) {
  const oc = await una(env, id);
  if (!oc) return { error: 'Esa orden no está en el registro', status: 404 };
  if (oc.estado === 'anulada') return { error: 'La orden está anulada', status: 409 };
  if (oc.tipo === 'emitida' && oc.estado !== 'aprobada') {
    return { error: 'Primero tiene que estar aprobada', status: 409 };
  }
  const numero = texto(c.numero, 40);
  if (!numero) return { error: 'Falta el número de la factura', status: 400 };
  if (!esFecha(c.fecha)) return { error: 'Falta la fecha de la factura', status: 400 };
  const monto = pesos(c.monto);
  if (!Number.isFinite(monto) || monto <= 0) return { error: 'Falta el monto de la factura', status: 400 };
  if (monto > oc.por_facturar) {
    return { error: `Esa factura pasa el total de la orden: quedan $${oc.por_facturar.toLocaleString('es-CL')} por facturar`,
             status: 409 };
  }
  try {
    await insertar(env, 'oc_facturas', {
      oc_id: id, numero, fecha: c.fecha, monto, creado_por: quien,
      pagada_en: esFecha(c.pagada_en) ? c.pagada_en : null,
    });
  } catch (e) {
    if (e instanceof ErrorDatos && e.detalle?.code === '23505') {
      return { error: `La factura N° ${numero} ya está anotada en esta orden`, status: 409 };
    }
    if (e instanceof ErrorDatos && e.detalle?.code === '23514') {
      return { error: 'Esa factura pasa el total de la orden', status: 409 };
    }
    throw e;
  }
  await anotar(env, quien, 'orden_compra', id, 'anotó una factura en una orden de compra',
    `${oc.numero} · factura ${numero} · $${monto.toLocaleString('es-CL')}`);
  return { orden: await una(env, id) };
}

export async function marcarPagada(env, quien, facturaId, pagadaEn) {
  const f = await primero(env, `oc_facturas?select=*&id=eq.${facturaId}`);
  if (!f) return { error: 'Esa factura no está en el registro', status: 404 };
  const valor = pagadaEn === null || pagadaEn === '' ? null : pagadaEn;
  if (valor !== null && !esFecha(valor)) return { error: 'Fecha de pago no válida', status: 400 };
  await actualizar(env, `oc_facturas?id=eq.${facturaId}`, { pagada_en: valor });
  await anotar(env, quien, 'orden_compra', f.oc_id,
    valor ? 'marcó pagada una factura de orden de compra' : 'desmarcó el pago de una factura de orden de compra',
    `factura ${f.numero}`);
  return { orden: await una(env, f.oc_id) };
}

export async function quitarFactura(env, quien, facturaId) {
  const f = await primero(env, `oc_facturas?select=*&id=eq.${facturaId}`);
  if (!f) return { error: 'Esa factura no está en el registro', status: 404 };
  await borrar(env, `oc_facturas?id=eq.${facturaId}`);
  await anotar(env, quien, 'orden_compra', f.oc_id, 'quitó una factura de una orden de compra',
    `factura ${f.numero}`);
  return { orden: await una(env, f.oc_id) };
}

// ------------------------------------------------------------------ archivo
export async function subirArchivo(env, quien, id, bytes, nombreOriginal) {
  const oc = await primero(env, `ordenes_compra?select=id,numero,estado,archivo_ruta&id=eq.${id}`);
  if (!oc) return { error: 'Esa orden no está en el registro', status: 404 };
  if (!bytes?.length) return { error: 'No llegó ningún archivo', status: 400 };
  if (bytes.length > arch.MAX_BYTES) return { error: 'El archivo pesa más de 10 MB', status: 413 };
  const rec = arch.reconocer(bytes);
  if (!rec || !['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic'].includes(rec.tipo)) {
    return { error: 'Solo PDF o fotos (JPG, PNG, WebP, HEIC)', status: 415 };
  }
  const azar = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const ruta = `ordenes-compra/${oc.id}/${azar}.${rec.ext}`;
  const nombre = arch.nombreSeguro(nombreOriginal || `${oc.numero}`, rec.ext);
  await arch.subir(env, ruta, bytes, rec.tipo);
  await actualizar(env, `ordenes_compra?id=eq.${oc.id}`, {
    archivo_ruta: ruta, archivo_nombre: nombre, archivo_tipo: rec.tipo, archivo_bytes: bytes.length,
  }).catch(async (e) => { await arch.borrar(env, ruta).catch(() => {}); throw e; });
  // El anterior, si había, ya no lo apunta nadie.
  if (oc.archivo_ruta && oc.archivo_ruta !== ruta) await arch.borrar(env, oc.archivo_ruta).catch(() => {});
  await anotar(env, quien, 'orden_compra', oc.id, 'adjuntó el archivo de una orden de compra',
    `${oc.numero} · ${nombre}`);
  return { orden: await una(env, oc.id) };
}

export async function archivo(env, id) {
  const oc = await primero(env, `ordenes_compra?select=archivo_ruta,archivo_nombre,archivo_tipo&id=eq.${id}`);
  if (!oc?.archivo_ruta) return null;
  return { nombre: oc.archivo_nombre, tipo: oc.archivo_tipo, contenido: await arch.bajar(env, oc.archivo_ruta) };
}
