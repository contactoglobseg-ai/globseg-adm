/**
 * Notas de venta. Pedido de Sebastián del 07-12-2026.
 *
 * La pantalla (public/notas-venta.html) arma el PDF en el navegador; acá se
 * guarda la nota y se le pone el folio. El servidor manda en todo lo que
 * importa para la contabilidad:
 *
 *  · El cliente sale de la tabla `clientes` (con RUT). No se escribe a mano:
 *    si no está, se crea primero en Registros → Clientes.
 *  · Neto, IVA y total se calculan acá, no se aceptan del navegador.
 *  · El folio es correlativo y único; si dos personas emiten a la vez, la
 *    clave única lo ataja y se toma el siguiente.
 *  · La fecha de inicio es hoy o después (hora de Chile), y un servicio
 *    extraordinario puede empezar y terminar el mismo día.
 *
 * Lo abre el permiso `facturacion`.
 */

import { buscar, primero, insertar, anotar, ErrorDatos } from './datos.js';
import { sumarDias, esFecha } from './fechas.js';

export const MIGRACION = '20261208120000_notas_venta.sql';
export const CONDICIONES = { 'Contado': 0, '15 días': 15, '30 días': 30 };
export const CENTROS = ['100', '101', '102', '103'];
const IVA = 0.19;

export async function tablaLista(env) {
  try {
    await buscar(env, 'notas_venta?select=id&limit=1');
    return true;
  } catch {
    return false;
  }
}

/** Hoy en Chile: después de las 21:00 la fecha UTC ya es mañana. */
export const hoyChile = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());

const texto = (v, max = 200) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const largo = (v, max = 2000) => {
  const s = String(v ?? '').replace(/\r/g, '').trim();
  return s ? s.slice(0, max) : null;
};

export async function listar(env, limite = 100) {
  const notas = await buscar(env, `notas_venta?select=*&order=folio.desc&limit=${limite}`);
  return { notas, condiciones: Object.keys(CONDICIONES), hoy: hoyChile() };
}

export async function crear(env, quien, nombreQuien, c) {
  const id = Number(c.cliente_id);
  if (!Number.isInteger(id) || id <= 0) return { error: 'Elija el cliente desde el registro', status: 400 };
  const cli = await primero(env, `clientes?select=id,nombre,rut,activo&id=eq.${id}`);
  if (!cli) return { error: 'Ese cliente no está en el registro', status: 404 };
  if (cli.activo === false) return { error: `${cli.nombre} está desactivado en Registros → Clientes`, status: 409 };
  if (!cli.rut) return { error: `${cli.nombre} no tiene RUT en el registro: complételo en Registros → Clientes`, status: 409 };

  const tipo = c.tipo === 'plan' ? 'plan' : 'extraordinario';
  const hoy = hoyChile();
  if (!esFecha(c.desde)) return { error: 'Falta la fecha de inicio', status: 400 };
  if (c.desde < hoy) return { error: 'La fecha de inicio tiene que ser hoy o posterior', status: 400 };
  let hasta = null;
  if (tipo === 'extraordinario') {
    if (!esFecha(c.hasta)) return { error: 'Falta la fecha de término', status: 400 };
    if (c.hasta < c.desde) return { error: 'El término no puede ser antes del inicio', status: 400 };
    hasta = c.hasta;
  }

  const servicio = texto(c.servicio);
  if (!servicio) return { error: 'Falta el servicio', status: 400 };
  const cantidad = Math.round(Number(c.cantidad) * 100) / 100;
  if (!(cantidad > 0)) return { error: 'La cantidad debe ser mayor que cero', status: 400 };
  const precio = Math.round(Number(c.precio_unitario));
  if (!(precio > 0)) return { error: 'El valor unitario debe ser mayor que cero', status: 400 };
  if (!(c.condicion_pago in CONDICIONES)) return { error: 'Elija la condición de pago de la lista', status: 400 };
  const centro = String(c.centro_costo || '');
  if (!CENTROS.includes(centro)) return { error: 'Centro de costo no válido', status: 400 };

  const neto = Math.round(cantidad * precio);
  const iva = Math.round(neto * IVA);
  const fila = {
    emision: hoy,
    cliente_id: cli.id, cliente_nombre: cli.nombre, cliente_rut: cli.rut,
    tipo, servicio, unidad: texto(c.unidad, 40), descripcion: largo(c.descripcion),
    desde: c.desde, hasta, cantidad, precio_unitario: precio,
    neto, iva, total: neto + iva,
    condicion_pago: c.condicion_pago,
    vence: sumarDias(hoy, CONDICIONES[c.condicion_pago]),
    centro_costo: centro,
    emitida_por: texto(nombreQuien, 120) || quien,
    creado_por: quien,
  };

  let creada;
  for (let intento = 0; intento < 4; intento++) {
    const ultima = await primero(env, 'notas_venta?select=folio&order=folio.desc');
    fila.folio = (ultima?.folio || 0) + 1;
    try {
      [creada] = await insertar(env, 'notas_venta', fila);
      break;
    } catch (e) {
      if (e instanceof ErrorDatos && e.detalle?.code === '23505' && intento < 3) continue;
      throw e;
    }
  }
  await anotar(env, quien, 'nota_venta', creada.id, 'emitió una nota de venta',
    `${creada.numero} · ${creada.cliente_nombre} · $${Number(creada.total).toLocaleString('es-CL')}`);
  return { nota: creada };
}
