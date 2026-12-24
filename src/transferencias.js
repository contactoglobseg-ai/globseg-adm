/**
 * Pagos y transferencias (24-12-2026). Lo pidió Sebastián, el contador: se
 * pagaban cosas que él no sabía qué eran.
 *
 *  · Solo las cuentas de PAGOS_SUBEN (wrangler.jsonc: sgarridob) suben un pago,
 *    aceptan o rechazan una solicitud, marcan pagado y anulan.
 *  · El resto con el permiso `transferencias` SOLICITA, y ve solo lo suyo: la
 *    lista completa lleva sueldos y cuentas bancarias de otras personas.
 *  · Una solicitud no entra a la lista de pagos hasta que el contador la
 *    acepta. Aceptada, quien la pidió ya no puede cambiarle nada: lo que se
 *    paga es lo que se revisó.
 *  · Sin respaldo se puede, con motivo, y corre un plazo de 5 días hábiles.
 *
 * Este módulo no mueve plata: la transferencia se hace en el banco.
 * Cada cambio de estado filtra por el estado anterior en la misma escritura,
 * para que dos pestañas abiertas no paguen ni acepten dos veces lo mismo.
 */

import { buscar, primero, insertar, actualizar, anotar } from './datos.js';
import { esFecha, sumarDias } from './fechas.js';
import { diasHabiles } from './feriados.js';
import { normalizarRut, dvCorrecto, formatearRut } from './rut.js';
import * as arch from './archivos.js';
import { mandarCorreo } from './alertas.js';

export const MIGRACION = '20261224110000_transferencias.sql';
export const DIAS_RESPALDO = 5;

/** Qué se paga y a qué cuenta contable va, según el procedimiento de banco 2027. */
export const TIPOS = {
  proveedor:       ['Factura de proveedor', '210701 Proveedores, contra la factura'],
  copec:           ['Recarga Copec Empresa', '111101 Anticipo a proveedores, auxiliar Copec'],
  sueldo:          ['Sueldo', '210801 Remuneraciones por pagar'],
  anticipo_sueldo: ['Anticipo de sueldo', '110601 Anticipos al personal'],
  prestamo:        ['Préstamo a trabajador', '110602 Préstamos al personal'],
  rendicion:       ['Rendición de gastos o viático', 'Cuenta del gasto, con boletas o planilla firmada'],
  socio:           ['Devolución al socio', '110701 Cta Cte Socios'],
  impuestos:       ['Impuestos o imposiciones', 'Contra el F29, Previred o convenio registrado'],
  credito:         ['Cuota de crédito', 'Capital a la cuenta del préstamo e interés a 520402'],
  otro:            ['Otro', 'Definir la cuenta antes de pagar'],
};

export async function tablaLista(env) {
  try { await buscar(env, 'transferencias?select=id&limit=1'); return true; } catch { return false; }
}

const quienesSuben = (env) =>
  String(env.PAGOS_SUBEN || '').split(',').map((s) => s.trim()).filter(Boolean);
export const sube = (env, quien) => quienesSuben(env).includes(quien);

const SOLO_CONTADOR = { error: 'Los pagos los sube y autoriza solo el contador. Usted puede solicitarlo.', status: 403 };
const NO_ESTA = { error: 'Ese pago no está en el registro', status: 404 };
const CAMBIO = { error: 'Ese pago cambió de estado mientras lo miraba. Actualice la página.', status: 409 };

const texto = (v, max) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const pesos = (v) => (typeof v === 'number' ? v : Number(String(v ?? '').replace(/[$\s.]/g, '') || NaN));
const clp = (n) => '$' + Number(n).toLocaleString('es-CL');
/** Para la bitácora, que la lee toda cobranza: sin nombre, monto ni cuenta. */
const huella = (t) => `Pago N° ${t.id} · ${TIPOS[t.tipo]?.[0] || t.tipo}`;
/** Hoy en Chile: el Worker corre en UTC y de noche ya está en mañana. */
export const hoyChile = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());

/** El quinto día hábil después de `desde`. */
export function plazoRespaldo(desde) {
  let f = desde;
  do f = sumarDias(f, 1); while (diasHabiles(sumarDias(desde, 1), f) < DIAS_RESPALDO);
  return f;
}

function mostrar(t, hoy, contador) {
  const { respaldo_ruta, comprobante_ruta, aviso_duplicado, ...resto } = t;
  const vivo = t.estado === 'por_pagar' || t.estado === 'pagado';
  return {
    ...resto,
    // El otro pago puede ser de otra persona: se lo nombra solo al contador.
    aviso_duplicado: contador ? aviso_duplicado : null,
    tiene_respaldo: !!respaldo_ruta,
    tiene_comprobante: !!comprobante_ruta,
    sin_respaldo: !respaldo_ruta && t.estado !== 'anulado' && t.estado !== 'rechazado',
    respaldo_vencido: vivo && !respaldo_ruta && !!t.respaldo_vence && t.respaldo_vence < hoy,
    atrasado: t.estado === 'por_pagar' && !!t.fecha_limite && t.fecha_limite < hoy,
  };
}

/** El pago, si esta cuenta puede verlo: el contador todos, el resto los suyos. */
async function visible(env, quien, id) {
  const t = await primero(env, `transferencias?select=*&id=eq.${id}`);
  return t && (sube(env, quien) || t.solicitado_por === quien) ? t : null;
}

export async function listar(env, quien) {
  const contador = sube(env, quien);
  const mio = contador ? '' : `&solicitado_por=eq.${encodeURIComponent(quien)}`;
  const [abiertos, cerrados, cuentas, proveedores] = await Promise.all([
    // Lo que falta pagar o respaldar va completo; el tope es solo para lo cerrado.
    buscar(env, `transferencias?select=*${mio}&or=(estado.in.(solicitado,por_pagar,rechazado),and(estado.eq.pagado,respaldo_ruta.is.null))&order=id.desc`),
    buscar(env, `transferencias?select=*${mio}&or=(estado.eq.anulado,and(estado.eq.pagado,respaldo_ruta.not.is.null))&order=id.desc&limit=1000`),
    buscar(env, 'usuarios?select=usuario,nombre'),
    buscar(env, 'proveedores?select=nombre,rut&activo=is.true&order=nombre.asc').catch(() => []),
  ]);
  const hoy = hoyChile();
  return {
    pagos: [...abiertos, ...cerrados].map((t) => mostrar(t, hoy, contador)),
    nombres: Object.fromEntries(cuentas.map((u) => [u.usuario, u.nombre])),
    tipos: Object.fromEntries(Object.entries(TIPOS).map(([k, [rotulo, cuenta]]) => [k, { rotulo, cuenta }])),
    proveedores, puedo_subir: contador, hoy,
  };
}

function revisar(c, conRespaldo) {
  const mal = (error) => ({ error, status: 400 });
  const v = {
    tipo: Object.hasOwn(TIPOS, c.tipo) ? c.tipo : null,
    beneficiario: texto(c.beneficiario, 200),
    banco: texto(c.banco, 80), tipo_cuenta: texto(c.tipo_cuenta, 40),
    numero_cuenta: texto(c.numero_cuenta, 40),
    monto: pesos(c.monto), motivo: texto(c.motivo, 1000), documento: texto(c.documento, 60),
    fecha_limite: c.fecha_limite || null, urgente: c.urgente === true,
    motivo_sin_respaldo: texto(c.motivo_sin_respaldo, 500),
  };
  if (!v.tipo) return mal('Elija qué tipo de pago es');
  if (!v.beneficiario) return mal('Falta a quién se le paga');
  if (!Number.isSafeInteger(v.monto) || v.monto <= 0) return mal('Falta el monto, en pesos y sin decimales');
  if (!v.motivo) return mal('Escriba qué se está pagando y por qué');
  if (v.fecha_limite && !esFecha(v.fecha_limite)) return mal('La fecha límite no es válida');
  v.rut = null;
  if (texto(c.rut, 20)) {
    if (!dvCorrecto(c.rut)) return mal('El RUT no es válido: revise el dígito verificador');
    v.rut = formatearRut(normalizarRut(c.rut));
  }
  if (!conRespaldo && !v.motivo_sin_respaldo) {
    return mal('Adjunte el respaldo o escriba por qué no lo hay');
  }
  return { valores: v };
}

const sinTilde = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/**
 * ¿Se parece a otro pago vivo? Mismo beneficiario y mismo documento, o mismo
 * beneficiario y monto en los últimos 30 días. No se prohíbe —una factura se
 * puede pagar en dos partes—, pero hay que confirmarlo.
 */
async function parecido(env, v, exceptoId = 0) {
  const desde = sumarDias(hoyChile(), -30);
  const filas = await buscar(env, 'transferencias?select=id,beneficiario,rut,monto,documento,creado_en'
    + `&estado=in.(solicitado,por_pagar,pagado)&id=neq.${exceptoId}`
    + `&or=(monto.eq.${v.monto}${v.documento ? ',documento.not.is.null' : ''})&order=id.desc&limit=1000`);
  return filas.find((f) => {
    const mismo = (v.rut && f.rut === v.rut) || sinTilde(f.beneficiario) === sinTilde(v.beneficiario);
    if (!mismo) return false;
    if (v.documento && f.documento) return sinTilde(f.documento) === sinTilde(v.documento);
    return Number(f.monto) === v.monto && String(f.creado_en).slice(0, 10) >= desde;
  }) || null;
}
const fraseParecido = (f) => `N° ${f.id}: ${f.beneficiario}, ${clp(f.monto)}${f.documento ? `, documento ${f.documento}` : ''}`;

export async function crear(env, quien, c, base) {
  const contador = sube(env, quien);
  const r = revisar(c, c.con_archivo === true);
  if (r.error) return r;
  const otro = await parecido(env, r.valores);
  if (otro && c.confirmar_duplicado !== true) {
    // A quien solicita no se le muestra un pago que no es suyo.
    return { error: contador ? `Posible pago duplicado. Se parece al ${fraseParecido(otro)}.`
      : 'Posible pago duplicado: ya hay uno igual registrado.', status: 409 };
  }
  const ahora = new Date().toISOString();
  const [t] = await insertar(env, 'transferencias', {
    ...r.valores, solicitado_por: quien, estado: contador ? 'por_pagar' : 'solicitado',
    aviso_duplicado: otro ? fraseParecido(otro) : null,
    ...(contador ? { autorizado_por: quien, autorizado_en: ahora, respaldo_vence: plazoRespaldo(hoyChile()) } : {}),
  });
  await anotar(env, quien, 'transferencia', t.id, contador ? 'subió un pago' : 'solicitó un pago',
    huella(t));
  let aviso = { ok: true };
  if (!contador) {
    aviso = await avisar(env, quienesSuben(env), quien, 'le solicita un pago', t, base);
  }
  return { pago: mostrar(t, hoyChile(), contador), aviso };
}

export async function editar(env, quien, id, c) {
  const t = await visible(env, quien, id);
  if (!t) return NO_ESTA;
  const contador = sube(env, quien);
  if (!(contador ? ['solicitado', 'por_pagar'] : ['solicitado', 'rechazado']).includes(t.estado)) {
    return { error: contador ? 'Ese pago ya está cerrado y no se corrige'
      : 'El contador ya lo aceptó: si hay que cambiarlo, pídaselo a él', status: 409 };
  }
  const r = revisar(c, !!t.respaldo_ruta || c.con_archivo === true);
  if (r.error) return r;
  const otro = await parecido(env, r.valores, id);
  const [n] = await actualizar(env, `transferencias?id=eq.${id}&estado=eq.${t.estado}`, {
    ...r.valores, aviso_duplicado: otro ? fraseParecido(otro) : null, actualizado_en: new Date().toISOString(),
    // Corregir una rechazada la vuelve a mandar al contador.
    ...(t.estado === 'rechazado' ? { estado: 'solicitado', nota_estado: null } : {}),
  });
  if (!n) return CAMBIO;
  const cambios = ['tipo', 'beneficiario', 'rut', 'monto', 'motivo', 'banco', 'tipo_cuenta', 'numero_cuenta', 'documento']
    .filter((k) => String(t[k] ?? '') !== String(n[k] ?? '')).map((k) => k.replace('_', ' '));
  await anotar(env, quien, 'transferencia', id, 'corrigió un pago',
    huella(n) + (cambios.length ? ` · cambió: ${cambios.join(', ')}` : ''));
  return { pago: mostrar(n, hoyChile(), contador) };
}

/** aceptar, rechazar, pagar, deshacer (el pago) o anular. */
export async function cambiar(env, quien, id, accion, c, base) {
  const t = await visible(env, quien, id);
  if (!t) return NO_ESTA;
  const contador = sube(env, quien);
  const nota = texto(c.nota, 500);
  const hoy = hoyChile();
  // Quien pidió algo puede retirarlo mientras el contador no lo haya aceptado.
  const retira = accion === 'anular' && !contador && ['solicitado', 'rechazado'].includes(t.estado);
  if (!contador && !retira) return SOLO_CONTADOR;

  const desde = { aceptar: ['solicitado'], rechazar: ['solicitado'], pagar: ['por_pagar'],
                  deshacer: ['pagado'], anular: ['solicitado', 'por_pagar', 'rechazado'] }[accion];
  if (!desde) return { error: 'Acción desconocida', status: 400 };
  if (!desde.includes(t.estado)) return CAMBIO;
  if (['rechazar', 'deshacer'].includes(accion) && !nota) return { error: 'Escriba el motivo', status: 400 };
  if (accion === 'anular' && !retira && !nota) return { error: 'Escriba por qué se anula', status: 400 };

  let campos;
  if (accion === 'aceptar') {
    campos = { estado: 'por_pagar', autorizado_por: quien, autorizado_en: new Date().toISOString(),
               nota_estado: null, respaldo_vence: plazoRespaldo(hoy) };
  } else if (accion === 'pagar') {
    const f = c.pagado_en || hoy;
    if (!esFecha(f) || f > hoy) return { error: 'La fecha de pago no es válida', status: 400 };
    campos = { estado: 'pagado', pagado_en: f, pagado_por: quien, numero_operacion: texto(c.numero_operacion, 60) };
  } else if (accion === 'deshacer') {
    campos = { estado: 'por_pagar', pagado_en: null, pagado_por: null, numero_operacion: null };
  } else {
    campos = { estado: accion === 'rechazar' ? 'rechazado' : 'anulado', nota_estado: nota };
  }
  const [n] = await actualizar(env, `transferencias?id=eq.${id}&estado=eq.${t.estado}`,
    { ...campos, actualizado_en: new Date().toISOString() });
  if (!n) return CAMBIO;
  const verbo = { aceptar: 'aceptó una solicitud de pago', rechazar: 'rechazó una solicitud de pago',
                  pagar: 'marcó pagada una transferencia', deshacer: 'deshizo un pago marcado',
                  anular: 'anuló un pago' }[accion];
  await anotar(env, quien, 'transferencia', id, verbo,
    huella(n));

  let aviso = { ok: true };
  if (n.solicitado_por !== quien && (accion === 'rechazar' || accion === 'pagar')) {
    aviso = await avisar(env, [n.solicitado_por], quien,
      accion === 'pagar' ? 'pagó lo que usted solicitó' : 'rechazó el pago que usted solicitó', n, base);
  }
  return { pago: mostrar(n, hoy, contador), aviso };
}

// ------------------------------------------------------------------ archivos
/** `cual` es respaldo (factura, boleta) o comprobante (el del banco). */
export async function subirArchivo(env, quien, id, cual, bytes, nombreOriginal) {
  const t = await visible(env, quien, id);
  if (!t) return NO_ESTA;
  const contador = sube(env, quien);
  if (cual === 'comprobante' && !contador) return SOLO_CONTADOR;
  if (cual === 'comprobante' && t.estado !== 'pagado') return { error: 'Primero márquelo como pagado', status: 409 };
  if (t.estado === 'anulado') return { error: 'Ese pago está anulado', status: 409 };
  // Aceptado, quien lo pidió puede entregar el respaldo que falta, no cambiar
  // el que el contador ya revisó.
  if (!contador && t.respaldo_ruta && !['solicitado', 'rechazado'].includes(t.estado)) {
    return { error: 'El respaldo ya lo revisó el contador: solo él puede reemplazarlo', status: 409 };
  }
  if (!bytes?.length) return { error: 'No llegó ningún archivo', status: 400 };
  if (bytes.length > arch.MAX_BYTES) return { error: 'El archivo pesa más de 10 MB', status: 413 };
  const rec = arch.reconocer(bytes);
  if (!rec || !(rec.tipo === 'application/pdf' || rec.tipo.startsWith('image/'))) {
    return { error: 'Solo PDF o fotos (JPG, PNG, WebP, HEIC)', status: 415 };
  }
  const azar = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const ruta = `transferencias/${t.id}/${cual}-${azar}.${rec.ext}`;
  await arch.subir(env, ruta, bytes, rec.tipo);
  const anterior = t[`${cual}_ruta`];
  let n;
  try {
    // El filtro repite lo que se revisó: si alguien lo aceptó o reemplazó
    // entre medio, no se escribe encima.
    [n] = await actualizar(env, `transferencias?id=eq.${t.id}&estado=eq.${t.estado}`
      + `&${cual}_ruta=${anterior ? `eq.${encodeURIComponent(anterior)}` : 'is.null'}`, {
      [`${cual}_ruta`]: ruta, [`${cual}_tipo`]: rec.tipo,
      [`${cual}_nombre`]: arch.nombreSeguro(nombreOriginal || cual, rec.ext),
      actualizado_en: new Date().toISOString(),
    });
  } catch (e) { await arch.borrar(env, ruta).catch(() => {}); throw e; }
  if (!n) { await arch.borrar(env, ruta).catch(() => {}); return CAMBIO; }
  if (anterior) await arch.borrar(env, anterior).catch(() => {});
  await anotar(env, quien, 'transferencia', t.id, `adjuntó el ${cual} de un pago`, huella(t));
  return { pago: mostrar(n, hoyChile(), contador) };
}

export async function archivo(env, quien, id, cual) {
  const t = await visible(env, quien, id);
  if (!t?.[`${cual}_ruta`]) return null;
  return { nombre: t[`${cual}_nombre`], tipo: t[`${cual}_tipo`], contenido: await arch.bajar(env, t[`${cual}_ruta`]) };
}

// ------------------------------------------------------------------ correos
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Avisa por correo. Nunca hace fallar lo que lo llamó. Sin datos bancarios. */
async function avisar(env, usuarios, quien, frase, t, base) {
  try {
    const cuentas = await buscar(env, 'usuarios?select=usuario,nombre,email&activo=is.true');
    const de = cuentas.find((u) => u.usuario === quien)?.nombre || quien;
    const correos = cuentas.filter((u) => usuarios.includes(u.usuario) && u.email).map((u) => u.email);
    if (!correos.length) return { ok: false, error: 'esa cuenta no tiene correo' };
    const lineas = [`${de} ${frase}`, `${t.beneficiario} · ${clp(t.monto)}`, t.motivo,
      ...(t.nota_estado ? [`Motivo: ${t.nota_estado}`] : [])];
    return await mandarCorreo(env, correos, {
      asunto: `${t.urgente && t.estado === 'solicitado' ? '[URGENTE] ' : ''}Pagos: ${t.beneficiario} ${clp(t.monto)}`,
      html: `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1d1d1f;max-width:560px">
        ${lineas.map((l, i) => `<p style="font-size:${i ? 15 : 18}px">${escHtml(l)}</p>`).join('')}
        <p><a href="${escHtml(base)}/" style="color:#130052;font-weight:600">Ver en el panel</a></p></div>`,
      texto: [...lineas, '', `${base}/`].join('\n'),
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
