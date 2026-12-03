/**
 * Estados de pago por instalación y remuneraciones del mes.
 *
 * El problema real, dicho por el gerente: el mandante no paga contra la
 * factura, paga contra una carpeta. Esa carpeta lleva, por instalación y por
 * mes, el libro de asistencia, el libro de remuneraciones, las liquidaciones,
 * el F30 y el F30-1. Hoy se arma a mano, y lo que se atrasa no es el papeleo:
 * es el cobro.
 *
 * Tres decisiones que explican la forma de este módulo:
 *
 * 1. **La liquidación se congela.** Hasta hoy se calculaba al vuelo y no se
 *    guardaba: sirve para estimar y no para respaldar. El libro de
 *    remuneraciones que recibe el mandante tiene que seguir diciendo lo mismo
 *    cuando cambien la UF, el sueldo o el contrato. Por eso
 *    `remuneraciones_mes` guarda la liquidación entera (`detalle`) y no los
 *    datos con que se calculó.
 * 2. **La instalación se congela también.** Un estado de pago es por
 *    instalación; si la persona se traslada en noviembre, el de octubre tiene
 *    que seguir saliendo donde trabajó.
 * 3. **Borrador y cerrado.** Mientras está en borrador se recalcula y se
 *    corrigen las horas extra y los anticipos. Al cerrar deja de recalcularse:
 *    desde ahí lo que vale es lo que se le dijo al mandante y a la persona.
 */

import { buscar, primero, insertar, actualizar, anotar, ErrorDatos } from './datos.js';
import * as rrhh from './rrhh.js';
import { hoyISO } from './fechas.js';
import { formatearRut, normalizarRut } from './rut.js';

export const FALTA_MIGRACION =
  'Falta aplicar la migración supabase/migrations/20261027120000_estados_pago.sql';

/**
 * La vista se puede perder sola, y ya pasó dos veces (29-10 y 02-11-2026): las
 * tablas siguen en pie y `v_estados_pago` desaparece. Sin ella esta pantalla
 * contestaba con el error crudo de Postgres —«relation v_estados_pago does not
 * exist»—, que no le dice a nadie qué hacer. El reparador existe y está en el
 * repositorio; lo único que hace falta es nombrarlo.
 */
export const FALTA_VISTA =
  'Falta la vista v_estados_pago en la base: se pega supabase/reparar-vistas.sql '
  + 'en el SQL Editor y vuelve. No se pierde ningún dato, las tablas están intactas.';

export const CLASES = {
  libro_asistencia:     'Libro de asistencia',
  cotizaciones_pagadas: 'Certificado de cotizaciones pagadas',
  libro_remuneraciones: 'Libro de remuneraciones',
  liquidaciones:        'Liquidaciones',
  f30:                  'F30 · Certificado de antecedentes laborales y previsionales',
  f30_1:                'F30-1 · Certificado de cumplimiento de obligaciones',
  deuda_fiscal:         'Certificado de deuda fiscal · Tesorería',
  previred:             'Planilla Previred',
  factura:              'Factura',
  otro:                 'Otro documento',
};

/**
 * Los siete papeles que el mandante exige, en el orden en que se arma la
 * carpeta. Lo que falta sale **nombrado**: «faltan 2 documentos» deja a la
 * oficina adivinando cuáles.
 */
export const EXIGIDOS = ['libro_asistencia', 'cotizaciones_pagadas', 'libro_remuneraciones',
                         'liquidaciones', 'f30', 'f30_1', 'deuda_fiscal'];

/**
 * Las dos clases que agrega la migración del 02-11-2026. Si no se pegó, la
 * base rechaza el `insert` con su restricción y el mensaje sale en inglés
 * hablando de un check constraint: acá se cambia por el nombre del archivo que
 * hay que pegar, que es lo único que se puede hacer al respecto.
 */
const CLASES_NUEVAS = ['cotizaciones_pagadas', 'deuda_fiscal'];
export const FALTA_MIGRACION_CLASES =
  'Falta aplicar la migración supabase/migrations/20261102140000_carpeta_completa.sql, '
  + 'que es la que agrega este papel a la carpeta.';

export const ESTADOS = ['armando', 'enviado', 'aprobado', 'pagado'];

const esMes = (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v ?? ''));
const entero = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : null; };
const limpio = (v) => { const s = String(v ?? '').trim(); return s === '' ? null : s; };

/** Último día del mes, que es con el que se piden los parámetros vigentes. */
const cierreDe = (mes) => `${mes}-${new Date(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)), 0)
  .getDate().toString().padStart(2, '0')}`;

/**
 * ¿Están las tablas? Igual que en activos.js: el módulo degrada con un aviso
 * que nombra el archivo, en vez de reventar, porque acá una migración no se
 * aplica sola.
 */
export async function tablasListas(env) {
  try {
    await buscar(env, 'estados_pago?select=id&limit=1');
    await buscar(env, 'remuneraciones_mes?select=id&limit=1');
  } catch {
    return { ok: false, aviso: FALTA_MIGRACION };
  }
  // La vista va aparte de las tablas porque se pierde aparte: se ha ido dos
  // veces con las tablas intactas, y lo que hay que hacer en cada caso es
  // distinto.
  try {
    await buscar(env, 'v_estados_pago?select=id&limit=1');
  } catch {
    return { ok: false, aviso: FALTA_VISTA };
  }
  return { ok: true };
}

// ------------------------------------------------------------ remuneraciones

/**
 * La dotación de una instalación en un mes: quién tenía contrato vigente ahí.
 *
 * La instalación sale de la ficha del trabajador, que es donde la asigna
 * operaciones. Si alguien no la tiene asignada no aparece en ningún estado de
 * pago, y eso **se dice** en vez de dejarlo pasar: una persona sin instalación
 * es una persona que no se le cobra a nadie.
 */
export async function dotacion(env, { mes, instalacion_id }) {
  const trabajadores = await buscar(env,
    'trabajadores?select=id,nombre,rut,instalacion_id,banco,cuenta_tipo,cuenta_numero,email,'
    + 'afp,salud_sistema,salud_isapre,salud_plan_uf,jubilado,apv_monto,activo'
    + '&activo=is.true&order=nombre.asc');
  const dentro = instalacion_id
    ? trabajadores.filter((t) => t.instalacion_id === instalacion_id)
    : trabajadores;
  return { trabajadores: dentro, sin_instalacion: trabajadores.filter((t) => !t.instalacion_id) };
}

/**
 * Todo lo que el cálculo necesita, en un viaje: parámetros del mes, AFPs,
 * tramos de impuesto, contratos vigentes y cargas familiares.
 *
 * Va en una sola pasada y no una consulta por persona porque el Worker tiene
 * tiempo de CPU contado y una dotación de cincuenta guardias son cincuenta
 * liquidaciones.
 */
async function insumos(env, mes, ids) {
  const enIds = ids.length ? `(${ids.join(',')})` : '(0)';
  const [p, afps, tramos, contratos, cargas] = await Promise.all([
    rrhh.parametros(env, cierreDe(mes)),
    buscar(env, 'afps?select=*'),
    buscar(env, 'tramos_impuesto?select=*&order=tramo.asc'),
    buscar(env, `contratos?select=*&trabajador_id=in.${enIds}&order=fecha_inicio.desc`),
    buscar(env, `cargas_familiares?select=*&trabajador_id=in.${enIds}`).catch(() => []),
  ]);
  return { p, afps, tramos, contratos, cargas };
}

/** El contrato que corresponde a ese mes: el vigente, o el último que hubo. */
function contratoDe(contratos, id, mes) {
  const suyos = contratos.filter((c) => c.trabajador_id === id);
  return suyos.find((c) => c.estado === 'vigente')
      || suyos.find((c) => (c.fecha_inicio || '') <= cierreDe(mes))
      || suyos[0] || null;
}

function liquidacionDe({ t, contrato, ins, mes, extra }) {
  const uf = rrhh.valor(ins.p, 'uf', 0) || null;
  const utm = rrhh.valor(ins.p, 'utm', 0) || null;
  const afp = t.afp ? ins.afps.find((a) => a.nombre === t.afp) : null;
  const cargas = rrhh.cargasQueCorresponden(
    ins.cargas.filter((c) => c.trabajador_id === t.id), cierreDe(mes));
  return rrhh.liquidar({
    contrato, trabajador: t, p: ins.p, afp, uf, utm, cargas,
    extra: { ...extra, tramos: ins.tramos },
  });
}

/**
 * Calcula (o recalcula) el mes de una instalación y lo deja en borrador.
 *
 * Lo ya cerrado **no se toca**, y se dice cuántas filas se dejaron quietas:
 * recalcular en silencio un mes que ya se le mandó al mandante es cambiarle
 * las cifras por detrás.
 */
export async function calcularMes(env, quien, { mes, instalacion_id }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const inst = entero(instalacion_id);
  if (!inst) return { error: 'Falta la instalación', status: 400 };

  const { trabajadores } = await dotacion(env, { mes, instalacion_id: inst });
  if (!trabajadores.length) {
    return { error: 'Esa instalación no tiene a nadie asignado en la ficha', status: 409 };
  }
  const ids = trabajadores.map((t) => t.id);
  const [ins, previas] = await Promise.all([
    insumos(env, mes, ids),
    buscar(env, `remuneraciones_mes?select=*&mes=eq.${mes}&trabajador_id=in.(${ids.join(',')})`),
  ]);

  const omitidos = [];
  let escritas = 0, cerradas = 0;
  for (const t of trabajadores) {
    const previa = previas.find((r) => r.trabajador_id === t.id);
    if (previa && previa.estado === 'cerrado') { cerradas++; continue; }
    const contrato = contratoDe(ins.contratos, t.id, mes);
    if (!contrato) {
      omitidos.push({ trabajador: t.nombre, motivo: 'no tiene contrato cargado' });
      continue;
    }
    // Lo tecleado encima del contrato se conserva al recalcular: si RRHH ya
    // cargó las horas extra de ese mes, volver a calcular no se las lleva.
    const extra = previa?.extra && typeof previa.extra === 'object' ? previa.extra : {};
    const liq = liquidacionDe({ t, contrato, ins, mes, extra });
    const fila = {
      mes, trabajador_id: t.id, instalacion_id: inst, contrato_id: contrato.id,
      cargo: contrato.cargo || null,
      dias_trabajados: previa?.dias_trabajados ?? null,
      extra, detalle: liq,
      total_haberes: liq.haberes.total_haberes,
      total_descuentos: liq.descuentos.total_descuentos,
      liquido: liq.liquido,
      costo_empresa: liq.empresa.costo_total,
      estado: 'borrador',
    };
    if (previa) {
      await actualizar(env, `remuneraciones_mes?id=eq.${previa.id}`, fila);
    } else {
      await insertar(env, 'remuneraciones_mes', { ...fila, creado_por: quien });
    }
    escritas++;
  }
  await anotar(env, quien, 'remuneraciones_mes', inst, 'calculó el mes',
    `${mes}: ${escritas} liquidaciones` + (cerradas ? `, ${cerradas} ya cerradas sin tocar` : ''));
  return { ok: true, escritas, cerradas, omitidos };
}

/** Las filas de un mes, con el nombre y el RUT pegados para la pantalla. */
export async function listarMes(env, { mes, instalacion_id }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const filtros = [`mes=eq.${mes}`];
  const inst = entero(instalacion_id);
  if (inst) filtros.push(`instalacion_id=eq.${inst}`);
  const filas = await buscar(env,
    `remuneraciones_mes?select=*,trabajadores(nombre,rut,banco,cuenta_tipo,cuenta_numero,email)`
    + `&${filtros.join('&')}&order=id.asc`);
  const lista = filas.map((f) => ({
    ...f,
    trabajador: f.trabajadores?.nombre ?? '—',
    rut: f.trabajadores?.rut ? formatearRut(f.trabajadores.rut) : null,
    rut_crudo: f.trabajadores?.rut ?? null,
    banco: f.trabajadores?.banco ?? null,
    cuenta_tipo: f.trabajadores?.cuenta_tipo ?? null,
    cuenta_numero: f.trabajadores?.cuenta_numero ?? null,
    correo: f.trabajadores?.email ?? null,
    trabajadores: undefined,
  }));
  const suma = (k) => lista.reduce((a, f) => a + Number(f[k] || 0), 0);
  return {
    mes,
    remuneraciones: lista,
    totales: {
      personas: lista.length,
      haberes: suma('total_haberes'),
      descuentos: suma('total_descuentos'),
      liquido: suma('liquido'),
      costo_empresa: suma('costo_empresa'),
      cerradas: lista.filter((f) => f.estado === 'cerrado').length,
    },
  };
}

/**
 * Corrige lo que va encima del contrato de un mes (horas extra, bonos,
 * anticipos, días trabajados) y vuelve a calcular esa sola fila.
 *
 * Una fila cerrada no se edita: para eso está reabrir, que queda anotado.
 */
export async function editarFila(env, quien, id, cuerpo) {
  const fila = await primero(env, `remuneraciones_mes?select=*&id=eq.${id}`);
  if (!fila) return { error: 'Esa liquidación no está en el registro', status: 404 };
  if (fila.estado === 'cerrado') {
    return { error: 'Ese mes ya está cerrado. Para corregirlo hay que reabrirlo.', status: 409 };
  }
  const t = await primero(env, `trabajadores?select=*&id=eq.${fila.trabajador_id}`);
  const contrato = await primero(env, `contratos?select=*&id=eq.${fila.contrato_id}`);
  if (!t || !contrato) return { error: 'Falta la ficha o el contrato de esa persona', status: 409 };

  const extra = {};
  for (const k of ['horas_extra_monto', 'bono_imponible', 'no_imponible', 'otros_descuentos',
                   'anticipo', 'apv']) {
    const v = cuerpo.extra?.[k];
    if (v !== undefined && v !== null && v !== '') extra[k] = entero(v) ?? 0;
  }
  const ins = await insumos(env, fila.mes, [t.id]);
  const liq = liquidacionDe({ t, contrato, ins, mes: fila.mes, extra });
  const actualizada = await actualizar(env, `remuneraciones_mes?id=eq.${id}`, {
    extra,
    dias_trabajados: cuerpo.dias_trabajados === undefined
      ? fila.dias_trabajados : entero(cuerpo.dias_trabajados),
    detalle: liq,
    total_haberes: liq.haberes.total_haberes,
    total_descuentos: liq.descuentos.total_descuentos,
    liquido: liq.liquido,
    costo_empresa: liq.empresa.costo_total,
  });
  await anotar(env, quien, 'remuneraciones_mes', id, 'corrigió la liquidación',
    `${fila.mes}, ${t.nombre}: líquido $${Math.round(liq.liquido).toLocaleString('es-CL')}`);
  return { ok: true, fila: actualizada?.[0] || null };
}

/** Cierra el mes de una instalación. Desde acá no se recalcula solo. */
export async function cerrarMes(env, quien, { mes, instalacion_id }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const inst = entero(instalacion_id);
  if (!inst) return { error: 'Falta la instalación', status: 400 };
  const filas = await buscar(env,
    `remuneraciones_mes?select=id&mes=eq.${mes}&instalacion_id=eq.${inst}&estado=eq.borrador`);
  if (!filas.length) return { error: 'No hay nada en borrador para cerrar', status: 409 };
  await actualizar(env,
    `remuneraciones_mes?mes=eq.${mes}&instalacion_id=eq.${inst}&estado=eq.borrador`,
    { estado: 'cerrado', cerrado_en: new Date().toISOString(), cerrado_por: quien });
  await anotar(env, quien, 'remuneraciones_mes', inst, 'cerró el mes',
    `${mes}: ${filas.length} liquidaciones`);
  return { ok: true, cerradas: filas.length };
}

/** Reabrir queda anotado con el motivo: es volver atrás sobre algo ya dicho. */
export async function reabrirMes(env, quien, { mes, instalacion_id, motivo }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const inst = entero(instalacion_id);
  if (!inst) return { error: 'Falta la instalación', status: 400 };
  if (!limpio(motivo)) return { error: 'Hay que escribir por qué se reabre', status: 400 };
  const filas = await buscar(env,
    `remuneraciones_mes?select=id&mes=eq.${mes}&instalacion_id=eq.${inst}&estado=eq.cerrado`);
  if (!filas.length) return { error: 'Ese mes no está cerrado', status: 409 };
  await actualizar(env,
    `remuneraciones_mes?mes=eq.${mes}&instalacion_id=eq.${inst}&estado=eq.cerrado`,
    { estado: 'borrador', cerrado_en: null, cerrado_por: null });
  await anotar(env, quien, 'remuneraciones_mes', inst, 'reabrió el mes',
    `${mes}: ${filas.length} liquidaciones. Motivo: ${limpio(motivo)}`);
  return { ok: true, reabiertas: filas.length };
}

// ---------------------------------------------------------- transferencias
//
// La nómina que se sube al banco. El formato es el del archivo que entregó la
// empresa («Formato Excel Transferencias Masivas»): trece columnas, en este
// orden, con los encabezados exactos. El Excel lo arma la pantalla; acá se
// deciden las filas y, sobre todo, **qué no se puede pagar y por qué**.

export const COLUMNAS_NOMINA = [
  'Cuenta origen\n(obligatorio)',
  'Moneda origen\n(obligatorio)',
  'Cuenta destino\n(obligatorio)',
  'Moneda destino\n(obligatorio)',
  'Código banco destino\n(obligatorio solo si banco destino no es Santander)',
  'RUT beneficiario\n(obligatorio solo si banco destino no es Santander)',
  'Nombre beneficiario\n(obligatorio solo si banco destino no es Santander)',
  'Monto transferencia\n(obligatorio)',
  'Glosa personalizada transferencia\n(opcional)',
  'Correo beneficiario\n(opcional)',
  'Mensaje correo beneficiario\n(opcional)',
  'Glosa cartola originador\n(opcional)',
  'Glosa cartola beneficiario\n(opcional, solo aplica si cuenta destino es Santander)',
];

/**
 * ¿Es el mismo banco? Se comparan los nombres sin tildes, sin espacios y sin la
 * palabra «banco» delante: en la ficha dice «BancoEstado» y en la tabla
 * «BancoEstado», pero también puede decir «Banco Estado».
 *
 * **Y nada más que eso.** La primera versión caía de vuelta a un «contiene» y
 * eso hacía que «Banco de Chile» calzara con «Banco de Crédito e Inversiones»
 * por la palabra «de»: el pago habría salido con el código de otro banco. Si el
 * nombre no calza, la fila sale sin código y se avisa, que es lo peor que puede
 * pasar sin perder plata.
 *
 * La única otra forma que se acepta es la sigla que la tabla trae entre
 * paréntesis, completa: «BCI» o «Banco BCI» en la ficha calzan con «Banco de
 * Crédito e Inversiones (BCI)». Sigue siendo una igualdad, no un «contiene».
 */
const simplificar = (s) => String(s ?? '').toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '').replace(/^banco/, '');
const sigla = (s) => (String(s ?? '').match(/\(([^)]+)\)\s*$/) || [])[1] || '';
const mismoNombre = (a, b) => {
  if (!a || !b) return false;
  const x = simplificar(a), y = simplificar(b);
  if (!x || !y) return false;
  return x === y || (!!sigla(a) && simplificar(sigla(a)) === y)
    || (!!sigla(b) && simplificar(sigla(b)) === x);
};

/** Una cuenta se escribe sin puntos, guiones ni espacios, o el banco la rechaza. */
const cuentaLimpia = (v) => String(v ?? '').replace(/[^0-9]/g, '');

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
               'septiembre', 'octubre', 'noviembre', 'diciembre'];
const mesEnPalabras = (mes) => `${MESES[Number(mes.slice(5, 7)) - 1]} ${mes.slice(0, 4)}`;

/** Lo que es igual para toda la nómina: desde dónde se paga y los códigos. */
async function contextoNomina(env) {
  const [empresa, bancos] = await Promise.all([
    buscar(env, 'datos_empresa?select=codigo,valor,por_confirmar').catch(() => []),
    buscar(env, 'bancos?select=*&activo=is.true&order=orden.asc').catch(() => []),
  ]);
  const dato = (c) => empresa.find((d) => d.codigo === c) || null;
  const avisos = [];
  const cuentaOrigen = cuentaLimpia(dato('cuenta_origen')?.valor);
  if (!cuentaOrigen) {
    avisos.push('Falta la cuenta desde la que se paga. Se escribe en Documentos → '
      + 'Datos de la empresa, y la nómina sale con esa columna en blanco.');
  }
  if (dato('cuenta_origen')?.por_confirmar) avisos.push('La cuenta de origen está sin confirmar.');
  return { bancos, avisos, cuentaOrigen, bancoOrigen: limpio(dato('banco_origen')?.valor) };
}

/**
 * Una persona → una fila de la nómina, o el motivo por el que no entra.
 * `p` trae lo de la ficha (banco, cuenta, RUT, correo) y el monto a pagar; da
 * lo mismo si el monto salió de la liquidación de acá o del libro del sistema
 * contable: las reglas para dejar a alguien fuera son las mismas.
 */
function filaNomina(ctx, mes, p) {
  const monto = Math.round(Number(p.monto || 0));
  if (monto <= 0) return { motivo: `el líquido quedó en $${monto.toLocaleString('es-CL')}`, tipo: 'monto' };
  if (!p.banco) return { motivo: 'no tiene banco en su ficha', tipo: 'ficha' };
  const rut = normalizarRut(p.rut_crudo);
  if (!rut) return { motivo: 'no tiene RUT válido en su ficha', tipo: 'ficha' };

  // CuentaRUT de BancoEstado: el número de cuenta **es** el RUT sin dígito
  // verificador, siempre. Por eso no se lee de la ficha sino que se arma del
  // RUT (03-12-2026): en las fichas aparecía escrita con el dígito de más
  // («19.644.297-9»), y esa transferencia se rechaza o llega a otra cuenta.
  // Si lo escrito en la ficha era otra cosa, se paga igual al RUT y se dice,
  // para que se corrija la ficha.
  const escrita = cuentaLimpia(p.cuenta_numero);
  const cuentaRut = /rut/i.test(String(p.cuenta_tipo ?? ''))
    && mismoNombre('BancoEstado', p.banco);
  const cuenta = cuentaRut ? rut.slice(0, -1) : escrita;
  if (!cuenta) return { motivo: 'no tiene número de cuenta en su ficha', tipo: 'ficha' };
  const corregida = cuentaRut && !!escrita && escrita !== cuenta;
  if (corregida && escrita !== rut.replace(/K$/, '')) {
    ctx.avisos.push(`La CuentaRUT de ${p.nombre} se paga al ${cuenta} (su RUT), pero en la ficha `
      + `dice ${escrita}. Revise que la cuenta sea de verdad CuentaRUT de BancoEstado.`);
  }

  // El código lo pide la nómina salvo que el banco destino sea el mismo con
  // que se paga. Si no está en la tabla, la fila sale igual con el código en
  // blanco y se dice: el banco puede recibirla y nosotros no inventamos un
  // número de tres dígitos.
  const b = ctx.bancos.find((x) => mismoNombre(x.nombre, p.banco));
  const mismoBanco = mismoNombre(ctx.bancoOrigen, p.banco);
  if (!b && !mismoBanco) {
    ctx.avisos.push(`«${p.banco}» (${p.nombre}) no está en la lista de bancos: la fila sale `
      + 'sin código de banco destino. Corrija el nombre del banco en su ficha.');
  } else if (b?.por_confirmar && !mismoBanco) {
    ctx.avisos.push(`El código de «${b.nombre}» está sin confirmar (${b.codigo}). `
      + 'Conviene comprobarlo contra la nómina del banco antes de subirla.');
  }

  return { fila: {
    cuenta_origen: ctx.cuentaOrigen,
    moneda_origen: 'CLP',
    cuenta_destino: cuenta,
    moneda_destino: 'CLP',
    banco_destino: mismoBanco ? '' : (b?.codigo || ''),
    rut: rut.slice(0, -1),            // la nómina lleva el cuerpo, sin dígito verificador
    nombre: p.nombre,
    monto,
    glosa: `Remuneracion ${mesEnPalabras(mes)}`.slice(0, 40),
    correo: p.correo || '',
    mensaje: '',
    glosa_originador: `Sueldo ${mes}`.slice(0, 15),
    glosa_beneficiario: '',
    // Para la pantalla, no para el banco. El RUT con puntos y dígito va
    // aparte porque la columna del banco lleva solo el cuerpo, y en pantalla
    // «12345678» se lee como un RUT equivocado.
    _trabajador_id: p.trabajador_id,
    _rut: formatearRut(rut),
    _banco: p.banco,
    _cuenta_tipo: p.cuenta_tipo,
    _instalacion_id: p.instalacion_id,
    _estado: p.estado,                 // «borrador» solo si se pidió incluirlos
    _mismo_banco: mismoBanco,
    _sin_codigo: !mismoBanco && !b,    // sale con la columna del código vacía
    _por_confirmar: !mismoBanco && !!b?.por_confirmar,
    _cuenta_rut: cuentaRut,             // la cuenta salió del RUT, no de la ficha
    _cuenta_ficha: corregida ? escrita : '', // lo que decía la ficha, si era distinto
    // El código del banco aunque sea el mismo con que se paga: el archivo de
    // texto de Santander lo lleva (0037 en las cuentas Santander del ejemplo
    // del banco) y la planilla lo deja vacío.
    _codigo_banco: b?.codigo || '',
  } };
}

const respuestaNomina = (mes, ctx, filas, omitidos, extra = {}) => ({
  mes,
  columnas: COLUMNAS_NOMINA,
  filas,
  omitidos,
  avisos: [...new Set(ctx.avisos)],
  total: filas.reduce((a, f) => a + f.monto, 0),
  cuenta_origen: ctx.cuentaOrigen,
  banco_origen: ctx.bancoOrigen,
  ...extra,
});

/**
 * Arma la nómina de un mes con el líquido de las liquidaciones de esta página.
 *
 * Reglas que se niega a saltarse:
 * - **No se paga lo que no está cerrado**, salvo que se pida expresamente. Una
 *   nómina armada sobre un borrador paga una cifra que todavía se está
 *   corrigiendo, y una transferencia no se deshace.
 * - **Líquido cero o negativo no entra.** Puede pasar con un mes de licencia
 *   completa, y el banco rechazaría la fila entera.
 * - **A quien le falta la cuenta, el banco o el RUT no entra, y se dice quién
 *   es.** Dejarlo fuera en silencio es el error caro: la planilla cuadra, el
 *   total parece bien y esa persona no cobra.
 */
export async function nomina(env, { mes, instalacion_id, incluir_borrador = false }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const [{ remuneraciones }, ctx] = await Promise.all([
    listarMes(env, { mes, instalacion_id }), contextoNomina(env)]);
  const filas = [];
  const omitidos = [];
  for (const r of remuneraciones) {
    // `omitidos` lleva además el id para que la pantalla ofrezca abrir la ficha
    // donde se corrige, y si es un borrador, que no se arregla en la ficha.
    const base = { quien: `${r.trabajador} (${r.rut || 's/RUT'})`, trabajador_id: r.trabajador_id,
                   nombre: r.trabajador, instalacion_id: r.instalacion_id };
    if (r.estado !== 'cerrado' && !incluir_borrador) {
      omitidos.push({ ...base, motivo: 'su liquidación todavía está en borrador', tipo: 'borrador' });
      continue;
    }
    const x = filaNomina(ctx, mes, { ...r, nombre: r.trabajador, monto: r.liquido });
    if (x.fila) filas.push(x.fila); else omitidos.push({ ...base, motivo: x.motivo, tipo: x.tipo });
  }
  return respuestaNomina(mes, ctx, filas, omitidos, { origen: 'liquidaciones' });
}

/**
 * La nómina con el líquido del **Libro de Remuneraciones del sistema contable**
 * (Remuneraciones → Proceso → Libros de Remuneraciones → Excel).
 *
 * El Excel lo lee la pantalla y acá llegan solo RUT, nombre y líquido de cada
 * fila. El monto manda el libro; el banco, la cuenta y el correo mandan las
 * fichas de esta página, que es donde se mantienen. Se cruza **por RUT** y
 * nada más: dos personas con el mismo nombre existen.
 *
 * Además de las reglas de siempre:
 * - Quien viene en el libro y no tiene ficha acá no entra, y se dice.
 * - Quien tiene la ficha desactivada entra igual —el libro dice que trabajó y
 *   se le debe—, pero se avisa por si es un error de la ficha.
 * - Se devuelve quiénes están activos en las fichas y **no** vienen en el
 *   libro: no se les paga, pero es lo primero que se mira si alguien reclama.
 */
export async function nominaDesdeLibro(env, { mes, filas: libro }) {
  if (!esMes(mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  if (!Array.isArray(libro) || !libro.length) {
    return { error: 'El libro no trae trabajadores', status: 400 };
  }
  if (libro.length > 2000) return { error: 'El libro trae demasiadas filas', status: 400 };

  const [trabajadores, ctx] = await Promise.all([
    buscar(env, 'trabajadores?select=id,rut,nombre,banco,cuenta_tipo,cuenta_numero,email,'
      + 'activo,instalacion_id&order=id.asc'),
    contextoNomina(env),
  ]);
  const porRut = new Map();
  for (const t of trabajadores) {
    const r = normalizarRut(t.rut);
    if (r && !porRut.has(r)) porRut.set(r, t);
  }

  const filas = [];
  const omitidos = [];
  const vistos = new Set();
  for (const l of libro) {
    const rut = normalizarRut(l.rut);
    const nombreLibro = limpio(l.nombre) || '—';
    const base = { quien: `${nombreLibro} (${l.rut || 's/RUT'})`, nombre: nombreLibro,
                   monto: Math.round(Number(l.liquido || 0)) };
    if (!rut) { omitidos.push({ ...base, motivo: 'el RUT del libro no tiene forma de RUT', tipo: 'libro' }); continue; }
    if (vistos.has(rut)) {
      omitidos.push({ ...base, motivo: 'viene dos veces en el libro: se pagó solo la primera', tipo: 'libro' });
      continue;
    }
    vistos.add(rut);
    const t = porRut.get(rut);
    if (!t) {
      omitidos.push({ ...base, motivo: 'no tiene ficha en esta página (no hay de dónde sacar su cuenta)',
                      tipo: 'sin_ficha' });
      continue;
    }
    const conId = { ...base, trabajador_id: t.id, instalacion_id: t.instalacion_id };
    const x = filaNomina(ctx, mes, {
      ...t, trabajador_id: t.id, rut_crudo: t.rut, nombre: t.nombre || nombreLibro,
      correo: t.email, monto: l.liquido, estado: 'cerrado',
    });
    if (!x.fila) { omitidos.push({ ...conId, motivo: x.motivo, tipo: x.tipo }); continue; }
    if (t.activo === false) {
      ctx.avisos.push(`${t.nombre} viene en el libro pero su ficha está desactivada: `
        + 'se le paga igual. Revise si la ficha es la correcta.');
    }
    x.fila._liquido_libro = x.fila.monto;
    filas.push(x.fila);
  }

  const fueraDelLibro = trabajadores
    .filter((t) => t.activo !== false && !vistos.has(normalizarRut(t.rut)))
    .map((t) => ({ trabajador_id: t.id, nombre: t.nombre, rut: t.rut ? formatearRut(t.rut) : null }))
    .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));

  return respuestaNomina(mes, ctx, filas, omitidos, {
    origen: 'libro',
    total_libro: libro.reduce((a, l) => a + Math.round(Number(l.liquido || 0)), 0),
    personas_libro: libro.length,
    activos_fuera_del_libro: fueraDelLibro,
  });
}

// ----------------------------------------------------------- estados de pago

export async function listarEstados(env, { mes }) {
  const filtro = esMes(mes) ? `&mes=eq.${mes}` : '';
  const estados = await buscar(env,
    `v_estados_pago?select=*${filtro}&order=mes.desc,instalacion.asc`);
  return { estados };
}

export async function crearEstado(env, quien, cuerpo) {
  if (!esMes(cuerpo.mes)) return { error: 'Falta el mes (AAAA-MM)', status: 400 };
  const inst = entero(cuerpo.instalacion_id);
  if (!inst) return { error: 'Falta la instalación', status: 400 };
  const ya = await primero(env,
    `estados_pago?select=id&mes=eq.${cuerpo.mes}&instalacion_id=eq.${inst}`);
  if (ya) return { ok: true, id: ya.id, ya_existia: true };
  const creado = await insertar(env, 'estados_pago', {
    mes: cuerpo.mes, instalacion_id: inst, nota: limpio(cuerpo.nota), creado_por: quien,
  });
  const id = creado?.[0]?.id;
  await anotar(env, quien, 'estado_pago', id, 'creó el estado de pago', cuerpo.mes);
  return { ok: true, id, ya_existia: false };
}

export async function editarEstado(env, quien, id, cuerpo) {
  const e = await primero(env, `estados_pago?select=*&id=eq.${id}`);
  if (!e) return { error: 'Ese estado de pago no está en el registro', status: 404 };
  const campos = { actualizado_en: new Date().toISOString() };
  if (cuerpo.estado !== undefined) {
    if (!ESTADOS.includes(cuerpo.estado)) return { error: 'Ese estado no existe', status: 400 };
    campos.estado = cuerpo.estado;
    if (cuerpo.estado === 'enviado' && !e.enviado_en) campos.enviado_en = hoyISO();
  }
  if (cuerpo.folio_factura !== undefined) campos.folio_factura = limpio(cuerpo.folio_factura);
  if (cuerpo.nota !== undefined) campos.nota = limpio(cuerpo.nota);
  const fila = await actualizar(env, `estados_pago?id=eq.${id}`, campos);
  await anotar(env, quien, 'estado_pago', id, 'editó el estado de pago',
    Object.keys(campos).filter((k) => k !== 'actualizado_en').join(', '));
  return { ok: true, estado: fila?.[0] || null };
}

/**
 * La carpeta completa: los papeles que hay, los que faltan, y **quiénes tienen
 * que aparecer adentro**.
 *
 * Esa lista de personas es lo que se pedía para el F30 y el F30-1: el
 * certificado se pide por instalación y hay que saber a quién nombrar. Sale de
 * las liquidaciones del mes si el mes ya se calculó —ahí la instalación está
 * congelada, que es la que vale— y de la ficha si todavía no. Se dice de
 * dónde salió, porque no es lo mismo: la ficha dice dónde trabaja hoy, la
 * liquidación dice dónde trabajó ese mes.
 *
 * Va con nombre y RUT y **sin un peso adentro**, para que la pueda ver también
 * quien entró por la puerta de cobranza: armar la carpeta es su trabajo.
 */
export async function detalleEstado(env, id) {
  const e = await primero(env, `v_estados_pago?select=*&id=eq.${id}`);
  if (!e) return { error: 'Ese estado de pago no está en el registro', status: 404 };
  const [archivos, mes, dot] = await Promise.all([
    buscar(env, `estado_pago_archivos?select=*&estado_pago_id=eq.${id}&order=subido_en.desc`),
    listarMes(env, { mes: e.mes, instalacion_id: e.instalacion_id }),
    dotacion(env, { mes: e.mes, instalacion_id: e.instalacion_id }).catch(() => null),
  ]);
  const faltan = EXIGIDOS.filter((c) => !archivos.some((a) => a.clase === c))
    .map((c) => ({ clase: c, nombre: CLASES[c] }));

  const personas = mes.remuneraciones.length
    ? mes.remuneraciones.map((r) => ({
        trabajador_id: r.trabajador_id, nombre: r.trabajador, rut: r.rut }))
    : (dot?.trabajadores || []).map((t) => ({
        trabajador_id: t.id, nombre: t.nombre, rut: t.rut ? formatearRut(t.rut) : null }));

  return {
    estado: e,
    archivos: archivos.map((a) => ({ ...a, clase_nombre: CLASES[a.clase] || a.clase })),
    exigidos: EXIGIDOS.map((c) => ({ clase: c, nombre: CLASES[c] })),
    faltan,
    personas,
    personas_origen: mes.remuneraciones.length ? 'mes' : 'ficha',
    remuneraciones: mes.remuneraciones,
    totales: mes.totales,
  };
}

export async function registrarArchivo(env, quien, estadoPagoId, datos) {
  if (!CLASES[datos.clase]) return { error: 'Esa clase de documento no existe', status: 400 };
  let creado;
  try {
    creado = await insertar(env, 'estado_pago_archivos', {
      estado_pago_id: estadoPagoId,
      clase: datos.clase,
      nombre: limpio(datos.nombre) || CLASES[datos.clase],
      archivo_ruta: datos.archivo_ruta ?? null,
      archivo_tipo: datos.archivo_tipo ?? null,
      archivo_bytes: datos.archivo_bytes ?? null,
      nota: limpio(datos.nota),
      subido_por: quien,
    });
  } catch (err) {
    // 23514 es la restricción de `clase`. Si el papel es de los dos que agrega
    // la migración nueva, lo que falta es pegarla, y eso se dice con el nombre
    // del archivo en vez de repetir el error de Postgres.
    const esCheck = err instanceof ErrorDatos
      && (err.detalle?.code === '23514' || /check constraint/i.test(err.message || ''));
    if (esCheck && CLASES_NUEVAS.includes(datos.clase)) {
      return { error: FALTA_MIGRACION_CLASES, status: 503 };
    }
    throw err;
  }
  await anotar(env, quien, 'estado_pago', estadoPagoId, 'agregó un documento',
    CLASES[datos.clase]);
  return { ok: true, archivo: creado?.[0] || null };
}

export { esMes, cierreDe, mesEnPalabras };
